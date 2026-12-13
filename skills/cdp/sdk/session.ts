/**
 * CDP Session: one persistent wire to Chrome (extension relay preferred,
 * remote-debugging WebSocket as fallback). Auto-injects sessionId for the
 * active target on every call.
 *
 * Connect with `flatten: true` so all sessions share one wire (no nested
 * Target.sendMessageToTarget envelopes).
 */

import { bindDomains, type Domains, type Transport } from './generated.ts';
import { readFile, readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { WIRE_OPEN, type Wire } from './wire.ts';
import { getExtensionClient, waitForExtension } from './extension-hub.ts';

type Pending = {
  resolve: (v: unknown) => void;
  reject: (e: unknown) => void;
};

export type CdpCallObservation = {
  method: string;
  params: unknown;
  sessionId?: string;
  result: unknown;
  durationMs: number;
};

export type CdpCallObserver = (call: CdpCallObservation) => void | Promise<void>;

export type ConnectOptions = {
  /** Full WS URL: ws://host:port/devtools/browser/<id>. Escape hatch. */
  wsUrl?: string;
  /** Or: read DevToolsActivePort from a specific browser's profile dir. */
  profileDir?: string;
  /** Connect to a specific port. Tries /json/version first, then falls back
   *  to scanning detected browsers for one listening on this port. */
  port?: number;
  /** Host for port-based connect. Default: '127.0.0.1'. */
  host?: string;
  /** Per-candidate WS-open timeout in ms. Default 5000.
   *  A live browser opens or 403s within ~100ms, so 5s is generous.
   *  The only case that legitimately needs longer is waiting on the Chrome
   *  "Allow" popup — bump to 30000 if you expect the user to click it. */
  timeoutMs?: number;
  /** Opt OUT of auto-dismissing Dia's "Allow debugging connection?" prompt.
   *  On by default (macOS, Dia only): when the WS-open stalls the SDK fires a
   *  Return at the Dia process via osascript, so connect needs no manual
   *  click — a no-op for every other browser. Set false to disable.
   *  Persisted on the Session so auto-heal reconnects inherit it. Needs
   *  macOS Accessibility permission; if missing, the connect just waits on
   *  timeoutMs (see the README for the one-time grant). */
  autoAllow?: boolean;
  /** ms after the WS-open attempt before auto-dismissing Dia's prompt.
   *  Default 600 — a live WS opens in ~100ms, so "still connecting at 600ms"
   *  means the prompt is up. Measured from WebSocket creation. */
  autoAllowDelayMs?: number;
  /** Connection pipe. Default `auto`: prefer the unpacked extension
   *  (inbound WS on `/extension`), then fall back to remote-debugging CDP.
   *  `extension` fails if the extension is not connected.
   *  `cdp` skips the extension. Explicit `{ wsUrl | profileDir | port }`
   *  always uses remote-debugging CDP. */
  transport?: 'auto' | 'extension' | 'cdp';
  /** How long auto-connect waits for the extension before falling back
   *  to remote debugging. Default 500. Ignored when transport is pinned. */
  extensionWaitMs?: number;
  /** Headers for the remote-debugging WebSocket upgrade: a hosted browser's DevTools
   *  endpoint authenticates with them. Node's and Bun's built-in WebSocket send them;
   *  persisted on the Session so auto-heal reconnects send them too. */
  headers?: Readonly<Record<string, string>>;
};

/**
 * Canonical, synchronous target identity for a ConnectOptions -- used to
 * compare two explicit targets WITHOUT resolving either of them (wsUrl and
 * port+host are both already-known values; no I/O). Returns undefined for
 * "no explicit target" (auto-detect), which is never a mismatch against
 * anything (auto-detect legitimately picks whatever's running).
 */
function targetKey(opts: ConnectOptions): string | undefined {
  if (opts.wsUrl !== undefined) return `wsUrl:${opts.wsUrl}`;
  if (opts.port !== undefined) return `port:${opts.host ?? '127.0.0.1'}:${opts.port}`;
  // profileDir: raw string, no I/O. Good enough for the in-flight RACE check
  // (targetKey's other caller, below `connectPromise`) -- two different
  // profileDir strings are always a different target, no resolve needed to
  // know that. explicitTargetMismatch (the ALREADY-connected check) special-
  // cases profileDir before ever consulting this function, specifically so
  // this branch does NOT change its behavior -- see the guard at the top of
  // explicitTargetMismatch below.
  if (opts.profileDir !== undefined) return `profileDir:${opts.profileDir}`;
  return undefined;
}

/**
 * Does `opts` (an explicit connect target) mismatch the WS URL a Session is
 * ALREADY connected to? Returns a human-readable description of the mismatch
 * for the error message, or undefined if there's no conflict (opts has no
 * explicit wsUrl/port target, or it agrees with the current connection).
 *
 * Only wsUrl and port+host are checked here (both are synchronous, already-
 * known values -- no I/O needed to compare them). `profileDir` needs an
 * async resolve to compare and is checked separately, at the connect() call
 * site, only when a caller actually passes it -- always deferred here (even
 * though targetKey() now recognizes it, for the in-flight race check), so
 * this function's contract is unchanged.
 */
export function explicitTargetMismatch(opts: ConnectOptions, connectedWsUrl: string | undefined): string | undefined {
  if (opts.profileDir !== undefined) return undefined;
  const wantKey = targetKey(opts);
  if (wantKey === undefined) return undefined;
  // The MV3 extension relay wire has no URL: an explicit wsUrl/port target can never
  // equal "whatever the extension is attached to", so that is a mismatch, stated plainly
  // instead of a TypeError from `new URL(undefined)`.
  if (!connectedWsUrl) return `${wantKey} (connected through the extension relay, not a remote-debugging URL)`;
  const u = new URL(connectedWsUrl);
  const connectedKey = `port:${u.hostname}:${Number(u.port)}`;
  if (opts.wsUrl !== undefined) {
    return opts.wsUrl !== connectedWsUrl ? `wsUrl ${opts.wsUrl}` : undefined;
  }
  // opts.port must be set here (targetKey returned non-undefined and wsUrl is not set).
  return wantKey !== connectedKey
    ? `port ${opts.port} on host ${opts.host ?? '127.0.0.1'} (connected on ${u.hostname}:${u.port})`
    : undefined;
}

export type SessionTransport = 'extension' | 'cdp';

/** A Chromium-based browser detected as running on this machine. */
export type DetectedBrowser = {
  /** Short label, e.g. 'Google Chrome', 'Brave', 'Comet'. */
  name: string;
  /** Absolute profile (user-data) dir. */
  profileDir: string;
  /** Port from DevToolsActivePort line 1. */
  port: number;
  /** WebSocket path from DevToolsActivePort line 2. */
  wsPath: string;
  /** `ws://127.0.0.1:<port><wsPath>` — ready for WebSocket. */
  wsUrl: string;
  /** DevToolsActivePort mtime (ms since epoch). Used to order by recency. */
  mtimeMs: number;
};

export class Session implements Transport {
  private ws?: Wire;
  private transportName: SessionTransport | undefined;
  private nextId = 1;
  private pending = new Map<number, Pending>();
  private activeSessionId: string | undefined;
  /** sessionId -> targetId for sessions attached through use(), so the active target is recoverable. */
  private readonly sessionTargets = new Map<string, string>();
  private eventListeners: Array<(method: string, params: unknown, sessionId?: string) => void> = [];
  private callObserver?: CdpCallObserver;
  private connectPromise?: Promise<void>;
  /** The opts a currently in-flight connect() was started with, so a second
   *  concurrent connect() call with a DIFFERENT explicit target can be
   *  rejected instead of silently riding the first call's target -- the
   *  same silent-wrong-target hazard as the already-connected fast path,
   *  reached through the race-condition door instead. */
  private connectingOpts?: ConnectOptions;
  /** The resolved wsUrl of the last successful connect(), but ONLY when that
   *  connect had an explicit target (wsUrl/port/profileDir). Used to pin the
   *  auto-heal reconnect in _call() to the SAME target after a WS drop,
   *  instead of letting it fall through to auto-detect -- which would pick
   *  "whatever's most recently launched" and could silently reattach to a
   *  different (e.g. daily-driver) browser than the one this Session was
   *  explicitly scoped to. Left unset for an original auto-detect connect
   *  (no explicit target): re-running auto-detect on heal is the existing,
   *  intended behavior for that case, not a bug. */
  private pinnedWsUrl?: string;
  private connectionOptions?: ConnectOptions;
  private connectionGeneration = 0;

  getConnectionGeneration(): number { return this.connectionGeneration; }

  private connectionChanged(): void {
    this.connectionGeneration++;
    this.activeSessionId = undefined;
    this.sessionTargets.clear();
    for (const fn of this.eventListeners) {
      try { fn('Session.connectionChanged', { generation: this.connectionGeneration }); } catch { /* isolate listeners */ }
    }
  }

  /** On by default: connect()/reconnect auto-dismisses Dia's "Allow
   *  debugging connection?" prompt (macOS, via osascript Return) — a no-op
   *  for every other browser. Persisted so the auto-heal reconnect in _call
   *  inherits it. Set false via connect({ autoAllow: false }) or
   *  --no-auto-allow to opt out. */
  autoAllow = true;

  // Generated bindings — one per CDP domain.
  // Initialized lazily after construction so `_call` is available.
  domains!: Domains;

  constructor() {
    this.domains = bindDomains(this);
    // Mirror domains onto `this` so calls read as `session.Page.navigate(...)`.
    for (const k of Object.keys(this.domains) as (keyof Domains)[]) {
      (this as any)[k] = this.domains[k];
    }
  }

  /**
   * Connect to Chrome.
   *
   * With no args (`auto`): prefer the browser-harness-js extension if it is
   * already connected (or connects within `extensionWaitMs`), otherwise scan
   * OS-specific profile dirs via `detectBrowsers()` and try each candidate
   * (most-recently-launched first) until a remote-debugging WebSocket opens.
   * Dead ports and permission-denied (403) candidates fail fast.
   *
   * With explicit opts ({ wsUrl } | { profileDir } | { port }), connects
   * directly to that remote-debugging URL. `{ transport: 'extension' }` waits
   * on the extension and does not fall back.
   */
  async connect(opts: ConnectOptions = this.connectionOptions ?? {}): Promise<void> {
    // Fast path: already connected -- but not blindly. If the caller passed
    // an explicit target (wsUrl, port+host, or profileDir) that doesn't
    // match what this Session is ALREADY attached to, silently riding the
    // existing connection would execute the caller's next actions against
    // the WRONG browser instance. This is a real safety bug, not a
    // hypothetical: a caller asking for an explicit scoped port got
    // silently redirected onto whatever this Session object happened to
    // already be connected to, and touched the live logged-in daily-driver
    // browser instead of the intended isolated one. Fail loud instead: this
    // class holds ONE WebSocket, so a caller that genuinely wants a
    // different target should construct a fresh `new Session()`, not reuse
    // this one across targets.
    if (this.isConnected()) {
      let mismatch = explicitTargetMismatch(opts, (this.ws as { url?: string } | undefined)?.url);
      // profileDir needs an async resolve to compare against the current
      // connection -- unlike wsUrl/port+host, it's not an already-known
      // value. Only pay that cost when a caller actually passes profileDir;
      // the common no-arg reconnect-heal call (see _call's auto-heal below)
      // never does, so this never slows down that hot path. `{ profileDir }`
      // is the documented way to target a specific browser when several are
      // running (README/SKILL docs), i.e. exactly the scoped-vs-daily-driver
      // scenario this whole check exists for -- it needs the same guard.
      if (!mismatch && opts.profileDir !== undefined) {
        try {
          const resolved = await resolveWsUrl({ profileDir: opts.profileDir });
          if (resolved !== (this.ws as { url?: string } | undefined)?.url) {
            mismatch = `profileDir ${opts.profileDir} (resolves to ${resolved})`;
          }
        } catch (e) {
          // Couldn't even resolve it to compare -- don't silently ride the
          // existing connection when agreement can't be verified either.
          mismatch = `profileDir ${opts.profileDir} (could not resolve: ${e instanceof Error ? e.message : String(e)})`;
        }
      }
      if (mismatch) {
        throw new Error(
          `connect(): already connected to ${(this.ws as { url?: string } | undefined)?.url}, but called with an explicit ${mismatch} that ` +
          'does not match. Refusing to silently continue on the wrong target -- construct a new Session() ' +
          'for a different browser/port instead of reusing this one.',
        );
      }
      return;
    }
    // Another connect is in flight. Ride it UNLESS this call has an explicit
    // target that disagrees with what the in-flight call is connecting to --
    // same hazard as the already-connected case, reached via a race instead
    // of a second sequential call. (wsUrl/port+host only, same as above --
    // no in-flight resolved wsUrl exists yet to compare a profileDir against.)
    if (this.connectPromise) {
      const wantKey = targetKey(opts);
      if (wantKey !== undefined && wantKey !== targetKey(this.connectingOpts ?? {})) {
        throw new Error(
          `connect(): a connect is already in flight (to ${JSON.stringify(this.connectingOpts ?? {})}), but ` +
          'called with a different explicit target. Wait for the in-flight connect to settle, or construct ' +
          'a new Session() for a different target.',
        );
      }
      return this.connectPromise;
    }
    // Persist autoAllow so the auto-heal reconnect in _call (no-arg connect)
    // inherits it.
    // Retain the authorized endpoint, transport and timeout policy for reconnect.
    this.connectionOptions = { ...opts };
    // The pin describes only the last SUCCESSFUL connect; a failed new intent
    // must not let self-heal fall back onto the earlier browser.
    this.pinnedWsUrl = undefined;
    if (opts.autoAllow !== undefined) this.autoAllow = opts.autoAllow;
    this.connectingOpts = opts;
    this.connectPromise = this._connect(this.connectionOptions);
    try {
      await this.connectPromise;
      // Pin the target so a later auto-heal reconnect in _call() (after a WS
      // drop) retries THIS SAME target instead of falling through to
      // auto-detect, which could silently reattach to a different (e.g.
      // daily-driver) browser -- the identical silent-retarget hazard this
      // whole fix exists to close, reached through the reconnect door
      // instead of a second explicit connect() call. Not pinned for an
      // original auto-detect connect (no explicit target): re-running
      // auto-detect on heal is the existing, intended behavior there.
      //
      // The ELSE branch matters just as much as the IF: a Session can be
      // reused across a close() + reconnect (nothing here forces a fresh
      // `new Session()` between calls), so a LATER successful connect() with
      // no explicit target must CLEAR a pin left over from an EARLIER
      // explicit one. Without this, self-heal in _call() would silently
      // reconnect to the stale explicit target after the WS drops -- even
      // though the caller moved on to auto-detect and this Session is now
      // attached to a different browser. Same silent-wrong-target hazard,
      // reached by switching an existing Session's mode instead of a second
      // explicit connect() call or a race. (Found 2026-07-18, fable advisor
      // pass on the original PR.)
      if (opts.wsUrl !== undefined || opts.port !== undefined || opts.profileDir !== undefined) {
        this.pinnedWsUrl = (this.ws as { url?: string } | undefined)?.url;
      } else {
        this.pinnedWsUrl = undefined;
      }
    } catch (e) {
      this.connectPromise = undefined;
      this.connectingOpts = undefined;
      throw e;
    }
    // Clear once settled so future calls can reconnect after a WS drop.
    this.connectPromise = undefined;
    this.connectingOpts = undefined;
  }

  private async _connect(opts: ConnectOptions = {}): Promise<void> {
    const timeoutMs = opts.timeoutMs ?? 5_000;
    const autoAllowDelayMs = opts.autoAllowDelayMs ?? 600;
    const explicitCdp = Boolean(opts.wsUrl || opts.profileDir || opts.port);
    const transport = explicitCdp ? 'cdp' : (opts.transport ?? 'auto');

    if (transport !== 'cdp' && this.takeExtensionIfPresent()) return;
    if (transport === 'extension') {
      const wire = await waitForExtension(timeoutMs);
      this.bindWire(wire, 'extension');
      return;
    }
    if (transport === 'auto') {
      try {
        const wire = await waitForExtension(opts.extensionWaitMs ?? 500);
        this.bindWire(wire, 'extension');
        return;
      } catch {
        if (this.takeExtensionIfPresent()) return;
      }
    }

    if (explicitCdp) {
      const wsUrl = await resolveWsUrl(opts);
      // Only resolve the browser name when auto-allow is on — it gates the
      // Dia-only prompt dismissal and would otherwise add a detectBrowsers() scan
      // to every explicit connect.
      const name = this.autoAllow ? await browserNameFor(opts, wsUrl) : undefined;
      await this.openWs(wsUrl, timeoutMs, { autoAllow: this.autoAllow, name, autoAllowDelayMs });
      return;
    }
    const browsers = await detectBrowsers();
    if (browsers.length === 0) {
      const scanned = getBrowserCandidates().map(c => c.name).join(', ');
      throw new Error(
        `No running browser with remote debugging detected. Load the browser-harness-js extension (skills/cdp/extension), enable remote debugging from chrome://inspect > "Discover network targets", or pass { profileDir } / { wsUrl } explicitly. Scanned: ${scanned}.`,
      );
    }
    const errors: string[] = [];
    for (const b of browsers) {
      if (transport === 'auto' && this.takeExtensionIfPresent()) return;
      const allow = { autoAllow: this.autoAllow, name: b.name, autoAllowDelayMs };
      try {
        await this.openWs(b.wsUrl, timeoutMs, allow);
        return;
      } catch (e) {
        if (this.isConnected() && this.transportName === 'extension') return;
        let msg = e instanceof Error ? e.message : String(e);
        // DevToolsActivePort can go stale (e.g. Helium with --remote-debugging-port
        // never rewrites it): the live port still answers /json/version with the
        // current browser UUID. Retry once with that URL, loopback only.
        // /json/version only: never detectBrowsers(), which could hand back a
        // different profile's URL on a shared port. Bounded by timeoutMs.
        const fresh = await fetchLoopbackWsUrlFromVersion(b.port, '127.0.0.1', timeoutMs);
        // An extension wire adopted during the async lookup wins, as at the loop top.
        if (this.isConnected() && this.transportName === 'extension') return;
        if (transport === 'auto' && this.takeExtensionIfPresent()) return;
        if (fresh && fresh !== b.wsUrl) {
          try {
            await this.openWs(fresh, timeoutMs, allow);
            return;
          } catch (e2) {
            if (this.isConnected() && this.transportName === 'extension') return;
            msg += `; refreshed ${fresh}: ${e2 instanceof Error ? e2.message : String(e2)}`;
          }
        }
        errors.push(`  ${b.name} @ ${b.wsUrl}: ${msg}`);
      }
    }
    throw new Error(
      `No detected browser accepted a connection. Load the browser-harness-js extension, or click "Allow" on a remote-debugging prompt and retry, or pass { profileDir, timeoutMs: 30000 } to wait for the click:\n${errors.join('\n')}`,
    );
  }

  private openWs(
    wsUrl: string,
    timeoutMs: number,
    allow?: { autoAllow: boolean; name?: string; autoAllowDelayMs: number },
  ): Promise<void> {
    return new Promise<void>((res, rej) => {
      const headers = this.connectionOptions?.headers;
      // The WHATWG constructor takes protocols only; Node (undici) and Bun also accept an init with headers.
      const ws = headers
        ? new WebSocket(wsUrl, { headers: { ...headers } } as unknown as string[])
        : new WebSocket(wsUrl);
      let done = false;
      let allowTried = false;
      const finish = (err?: Error) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        if (allowTimer) clearTimeout(allowTimer);
        if (err) { try { ws.close(); } catch { /* ignore */ } rej(err); }
        else res();
      };
      const timer = setTimeout(() => finish(new Error(`timed out after ${timeoutMs}ms`)), timeoutMs);
      // Dia gates the WS-open behind an "Allow debugging connection?" prompt
      // (Return = Allow). If the WS is still CONNECTING past autoAllowDelayMs,
      // the prompt is up — fire one Return at the Dia process and keep
      // waiting. No-op for non-Dia browsers and on non-macOS.
      const allowTimer =
        allow && allow.autoAllow && allow.name === 'Dia' && process.platform === 'darwin'
          ? setTimeout(() => {
              if (done || allowTried) return;
              if (ws.readyState !== WebSocket.CONNECTING) return;
              allowTried = true;
              dismissDiaAllowPrompt();
            }, allow.autoAllowDelayMs)
          : null;
      ws.addEventListener('open', () => {
        // Auto-discovery selects once; reconnect never silently chooses another browser.
        if (!this.connectionOptions?.wsUrl && !this.connectionOptions?.profileDir && !this.connectionOptions?.port) {
          this.connectionOptions = { ...this.connectionOptions, transport: 'cdp', wsUrl };
        }
        finish();
      });
      ws.addEventListener('error', (e) => finish(new Error(`WS error: ${(e as any)?.message ?? 'connect failed (likely 403, permission not granted, or port closed)'}`)));
      ws.addEventListener('close', () => {
        finish(new Error('WS closed before open (likely 403 or port closed)'));
      });
      this.bindWire(ws as unknown as Wire, 'cdp');
    });
  }

  /** Plug an inbound extension socket unless authorized settings pin CDP.
   *  Replacing a wire rejects pending calls; effects are never replayed. */
  adoptExtension(wire: Wire): void {
    const opts = this.connectionOptions;
    if (opts?.wsUrl || opts?.profileDir || opts?.port || opts?.transport === 'cdp') return;
    this.connectionOptions = { ...opts, transport: 'extension' };
    this.bindWire(wire, 'extension');
  }

  getTransport(): SessionTransport | undefined {
    return this.isConnected() ? this.transportName : undefined;
  }

  isConnected(): boolean {
    return this.ws?.readyState === WIRE_OPEN;
  }

  close(): void {
    this.connectionChanged();
    this.ws?.close();
  }

  private takeExtensionIfPresent(): boolean {
    const ext = getExtensionClient();
    if (!ext) return false;
    this.bindWire(ext, 'extension');
    return true;
  }

  private bindWire(wire: Wire, name: SessionTransport): void {
    if (this.ws === wire) {
      this.transportName = name;
      return;
    }
    const prev = this.ws;
    for (const [, pending] of this.pending) pending.reject(new Error('CDP connection replaced'));
    this.pending.clear();
    this.ws = wire;
    this.transportName = name;
    if (name === 'extension') this.connectionOptions = { ...this.connectionOptions, transport: 'extension' };
    this.connectionChanged();
    wire.addEventListener('message', e => {
      if (this.ws !== wire) return;
      this.onMessage(String(e.data ?? ''));
    });
    wire.addEventListener('close', () => {
      if (this.ws !== wire) return;
      this.connectionChanged();
      for (const [, p] of this.pending) p.reject(new Error('CDP socket closed'));
      this.pending.clear();
    });
    if (prev) {
      try { prev.close(); } catch { /* ignore */ }
    }
  }

  private closeQueue: Promise<void> = Promise.resolve();

  /**
   * Close a tab by targetId.
   *
   *  Uses `window.close()` via Runtime.evaluate first (works on tabs opened
   *  by script, which includes all tabs created via Target.createTarget), then
   *  `Target.closeTarget` to tear down the CDP session.
   *
   *  Why two steps: `Target.closeTarget` alone succeeds in CDP but some
   *  Chromium forks (Dia, Arc) don't actually close the tab in the browser
   *  window — the tab strip stays out of sync. `window.close()` triggers the
   *  browser's own tab-close path, which reliably removes the tab. The short
   *  delay gives the browser time to process the close before CDP teardown.
   *
   *  Close operations are serialized so that the window.close() → delay →
   *  Target.closeTarget sequence for one tab completes before the next begins.
   *  Without serialization, interleaved closes can kill a session before
   *  window.close() takes effect in the browser.
   */
  async closeTab(targetId: string, sessionId?: string): Promise<void> {
    const doClose = async () => {
      if (sessionId) {
        try {
          await this._call('Runtime.evaluate', { expression: 'window.close()' }, { sessionId });
        } catch { /* session may already be detaching */ }
        await new Promise(r => setTimeout(r, 100));
      }
      try {
        await this.domains.Target.closeTarget({ targetId });
      } catch { /* already gone */ }
    };
    // Serialize: each close waits for the previous one to finish.
    this.closeQueue = this.closeQueue.then(doClose, doClose);
    return this.closeQueue;
  }

  /**
   * Pick a target and make subsequent calls auto-route to it.
   * Uses Target.attachToTarget with flatten:true (single-WS, sessionId-on-message).
   */
  async use(targetId: string): Promise<string> {
    const r = await this._call('Target.attachToTarget', { targetId, flatten: true }) as { sessionId: string };
    this.activeSessionId = r.sessionId;
    this.sessionTargets.set(r.sessionId, targetId);
    if (this.sessionTargets.size > 256) this.sessionTargets.delete(this.sessionTargets.keys().next().value as string);
    return r.sessionId;
  }

  /** Set the active sessionId directly (e.g. one you already attached). */
  setActiveSession(sessionId: string | undefined): void {
    this.activeSessionId = sessionId;
  }

  getActiveSession(): string | undefined {
    return this.activeSessionId;
  }

  /** The targetId the active session was attached to via use(); undefined when it was set another way. */
  getActiveTargetId(): string | undefined {
    return this.activeSessionId ? this.sessionTargets.get(this.activeSessionId) : undefined;
  }

  /** Observe successful CDP calls. Observer failures never break the protocol call. */
  setCallObserver(observer: CdpCallObserver | undefined): void {
    this.callObserver = observer;
  }

  /** Subscribe to all CDP events. Returns an unsubscribe fn. */
  onEvent(fn: (method: string, params: unknown, sessionId?: string) => void): () => void {
    this.eventListeners.push(fn);
    return () => {
      this.eventListeners = this.eventListeners.filter(x => x !== fn);
    };
  }

  /** Wait for the next event matching `method` (and optional predicate).
   *  If `sessionId` is given, only fires for events from that session —
   *  critical for avoiding cross-fire in parallel tab use. */
  waitFor<T = unknown>(method: string, predicate?: (params: T) => boolean, timeoutMs?: number): Promise<T>;
  waitFor<T = unknown>(opts: { method: string; sessionId?: string; predicate?: (params: T) => boolean; timeoutMs?: number }): Promise<T>;
  waitFor<T = unknown>(methodOrOpts: string | { method: string; sessionId?: string; predicate?: (params: T) => boolean; timeoutMs?: number }, predicateOrTimeout?: ((params: T) => boolean) | number, timeoutMs = 30_000): Promise<T> {
    let method: string;
    let sessionId: string | undefined;
    let predicate: ((params: T) => boolean) | undefined;
    if (typeof methodOrOpts === 'string') {
      method = methodOrOpts;
      if (typeof predicateOrTimeout === 'function') {
        predicate = predicateOrTimeout;
      } else if (typeof predicateOrTimeout === 'number') {
        timeoutMs = predicateOrTimeout;
      }
    } else {
      method = methodOrOpts.method;
      sessionId = methodOrOpts.sessionId;
      predicate = methodOrOpts.predicate;
      if (methodOrOpts.timeoutMs) timeoutMs = methodOrOpts.timeoutMs;
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        unsub();
        reject(new Error(`Timeout waiting for ${method}`));
      }, timeoutMs);
      const unsub = this.onEvent((m, params, sid) => {
        if (m !== method) return;
        if (sessionId !== undefined && sid !== sessionId) return;
        if (predicate && !predicate(params as T)) return;
        clearTimeout(timer);
        unsub();
        resolve(params as T);
      });
    });
  }

  // Transport implementation. Called by the generated domain bindings.
  _call(method: string, params: unknown = {}, opts?: { sessionId?: string; expectedGeneration?: number }, reconnected = false): Promise<unknown> {
    // Guarded callers fence dispatch to the observed connection; never reconnect/retry effects.
    if (opts?.expectedGeneration !== undefined &&
        (opts.expectedGeneration !== this.connectionGeneration || !this.isConnected())) {
      return Promise.reject(new Error('CDP connection generation changed'));
    }
    // Self-heal: a giant CDP response (e.g. getFullAXTree on a huge page) or a
    // browser hiccup can close the WebSocket. Reconnect once and retry rather
    // than poisoning every subsequent call with `Not connected`. After a
    // reconnect the active-session pointer / prior flat sessionIds may be stale,
    // but a stale sessionId surfaces a clean CDP `session not found` (re-attach),
    // never a wrong-target action.
    //
    // Reconnect to the PINNED target (this.pinnedWsUrl), not blind auto-detect,
    // when this Session was originally connected to an explicit target. A
    // blind no-arg connect() here would silently reattach to "whatever's most
    // recently launched" -- the same silent-wrong-target hazard connect()'s
    // own explicit-mismatch check exists to close, just reached through the
    // reconnect door instead. If the pinned target is genuinely gone, this
    // fails loud (a connect error), which is correct: don't fall back to a
    // different browser just because the intended one is unreachable.
    if (!this.ws || this.ws.readyState !== WIRE_OPEN) {
      if (reconnected) return Promise.reject(new Error('Not connected. Call session.connect(...) first.'));
      const wasScoped = !!(opts?.sessionId ?? this.activeSessionId) && !isBrowserLevel(method);
      // A pinned explicit target wins; otherwise the retained options (transport included).
      const healOpts: ConnectOptions = this.pinnedWsUrl
        ? { ...this.connectionOptions, wsUrl: this.pinnedWsUrl }
        : (this.connectionOptions ?? {});
      return this.connect(healOpts).then(() => {
        if (wasScoped) throw new Error('CDP connection changed; reattach the target before calling again');
        return this._call(method, params, opts, true);
      });
    }
    const id = this.nextId++;
    const msg: Record<string, unknown> = { id, method, params: params ?? {} };
    const sid = opts?.sessionId ?? this.activeSessionId;
    if (sid && !isBrowserLevel(method)) {
      msg.sessionId = sid;
    }
    const startedAt = performance.now();
    const wire = JSON.stringify(msg);
    // Observe the immutable wire params, not an object the caller can mutate
    // while Chrome is processing the request.
    const observedParams = (JSON.parse(wire) as { params?: unknown }).params ?? {};
    const response = new Promise<unknown>((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws!.send(wire);
    });
    if (!this.callObserver) return response;
    return response.then(async result => {
      try {
        const observation = Promise.resolve(this.callObserver?.({
          method,
          params: observedParams,
          sessionId: sid,
          result,
          durationMs: performance.now() - startedAt,
        }));
        // Diagnostics may add bounded latency, but a stalled observer
        // must never leave an otherwise successful CDP action unresolved.
        await new Promise<void>(resolveObservation => {
          const timer = setTimeout(resolveObservation, 5_000);
          const done = () => { clearTimeout(timer); resolveObservation(); };
          observation.then(done, done);
        });
      } catch {
        // Recording and diagnostics must never change protocol behavior.
      }
      return result;
    });
  }

  private onMessage(raw: string): void {
    let m: any;
    try { m = JSON.parse(raw); } catch { return; }
    if (typeof m.id === 'number') {
      const p = this.pending.get(m.id);
      if (!p) return;
      this.pending.delete(m.id);
      if (m.error) p.reject(new CdpError(m.error.code, m.error.message, m.error.data));
      else p.resolve(m.result);
    } else if (m.method) {
      for (const fn of this.eventListeners) {
        try { fn(m.method, m.params, m.sessionId); } catch { /* ignore */ }
      }
    }
  }
}

export class CdpError extends Error {
  code: number;
  data?: unknown;
  constructor(code: number, message: string, data?: unknown) {
    super(`CDP ${code}: ${message}`);
    this.name = 'CdpError';
    this.code = code;
    this.data = data;
  }
}

/** Browser-level methods never take a sessionId. */
function isBrowserLevel(method: string): boolean {
  return method.startsWith('Browser.') || method.startsWith('Target.') || method.startsWith('Chrome.') ||
    method.startsWith('Extensions.');
}

/** Best-effort browser name for the Dia-only auto-allow gate. For { profileDir }
 *  it matches the candidate list directly (no file reads); otherwise falls back
 *  to detectBrowsers() and matches by WS URL / port. undefined for a remote
 *  { wsUrl } — which keeps auto-allow off (only local Dia is targeted). */
async function browserNameFor(opts: ConnectOptions, wsUrl: string): Promise<string | undefined> {
  if (opts.profileDir) {
    const byDir = getBrowserCandidates().find(c => c.profileDir === opts.profileDir);
    if (byDir) return byDir.name;
  }
  const browsers = await detectBrowsers();
  return browsers.find(b => b.wsUrl === wsUrl || (opts.port != null && b.port === opts.port))?.name;
}

/** Dismiss Dia's "Allow debugging connection?" prompt by sending Return to the
 *  Dia process via osascript (macOS). Dia maps Return -> Allow; bringing Dia
 *  to front first (best-effort try) covers the switched-away case. Fire-and-
 *  forget: the WS 'open' lands ~100ms after the keystroke. Gated on
 *  name === 'Dia' in openWs, so the process name is hardcoded here. Needs
 *  macOS Accessibility permission; without it osascript errors and the connect
 *  just waits on its timeout. */
function dismissDiaAllowPrompt(): void {
  if (process.platform !== 'darwin') return;
  try {
    execFile('osascript', [
      '-e', 'tell application "System Events"',
      '-e', 'try',
      '-e', 'set frontmost of process "Dia" to true',
      '-e', 'end try',
      '-e', 'tell process "Dia" to keystroke return',
      '-e', 'end tell',
    ], () => { /* fire-and-forget; osascript errors are non-fatal */ });
  } catch { /* spawn failure — best effort */ }
}

/**
 * Resolve a WebSocket URL for one of the explicit connect forms:
 *   { wsUrl }      — passthrough.
 *   { profileDir } — reads `<profileDir>/DevToolsActivePort` and builds the
 *                    WS URL directly. Works on all Chrome versions including
 *                    144+ / chrome://inspect (which doesn't serve /json/version).
 *   { port, host? } — tries /json/version on that host:port for the
 *                    webSocketDebuggerUrl. Falls back to scanning detected
 *                    browsers for one listening on that port.
 *
 * For auto-detect, call `session.connect()` with no args — it iterates
 * `detectBrowsers()` and picks the first browser whose WS accepts.
 */
export async function resolveWsUrl(opts: ConnectOptions): Promise<string> {
  if (opts.wsUrl) return opts.wsUrl;
  if (opts.profileDir) {
    const { port, path } = await readDevToolsActivePort(opts.profileDir);
    return `ws://127.0.0.1:${port}${path}`;
  }
  if (opts.port) {
    const host = opts.host ?? '127.0.0.1';
    const wsUrl = await resolveWsUrlFromPort(opts.port, host);
    if (wsUrl) return wsUrl;
    throw new Error(
      `Could not resolve a WebSocket URL from ${host}:${opts.port}. ` +
      `The port is open but /json/version returned no webSocketDebuggerUrl, ` +
      `and no detected browser is listening on that port. ` +
      `Try { profileDir } or { wsUrl } instead.`,
    );
  }
  throw new Error('resolveWsUrl needs { wsUrl }, { profileDir }, or { port }. For auto-detect, call session.connect() directly.');
}

/** Ask `http://host:port/json/version` for the live browser WebSocket URL. No
 *  detectBrowsers() fallback. Accepts only ws(s), no credentials, same port, and
 *  the requested host (or loopback for loopback). `timeoutMs` aborts a stalled port. */
async function fetchLoopbackWsUrlFromVersion(port: number, host: string, timeoutMs?: number): Promise<string | undefined> {
  try {
    const resp = await fetch(`http://${host}:${port}/json/version`, timeoutMs === undefined ? undefined : { signal: AbortSignal.timeout(timeoutMs) });
    if (resp.ok) {
      const json: any = await resp.json();
      if (typeof json.webSocketDebuggerUrl === 'string') {
        const url = new URL(json.webSocketDebuggerUrl);
        const requestedHost = new URL(`http://${host}:${port}`).hostname;
        const loopback = (name: string) => ['localhost', '127.0.0.1', '[::1]'].includes(name);
        if (['ws:', 'wss:'].includes(url.protocol) && !url.username && !url.password &&
            (url.hostname === requestedHost || (loopback(url.hostname) && loopback(requestedHost))) &&
            Number(url.port || (url.protocol === 'wss:' ? 443 : 80)) === port) return url.href;
      }
    }
  } catch { /* /json/version not served (Chrome 144+, Dia, etc.) */ }
  return undefined;
}

async function resolveWsUrlFromPort(port: number, host: string): Promise<string | undefined> {
  const viaVersion = await fetchLoopbackWsUrlFromVersion(port, host);
  if (viaVersion) return viaVersion;
  // A remote host failure must never fall back to a local browser on the same port.
  if (!['localhost', '127.0.0.1', '[::1]', '::1'].includes(host)) return undefined;
  const browsers = await detectBrowsers();
  const match = browsers.find(b => b.port === port);
  return match?.wsUrl;
}

/**
 * Parse both lines of DevToolsActivePort. Chrome writes:
 *   line 1: port number
 *   line 2: path (e.g. "/devtools/browser/<uuid>")
 * With both in hand we can build `ws://host:port<path>` with no HTTP probe.
 */
async function readDevToolsActivePort(profileDir: string): Promise<{ port: number; path: string }> {
  const deadline = Date.now() + 30_000;
  let lastErr: unknown;
  while (Date.now() < deadline) {
    try {
      const text = (await readFile(`${profileDir}/DevToolsActivePort`, 'utf8')).trim();
      const [portStr, path] = text.split('\n');
      const port = Number(portStr);
      if (!Number.isFinite(port)) throw new Error(`malformed port line: ${portStr}`);
      if (!path || !path.startsWith('/devtools/')) {
        // File is written atomically but path line may not be there on first open.
        throw new Error(`missing/invalid path line in DevToolsActivePort: ${JSON.stringify(text)}`);
      }
      return { port, path };
    } catch (e) {
      lastErr = e;
      await new Promise(r => setTimeout(r, 250));
    }
  }
  throw new Error(`Could not read ${profileDir}/DevToolsActivePort after 30s: ${lastErr}`);
}

/**
 * List page targets via CDP's `Target.getTargets` (works on all Chrome versions,
 * including those that do not serve /json). Filters out chrome:// and devtools://
 * internals. Requires the session to be connected already.
 */
export type PageTarget = {
  targetId: string;
  title: string;
  url: string;
  type: string;
  windowId?: number;
  index?: number;
  groupId?: number;
  pinned?: boolean;
  muted?: boolean;
  discarded?: boolean;
  audible?: boolean;
  active?: boolean;
  openerId?: string;
};
export async function listPageTargets(session: Session): Promise<PageTarget[]> {
  const { targetInfos } = await session.domains.Target.getTargets({});
  return (targetInfos as PageTarget[]).filter(
    t => t.type === 'page' && !t.url.startsWith('chrome://') && !t.url.startsWith('devtools://')
  );
}

/**
 * Scan OS-specific user-data directories for Chromium-based browsers that
 * currently have remote debugging enabled (a `DevToolsActivePort` file exists
 * in the profile dir). Does NOT verify the WS endpoint is live — call
 * `verifyWsEndpoint(wsUrl)` on each entry if you need that.
 *
 * Ordered by DevToolsActivePort mtime descending, so the most-recently-
 * launched browser is first — that's the one `connect()` picks by default.
 *
 * This is the ONLY reliable connect method for Chrome 144+ with remote
 * debugging toggled from chrome://inspect — those browsers do NOT serve
 * `/json/version`, so port-probe discovery fails.
 *
 * In addition to the explicit candidate list, a bounded fallback scan of the
 * OS browser-data roots discovers browsers without a hardcoded entry (newly-
 * released Chromium forks, niche browsers). Both are merged and ordered by
 * recency.
 */
export async function detectBrowsers(): Promise<DetectedBrowser[]> {
  const candidates = getBrowserCandidates();
  const detected: DetectedBrowser[] = [];
  const seen = new Set<string>();
  for (const { name, profileDir } of candidates) {
    const parsed = await tryReadDevToolsActivePort(profileDir);
    if (!parsed) continue;
    seen.add(profileDir);
    detected.push({
      name,
      profileDir,
      port: parsed.port,
      wsPath: parsed.path,
      wsUrl: `ws://127.0.0.1:${parsed.port}${parsed.path}`,
      mtimeMs: parsed.mtimeMs,
    });
  }
  // Fallback: scan the OS browser-data roots for any Chromium browser we
  // don't ship an explicit entry for (newly-released forks, niche browsers
  // like Aside). Catches profile layouts the hardcoded list doesn't cover.
  for (const extra of await scanForExtraBrowsers(seen)) {
    detected.push(extra);
  }
  detected.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return detected;
}

type BrowserCandidate = { name: string; profileDir: string };

/** OS-specific user-data dirs for Chromium-based browsers, in rough popularity order. */
export function getBrowserCandidates(
  home = process.env.HOME ?? process.env.USERPROFILE ?? '',
  platform: NodeJS.Platform = process.platform,
  localAppData = process.env.LOCALAPPDATA,
): BrowserCandidate[] {
  const list: BrowserCandidate[] = [];
  const push = (name: string, profileDir: string) => list.push({ name, profileDir });

  if (platform === 'darwin') {
    const base = `${home}/Library/Application Support`;
    push('Dia',                    `${base}/Dia/User Data`);
    push('Helium',                 `${base}/net.imput.helium`);
    push('Google Chrome',          `${base}/Google/Chrome`);
    push('Chromium',               `${base}/Chromium`);
    push('Microsoft Edge',         `${base}/Microsoft Edge`);
    push('Brave',                  `${base}/BraveSoftware/Brave-Browser`);
    push('Arc',                    `${base}/Arc/User Data`);
    push('Vivaldi',                `${base}/Vivaldi`);
    push('Opera',                  `${base}/com.operasoftware.Opera`);
    push('Comet',                  `${base}/Comet`);
    push('Aside',                  `${base}/Aside`);
    push('Google Chrome Canary',   `${base}/Google/Chrome Canary`);
  } else if (platform === 'linux') {
    const cfg = `${home}/.config`;
    push('Dia',                    `${cfg}/dia`);
    push('Helium',                 `${cfg}/net.imput.helium`);
    push('Google Chrome',          `${cfg}/google-chrome`);
    push('Chromium',               `${cfg}/chromium`);
    push('Microsoft Edge',         `${cfg}/microsoft-edge`);
    push('Brave',                  `${cfg}/BraveSoftware/Brave-Browser`);
    push('Vivaldi',                `${cfg}/vivaldi`);
    push('Opera',                  `${cfg}/opera`);
    push('Aside',                  `${cfg}/aside`);
    push('Google Chrome Canary',   `${cfg}/google-chrome-unstable`);
  } else if (platform === 'win32') {
    const local = localAppData ?? `${home}\\AppData\\Local`;
    push('Dia',                    `${local}\\Dia\\User Data`);
    push('Helium',                 `${local}\\imput\\Helium\\User Data`);
    push('Aside',                  `${local}\\Aside`);
    push('Google Chrome',          `${local}\\Google\\Chrome\\User Data`);
    push('Chromium',               `${local}\\Chromium\\User Data`);
    push('Microsoft Edge',         `${local}\\Microsoft\\Edge\\User Data`);
    push('Brave',                  `${local}\\BraveSoftware\\Brave-Browser\\User Data`);
    push('Arc',                    `${local}\\Arc\\User Data`);
    push('Vivaldi',                `${local}\\Vivaldi\\User Data`);
    push('Opera',                  `${local}\\Opera Software\\Opera Stable`);
    push('Google Chrome Canary',   `${local}\\Google\\Chrome SxS\\User Data`);
  }
  return list;
}

/** OS-specific parent dirs holding Chromium browser profile folders — the same
 *  roots `getBrowserCandidates` draws from. `scanForExtraBrowsers()` walks
 *  these to discover browsers without a hardcoded entry. */
function getBrowserDataRoots(): string[] {
  const home = process.env.HOME ?? process.env.USERPROFILE ?? '';
  if (process.platform === 'darwin') return [`${home}/Library/Application Support`];
  if (process.platform === 'linux')  return [`${home}/.config`];
  if (process.platform === 'win32')  return [process.env.LOCALAPPDATA ?? `${home}\\AppData\\Local`];
  return [];
}

/**
 * Best-effort fallback scan of the browser-data roots for Chromium-based
 * browsers NOT in `getBrowserCandidates()`. Catches new/niche forks (Antigravity, howcode,
 * etc.) without a hardcoded path, so `connect()` supports them out of the box.
 *
 * Bounded to two directory levels under each root — enough to cover every
 * Chromium profile layout we know of:
 *   <root>/<product>/DevToolsActivePort                    (Comet, Vivaldi, Edge, Aside)
 *   <root>/<product>/User Data/DevToolsActivePort          (Arc, Dia)
 *   <root>/<vendor>/<product>/DevToolsActivePort           (Google/Chrome)
 *   <root>/<vendor>/<product>/User Data/DevToolsActivePort (Windows layouts)
 *
 * `seen` holds profileDirs already found via the explicit list and is mutated
 * to include fallback hits, so callers dedup. Every readdir/stat is wrapped —
 * permission errors and missing dirs are skipped silently. Dotfile entries are
 * skipped to avoid probing things like `.DS_Store` / `.Trash`.
 */
async function scanForExtraBrowsers(seen: Set<string>): Promise<DetectedBrowser[]> {
  const extras: DetectedBrowser[] = [];
  const probe = async (name: string, profileDir: string) => {
    if (seen.has(profileDir)) return;
    const parsed = await tryReadDevToolsActivePort(profileDir);
    if (!parsed) return;
    seen.add(profileDir);
    extras.push({
      name,
      profileDir,
      port: parsed.port,
      wsPath: parsed.path,
      wsUrl: `ws://127.0.0.1:${parsed.port}${parsed.path}`,
      mtimeMs: parsed.mtimeMs,
    });
  };
  for (const root of getBrowserDataRoots()) {
    let children: string[] = [];
    try { children = await readdir(root); } catch { continue; }
    for (const child of children) {
      if (child.startsWith('.')) continue;
      const dirA = join(root, child);
      // Direct layout: <root>/<child> and <root>/<child>/User Data.
      await probe(child, dirA);
      await probe(child, join(dirA, 'User Data'));
      // Vendor/product layout: <root>/<child>/<grandchild>[/User Data].
      let grands: string[] = [];
      try { grands = await readdir(dirA); } catch { continue; }
      for (const grand of grands) {
        if (grand.startsWith('.')) continue;
        const dirB = join(dirA, grand);
        await probe(`${child} ${grand}`, dirB);
        await probe(`${child} ${grand}`, join(dirB, 'User Data'));
      }
    }
  }
  return extras;
}

/**
 * Read and parse `<profileDir>/DevToolsActivePort` once (no polling), returning
 * undefined if the file is missing or malformed. Also returns mtime so callers
 * can sort by recency.
 */
async function tryReadDevToolsActivePort(
  profileDir: string,
): Promise<{ port: number; path: string; mtimeMs: number } | undefined> {
  try {
    const p = `${profileDir}/DevToolsActivePort`;
    const [text, st] = await Promise.all([readFile(p, 'utf8'), stat(p)]);
    const [portStr, path] = text.trim().split('\n');
    const port = Number(portStr);
    if (!Number.isFinite(port)) return undefined;
    if (!path || !path.startsWith('/devtools/')) return undefined;
    return { port, path, mtimeMs: st.mtimeMs };
  } catch {
    return undefined;
  }
}


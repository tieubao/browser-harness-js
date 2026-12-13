import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { getBrowserCandidates, Session } from './session.ts';
import { resetExtensionHub, setExtensionClient } from './extension-hub.ts';
import { WIRE_CLOSED, WIRE_OPEN, type Wire, type WireEventType, type WireListener } from './wire.ts';

const PORT = 9222;
const STALE = `ws://127.0.0.1:${PORT}/devtools/browser/stale-uuid`;
const LIVE = `ws://127.0.0.1:${PORT}/devtools/browser/live-uuid`;

// Opens unless the URL carries the stale UUID, mimicking a browser that only
// serves its current browser id.
let attempts: string[] = [];
class FakeWS extends EventTarget {
  static CONNECTING = 0; static OPEN = 1; static CLOSING = 2; static CLOSED = 3;
  readyState = 0; url: string;
  constructor(url: string) {
    super(); this.url = url; attempts.push(url);
    queueMicrotask(() => {
      if (url.includes('stale')) { this.readyState = 3; this.dispatchEvent(new Event('error')); return; }
      this.readyState = 1; this.dispatchEvent(new Event('open'));
    });
  }
  close() { this.readyState = 3; this.dispatchEvent(new Event('close')); }
  send() { /* no calls needed */ }
}

type Fetch = typeof globalThis.fetch;
const live = (url = LIVE): Fetch => async () => new Response(JSON.stringify({ webSocketDebuggerUrl: url }));

// Fake HOME holding the given browsers on one port, each DevToolsActivePort
// carrying its UUID. Earlier entries are newer, so they are tried first.
async function withProfiles(
  profiles: { name: string; uuid: string }[],
  fetchImpl: Fetch,
  body: (profileDir: string, fetchCalls: string[]) => Promise<void>,
): Promise<void> {
  if (process.platform === 'win32') return; // profile layout is HOME-relative on darwin/linux only
  const home = await mkdtemp(join(tmpdir(), 'bhjs-stale-port-'));
  const oldHome = process.env.HOME;
  const oldFetch = globalThis.fetch;
  const oldWS = (globalThis as { WebSocket?: unknown }).WebSocket;
  const fetchCalls: string[] = [];
  try {
    process.env.HOME = home;
    let firstDir = '';
    for (const [i, p] of profiles.entries()) {
      const cand = getBrowserCandidates(home).find(c => c.name === p.name);
      assert.ok(cand);
      await mkdir(cand.profileDir, { recursive: true });
      const file = join(cand.profileDir, 'DevToolsActivePort');
      await writeFile(file, `${PORT}\n/devtools/browser/${p.uuid}\n`);
      const when = new Date(Date.now() - i * 60_000);
      await utimes(file, when, when);
      if (i === 0) firstDir = cand.profileDir;
    }
    attempts = [];
    globalThis.fetch = (async (...args: Parameters<Fetch>) => { fetchCalls.push(String(args[0])); return fetchImpl(...args); }) as Fetch;
    (globalThis as { WebSocket?: unknown }).WebSocket = FakeWS;
    await body(firstDir, fetchCalls);
  } finally {
    process.env.HOME = oldHome;
    globalThis.fetch = oldFetch;
    (globalThis as { WebSocket?: unknown }).WebSocket = oldWS;
    resetExtensionHub();
    await rm(home, { recursive: true, force: true });
  }
}

const withStaleHelium = (fetchImpl: Fetch, body: (profileDir: string, fetchCalls: string[]) => Promise<void>) =>
  withProfiles([{ name: 'Helium', uuid: 'stale-uuid' }], fetchImpl, body);

class FakeWire implements Wire {
  readyState = WIRE_OPEN;
  private listeners: Record<WireEventType, WireListener[]> = { message: [], close: [], error: [], open: [] };
  send() { /* no calls needed */ }
  close() { this.readyState = WIRE_CLOSED; for (const fn of this.listeners.close) fn({}); }
  addEventListener(type: WireEventType, listener: WireListener) { this.listeners[type].push(listener); }
}

test('auto-detect refreshes a stale DevToolsActivePort UUID via /json/version', async () => {
  await withStaleHelium(live(), async (_dir, fetchCalls) => {
    const s = new Session();
    await s.connect({ transport: 'cdp', autoAllow: false, timeoutMs: 500 });
    assert.deepEqual(attempts, [STALE, LIVE]);
    assert.equal((s as unknown as { ws?: { url: string } }).ws?.url, LIVE);
    assert.deepEqual(fetchCalls, [`http://127.0.0.1:${PORT}/json/version`]);
    s.close();
  });
});

test('auto-detect makes no second attempt when /json/version returns the same stale URL', async () => {
  await withStaleHelium(live(STALE), async () => {
    const s = new Session();
    await assert.rejects(s.connect({ transport: 'cdp', autoAllow: false, timeoutMs: 500 }), /No detected browser accepted/);
    assert.deepEqual(attempts, [STALE]);
  });
});

test('auto-detect makes no second attempt when /json/version is unreachable', async () => {
  await withStaleHelium(async () => { throw new Error('ECONNREFUSED'); }, async () => {
    const s = new Session();
    await assert.rejects(s.connect({ transport: 'cdp', autoAllow: false, timeoutMs: 500 }), /No detected browser accepted/);
    assert.deepEqual(attempts, [STALE]);
  });
});

test('auto-detect refuses a non-loopback URL advertised by /json/version', async () => {
  await withStaleHelium(live(`ws://evil.invalid:${PORT}/devtools/browser/live-uuid`), async () => {
    const s = new Session();
    await assert.rejects(s.connect({ transport: 'cdp', autoAllow: false, timeoutMs: 500 }), /No detected browser accepted/);
    assert.deepEqual(attempts, [STALE]);
  });
});

test('refreshed URL that also fails is reported with both errors, tried once', async () => {
  await withStaleHelium(live(`ws://127.0.0.1:${PORT}/devtools/browser/stale-2`), async () => {
    const s = new Session();
    await assert.rejects(
      s.connect({ transport: 'cdp', autoAllow: false, timeoutMs: 500 }),
      /refreshed ws:\/\/127\.0\.0\.1:9222\/devtools\/browser\/stale-2/,
    );
    assert.equal(attempts.length, 2);
  });
});

test('explicit { profileDir } stays strict: stale file fails and /json/version is never consulted', async () => {
  await withStaleHelium(live(), async (profileDir, fetchCalls) => {
    const s = new Session();
    await assert.rejects(s.connect({ profileDir, autoAllow: false, timeoutMs: 500 }));
    assert.deepEqual(attempts, [STALE]);
    assert.deepEqual(fetchCalls, []);
  });
});

test('an extension wire adopted during the /json/version lookup is kept, no CDP retry', async () => {
  const wire = new FakeWire();
  await withStaleHelium(async () => { setExtensionClient(wire); return live()(''); }, async () => {
    const s = new Session();
    await s.connect({ autoAllow: false, timeoutMs: 500, extensionWaitMs: 1 });
    assert.equal(s.getTransport(), 'extension');
    assert.equal((s as unknown as { ws?: unknown }).ws, wire);
    assert.equal(wire.readyState, WIRE_OPEN);
    assert.deepEqual(attempts, [STALE]);
  });
});

test('two profiles on one port never cross-retry when /json/version fails', async () => {
  const other = `ws://127.0.0.1:${PORT}/devtools/browser/stale-other`;
  await withProfiles(
    [{ name: 'Helium', uuid: 'stale-uuid' }, { name: 'Google Chrome', uuid: 'stale-other' }],
    async () => { throw new Error('ECONNREFUSED'); },
    async () => {
      const s = new Session();
      await assert.rejects(s.connect({ transport: 'cdp', autoAllow: false, timeoutMs: 500 }), /No detected browser accepted/);
      assert.deepEqual(attempts, [STALE, other]);
    },
  );
});

test('a stalled /json/version is aborted within timeoutMs', { timeout: 5_000 }, async () => {
  const stalled: Fetch = (_url, init) => new Promise<Response>((_res, rej) => {
    init?.signal?.addEventListener('abort', () => rej(init.signal?.reason));
  });
  // AbortSignal.timeout() is unref'd; a real socket would keep the loop alive, this fake does not.
  const keepAlive = setInterval(() => {}, 50);
  try {
    await withStaleHelium(stalled, async () => {
      const s = new Session();
      const t0 = Date.now();
      await assert.rejects(s.connect({ transport: 'cdp', autoAllow: false, timeoutMs: 150 }), /No detected browser accepted/);
      assert.ok(Date.now() - t0 < 2_000, `took ${Date.now() - t0}ms`);
      assert.deepEqual(attempts, [STALE]);
    });
  } finally { clearInterval(keepAlive); }
});

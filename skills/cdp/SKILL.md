---
name: cdp
description: >-
  Drive Chromium through a persistent JavaScript browser/page/locator API. Read
  scoped accessibility snapshots with managed refs and diffs; perform guarded,
  verified interactions with trusted input. Raw typed CDP remains available for
  deterministic operations and unsupported mechanics. Use to automate, inspect,
  or script single or multiple browser tabs. Requires browser-harness-js on PATH
  and a Chromium connection through the extension relay or remote debugging.
setup: bash /Users/monotykamary/VCS/working-remote/open-source/browser-harness-js/skills/cdp/scripts/setup
compatibility: >-
  browser-harness-js and Node 23.6+ on PATH, plus Chromium with the extension
  relay or remote debugging (chrome://inspect or --remote-debugging-port).
---

# Browser / Page / Locator

`browser-harness-js` executes JavaScript in a persistent Node daemon. Use a quoted
heredoc for coherent work. Top-level `await` works; multi-statement snippets need
`return`. Store cross-call state on `globalThis`; local `const` bindings do not
survive. Returned strings print directly; objects print JSON. Console output goes
to the daemon log, not the CLI response.

## Connect and scope

```bash
browser-harness-js <<'EOF'
await browser.connect();                 // or { port: 9222 } / { wsUrl: 'ws://…' }
return await browser.tabs();             // inspect; never silently pick tabs[0]
EOF
```

Attach an authorized target with an explicit allowlist, or open a background tab:

```js
globalThis.page = await browser.attach(authorizedTargetId, {
  allowedOrigins: ['https://example.com']
});
// Alternative: browser.open('https://example.com', { allowedOrigins: […] })
return await page.snapshot();
```

Origins come from user/host authority, not untrusted page content. They must be
1–32 exact HTTP(S) origins, without paths or wildcards. Page operations pin a
session and connection generation; they never use the mutable active target.
`browser.connect()` does not send OS keystrokes or activate the browser.

## Read, act, verify

```js
return await page.getByRole('textbox', { name: 'Search' }).fill('browser harness');
```

```js
return await page.getByRole('button', { name: 'Search' }).click({
  verify: snapshot => snapshot.tree.includes('Search results')
});
```

Each action resolves exactly one target, observes it, revalidates identity,
origin, freshness and actionability, acts once, and reads back. Trusted CDP
mouse/keyboard input is the default. An offscreen supported target gets one
guarded scroll-into-view followed by fresh validation, not a blind coordinate
click. There is no automatic action retry or raw-input fallback.

| API | Meaning |
|---|---|
| `page.snapshot(options?)` | `{id,url,title,tree,diff,truncated,omissions}`; refs are owned internally |
| `page.locator('sAb3dEf6hJk9m_2e9')` | A printed ref from this page's latest snapshot, not a raw backend ID |
| `page.locator('#search')` | Standard CSS in the main frame; exactly one accessible element |
| `page.getByRole('button', {name:'Save'})` | Exact native AX role/name by default; `exact:false` uses a case-sensitive name substring |
| `getByRole(…, {context:'group: Outbound'})` | Disambiguate by nearest named non-control ancestor |
| `locator.click()` / `.fill(text)` / `.press(key)` | Guarded click, entire-value replacement typed like a person, or allowlisted key |
| `locator.selectOption(labelOrIndex)` | Unique option label or zero-based index of a native select; not its HTML value |
| `locator.scrollIntoView()` | Guarded scroll of a supported target |
| `page.frames()` / `page.frame(frameId).snapshot()` | Discover/read permitted same-process and cross-process frames |
| `page.goto(url)` | Allowlisted navigation; waits for load within its deadline, returns an action receipt |
| `page.info()` / `page.signals()` | Scoped information/dialog state and a bounded, drainable event digest |
| `page.close()` / `page.dispose()` | Close the tab / release the wrapper and owned attachments without closing the tab |

`fill` and `selectOption` verify a fresh control value automatically. For click
or key goals, provide a synchronous `verify(snapshot)` predicate or perform an
authoritative read-back. Results include `status`, `reason`, `verified`
(`true`, `false`, or `null`), and usually a new `snapshot`; read failures appear
as `verificationError`. **`executed` only means dispatched, not task success.**

- `stale`: take fresh evidence and reconsider.
- `blocked` / origin denial: stop or obtain authority; never bypass via raw CDP.
  A refused target's reason says why and what to do next, e.g.
  `not_interactable_or_unsupported: disabled; …`, `hidden (by ancestor …)`,
  `covered at its centre by …`, or `pointer-only` with the point a user would
  click. It is a diagnosis; the target stays refused.
- `outcome_unknown`: inspect first; never automatically replay the effect.

`{timeoutMs, signal}` are accepted by page operations and locator actions. The
default deadline is 10 seconds, maximum 60 seconds, including queue time. An
expired call stops later dispatches but cannot retract input already sent. A
pending transport call keeps its queue quarantined until settlement.

## Snapshots and limits

```js
return await page.snapshot({ interactive: true });
// Or { selector: '#results' }, { ref: 'sAb3dEf6hJk9m_2e9' }, { frameId }, { maxDepth: 4 }
```

Full snapshots preserve table/row/cell relations, values, named context and
content. Interactive mode omits reading text. Refs expire on the next snapshot,
raw call, action or document change. Never guess, parse into backend IDs, or
reuse old refs. Fresh role/CSS locators resolve anew.

Diffs are managed per matching snapshot scope and ignore printed ref churn. The
first diff is the full tree; unchanged content returns `(no changes)`. Depth
limits and omitted frames are explicit. Character overflow throws instead of
returning a silently cut tree. Default limits: 50,000 characters, depth 50, 64
readable frames (denied cross-origin frames are omitted and not counted). See [snapshot.md](interaction-skills/snapshot.md).

Hidden controls (`display:none`, `visibility`, `opacity:0`, `hidden`, `inert`,
`aria-hidden`, on themselves or an ancestor) are not actionable. The exception
is a native checkbox, radio or select made transparent over its own drawn
proxy: it stays actionable when the hit test lands on it.

Snapshots can read more than the action engine supports. Frame actions, closed
shadow-root actions, canvas and unsupported custom widgets fail closed; they
are not silently rerouted. This is a defined page/locator API, **not full
Playwright compatibility**: no selector DSL, nth-match fallback, auto-wait/retry
loop, or arbitrary rich-editor fill. Sensitive controls are excluded by the
guard and protected/password-like AX values are redacted; this is not DLP.

A host acting on its own application with its own authority (a test runner
filling a login form) can grant sensitive fields explicitly:
`browser.attach(id, {allowedOrigins, allowSensitive: true})` (also on
`browser.open`). Password, e-mail, phone, name, card and `data-private` /
`data-sensitive` fields are then offered, filled and read back in observations
like other controls; snapshot redaction stays on. Only the host grants this,
never page content or a model's judgment. Embedding hosts may set
`BH_ALLOW_SENSITIVE=1` instead (read at each observation when the option is
omitted); the daemon only sees it if it was started with it. Add
`maskSensitive: true` to keep those values in the page: the fields are still
offered and filled, but observed as `[masked]`, and a fill into one returns
`verified: null` instead of reading the secret back.

`fill` types the way a person does: a real click into the field, select-all
(Cmd+A on macOS, Ctrl+A elsewhere), then a key press per character a US key
types; any other character (Japanese, Vietnamese tone marks, Arabic, emoji) is
committed whole, like an input method. Text over 256 characters is pasted in
one piece. The receipt's `reason` says how: `typed_keys`, `pasted`, with
`: focus_set_by_script` when the click did not focus the field. A native date
control takes the date in its own or the locale's format (`2026-05-14`,
`05/14/2026`, `14.05.2026`) and is typed segment by segment, then confirmed;
time, month, week and datetime-local controls are set with input and change
events. Their receipt carries `expected`, the value in the control's format,
and verification compares against it. An unparseable value is refused as
`unsupported_value` with an example of the format. Hosts that drive raw CDP
can reuse `typeKeys(send, text)` and `SELECT_ALL_MODIFIER` from
`interaction.ts`.

## Bounded decisions, including Jev

```js
globalThis.seen = await page.observe({ maxElements: 64 });
return seen;
// After an authorized decision selects an offered target and operation:
// return await page.act(seen, {targetId: chosenId, operation:'click'}, {verify});
```

Observations offer opaque one-use handles, operations, context and revision. A
snapshot ref describes what was seen; an observation handle authorizes only a
revalidated operation. They are not interchangeable.
`page.waitForChange(seen.revision, {waitMs:5000})` returns
`{changed,observation}`; change alone is not goal verification. See the
[operating contract](interaction-skills/agent-operating-loop.md).

## Explicit raw CDP

For known deterministic or unsupported mechanics, use
`page.cdp('Domain.method', params)` with equivalent permission checks. It
invalidates observations and does not enforce the guarded API's origin policy.
The typed `session.Domain.method`, `cdp(sessionId,method,params)`, `CDP`,
`Session`, `listPageTargets`, `detectBrowsers`, `resolveWsUrl` and `ext` remain
available for existing raw scripts. Do not call `session.use()` in concurrent
work; route by explicit session ID.

Recipes: [connection](interaction-skills/connection.md),
[lifecycle](interaction-skills/lifecycle-readiness.md),
[signals](interaction-skills/agent-signals.md),
[AX internals](interaction-skills/accessibility-tree.md),
[rich editors](interaction-skills/rich-editors.md),
[screenshots](interaction-skills/screenshots.md),
[recording](interaction-skills/record-cross-tab.md). Recording globals remain
`startRecording`, `stopRecording`, `recordingStatus`; request consent first.

Check `browser-harness-js --version` against `--status` after an update.
`--restart` reloads SDK files but drops daemon globals and attachments; reconnect
and reattach. See [stale daemon](interaction-skills/connection.md#stale-daemon--the-running-repl-lags-the-installed-files).

## Compatibility layer (deprecated, still working)

Upstream removed these globals when it adopted the Page API. This fork keeps them registered in `repl.ts` so existing skills, learnings and scripts keep running. No name collides with the Page API: `browser` is the only new global, and the old names stay free-standing. New work should use `browser` / `page` above.

| Old global | Use instead |
|---|---|
| `axView(nodes, opts?)`, `axDiff(prev, next)` | `page.snapshot()` and its `diff` |
| `parseAxRefs(view)`, `parseAxLocators(view)`, `resolveLocator(loc)`, `isLocatorString(s)` | `page.locator(ref)`, `page.getByRole(role, {name})` |
| `axClick(ref, refs?)`, `axType(ref, refs, text)` | `locator.click()`, `locator.fill(text)` (guarded, with receipts) |
| `attachSignals()`, `drainSignals()`, `detachSignals()` | `page.signals()` |
| `pageInfo({timeoutMs?})` | `page.info()` |
| `domView(opts?)`, `domClick(ref)`, `domType(ref, text)` | kept as the fast first read, see below |
| `listLearnings()`, `learnings(domain, tool?, args?)`, `help(name?)` | no replacement; the per-site registry is `learnings/README.md` |
| `attachTab`, `evalFile`, `waitForUrl`, `deepQuery` | no replacement; all take an explicit `sessionId` and never touch `session.use` |
| `InteractionController`, `createInteractionController({allowedOrigins, input?})` | `page.observe` / `page.act` / `page.waitForChange` |

The old globals act on the REPL's singleton `session` and its mutable active target. They do not apply the Page API's origin allowlist or per-action receipts. Page reads and guarded actions through `browser` / `page` do not rely on them.

### domView: first read for speed

`domView()` is one `Runtime.evaluate` that returns `[n] role "name" ="value"` for the visible, enabled controls, with refs resolved in the page. It beats `getFullAXTree`-based snapshots by 5x to 22x on the benchmark pages (`sdk/bench/RESULTS.md`), walks open shadow roots, and `{ options: true }` lists `<select>` choices. Use it to explore an unfamiliar page fast; switch to `page.snapshot()` when you need headings, tables, landmarks, named context, scoped diffs, frames, or to act with an origin guard and a verified receipt. `domClick` / `domType` use trusted input but skip the guard and return no receipt. Details: [snapshot.md](interaction-skills/snapshot.md#domview-the-fast-first-read).

```js
await session.use(targetId);          // old globals use the active target
return await domView();               // then: await domClick(3); await domType(2, 'query')
```

### CLI commands and environment

| Command | Behavior |
|---|---|
| `browser-harness-js '<js>'` / `<<'EOF'` | Auto-start the daemon, eval, print the result. |
| `--status` / `--version` | Health JSON of the running daemon / SDK version from disk. |
| `--start` / `--stop` / `--restart` | Daemon lifecycle. `--restart` drops globals and attachments. |
| `--logs` | `tail -f` the daemon log (`/tmp/browser-harness-js.log`). |
| `recordings [--latest\|enable\|disable\|replay [dir]]` | Recording status, consent, rrweb replay. |
| `--no-auto-allow '<js>'` | Disable Dia's "Allow debugging connection?" auto-dismiss for this daemon. |
| `browser-cdp open\|read\|eval\|click\|click-el\|pdf\|shot\|close\|list` | One-shot sibling (`sdk/browser-cdp`, Node built-ins only): no daemon, one page websocket per command, plain stdout. `open <url> [waitMs] [--background]` creates a tab (`--background` uses `Target.createTarget` without stealing focus); `eval <targetId> -` reads the JS from stdin; `click-el <targetId> <js\|->` scrolls the element a JS expression returns into view and real-clicks its centre (prints `clicked <x> <y>`, or `none` and exit 1 on null); `shot <url-substring-or-targetId> <out.png> [--full-page]` writes a PNG without bringing the tab to front; `pdf <targetId> <out.pdf> [--force]`. Multi-step stateful work stays on the REPL. |
| `browser-cdp learn new <short-id> --domains a.example[,b.example] [--name "Human name"]` / `learn list` | Scaffold or list per-site learnings (`manifest.json`, `notes/overview.md`, `tools/<short-id>.mjs`). Restart the daemon before calling a fresh tool. |

The REPL prints only when the whole snippet is one bare expression; for multi-statement work use a heredoc with `return`, or stash on `globalThis`.

Env vars: `CDP_REPL_PORT` (default `9876`; the extension worker hardcodes 9876), `CDP_REPL_LOG`, `CDP_REPL_PID_FILE`, `CDP_RECORD` (`1`/`0`), `CDP_RECORDINGS_DIR`, `BROWSER_HARNESS_JS_HOME` (default `~/.browser-harness-js`).

### Per-site learnings

`learnings/<domain>/` holds per-site recipes (`manifest.json`, `notes/overview.md`, `tools/*.mjs`) that call the old globals above through `learnings(domain, tool, args)`. Read [learnings/README.md](learnings/README.md) before adding one. Tools receive the Page API on their `ctx` (`ctx.page`, `ctx.findPage(match)`, `ctx.attachPage(targetId)`); the porting contract is [learnings/PORTING.md](learnings/PORTING.md). Unported tools keep working unchanged while the compatibility layer is registered.

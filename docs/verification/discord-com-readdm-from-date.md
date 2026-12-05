# Verification: discord-com readDm start date, message id, and external links

| Check | Mode | Result | Notes |
|---|---|---|---|
| Pre-fix negative control | Offline mock CDP | Expected fail | Pre-fix `readDm({channelId, from: '2026-02-10', steps: 3})` navigated to `/channels/@me/<channelId>` (no snowflake), emitted `rowKeys: ["time","author","text","images"]` (`id` and `links` absent), did not scroll down, and did not throw on `from: "not-a-date"` |
| `node --test skills/cdp/learnings/discord-com/tools/discord-com.test.mjs` | Offline unit + mock CDP + synthetic DOM | 9/9 pass | Covers 64-bit `BigInt` snowflake (`2026-02-10` -> `1470569958604800000`), invalid/rollover/pre-epoch rejections, external link filter, cross-step deduplication and author carry-forward, `from` scroll-down (3 x 1200px), omitted `from` scroll-up regression control, and `vm` synthetic DOM checks |
| `node skills/cdp/learnings/check-port.mjs discord-com` | Static port check | `OK discord-com` | Manifest loads, exports verified, zero legacy session residue |
| `cd skills/cdp/sdk && npm run check` | Full SDK + learnings suite | Pass | SDK tests 221 pass / 0 fail / 18 skipped; learning tests 109/109 pass (including 9/9 in `discord-com.test.mjs`); `check-port.mjs` OK across all learnings |
| Live read-only smoke (`from: '2026-02-10', steps: 3`) | Private `new Session()` on Helium port 9222 | Pass (redacted) | `rowCount: 70`, `uniqueIdCount: 70`, `scrolls: 2`, `snowflakeLen: 19`, `allHaveNumericId: true`, `allHaveLinksArray: true`, `rowsWithLinksCount: 2`, `totalExternalLinks: 3`, `anyDiscordInternalLinkLeaked: false` |
| Live read-only smoke (omitted `from`, `maxScrolls: 1`) | Private `new Session()` on Helium port 9222 | Pass (redacted) | `rowCount: 30`, `uniqueIdCount: 30`, `scrolls: 1`, `hasFrom: false`, `allHaveNumericId: true`, `allHaveLinksArray: true`, `rowsWithLinksCount: 2`, `totalExternalLinks: 4`, `anyDiscordInternalLinkLeaked: false` |

## Runnable proof commands

```bash
node --test skills/cdp/learnings/discord-com/tools/discord-com.test.mjs
node skills/cdp/learnings/check-port.mjs discord-com
(cd skills/cdp/sdk && npm run check)
```

## Pre-fix negative control evidence

Before modifying `skills/cdp/learnings/discord-com/tools/discord-com.mjs`:

```text
PRE_FIX_PROBE {"hasSnowflakeInUrl":false,"actualNavUrl":"https://discord.com/channels/@me/1234567890","rowKeys":["time","author","text","images"],"rowHasId":false,"rowHasLinks":false,"usedScrollDown":false}
PRE_FIX_INVALID_FROM_THREW false
```

## Live smoke scope and privacy

- Connected through a private `new Session()` on Helium's `wsUrl` (port 9222), without touching any shared daemon session.
- Read-only (`listDms`, `readDm`); zero input events, zero sends, zero edits, and every background tab closed in `finally`.
- Redacted metrics only: `dmCount: 17`, `pickedKind: "dm"`, `sampleRowKeys: ["id","time","author","text","images","links"]`, `sampleRowTypes: {"id":"string","time":"string","author":"string","text":"string","images":"number","links":"array"}`. No usernames, channel IDs, message text, or URLs recorded.

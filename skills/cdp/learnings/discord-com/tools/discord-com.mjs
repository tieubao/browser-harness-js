// learnings/discord-com/tools/discord-com.mjs
// READ-ONLY reader for Han's own Discord web client (discord.com, already logged in): the DM
// list and one DM's history. DOM reading only. It never sends a message, never touches the
// user token, never clicks anything. Each call opens its own NEW background target and closes
// it afterwards. A navigation in a hidden tab can take ~15s to render, so every wait is a poll.
// See notes/overview.md. Page API port: learnings/PORTING.md.
export const _timing = { scale: 1 }; // tests shrink the waits
const wait = (ms) => new Promise((r) => setTimeout(r, ms * _timing.scale));

export const DISCORD_EPOCH_MS = 1420070400000n;
export const SCROLL_STEP_PX = 1200;

function parseDateToEpochMs(from) {
  if (from instanceof Date) {
    const ms = from.getTime();
    if (!Number.isFinite(ms)) throw new Error(`readDm: invalid "from" date: ${String(from)}`);
    return Math.trunc(ms);
  }
  if (typeof from === "number") {
    if (!Number.isFinite(from)) throw new Error(`readDm: invalid "from" date: ${String(from)}`);
    return Math.trunc(from);
  }
  if (typeof from !== "string") {
    throw new Error(`readDm: invalid "from" date: ${String(from)}`);
  }
  const trimmed = from.trim();
  if (!trimmed) throw new Error(`readDm: invalid "from" date: empty string`);

  if (/^-?\d+$/.test(trimmed)) {
    const num = Number(trimmed);
    if (!Number.isSafeInteger(num)) throw new Error(`readDm: invalid "from" date: ${trimmed}`);
    return num;
  }

  // Reject calendar rollovers like "2026-02-30" that Date.parse accepts silently.
  const isoDateMatch = trimmed.match(/^(\d{4})-(\d{2})-(\d{2})(?:$|[T\s])/);
  if (isoDateMatch) {
    const y = Number(isoDateMatch[1]);
    const m = Number(isoDateMatch[2]);
    const d = Number(isoDateMatch[3]);
    const check = new Date(Date.UTC(y, m - 1, d));
    if (check.getUTCFullYear() !== y || check.getUTCMonth() !== m - 1 || check.getUTCDate() !== d) {
      throw new Error(`readDm: invalid "from" date: ${trimmed}`);
    }
  }

  const ms = Date.parse(trimmed);
  if (!Number.isFinite(ms)) {
    throw new Error(`readDm: invalid "from" date: ${trimmed}`);
  }
  return Math.trunc(ms);
}

// Compute a 64-bit Discord snowflake from a Date, ISO date/timestamp string, or epoch ms.
// Uses BigInt so the left shift by 22 never overflows 32-bit JS bitwise math.
export function dateToSnowflake(from) {
  const epochMs = parseDateToEpochMs(from);
  const msBig = BigInt(epochMs);
  if (msBig < DISCORD_EPOCH_MS) {
    throw new Error(`readDm: "from" date (${String(from)}) is before Discord epoch (2015-01-01T00:00:00.000Z)`);
  }
  return ((msBig - DISCORD_EPOCH_MS) << 22n).toString();
}

export function extractMessageId(liId = "", contentId = "") {
  const rawLi = String(liId || "").trim();
  const fromLi = rawLi.match(/^chat-messages-(?:\d+-)?(\d+)$/);
  if (fromLi) return fromLi[1];
  const fromContent = String(contentId || "").trim().match(/^message-content-(\d+)$/);
  if (fromContent) return fromContent[1];
  if (/^\d+$/.test(rawLi)) return rawLi;
  return "";
}

// Keep external http(s) URLs only; drop relative links, non-http(s) schemes, and Discord
// channel/user links (including subdomains and discordapp.com). Deduplicated in encounter order.
export function filterExternalLinks(hrefs) {
  const out = [];
  const seen = new Set();
  for (const raw of hrefs || []) {
    if (typeof raw !== "string") continue;
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    if (!/^https?:\/\//i.test(trimmed)) continue;
    let parsed;
    try {
      parsed = new URL(trimmed);
    } catch {
      continue;
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") continue;
    const host = parsed.hostname.toLowerCase();
    const isDiscordHost =
      host === "discord.com" ||
      host === "discordapp.com" ||
      host.endsWith(".discord.com") ||
      host.endsWith(".discordapp.com");
    if (isDiscordHost && /^\/(?:channels|users)(?:\/|$)/i.test(parsed.pathname)) continue;
    const href = parsed.href;
    if (seen.has(href)) continue;
    seen.add(href);
    out.push(href);
  }
  return out;
}

export function createRowCollector() {
  return { byId: new Map(), rows: [], lastAuthor: "" };
}

// Merge one scraped DOM snapshot into the collector, deduplicating by message id and carrying
// the last non-empty author forward across continuation messages and virtualized scroll steps.
export function mergeMessageRows(collector, rawRows) {
  let last = collector.lastAuthor || "";
  let added = 0;
  for (const raw of rawRows || []) {
    const id = extractMessageId(raw.liId ?? raw.id, raw.contentId);
    const ownAuthor = String(raw.author || "").trim();
    if (ownAuthor) {
      last = ownAuthor;
    } else if (id && collector.byId.has(id) && collector.byId.get(id).author) {
      last = collector.byId.get(id).author;
    }
    const row = {
      id,
      time: String(raw.time || ""),
      author: last,
      text: String(raw.text || ""),
      images: Number(raw.images) || 0,
      links: filterExternalLinks(raw.hrefs ?? raw.links),
    };
    const key = id || `${row.time}\0${row.text}`;
    const existing = collector.byId.get(key);
    if (existing) {
      if (!existing.author && row.author) existing.author = row.author;
      for (const link of row.links) {
        if (!existing.links.includes(link)) existing.links.push(link);
      }
      continue;
    }
    collector.byId.set(key, row);
    collector.rows.push(row);
    added++;
  }
  collector.lastAuthor = last;
  return { added, rows: collector.rows };
}

export function parseMessageRows(rawRows) {
  return mergeMessageRows(createRowCollector(), rawRows).rows;
}

async function evaluate(page, expression) {
  const { result, exceptionDetails } = await page.cdp("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
  if (exceptionDetails) throw new Error(exceptionDetails.text || (exceptionDetails.exception || {}).description || "Runtime.evaluate failed");
  return result ? result.value : undefined;
}

// Poll an in-page expression until truthy; returns the last value (falsy on timeout).
async function until(page, expression, timeoutMs, stepMs = 500) {
  let value;
  for (let t = 0; t < timeoutMs; t += stepMs) {
    value = await evaluate(page, expression).catch(() => null);
    if (value) return value;
    await wait(stepMs);
  }
  return value;
}

async function openBackground(ctx, url) {
  const { targetId } = await ctx.session.Target.createTarget({ url: "about:blank", background: true });
  const page = await ctx.attachPage(targetId, { allowedOrigins: [new URL(url).origin] });
  await page.cdp("Page.enable");
  await page.cdp("Page.navigate", { url });
  return { targetId, page };
}

const closeTarget = (ctx, targetId) => ctx.session.Target.closeTarget({ targetId }).catch(() => {});

const DM_LINKS = `document.querySelectorAll('a[href*="/channels/@me/"]')`;
const MSG_COUNT = `document.querySelectorAll('li[id^=chat-messages-]').length`;

// "vincent (direct message), Do Not Disturb" -> {name:"vincent", kind:"dm"}
// "PAMsheep, Thinh (group message), 3 Members" -> {name:"PAMsheep, Thinh", kind:"group"}
const LIST_EXPR = `JSON.stringify((() => {
  const seen = new Set();
  const out = [];
  for (const a of ${DM_LINKS}) {
    const channelId = (a.getAttribute('href').match(/\\/channels\\/@me\\/(\\d+)/) || [])[1];
    if (!channelId || seen.has(channelId)) continue;
    const label = a.getAttribute('aria-label') || '';
    const m = label.match(/^(.*?)\\s*\\((direct|group) message\\)/);
    if (!m) continue;
    seen.add(channelId);
    out.push({ name: m[1], channelId, kind: m[2] === 'group' ? 'group' : 'dm' });
  }
  return out;
})())`;

// Read-only. Returns [{name, channelId, kind}] or {stop, ...}.
export async function listDms(ctx, _args) {
  const { targetId, page } = await openBackground(ctx, "https://discord.com/channels/@me");
  try {
    const ready = await until(page, `${DM_LINKS}.length > 0`, 40000);
    if (!ready) {
      const href = String(await evaluate(page, "location.href").catch(() => ""));
      return { stop: href.includes("/login") ? "not-signed-in" : "dm-list-not-rendered", targetId, href };
    }
    await wait(1000); // let the list settle so aria-labels are final
    return JSON.parse(String(await evaluate(page, LIST_EXPR)));
  } finally {
    closeTarget(ctx, targetId);
  }
}

const SCROLLER = `(document.querySelector('ol[data-list-id=chat-messages]') || {closest: () => null}).closest('[class*=scroller]')`;
const AT_START = `document.body.innerText.includes('beginning of your direct message history')`;

// Scrape raw message rows from the current DOM window; id parsing, author carry-forward,
// external link filtering, and cross-step deduplication happen in Node via mergeMessageRows.
const RAW_ROWS_EXPR = `JSON.stringify((() => {
  return [...document.querySelectorAll('li[id^=chat-messages-]')].map((li) => {
    const content = li.querySelector('[id^=message-content-]');
    return {
      liId: li.id || '',
      contentId: (content && content.id) || '',
      time: (li.querySelector('time[datetime]') || {getAttribute: () => ''}).getAttribute('datetime') || '',
      author: ((li.querySelector('[id^=message-username-]') || {}).innerText || '').trim(),
      text: (content && content.innerText) || '',
      images: li.querySelectorAll('img').length,
      hrefs: [...li.querySelectorAll('a[href]')].map((a) => (a.getAttribute && a.getAttribute('href')) || a.href || ''),
    };
  });
})())`;

const SCROLL_UP_EXPR = `(() => { const s = ${SCROLLER}; if (!s) return false; s.scrollTop = 0; return true; })()`;

const SCROLL_DOWN_EXPR = `JSON.stringify((() => {
  const s = ${SCROLLER};
  if (!s) return null;
  const before = s.scrollTop;
  s.scrollTop = before + ${SCROLL_STEP_PX};
  return { before, after: s.scrollTop, scrollHeight: s.scrollHeight, clientHeight: s.clientHeight };
})())`;

export const _testPageJs = { RAW_ROWS_EXPR, SCROLL_UP_EXPR, SCROLL_DOWN_EXPR };

// Read-only.
// Without `from`: opens /channels/@me/<channelId> at newest and scrolls up.
// With `from`: computes a BigInt Discord snowflake, opens /channels/@me/<channelId>/<snowflake>,
// and scrolls down in 1200px steps for `steps` iterations while deduplicating rows by id.
// Returns {channelId, [from, snowflake,] scrolls, reachedStart, rows:[{id, time, author, text, images, links}]} or {stop, ...}.
export async function readDm(ctx, { channelId, from, steps = 10, maxScrolls = 25 } = {}) {
  if (!channelId || !/^\d+$/.test(String(channelId))) throw new Error("readDm: channelId (digits) is required");
  const hasFrom = from !== undefined && from !== null;
  const snowflake = hasFrom ? dateToSnowflake(from) : null;
  if (hasFrom && (!Number.isInteger(steps) || steps < 0)) {
    throw new Error("readDm: steps must be a non-negative integer");
  }

  const url = hasFrom
    ? `https://discord.com/channels/@me/${channelId}/${snowflake}`
    : `https://discord.com/channels/@me/${channelId}`;
  const { targetId, page } = await openBackground(ctx, url);
  try {
    // A hidden-tab navigation took ~15s to render; a fixed 7s wait returned 0 rows.
    const rendered = await until(page, `${MSG_COUNT} > 0`, 60000);
    if (!rendered) {
      const href = String(await evaluate(page, "location.href").catch(() => ""));
      return { stop: href.includes("/login") ? "not-signed-in" : "messages-not-rendered", targetId, href };
    }

    if (hasFrom) {
      const collector = createRowCollector();
      const collect = async () => {
        const raw = JSON.parse(String(await evaluate(page, RAW_ROWS_EXPR)));
        return mergeMessageRows(collector, raw);
      };

      await collect();
      let scrolls = 0;
      for (let i = 0; i < steps; i++) {
        const scrolled = JSON.parse(String(await evaluate(page, SCROLL_DOWN_EXPR)));
        if (!scrolled) return { stop: "scroller-not-found", targetId };
        scrolls++;
        await wait(2000);
        const { added } = await collect();
        if (scrolled.after <= scrolled.before && added === 0) break;
      }

      const reachedStart = Boolean(await evaluate(page, AT_START));
      return {
        channelId: String(channelId),
        from: from instanceof Date ? from.toISOString() : String(from),
        snowflake,
        scrolls,
        reachedStart,
        rows: collector.rows,
      };
    }

    let count = Number(await evaluate(page, MSG_COUNT));
    let scrolls = 0;
    let reachedStart = Boolean(await evaluate(page, AT_START));
    while (!reachedStart && scrolls < maxScrolls) {
      const scrolled = await evaluate(page, SCROLL_UP_EXPR);
      if (!scrolled) return { stop: "scroller-not-found", targetId };
      scrolls++;
      await wait(2500);
      reachedStart = Boolean(await evaluate(page, AT_START));
      const next = Number(await evaluate(page, MSG_COUNT));
      if (next <= count) break; // not growing; a hidden tab may refuse to load older history, see notes
      count = next;
    }

    const rawRows = JSON.parse(String(await evaluate(page, RAW_ROWS_EXPR)));
    const rows = parseMessageRows(rawRows);
    return { channelId: String(channelId), scrolls, reachedStart, rows };
  } finally {
    closeTarget(ctx, targetId);
  }
}

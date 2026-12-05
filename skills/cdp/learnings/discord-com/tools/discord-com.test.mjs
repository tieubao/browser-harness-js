// Offline tests for discord-com readDm (BigInt snowflake, link filter, row merge,
// scroll-down from date, scroll-up backwards compatibility, and synthetic DOM expressions).
import { test } from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import {
  DISCORD_EPOCH_MS,
  SCROLL_STEP_PX,
  _testPageJs,
  _timing,
  createRowCollector,
  dateToSnowflake,
  extractMessageId,
  filterExternalLinks,
  mergeMessageRows,
  parseMessageRows,
  readDm,
} from "./discord-com.mjs";

_timing.scale = 0.001;

function fakeCtx(answer) {
  const log = [];
  const target = (name) => async (params) => {
    log.push([`Target.${name}`, params]);
    return { targetId: "T1" };
  };
  return {
    log,
    session: {
      Target: {
        createTarget: target("createTarget"),
        closeTarget: target("closeTarget"),
      },
    },
    attachPage: async (targetId, opts) => {
      log.push(["attachPage", { targetId, opts }]);
      return {
        cdp: async (method, params) => {
          log.push([method, params]);
          if (method === "Runtime.evaluate") {
            return { result: { value: answer(params.expression) } };
          }
          return {};
        },
      };
    },
  };
}

test("dateToSnowflake computes exact 64-bit BigInt snowflakes for dates, ISO timestamps, and epoch ms", () => {
  // 2026-02-10T00:00:00.000Z -> epochMs 1770681600000 -> (350611200000n << 22n) = 1470569958604800000
  const expected = ((BigInt(Date.UTC(2026, 1, 10)) - DISCORD_EPOCH_MS) << 22n).toString();
  assert.equal(expected, "1470569958604800000");
  assert.equal(dateToSnowflake("2026-02-10"), "1470569958604800000");
  assert.equal(dateToSnowflake("2026-02-10T00:00:00.000Z"), "1470569958604800000");
  assert.equal(dateToSnowflake(new Date("2026-02-10T00:00:00Z")), "1470569958604800000");
  assert.equal(dateToSnowflake(1770681600000), "1470569958604800000");
  assert.equal(dateToSnowflake("1770681600000"), "1470569958604800000");
  // Guard against 32-bit JS bitwise shift overflow.
  assert.notEqual(dateToSnowflake("2026-02-10"), String((1770681600000 - 1420070400000) << 22));

  // Timezone offset matches equivalent UTC timestamp.
  const utcSnowflake = dateToSnowflake("2026-02-10T12:30:00Z");
  const tzSnowflake = dateToSnowflake("2026-02-10T19:30:00+07:00");
  assert.equal(utcSnowflake, tzSnowflake);
  assert.equal(utcSnowflake, "1470758702284800000");

  // Exact Discord epoch boundary is valid and yields "0".
  assert.equal(dateToSnowflake("2015-01-01T00:00:00.000Z"), "0");
});

test("dateToSnowflake fails closed on invalid, rollover, and pre-epoch inputs", () => {
  for (const bad of [
    "",
    "   ",
    "not-a-date",
    "2026-02-30",
    "2026-13-01",
    NaN,
    Infinity,
    -Infinity,
    null,
    undefined,
    {},
    new Date("invalid"),
  ]) {
    assert.throws(() => dateToSnowflake(bad), /invalid "from" date/i);
  }

  for (const preEpoch of [
    "2014-12-31",
    "2014-12-31T23:59:59.999Z",
    1420070399999,
    "1420070399999",
    1770681600, // seconds instead of milliseconds
    0,
  ]) {
    assert.throws(() => dateToSnowflake(preEpoch), /before Discord epoch/i);
  }
});

test("filterExternalLinks retains external http(s) URLs, strips Discord channel/user and non-http links, and deduplicates", () => {
  const input = [
    "https://example.com/docs/spec?v=1",
    "http://status.example.org/health",
    "https://discord.com/channels/@me/123456/789012",
    "https://discord.com/channels/111/222",
    "https://discord.com/users/999888777",
    "https://ptb.discord.com/channels/@me/123/456",
    "https://canary.discord.com/users/123",
    "https://discordapp.com/channels/111/222",
    "/channels/@me/123456/789012",
    "/users/999888777",
    "#message-anchor",
    "javascript:void(0)",
    "mailto:person@example.com",
    "data:text/plain;base64,aGk=",
    "https://cdn.discordapp.com/attachments/1/2/report.pdf",
    "https://example.com/docs/spec?v=1",
    "https://EXAMPLE.COM/docs/spec?v=1",
    "not a url",
    "",
    null,
  ];

  assert.deepEqual(filterExternalLinks(input), [
    "https://example.com/docs/spec?v=1",
    "http://status.example.org/health",
    "https://cdn.discordapp.com/attachments/1/2/report.pdf",
  ]);
});

test("extractMessageId and mergeMessageRows deduplicate by id and carry author across batches", () => {
  assert.equal(extractMessageId("chat-messages-111-1470569951395840001"), "1470569951395840001");
  assert.equal(extractMessageId("chat-messages-1470569951395840002"), "1470569951395840002");
  assert.equal(extractMessageId("chat-messages-other", "message-content-1470569951395840003"), "1470569951395840003");
  assert.equal(extractMessageId("unrelated"), "");

  const collector = createRowCollector();
  const batch1 = mergeMessageRows(collector, [
    {
      liId: "chat-messages-555-1001",
      time: "2026-02-10T01:00:00Z",
      author: "alice",
      text: "first",
      images: 0,
      hrefs: ["/channels/@me/555/1001", "https://example.com/a"],
    },
    {
      liId: "chat-messages-555-1002",
      time: "2026-02-10T01:01:00Z",
      author: "",
      text: "continuation",
      images: 1,
      hrefs: [],
    },
  ]);
  assert.equal(batch1.added, 2);

  // Batch 2 simulates virtualization: 1001 unmounted, 1002 overlaps with blank author, 1003 continues alice.
  const batch2 = mergeMessageRows(collector, [
    {
      liId: "chat-messages-555-1002",
      time: "2026-02-10T01:01:00Z",
      author: "",
      text: "continuation",
      images: 1,
      hrefs: ["https://example.com/lazy-embed"],
    },
    {
      liId: "chat-messages-555-1003",
      time: "2026-02-10T01:02:00Z",
      author: "",
      text: "still alice",
      images: 0,
      hrefs: ["https://discord.com/users/42", "https://example.com/b", "https://example.com/b"],
    },
    {
      liId: "chat-messages-555-1004",
      time: "2026-02-10T01:05:00Z",
      author: "bob",
      text: "reply",
      images: 0,
      hrefs: [],
    },
  ]);
  assert.equal(batch2.added, 2);
  assert.deepEqual(collector.rows, [
    {
      id: "1001",
      time: "2026-02-10T01:00:00Z",
      author: "alice",
      text: "first",
      images: 0,
      links: ["https://example.com/a"],
    },
    {
      id: "1002",
      time: "2026-02-10T01:01:00Z",
      author: "alice",
      text: "continuation",
      images: 1,
      links: ["https://example.com/lazy-embed"],
    },
    {
      id: "1003",
      time: "2026-02-10T01:02:00Z",
      author: "alice",
      text: "still alice",
      images: 0,
      links: ["https://example.com/b"],
    },
    {
      id: "1004",
      time: "2026-02-10T01:05:00Z",
      author: "bob",
      text: "reply",
      images: 0,
      links: [],
    },
  ]);
});

test("readDm with `from` opens snowflake URL, scrolls down in 1200px steps, deduplicates by id, and stays read-only", async () => {
  const scrollPositions = [];
  let scrollTop = 0;
  let batchIdx = 0;
  const batches = [
    [
      {
        liId: "chat-messages-999-2001",
        time: "2026-02-10T00:10:00Z",
        author: "alice",
        text: "start doc https://example.com/1",
        images: 0,
        hrefs: ["/channels/@me/999/2001", "https://example.com/1"],
      },
      {
        liId: "chat-messages-999-2002",
        time: "2026-02-10T00:12:00Z",
        author: "",
        text: "follow-up",
        images: 0,
        hrefs: ["https://discord.com/users/111"],
      },
    ],
    [
      {
        liId: "chat-messages-999-2002",
        time: "2026-02-10T00:12:00Z",
        author: "",
        text: "follow-up",
        images: 0,
        hrefs: ["https://discord.com/users/111"],
      },
      {
        liId: "chat-messages-999-2003",
        time: "2026-02-10T00:20:00Z",
        author: "bob",
        text: "see links",
        images: 1,
        hrefs: ["https://example.com/2", "https://example.com/2", "https://discord.com/channels/1/2"],
      },
    ],
    [
      {
        liId: "chat-messages-999-2003",
        time: "2026-02-10T00:20:00Z",
        author: "bob",
        text: "see links",
        images: 1,
        hrefs: ["https://example.com/2"],
      },
      {
        liId: "chat-messages-999-2004",
        time: "2026-02-10T00:30:00Z",
        author: "",
        text: "step 2 msg",
        images: 0,
        hrefs: ["mailto:skip@example.com", "https://example.com/3"],
      },
    ],
    [
      {
        liId: "chat-messages-999-2005",
        time: "2026-02-10T00:40:00Z",
        author: "alice",
        text: "step 3 msg",
        images: 0,
        hrefs: ["javascript:void(0)", "https://example.com/4"],
      },
    ],
  ];

  const ctx = fakeCtx((expr) => {
    if (expr === _testPageJs.RAW_ROWS_EXPR) {
      const current = batches[Math.min(batchIdx, batches.length - 1)];
      return JSON.stringify(current);
    }
    if (expr === _testPageJs.SCROLL_DOWN_EXPR) {
      const before = scrollTop;
      scrollTop += SCROLL_STEP_PX;
      scrollPositions.push({ before, after: scrollTop });
      batchIdx++;
      return JSON.stringify({ before, after: scrollTop, scrollHeight: 10000, clientHeight: 800 });
    }
    if (expr.includes("beginning of your direct message history")) return false;
    if (expr.includes("chat-messages-")) return 2;
    throw new Error(`unexpected expression: ${expr}`);
  });

  const out = await readDm(ctx, { channelId: "999", from: "2026-02-10", steps: 3 });

  const nav = ctx.log.find(([m]) => m === "Page.navigate");
  assert.equal(nav[1].url, "https://discord.com/channels/@me/999/1470569958604800000");

  assert.deepEqual(scrollPositions, [
    { before: 0, after: 1200 },
    { before: 1200, after: 2400 },
    { before: 2400, after: 3600 },
  ]);
  assert.equal(out.channelId, "999");
  assert.equal(out.from, "2026-02-10");
  assert.equal(out.snowflake, "1470569958604800000");
  assert.equal(out.scrolls, 3);
  assert.equal(out.reachedStart, false);
  assert.deepEqual(out.rows, [
    {
      id: "2001",
      time: "2026-02-10T00:10:00Z",
      author: "alice",
      text: "start doc https://example.com/1",
      images: 0,
      links: ["https://example.com/1"],
    },
    {
      id: "2002",
      time: "2026-02-10T00:12:00Z",
      author: "alice",
      text: "follow-up",
      images: 0,
      links: [],
    },
    {
      id: "2003",
      time: "2026-02-10T00:20:00Z",
      author: "bob",
      text: "see links",
      images: 1,
      links: ["https://example.com/2"],
    },
    {
      id: "2004",
      time: "2026-02-10T00:30:00Z",
      author: "bob",
      text: "step 2 msg",
      images: 0,
      links: ["https://example.com/3"],
    },
    {
      id: "2005",
      time: "2026-02-10T00:40:00Z",
      author: "alice",
      text: "step 3 msg",
      images: 0,
      links: ["https://example.com/4"],
    },
  ]);

  // Tab closed in finally, never scrolled up, never dispatched input events.
  assert.equal(ctx.log.at(-1)[0], "Target.closeTarget");
  assert.ok(!ctx.log.some(([m]) => m.startsWith("Input.")));
  assert.ok(!ctx.log.some(([m, p]) => m === "Runtime.evaluate" && p.expression === _testPageJs.SCROLL_UP_EXPR));
});

test("readDm without `from` preserves existing URL and scroll-up behavior (regression control)", async () => {
  let scrollUps = 0;
  const counts = [2, 4, 4];
  let countReads = 0;

  const ctx = fakeCtx((expr) => {
    if (expr === _testPageJs.RAW_ROWS_EXPR) {
      return JSON.stringify([
        {
          liId: "chat-messages-888-3001",
          time: "2026-02-01T10:00:00Z",
          author: "alice",
          text: "older msg",
          images: 0,
          hrefs: ["https://example.com/old", "/channels/@me/888/3001"],
        },
        {
          liId: "chat-messages-888-3002",
          time: "2026-02-01T10:05:00Z",
          author: "",
          text: "newer msg",
          images: 2,
          hrefs: [],
        },
      ]);
    }
    if (expr === _testPageJs.SCROLL_UP_EXPR) {
      scrollUps++;
      return true;
    }
    if (expr === _testPageJs.SCROLL_DOWN_EXPR) {
      throw new Error("scroll-down must not run when `from` is omitted");
    }
    if (expr.includes("beginning of your direct message history")) return false;
    if (expr.includes("chat-messages-")) {
      if (expr.includes("> 0")) return true;
      return counts[Math.min(countReads++, counts.length - 1)];
    }
    throw new Error(`unexpected expression: ${expr}`);
  });

  const out = await readDm(ctx, { channelId: "888", maxScrolls: 5 });

  const nav = ctx.log.find(([m]) => m === "Page.navigate");
  assert.equal(nav[1].url, "https://discord.com/channels/@me/888");
  assert.equal(scrollUps, 2);
  assert.deepEqual(Object.keys(out), ["channelId", "scrolls", "reachedStart", "rows"]);
  assert.equal(out.channelId, "888");
  assert.equal(out.scrolls, 2);
  assert.equal(out.reachedStart, false);
  assert.deepEqual(out.rows, [
    {
      id: "3001",
      time: "2026-02-01T10:00:00Z",
      author: "alice",
      text: "older msg",
      images: 0,
      links: ["https://example.com/old"],
    },
    {
      id: "3002",
      time: "2026-02-01T10:05:00Z",
      author: "alice",
      text: "newer msg",
      images: 2,
      links: [],
    },
  ]);
  assert.equal(ctx.log.at(-1)[0], "Target.closeTarget");
});

test("readDm rejects bad arguments before opening any tab", async () => {
  const ctx = fakeCtx(() => true);
  await assert.rejects(readDm(ctx, {}), /channelId/);
  await assert.rejects(readDm(ctx, { channelId: "abc" }), /channelId/);
  await assert.rejects(readDm(ctx, { channelId: "999", from: "not-a-date" }), /invalid "from" date/i);
  await assert.rejects(readDm(ctx, { channelId: "999", from: "2014-01-01" }), /before Discord epoch/i);
  await assert.rejects(readDm(ctx, { channelId: "999", from: "2026-02-10", steps: -1 }), /steps/i);
  await assert.rejects(readDm(ctx, { channelId: "999", from: "2026-02-10", steps: 1.5 }), /steps/i);
  assert.equal(ctx.log.length, 0);
});

test("readDm with `from` stops cleanly on missing scroller or bottom-of-channel stall and closes its tab", async () => {
  const missingScroller = fakeCtx((expr) => {
    if (expr === _testPageJs.RAW_ROWS_EXPR) return JSON.stringify([]);
    if (expr === _testPageJs.SCROLL_DOWN_EXPR) return JSON.stringify(null);
    if (expr.includes("chat-messages-")) return true;
    return false;
  });
  const stopped = await readDm(missingScroller, { channelId: "999", from: "2026-02-10", steps: 3 });
  assert.deepEqual(stopped, { stop: "scroller-not-found", targetId: "T1" });
  assert.equal(missingScroller.log.at(-1)[0], "Target.closeTarget");

  let scrollCalls = 0;
  const atBottom = fakeCtx((expr) => {
    if (expr === _testPageJs.RAW_ROWS_EXPR) {
      return JSON.stringify([
        { liId: "chat-messages-999-4001", time: "2026-02-10T01:00:00Z", author: "alice", text: "only msg", images: 0, hrefs: [] },
      ]);
    }
    if (expr === _testPageJs.SCROLL_DOWN_EXPR) {
      scrollCalls++;
      return JSON.stringify({ before: 500, after: 500, scrollHeight: 1300, clientHeight: 800 });
    }
    if (expr.includes("beginning of your direct message history")) return false;
    if (expr.includes("chat-messages-")) return true;
    return false;
  });
  const bottomOut = await readDm(atBottom, { channelId: "999", from: "2026-02-10", steps: 5 });
  assert.equal(scrollCalls, 1);
  assert.equal(bottomOut.scrolls, 1);
  assert.equal(bottomOut.rows.length, 1);
  assert.equal(atBottom.log.at(-1)[0], "Target.closeTarget");
});

test("in-page RAW_ROWS_EXPR and SCROLL_DOWN_EXPR run cleanly on a synthetic Discord DOM", () => {
  const scroller = { scrollTop: 100, scrollHeight: 5000, clientHeight: 900 };
  const mkLi = ({ id, time, author, contentId, text, imgs, hrefs }) => ({
    id,
    querySelector: (sel) => {
      if (sel === "[id^=message-content-]") return { id: contentId, innerText: text };
      if (sel === "[id^=message-username-]") return author ? { innerText: author } : null;
      if (sel === "time[datetime]") return { getAttribute: (a) => (a === "datetime" ? time : "") };
      return null;
    },
    querySelectorAll: (sel) => {
      if (sel === "img") return Array.from({ length: imgs }, () => ({}));
      if (sel === "a[href]") return hrefs.map((h) => ({ getAttribute: () => h, href: h }));
      return [];
    },
  });

  const lis = [
    mkLi({
      id: "chat-messages-777-5001",
      time: "2026-02-10T02:00:00.000Z",
      author: "alice",
      contentId: "message-content-5001",
      text: "check this out",
      imgs: 1,
      hrefs: ["/channels/@me/777/5001", "https://github.com/tieubao/browser-harness-js", "https://discord.com/users/1"],
    }),
    mkLi({
      id: "chat-messages-777-5002",
      time: "2026-02-10T02:01:00.000Z",
      author: "",
      contentId: "message-content-5002",
      text: "more details",
      imgs: 0,
      hrefs: ["https://example.com/a", "https://example.com/a"],
    }),
  ];

  const document = {
    querySelector: (sel) => {
      if (sel === "ol[data-list-id=chat-messages]") {
        return { closest: (c) => (c === "[class*=scroller]" ? scroller : null) };
      }
      return null;
    },
    querySelectorAll: (sel) => (sel === "li[id^=chat-messages-]" ? lis : []),
  };

  const rawRows = JSON.parse(vm.runInNewContext(_testPageJs.RAW_ROWS_EXPR, { document }));
  const parsed = parseMessageRows(rawRows);
  assert.deepEqual(parsed, [
    {
      id: "5001",
      time: "2026-02-10T02:00:00.000Z",
      author: "alice",
      text: "check this out",
      images: 1,
      links: ["https://github.com/tieubao/browser-harness-js"],
    },
    {
      id: "5002",
      time: "2026-02-10T02:01:00.000Z",
      author: "alice",
      text: "more details",
      images: 0,
      links: ["https://example.com/a"],
    },
  ]);

  const scrolled = JSON.parse(vm.runInNewContext(_testPageJs.SCROLL_DOWN_EXPR, { document }));
  assert.deepEqual(scrolled, { before: 100, after: 1300, scrollHeight: 5000, clientHeight: 900 });
  assert.equal(scroller.scrollTop, 1300);
});

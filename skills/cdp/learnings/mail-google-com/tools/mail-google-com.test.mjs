// Offline check of exportThread and openDraft against a fake ctx that answers the in-page snippets
// by their text. No browser; the DOM selectors themselves are only proven live.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import {
  _testPageJs,
  _timing,
  accountEmail,
  escapeHtml,
  exportThread,
  exportThreadHtml,
  listInbox,
  openDraft,
  stripTrackingPixelsHtml,
  wrapThreadHtml,
} from "./mail-google-com.mjs";

_timing.scale = 0.001;

function fakeCtx(answer) {
  const log = [];
  const target = (name) => async (params) => { log.push([`Target.${name}`, params]); return { targetId: "T1" }; };
  return {
    log,
    session: { Target: { createTarget: target("createTarget"), closeTarget: target("closeTarget"), activateTarget: target("activateTarget") } },
    attachPage: async () => ({
      cdp: async (method, params) => {
        log.push([method, params]);
        if (method === "Runtime.evaluate") return { result: { value: answer(params.expression) } };
        if (method === "Page.printToPDF") return { data: Buffer.from("%PDF-fake").toString("base64") };
        return {};
      },
    }),
  };
}

const methods = (ctx) => ctx.log.map(([m]) => m);
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "mail-export-"));
const TEXT = "line one\n".repeat(500);

const printAnswers = ({ row = "abc123", ik = "k1" } = {}) => (expr) => {
  if (expr.includes("data-legacy-thread-id")) return row;
  if (expr.includes("GM_ID_KEY")) return expr.startsWith("!!") ? Boolean(ik) : ik;
  if (expr.includes("document.title")) return JSON.stringify({ title: "Gmail - Bản tin Đà Nẵng #4", text: TEXT, messages: 2 });
  return true;
};

test("exportThread stubs print before navigating, writes full text and PDF, closes its tab", async () => {
  const ctx = fakeCtx(printAnswers());
  const outDir = tmp();
  const out = await exportThread(ctx, { query: "subject:news", outDir });
  assert.deepEqual(out, {
    threadId: "abc123",
    title: "Bản tin Đà Nẵng #4",
    textPath: path.join(outDir, "ban-tin-da-nang-4.txt"),
    pdfPath: path.join(outDir, "ban-tin-da-nang-4.pdf"),
    messages: 2,
    chars: TEXT.length,
  });
  assert.equal(fs.readFileSync(out.textPath, "utf8"), TEXT);
  assert.equal(fs.readFileSync(out.pdfPath, "utf8"), "%PDF-fake");
  const m = methods(ctx);
  assert.ok(m.indexOf("Page.addScriptToEvaluateOnNewDocument") < m.indexOf("Page.navigate"));
  const urls = ctx.log.filter(([x]) => x === "Page.navigate").map(([, p]) => p.url);
  assert.equal(urls.at(-1), "https://mail.google.com/mail/u/0/?ik=k1&view=pt&search=all&th=abc123");
  assert.equal(m.at(-1), "Target.closeTarget");
  assert.ok(!m.includes("Target.activateTarget"));
});

test("exportThread: pdf:false, ui=2 without ik, and a taken name gets the thread id", async () => {
  const outDir = tmp();
  fs.writeFileSync(path.join(outDir, "ban-tin-da-nang-4.txt"), "older export");
  const ctx = fakeCtx(printAnswers({ ik: "" }));
  const out = await exportThread(ctx, { authuser: 1, threadId: "ff00", outDir, pdf: false });
  assert.equal(out.textPath, path.join(outDir, "ban-tin-da-nang-4-ff00.txt"));
  assert.equal(out.pdfPath, null);
  assert.ok(!methods(ctx).includes("Page.printToPDF"));
  assert.equal(ctx.log.filter(([x]) => x === "Page.navigate").at(-1)[1].url, "https://mail.google.com/mail/u/1/?ui=2&view=pt&search=all&th=ff00");
  assert.equal(fs.readFileSync(path.join(outDir, "ban-tin-da-nang-4.txt"), "utf8"), "older export");
});

test("exportThread stops on an empty search and rejects bad arguments", async () => {
  const ctx = fakeCtx(printAnswers({ row: null }));
  assert.equal((await exportThread(ctx, { query: "nothing", outDir: tmp() })).stop, "no-results");
  assert.equal(methods(ctx).at(-1), "Target.closeTarget");
  await assert.rejects(exportThread(ctx, { outDir: "/abs" }), /threadId or query/);
  await assert.rejects(exportThread(ctx, { query: "q", outDir: "rel" }), /absolute/);
  await assert.rejects(exportThread(ctx, { threadId: "x&y", outDir: "/abs" }), /hex/);
});

const RECT = { x: 10, y: 20, width: 100, height: 10, matches: 1 };
const draftAnswers = ({ row = RECT, opens = true } = {}) => (expr) => {
  if (expr.startsWith("JSON.stringify")) return JSON.stringify({ from: "", recipients: ["a@example.com"], subject: "Plan", attachments: ["x.pdf"] });
  if (expr.includes("tr.zA")) return expr.startsWith("!!") ? Boolean(row) : row;
  return opens;
};

test("openDraft activates the tab, real-clicks the row and leaves the draft open", async () => {
  const ctx = fakeCtx(draftAnswers());
  const out = await openDraft(ctx, { subject: "Plan" });
  assert.deepEqual(out, { targetId: "T1", subject: "Plan", recipients: ["a@example.com"], attachments: ["x.pdf"], from: "" });
  const m = methods(ctx);
  assert.ok(m.indexOf("Target.activateTarget") < m.indexOf("Input.dispatchMouseEvent"));
  const press = ctx.log.find(([x, p]) => x === "Input.dispatchMouseEvent" && p.type === "mousePressed")[1];
  assert.deepEqual([press.x, press.y], [60, 25]);
  assert.ok(!m.includes("Target.closeTarget"));
  assert.ok(!m.includes("Input.insertText") && !m.includes("Input.dispatchKeyEvent"));
});

test("openDraft stops on a missing row or a compose that never appears, closing only its own tab", async () => {
  const none = fakeCtx(draftAnswers({ row: null }));
  assert.deepEqual(await openDraft(none, { subject: "Plan" }), { stop: "no-draft-row" });
  assert.ok(methods(none).includes("Target.closeTarget"));
  assert.ok(!methods(none).includes("Input.dispatchMouseEvent"));
  assert.ok(!methods(none).includes("Target.activateTarget"), "a miss must not take the foreground");
  const rowExpr = none.log.find(([x, p]) => x === "Runtime.evaluate" && p.expression.includes("tr.zA"))[1].expression;
  assert.ok(rowExpr.includes("[data-standalone-draft-id],[data-legacy-standalone-draft-id]"), "rows are matched by draft id attribute");
  assert.ok(!rowExpr.includes("Draft("), "not by the visible Draft word");

  const stuck = fakeCtx(draftAnswers({ opens: false }));
  assert.deepEqual(await openDraft(stuck, { subject: "Plan", targetId: "CALLER" }), { stop: "not-opened" });
  assert.ok(!methods(stuck).includes("Target.closeTarget"));
  assert.ok(!methods(stuck).includes("Target.createTarget"));
  await assert.rejects(openDraft(stuck, {}), /subject is required/);
});


function matchesSimple(el, selector) {
  if (!el || !selector) return false;
  if (selector.startsWith("[") && selector.endsWith("]")) {
    const name = selector.slice(1, -1).split("=")[0].replace(/['"]/g, "");
    return el.getAttribute(name) !== null && el.getAttribute(name) !== undefined;
  }
  const m = selector.match(/^([a-zA-Z][a-zA-Z0-9]*)?(?:\.([a-zA-Z0-9_-]+))?(?:\[([a-zA-Z0-9_-]+)\])?$/);
  if (!m) return false;
  const [, tag, cls, attr] = m;
  if (tag && el.tagName !== tag.toUpperCase()) return false;
  if (cls && !el.classList.contains(cls)) return false;
  if (attr && (el.getAttribute(attr) === null || el.getAttribute(attr) === undefined)) return false;
  return Boolean(tag || cls || attr);
}

function matchesSelector(el, selector) {
  return selector.split(",").some((group) => {
    const parts = group.trim().split(/\s+/).filter(Boolean);
    if (!matchesSimple(el, parts.at(-1))) return false;
    let anc = el.parentElement;
    for (let i = parts.length - 2; i >= 0; i--) {
      while (anc && !matchesSimple(anc, parts[i])) anc = anc.parentElement;
      if (!anc) return false;
      anc = anc.parentElement;
    }
    return true;
  });
}

function domEl({ tag = "div", text = "", attrs = {}, classes = [], children = [], style = {}, hidden = false, id = "" } = {}) {
  const el = {
    tagName: tag.toUpperCase(),
    textContent: text,
    style,
    hidden,
    id,
    className: classes.join(" "),
    parentElement: null,
    children: [],
    classList: { contains: (name) => classes.includes(name) },
    getAttribute(name) {
      if (name === "id") return id || null;
      if (name === "class") return classes.join(" ");
      return Object.prototype.hasOwnProperty.call(attrs, name) ? attrs[name] : null;
    },
  };
  el.children = children.map((child) => { child.parentElement = el; return child; });
  const descendants = (root) => root.children.flatMap((child) => [child, ...descendants(child)]);
  el.querySelectorAll = (selector) => descendants(el).filter((node) => matchesSelector(node, selector));
  el.querySelector = (selector) => el.querySelectorAll(selector)[0] || null;
  el.matches = (selector) => matchesSelector(el, selector);
  return el;
}

function inboxFixture() {
  const sender = (email, name) => domEl({ tag: "span", text: name, attrs: { email, name } });
  const subject = (value) => domEl({ tag: "span", text: value, classes: ["bog"] });
  const snippet = (value) => domEl({ tag: "span", text: value, classes: ["y2"] });
  const date = (title, text) => domEl({ tag: "td", classes: ["xW"], children: [domEl({ tag: "span", text, attrs: { title } })] });
  const first = domEl({
    tag: "tr",
    classes: ["zA"],
    attrs: { "data-legacy-thread-id": "legacy123", "data-labels": "Accounting,Hiring" },
    children: [sender("alice@example.com", "Alice Example"), subject("Quarterly invoice"), snippet(" - invoice attached"), date("2026-11-20T10:00:00Z", "Nov 20")],
  });
  const second = domEl({
    tag: "tr",
    classes: ["zA", "zE"],
    children: [
      domEl({ tag: "span", id: "thread-f:def456" }),
      sender("bob@example.com", "Bob Example"),
      subject("Please review"),
      snippet(" - when you have a moment"),
      date("2026-11-21T11:00:00Z", "Nov 21"),
    ],
  });
  const hiddenRow = domEl({
    tag: "tr",
    classes: ["zA"],
    attrs: { "data-legacy-thread-id": "hidden999" },
    children: [subject("hidden")],
  });
  const hiddenWrap = domEl({ style: { display: "none" }, children: [hiddenRow] });
  return domEl({ tag: "body", children: [first, second, hiddenWrap] });
}

test("listInbox row extraction uses a synthetic DOM, skips hidden rows and parses fields", () => {
  const document = inboxFixture();
  const rows = JSON.parse(JSON.stringify(vm.runInNewContext(_testPageJs.LIST_ROWS_JS, { document })));
  assert.equal(rows.length, 2);
  assert.deepEqual(rows.map((row) => row.id), ["legacy123", "def456"]);
  assert.equal(rows[0].from, "alice@example.com");
  assert.equal(rows[0].fromName, "Alice Example");
  assert.equal(rows[0].subject, "Quarterly invoice");
  assert.equal(rows[0].snippet, "invoice attached");
  assert.deepEqual(rows[0].labels, ["Accounting", "Hiring"]);
  assert.equal(rows[0].date, "2026-11-20T10:00:00Z");
  assert.equal(rows[0].unread, false);
  assert.equal(rows[1].unread, true);
  assert.deepEqual(rows[1].labels, ["UNREAD"]);
});

test("accountEmail extraction reads the account aria-label, with GLOBALS as fallback", () => {
  const byLabel = domEl({ children: [domEl({ tag: "a", attrs: { "aria-label": "Google Account: Han Example han@example.com" } })] });
  assert.equal(vm.runInNewContext(_testPageJs.ACCOUNT_EMAIL_JS, { document: byLabel, window: {} }), "han@example.com");
  const bare = domEl({ children: [] });
  assert.equal(vm.runInNewContext(_testPageJs.ACCOUNT_EMAIL_JS, { document: bare, window: { GLOBALS: ["x", "backup@example.com"] } }), "backup@example.com");
});

const listAnswers = (expr) => {
  if (expr.startsWith("JSON.stringify")) return JSON.stringify([{ id: "t1", from: "a@example.com", fromName: "A", subject: "s", snippet: "n", labels: [], date: "2026-11-20T10:00:00Z", unread: false }]);
  if (expr.includes("GLOBAL") || expr.includes("aria-label")) return "han@example.com";
  if (expr.includes("older")) return false;
  if (expr.includes("querySelector('tr.zA')")) return true; // list ready
  return undefined;
};

test("listInbox returns account and rows from one background tab and closes it without reload", async () => {
  const ctx = fakeCtx(listAnswers);
  const out = await listInbox(ctx, { authuser: 2, query: "in:inbox", limit: 10 });
  assert.equal(out.account, "han@example.com");
  assert.equal(out.threads.length, 1);
  assert.equal(out.threads[0].id, "t1");
  const created = ctx.log.find(([m]) => m === "Target.createTarget")[1];
  assert.equal(created.background, true);
  assert.match(created.url, /mail\/u\/2\/#inbox$/);
  assert.equal(methods(ctx).at(-1), "Target.closeTarget");
  assert.ok(!methods(ctx).includes("Page.reload"));
});

test("listInbox refuses a search query when results never render, and still closes the tab", async () => {
  const ctx = fakeCtx((expr) => (expr.includes("querySelector('tr.zA')") ? false : listAnswers(expr)));
  await assert.rejects(listInbox(ctx, { query: "from:a@example.com", limit: 5 }), /do not render/);
  const created = ctx.log.find(([m]) => m === "Target.createTarget")[1];
  assert.match(created.url, /#search\/from%3Aa%40example\.com$/);
  assert.equal(methods(ctx).at(-1), "Target.closeTarget");
});

test("accountEmail runs in a background tab and closes it", async () => {
  const ctx = fakeCtx(listAnswers);
  assert.deepEqual(await accountEmail(ctx, { authuser: 1 }), { email: "han@example.com" });
  assert.equal(ctx.log.find(([m]) => m === "Target.createTarget")[1].background, true);
  assert.equal(methods(ctx).at(-1), "Target.closeTarget");
});

test("escapeHtml and wrapThreadHtml escape metadata, include print styles, and separate messages", () => {
  assert.equal(escapeHtml(`<a href="x">&'test'</a>`), "&lt;a href=&quot;x&quot;&gt;&amp;&#39;test&#39;&lt;/a&gt;");
  const html = wrapThreadHtml({
    subject: `[Auto-Acknowledgement] SGAC <script>alert("x")</script> & 'ok'`,
    from: `ICA Singapore <ica_sgac@ica.gov.sg>`,
    date: `Dec 1, 2026 <14:00>`,
    bodies: ["<table><tr><td>Card #1</td></tr></table>", "<p>Follow-up update</p>"],
  });
  assert.ok(html.includes("@page { size: A4; margin: 14mm; }"));
  assert.ok(html.includes("table { border-collapse: collapse; }"));
  assert.ok(html.includes("td { padding: 6px 10px; vertical-align: top; }"));
  assert.ok(html.includes("img { max-width: 100%; height: auto; }"));
  assert.ok(!html.includes("<script>alert"));
  assert.ok(html.includes("&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt; &amp; &#39;ok&#39;"));
  assert.ok(html.includes("ICA Singapore &lt;ica_sgac@ica.gov.sg&gt;"));
  assert.ok(html.includes("Dec 1, 2026 &lt;14:00&gt;"));
  assert.equal((html.match(/<section class="email-message">/g) || []).length, 2);
  assert.ok(html.includes("<td>Card #1</td>"));
  assert.ok(html.includes("<p>Follow-up update</p>"));
});

test("stripTrackingPixelsHtml removes hidden, 0x0/1x1, and known tracking images while keeping real images", () => {
  const input = [
    '<img src="https://ica.gov.sg/crest.png" width="200" height="60" alt="ICA">',
    '<img src="https://ica.gov.sg/rule.png" width="600" height="1">',
    '<img src="data:image/png;base64,AAAA" width="180" height="180">',
    '<img src="https://track.example/a.gif" width="1" height="1">',
    '<img src="https://track.example/b.gif" width="0" height="0">',
    '<img src="https://track.example/c.gif" style="display:none">',
    '<img src="https://track.example/d.gif" style="width:1px; height:1px;">',
    '<img src="https://track.example/e.gif" style="visibility: hidden">',
    '<img src="https://track.example/f.gif" hidden>',
    '<img src="https://track.example/g.gif" data-tracking="open">',
    '<img src="https://u123.ct.sendgrid.net/wf/open?upn=abc">',
  ].join("");
  const { html, stripped } = stripTrackingPixelsHtml(input);
  assert.equal(stripped, 8);
  assert.ok(html.includes("https://ica.gov.sg/crest.png"));
  assert.ok(html.includes("https://ica.gov.sg/rule.png"));
  assert.ok(html.includes("data:image/png;base64,AAAA"));
  assert.ok(!html.includes("track.example"));
  assert.ok(!html.includes("sendgrid.net/wf/open"));
});

test("buildExtractThreadHtmlJs strips pixels before inlining, uses canvas then fetch fallback, and extracts metadata", async () => {
  const fetched = [];
  function makeImg({ src, attrs = {}, style = {}, hidden = false, naturalWidth = 0, naturalHeight = 0, complete = true, rect = { width: 100, height: 50 }, taintCanvas = false }) {
    const attrMap = { src, ...attrs };
    const img = {
      tagName: "IMG",
      src,
      currentSrc: src,
      hidden,
      style,
      naturalWidth,
      naturalHeight,
      complete,
      taintCanvas,
      removed: false,
      className: attrMap.class || "",
      id: attrMap.id || "",
      attributes: Object.entries(attrMap).map(([name, value]) => ({ name, value })),
      getAttribute: (name) => (Object.prototype.hasOwnProperty.call(attrMap, name) ? attrMap[name] : null),
      hasAttribute: (name) => Object.prototype.hasOwnProperty.call(attrMap, name),
      setAttribute: (name, value) => { attrMap[name] = value; if (name === "src") img.src = value; },
      removeAttribute: (name) => { delete attrMap[name]; },
      getBoundingClientRect: () => rect,
      remove: () => { img.removed = true; },
      toHtml: () => (img.removed ? "" : `<img src="${attrMap.src}">`),
    };
    return img;
  }

  const crest = makeImg({ src: "https://ica.gov.sg/crest.png", naturalWidth: 120, naturalHeight: 40, taintCanvas: false });
  const qr = makeImg({ src: "https://ica.gov.sg/qr.png", naturalWidth: 180, naturalHeight: 180, taintCanvas: true });
  const pixel = makeImg({ src: "https://track.example/open.gif", attrs: { width: "1", height: "1" }, naturalWidth: 1, naturalHeight: 1, rect: { width: 1, height: 1 } });

  function makeBody(imgs, prefixHtml) {
    return {
      parentElement: null,
      querySelectorAll: (sel) => (sel === "img" ? imgs : []),
      cloneNode: () => {
        const clonedImgs = imgs.map((orig) => makeImg({ src: orig.src, attrs: {}, naturalWidth: orig.naturalWidth, naturalHeight: orig.naturalHeight }));
        return {
          querySelectorAll: (sel) => (sel === "img" ? clonedImgs : []),
          get innerHTML() { return prefixHtml + clonedImgs.map((i) => i.toHtml()).join(""); },
        };
      },
    };
  }

  const msg1 = makeBody([crest, qr, pixel], "<p>Approved</p>");
  const msg2 = makeBody([], "<p>Updated</p>");
  const document = {
    title: "SGAC - user@example.com - Gmail",
    createElement: (tag) => {
      if (tag !== "canvas") return {};
      let tainted = false;
      return {
        width: 0,
        height: 0,
        getContext: () => ({
          drawImage: (img) => { if (img.taintCanvas) tainted = true; },
        }),
        toDataURL: () => {
          if (tainted) throw new Error("SecurityError: tainted canvas");
          return "data:image/png;base64,CANVASDATA";
        },
      };
    },
    querySelector: (sel) => {
      if (sel === "h2.hP") return { textContent: "[Auto-Acknowledgement] Singapore Arrival Card (SGAC)" };
      if (sel === ".gD") return { getAttribute: (k) => ({ email: "sgac@ica.gov.sg", name: "ICA SGAC" }[k] || null), textContent: "ICA SGAC" };
      if (sel === ".g3") return { getAttribute: (k) => (k === "title" ? "Dec 1, 2026, 2:30 PM" : null), textContent: "2:30 PM" };
      return null;
    },
    querySelectorAll: (sel) => (sel === ".a3s" ? [msg1, msg2] : []),
  };

  const sandbox = {
    document,
    btoa: (s) => Buffer.from(s, "binary").toString("base64"),
    fetch: async (url, opts) => {
      fetched.push({ url, credentials: opts && opts.credentials });
      return {
        ok: true,
        headers: { get: (k) => (k.toLowerCase() === "content-type" ? "image/png; charset=binary" : null) },
        arrayBuffer: async () => Uint8Array.from([137, 80, 78, 71]).buffer,
      };
    },
    Uint8Array,
    AbortController,
    setTimeout,
    clearTimeout,
  };

  const raw = await vm.runInNewContext(_testPageJs.buildExtractThreadHtmlJs({ inlineImages: true, stripTrackingPixels: true }), sandbox);
  const res = JSON.parse(raw);
  assert.equal(res.subject, "[Auto-Acknowledgement] Singapore Arrival Card (SGAC)");
  assert.equal(res.from, "ICA SGAC <sgac@ica.gov.sg>");
  assert.equal(res.date, "Dec 1, 2026, 2:30 PM");
  assert.equal(res.bodies.length, 2);
  assert.equal(res.strippedPixels, 1);
  assert.equal(res.inlinedImages, 2);
  assert.ok(res.bodies[0].includes("data:image/png;base64,CANVASDATA"));
  assert.ok(res.bodies[0].includes("data:image/png;base64,iVBORw=="));
  assert.ok(!res.bodies[0].includes("track.example"));
  assert.deepEqual(fetched, [{ url: "https://ica.gov.sg/qr.png", credentials: "include" }]);

  // With both flags disabled and no h2.hP, keep pixel/image untouched and fall back to cleaned document.title.
  const noHeadingDoc = { ...document, querySelector: (sel) => (sel === "h2.hP" ? null : document.querySelector(sel)) };
  fetched.length = 0;
  const rawOff = await vm.runInNewContext(
    _testPageJs.buildExtractThreadHtmlJs({ inlineImages: false, stripTrackingPixels: false }),
    { ...sandbox, document: noHeadingDoc },
  );
  const resOff = JSON.parse(rawOff);
  assert.equal(resOff.subject, "SGAC");
  assert.equal(resOff.strippedPixels, 0);
  assert.equal(resOff.inlinedImages, 0);
  assert.ok(resOff.bodies[0].includes("https://track.example/open.gif"));
  assert.ok(resOff.bodies[0].includes("https://ica.gov.sg/crest.png"));
  assert.equal(fetched.length, 0);
});

test("exportThreadHtml validates required query and absolute outPath", async () => {
  const ctx = fakeCtx(() => null);
  await assert.rejects(exportThreadHtml(ctx, { outPath: "/tmp/out.html" }), /query is required/);
  await assert.rejects(exportThreadHtml(ctx, { query: "SGAC" }), /outPath must be an absolute path/);
  await assert.rejects(exportThreadHtml(ctx, { query: "SGAC", outPath: "relative/out.html" }), /outPath must be an absolute path/);
  assert.equal(ctx.log.length, 0);
});

const htmlAnswers = ({
  row = "th999",
  expandRect = { x: 20, y: 30, width: 40, height: 20 },
  extracted = {
    subject: "Singapore Arrival Card <SGAC>",
    from: "ICA <sgac@ica.gov.sg>",
    date: "Dec 1, 2026, 2:30 PM",
    bodies: [
      '<table><tr><td>DE Number</td><td>SG123456</td></tr></table><img src="https://track.example/p.gif" width="1" height="1">',
      "<p>Safe travels</p>",
    ],
    strippedPixels: 1,
    inlinedImages: 2,
  },
} = {}) => (expr) => {
  if (expr.includes("data-legacy-thread-id")) return row;
  if (expr.includes('aria-label="Expand all"')) return JSON.stringify(expandRect);
  if (expr.includes(".a3s img")) return true;
  if (expr.includes("querySelectorAll('.a3s')")) return JSON.stringify(extracted);
  return null;
};

test("exportThreadHtml writes standalone HTML, creates parent dirs, returns metadata, and closes its tab", async () => {
  const ctx = fakeCtx(htmlAnswers());
  const outPath = path.join(tmp(), "nested", "pack", "sgac.html");
  const out = await exportThreadHtml(ctx, { authuser: 1, query: "subject:SGAC", outPath });
  assert.equal(out.path, outPath);
  assert.equal(out.subject, "Singapore Arrival Card <SGAC>");
  assert.equal(out.from, "ICA <sgac@ica.gov.sg>");
  assert.equal(out.date, "Dec 1, 2026, 2:30 PM");
  assert.equal(out.messageCount, 2);
  assert.equal(out.strippedPixels, 2); // 1 reported in-page + 1 caught by Node-side stripTrackingPixelsHtml
  assert.equal(out.inlinedImages, 2);
  assert.equal(out.bytes, fs.statSync(outPath).size);

  const written = fs.readFileSync(outPath, "utf8");
  assert.ok(written.includes("Singapore Arrival Card &lt;SGAC&gt;"));
  assert.ok(written.includes("ICA &lt;sgac@ica.gov.sg&gt;"));
  assert.ok(written.includes("<td>SG123456</td>"));
  assert.ok(written.includes("<p>Safe travels</p>"));
  assert.ok(!written.includes("track.example"));

  const created = ctx.log.find(([m]) => m === "Target.createTarget")[1];
  assert.equal(created.background, true);
  assert.equal(created.url, "https://mail.google.com/mail/u/1/#search/subject%3ASGAC");
  const nav = ctx.log.find(([m]) => m === "Page.navigate")[1];
  assert.equal(nav.url, "https://mail.google.com/mail/u/1/#search/subject%3ASGAC/th999");
  const m = methods(ctx);
  assert.ok(m.includes("Input.dispatchMouseEvent"), "clicks Expand all when present");
  assert.ok(!m.includes("Target.activateTarget"), "stays in background tab");
  assert.equal(m.at(-1), "Target.closeTarget");
});

test("exportThreadHtml stops cleanly on no-results, no-thread-id, no-messages, and closes tab on error", async () => {
  const outDir = tmp();

  const noResCtx = fakeCtx(htmlAnswers({ row: null }));
  const noResPath = path.join(outDir, "no-res.html");
  const noRes = await exportThreadHtml(noResCtx, { query: "nothing", outPath: noResPath });
  assert.equal(noRes.stop, "no-results");
  assert.match(noRes.hint, /nothing/);
  assert.ok(!fs.existsSync(noResPath));
  assert.equal(methods(noResCtx).at(-1), "Target.closeTarget");

  const noIdCtx = fakeCtx(htmlAnswers({ row: "" }));
  const noIdPath = path.join(outDir, "no-id.html");
  const noId = await exportThreadHtml(noIdCtx, { query: "broken-row", outPath: noIdPath });
  assert.equal(noId.stop, "no-thread-id");
  assert.ok(!fs.existsSync(noIdPath));
  assert.equal(methods(noIdCtx).at(-1), "Target.closeTarget");

  const noMsgCtx = fakeCtx(htmlAnswers({ extracted: { subject: "Empty", from: "", date: "", bodies: [], strippedPixels: 0, inlinedImages: 0 } }));
  const noMsgPath = path.join(outDir, "no-msg.html");
  const noMsg = await exportThreadHtml(noMsgCtx, { query: "empty-thread", outPath: noMsgPath });
  assert.equal(noMsg.stop, "no-messages");
  assert.ok(!fs.existsSync(noMsgPath));
  assert.equal(methods(noMsgCtx).at(-1), "Target.closeTarget");

  const errCtx = fakeCtx((expr) => {
    if (expr.includes("data-legacy-thread-id")) throw new Error("CDP disconnected");
    return null;
  });
  await assert.rejects(exportThreadHtml(errCtx, { query: "boom", outPath: path.join(outDir, "err.html") }), /CDP disconnected/);
  assert.equal(methods(errCtx).at(-1), "Target.closeTarget");
});

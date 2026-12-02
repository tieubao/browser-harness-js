// Offline check of exportThread and openDraft against a fake ctx that answers the in-page snippets
// by their text. No browser; the DOM selectors themselves are only proven live.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import {
  _testHelpers,
  _testPageJs,
  _timing,
  accountEmail,
  composeDraft,
  exportThread,
  listInbox,
  openDraft,
  replaceAttachments,
  replyInThread,
  sendPreparedDraft,
} from "./mail-google-com.mjs";

_timing.scale = 0.001;

function fakeCtx(answer, { onCdp } = {}) {
  const log = [];
  const target = (name) => async (params) => { log.push([`Target.${name}`, params]); return { targetId: "T1" }; };
  return {
    log,
    session: { Target: { createTarget: target("createTarget"), closeTarget: target("closeTarget"), activateTarget: target("activateTarget") } },
    attachPage: async () => ({
      cdp: async (method, params) => {
        log.push([method, params]);
        if (onCdp) {
          const custom = await onCdp(method, params);
          if (custom !== undefined) return custom;
        }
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
  let rest = selector.trim();
  if (!rest) return false;
  let matched = false;
  const tagMatch = rest.match(/^([a-zA-Z][a-zA-Z0-9]*)/);
  if (tagMatch) {
    if (el.tagName !== tagMatch[1].toUpperCase()) return false;
    rest = rest.slice(tagMatch[0].length);
    matched = true;
  }
  while (rest.length) {
    if (rest.startsWith(".")) {
      const m = rest.match(/^\.([a-zA-Z0-9_-]+)/);
      if (!m || !el.classList.contains(m[1])) return false;
      rest = rest.slice(m[0].length);
      matched = true;
    } else if (rest.startsWith("[")) {
      const m = rest.match(/^\[([a-zA-Z0-9_-]+)(?:=(?:"([^"]*)"|'([^']*)'|([^\]]*)))?\]/);
      if (!m) return false;
      const actual = el.getAttribute(m[1]);
      if (actual === null || actual === undefined) return false;
      const expected = m[2] ?? m[3] ?? m[4];
      if (expected !== undefined && String(actual) !== expected) return false;
      rest = rest.slice(m[0].length);
      matched = true;
    } else {
      return false;
    }
  }
  return matched;
}

function matchesSelector(el, selector) {
  return selector.split(",").some((group) => {
    const parts = group.trim().match(/(?:[^\s"\[\]]+|"[^"]*"|'[^']*'|\[[^\]]*\])+/g) || [];
    if (!parts.length || !matchesSimple(el, parts.at(-1))) return false;
    let anc = el.parentElement;
    for (let i = parts.length - 2; i >= 0; i--) {
      while (anc && !matchesSimple(anc, parts[i])) anc = anc.parentElement;
      if (!anc) return false;
      anc = anc.parentElement;
    }
    return true;
  });
}

function domEl({ tag = "div", text = "", attrs = {}, classes = [], children = [], style = {}, hidden = false, id = "", rect = { x: 0, y: 0, width: 100, height: 20 }, onScrollIntoView } = {}) {
  let currentRect = rect;
  const el = {
    tagName: tag.toUpperCase(),
    textContent: text,
    innerText: text,
    style,
    hidden,
    id,
    focused: false,
    scrollCalls: [],
    className: classes.join(" "),
    parentElement: null,
    children: [],
    classList: { contains: (name) => classes.includes(name) },
    getBoundingClientRect: () => currentRect,
    scrollIntoView(opts) {
      el.scrollCalls.push(opts ? JSON.parse(JSON.stringify(opts)) : opts);
      if (onScrollIntoView) currentRect = onScrollIntoView(opts, currentRect) || currentRect;
    },
    focus() { el.focused = true; },
    getAttribute(name) {
      if (name === "id") return id || null;
      if (name === "class") return classes.join(" ");
      return Object.prototype.hasOwnProperty.call(attrs, name) ? attrs[name] : null;
    },
  };
  el.children = children.map((child) => { child.parentElement = el; return child; });
  const descendants = (root) => root.children.flatMap((child) => [child, ...descendants(child)]);
  el.contains = (node) => {
    for (let cur = node; cur; cur = cur.parentElement) {
      if (cur === el) return true;
    }
    return false;
  };
  el.querySelectorAll = (selector) => descendants(el).filter((node) => matchesSelector(node, selector));
  el.querySelector = (selector) => el.querySelectorAll(selector)[0] || null;
  el.matches = (selector) => matchesSelector(el, selector);
  el.closest = (selector) => {
    for (let cur = el; cur; cur = cur.parentElement) {
      if (matchesSelector(cur, selector)) return cur;
    }
    return null;
  };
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

const SEND_RECT = { x: 20, y: 40, width: 80, height: 30 };

function sendAnswers({
  sendRect = SEND_RECT,
  uploadStates,
  stillOpen = false,
  eligible = true,
  focused = true,
  fallbackStates = [{ toast: true, editorOpen: false }],
} = {}) {
  let uploadIndex = 0;
  let pollIndex = 0;
  const resolvedUploads = uploadStates || [{
    ready: true,
    hasSendButton: sendRect !== null,
    sendDisabled: false,
    visibleProgressbars: 0,
    totalChips: 0,
    pendingChips: 0,
    loadedLinksCount: 0,
    missingExpected: [],
  }];
  return (expr) => {
    if (expr.includes("visibleProgressbars")) {
      const state = resolvedUploads[Math.min(uploadIndex, resolvedUploads.length - 1)];
      uploadIndex++;
      return JSON.stringify(state);
    }
    if (expr.includes("scrollIntoView") && expr.includes("innerText || '').trim() === 'Send'")) return JSON.stringify(sendRect);
    if (expr === "!!document.querySelector('input[name=from]')") return stillOpen;
    if (expr.includes("inThreadView")) return eligible;
    if (expr.includes("ed.focus()")) return focused;
    if (expr.includes("const editorOpen")) {
      const state = fallbackStates[Math.min(pollIndex, fallbackStates.length - 1)];
      pollIndex++;
      return JSON.stringify(state);
    }
    return undefined;
  };
}

test("sendPreparedDraft happy path sends via Send click without firing Cmd+Enter fallback", async () => {
  const ctx = fakeCtx(sendAnswers({ stillOpen: false }));
  const out = await sendPreparedDraft(ctx, { targetId: "T1", confirm: true });
  assert.deepEqual(out, { sent: true });
  const m = methods(ctx);
  assert.ok(m.includes("Input.dispatchMouseEvent"));
  assert.ok(!m.includes("Input.dispatchKeyEvent"), "happy path must not dispatch Cmd+Enter");
  assert.ok(!m.includes("Emulation.setFocusEmulationEnabled"), "happy path must not touch focus emulation");
});

test("sendPreparedDraft in-thread fallback focuses editor, sends Cmd+Enter, and verifies Message sent toast", async () => {
  const ctx = fakeCtx(sendAnswers({
    stillOpen: true,
    eligible: true,
    focused: true,
    fallbackStates: [
      { toast: false, editorOpen: true },
      { toast: true, editorOpen: false },
    ],
  }));
  const out = await sendPreparedDraft(ctx, { targetId: "T1", confirm: true });
  assert.deepEqual(out, { sent: true, method: "cmd-enter", toastVerified: true });

  const focusEvalIdx = ctx.log.findIndex(([m, p]) => m === "Runtime.evaluate" && p.expression.includes("ed.focus()"));
  const focusEmuIdx = ctx.log.findIndex(([m, p]) => m === "Emulation.setFocusEmulationEnabled" && p.enabled === true);
  const keyEvents = ctx.log
    .map(([m, p], idx) => ({ m, p, idx }))
    .filter(({ m }) => m === "Input.dispatchKeyEvent");

  assert.ok(focusEmuIdx >= 0, "focus emulation enabled before fallback focus");
  assert.ok(focusEvalIdx > focusEmuIdx, "editor focus runs after focus emulation");
  assert.equal(keyEvents.length, 2, "dispatches rawKeyDown and keyUp");
  assert.ok(focusEvalIdx < keyEvents[0].idx, "editor is focused before Cmd+Enter key events");
  assert.deepEqual(keyEvents[0].p, {
    type: "rawKeyDown",
    key: "Enter",
    code: "Enter",
    windowsVirtualKeyCode: 13,
    nativeVirtualKeyCode: 13,
    modifiers: 4,
  });
  assert.deepEqual(keyEvents[1].p, {
    type: "keyUp",
    key: "Enter",
    code: "Enter",
    windowsVirtualKeyCode: 13,
    nativeVirtualKeyCode: 13,
    modifiers: 4,
  });
});

test("sendPreparedDraft negative controls fail when Message sent toast is missing or compose stays open", async () => {
  const swallowed = fakeCtx(sendAnswers({
    stillOpen: true,
    eligible: true,
    focused: true,
    fallbackStates: [{ toast: false, editorOpen: true }],
  }));
  const outSwallowed = await sendPreparedDraft(swallowed, { targetId: "T1", confirm: true });
  assert.deepEqual(outSwallowed, {
    stop: "compose-still-open-after-send",
    fallback: "cmd-enter",
    toastSeen: false,
    composeClosed: false,
  });
  assert.equal(methods(swallowed).filter((m) => m === "Input.dispatchKeyEvent").length, 2);

  const noToastClosed = fakeCtx(sendAnswers({
    stillOpen: true,
    eligible: true,
    focused: true,
    fallbackStates: [{ toast: false, editorOpen: false }],
  }));
  const outNoToast = await sendPreparedDraft(noToastClosed, { targetId: "T1", confirm: true });
  assert.deepEqual(outNoToast, {
    stop: "compose-still-open-after-send",
    fallback: "cmd-enter",
    toastSeen: false,
    composeClosed: true,
  });

  const staleToastStillOpen = fakeCtx(sendAnswers({
    stillOpen: true,
    eligible: true,
    focused: true,
    fallbackStates: [{ toast: true, editorOpen: true }],
  }));
  const outStillOpen = await sendPreparedDraft(staleToastStillOpen, { targetId: "T1", confirm: true });
  assert.deepEqual(outStillOpen, {
    stop: "compose-still-open-after-send",
    fallback: "cmd-enter",
    toastSeen: true,
    composeClosed: false,
  });
});

test("sendPreparedDraft scope control never fires Cmd+Enter outside eligible in-thread compose-still-open state", async () => {
  const standalone = fakeCtx(sendAnswers({ stillOpen: true, eligible: false }));
  assert.deepEqual(await sendPreparedDraft(standalone, { targetId: "T1", confirm: true }), { stop: "compose-still-open-after-send" });
  assert.ok(!methods(standalone).includes("Input.dispatchKeyEvent"));
  assert.ok(!methods(standalone).includes("Emulation.setFocusEmulationEnabled"));

  const optedOut = fakeCtx(sendAnswers({ stillOpen: true, eligible: true }));
  assert.deepEqual(await sendPreparedDraft(optedOut, { targetId: "T1", confirm: true, inThread: false }), { stop: "compose-still-open-after-send" });
  assert.ok(!methods(optedOut).includes("Input.dispatchKeyEvent"));

  const forcedNoEditor = fakeCtx(sendAnswers({ stillOpen: true, eligible: false }));
  assert.deepEqual(await sendPreparedDraft(forcedNoEditor, { targetId: "T1", confirm: true, inThread: true }), { stop: "compose-still-open-after-send" });
  assert.ok(!methods(forcedNoEditor).includes("Input.dispatchKeyEvent"));

  const forcedWithEditor = fakeCtx(sendAnswers({ stillOpen: true, eligible: true, focused: true, fallbackStates: [{ toast: true, editorOpen: false }] }));
  assert.deepEqual(await sendPreparedDraft(forcedWithEditor, { targetId: "T1", confirm: true, inThread: true }), {
    sent: true,
    method: "cmd-enter",
    toastVerified: true,
  });
  const eligibleExpr = forcedWithEditor.log.find(([m, p]) => m === "Runtime.evaluate" && p.expression.includes("inThreadView"))[1].expression;
  assert.ok(eligibleExpr.includes("if (true) return true;"), "inThread:true passes forceInThread=true");

  const noSend = fakeCtx(sendAnswers({ sendRect: null }));
  assert.deepEqual(await sendPreparedDraft(noSend, { targetId: "T1", confirm: true }), { stop: "no-send-button" });
  assert.ok(!methods(noSend).includes("Input.dispatchKeyEvent"));

  const unconfirmed = fakeCtx(sendAnswers({ stillOpen: true }));
  assert.equal((await sendPreparedDraft(unconfirmed, { targetId: "T1", confirm: false })).stop, "confirm-required");
  assert.ok(!methods(unconfirmed).includes("Input.dispatchMouseEvent"));
  assert.ok(!methods(unconfirmed).includes("Input.dispatchKeyEvent"));
});

test("in-page SENT_TOAST_JS, inlineReplyEligibleJs, and FOCUS_COMPOSE_EDITOR_JS match Gmail DOM shapes", () => {
  const alertToast = domEl({ tag: "div", attrs: { role: "alert" }, children: [domEl({ tag: "span", classes: ["bAq"], text: "Message sent" })] });
  assert.equal(vm.runInNewContext(_testPageJs.SENT_TOAST_JS, { document: domEl({ tag: "body", children: [alertToast] }) }), true);

  const sendingToast = domEl({ tag: "div", attrs: { role: "alert" }, children: [domEl({ tag: "span", classes: ["bAq"], text: "Sending..." })] });
  assert.equal(vm.runInNewContext(_testPageJs.SENT_TOAST_JS, { document: domEl({ tag: "body", children: [sendingToast] }) }), false);

  const hiddenToast = domEl({ tag: "div", attrs: { role: "alert" }, style: { display: "none" }, text: "Message sent" });
  assert.equal(vm.runInNewContext(_testPageJs.SENT_TOAST_JS, { document: domEl({ tag: "body", children: [hiddenToast] }) }), false);

  const zeroToast = domEl({ tag: "span", classes: ["bAq"], text: "Message sent", rect: { x: 0, y: 0, width: 0, height: 0 } });
  assert.equal(vm.runInNewContext(_testPageJs.SENT_TOAST_JS, { document: domEl({ tag: "body", children: [zeroToast] }) }), false);

  const quotedFalsePositive = domEl({
    tag: "body",
    children: [
      domEl({ tag: "div", classes: ["a3s"], children: [domEl({ tag: "div", attrs: { role: "alert" }, text: "Message sent" })] }),
      domEl({ tag: "div", attrs: { contenteditable: "true" }, children: [domEl({ tag: "span", classes: ["bAq"], text: "Message sent" })] }),
    ],
  });
  assert.equal(vm.runInNewContext(_testPageJs.SENT_TOAST_JS, { document: quotedFalsePositive }), false);

  const hiddenEditor = domEl({ tag: "div", attrs: { "aria-label": "Message Body", contenteditable: "true" }, rect: { x: 0, y: 0, width: 0, height: 0 } });
  const inlineEditor = domEl({ tag: "div", attrs: { "aria-label": "Message Body", contenteditable: "true" } });
  const inlineReplyDoc = domEl({
    tag: "body",
    children: [
      domEl({ tag: "div", classes: ["a3s"], text: "Original message" }),
      domEl({
        tag: "form",
        children: [
          domEl({ tag: "input", attrs: { name: "from", type: "hidden" } }),
          hiddenEditor,
          inlineEditor,
        ],
      }),
    ],
  });
  assert.equal(vm.runInNewContext(_testPageJs.inlineReplyEligibleJs(false), { document: inlineReplyDoc }), true);
  assert.equal(vm.runInNewContext(_testPageJs.FOCUS_COMPOSE_EDITOR_JS, { document: inlineReplyDoc }), true);
  assert.equal(hiddenEditor.focused, false);
  assert.equal(inlineEditor.focused, true);

  const standaloneComposeDoc = domEl({
    tag: "body",
    children: [
      domEl({
        tag: "form",
        children: [
          domEl({ tag: "input", attrs: { name: "subjectbox", type: "text" } }),
          domEl({ tag: "div", attrs: { "aria-label": "Message Body", contenteditable: "true" } }),
        ],
      }),
    ],
  });
  assert.equal(vm.runInNewContext(_testPageJs.inlineReplyEligibleJs(false), { document: standaloneComposeDoc }), false);
  assert.equal(vm.runInNewContext(_testPageJs.inlineReplyEligibleJs(true), { document: standaloneComposeDoc }), true);

  const modalOnThreadDoc = domEl({
    tag: "body",
    children: [
      domEl({ tag: "div", classes: ["a3s"], text: "Thread message" }),
      domEl({
        tag: "div",
        attrs: { role: "dialog" },
        children: [
          domEl({ tag: "input", attrs: { name: "subjectbox", type: "text" } }),
          domEl({ tag: "div", attrs: { "aria-label": "Message Body", contenteditable: "true" } }),
        ],
      }),
    ],
  });
  assert.equal(vm.runInNewContext(_testPageJs.inlineReplyEligibleJs(false), { document: modalOnThreadDoc }), false);

  const closedEditorDoc = domEl({
    tag: "body",
    children: [domEl({ tag: "div", classes: ["a3s"], text: "Thread message" })],
  });
  assert.equal(vm.runInNewContext(_testPageJs.inlineReplyEligibleJs(true), { document: closedEditorDoc }), false);
  assert.equal(vm.runInNewContext(_testPageJs.FOCUS_COMPOSE_EDITOR_JS, { document: closedEditorDoc }), false);

  const sentStateDoc = domEl({
    tag: "body",
    children: [
      domEl({ tag: "div", classes: ["a3s"], text: "Thread message" }),
      domEl({ tag: "div", attrs: { role: "alert" }, children: [domEl({ tag: "span", classes: ["bAq"], text: "Message sent" })] }),
    ],
  });
  assert.deepEqual(JSON.parse(vm.runInNewContext(_testPageJs.FALLBACK_SENT_STATE_JS, { document: sentStateDoc })), { toast: true, editorOpen: false });
  assert.deepEqual(JSON.parse(vm.runInNewContext(_testPageJs.FALLBACK_SENT_STATE_JS, { document: inlineReplyDoc })), { toast: false, editorOpen: true });
});

test("isIcloudDrivePath and stageAttachmentFiles stage iCloud Drive paths into /tmp and leave local paths untouched", () => {
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "mail-icloud-test-"));
  const fakeHome = path.join(sandbox, "home");
  const icloudDir = path.join(fakeHome, "Library", "Mobile Documents", "com~apple~CloudDocs", "Travel");
  const icloudDir2 = path.join(fakeHome, "Library", "Mobile Documents", "com~apple~CloudDocs", "Backup");
  const localDir = path.join(sandbox, "local");
  fs.mkdirSync(icloudDir, { recursive: true });
  fs.mkdirSync(icloudDir2, { recursive: true });
  fs.mkdirSync(localDir, { recursive: true });

  const icloudFile1 = path.join(icloudDir, "itinerary.pdf");
  const icloudFile2 = path.join(icloudDir2, "itinerary.pdf");
  const localFile = path.join(localDir, "receipt.pdf");
  const symlinkToIcloud = path.join(localDir, "linked-pass.pdf");
  fs.writeFileSync(icloudFile1, "PDF-ONE");
  fs.writeFileSync(icloudFile2, "PDF-TWO");
  fs.writeFileSync(localFile, "PDF-LOCAL");
  fs.symlinkSync(icloudFile1, symlinkToIcloud);

  try {
    assert.equal(_testHelpers.isIcloudDrivePath(icloudFile1, { homeDir: fakeHome }), true);
    assert.equal(_testHelpers.isIcloudDrivePath("~/Library/Mobile Documents/com~apple~CloudDocs/a.pdf", { homeDir: fakeHome }), true);
    assert.equal(_testHelpers.isIcloudDrivePath(symlinkToIcloud, { homeDir: fakeHome }), true);
    assert.equal(_testHelpers.isIcloudDrivePath(localFile, { homeDir: fakeHome }), false);

    const localOnly = _testHelpers.stageAttachmentFiles([localFile], { homeDir: fakeHome });
    assert.equal(localOnly.staged, false);
    assert.equal(localOnly.stageDir, null);
    assert.deepEqual(localOnly.files, [localFile]);

    const mixed = _testHelpers.stageAttachmentFiles([icloudFile1, localFile, icloudFile2, symlinkToIcloud], { homeDir: fakeHome });
    try {
      assert.equal(mixed.staged, true);
      assert.ok(mixed.stageDir && mixed.stageDir.startsWith("/tmp/bh-gmail-attach-"), `expected /tmp staging dir, got ${mixed.stageDir}`);
      assert.equal(mixed.files[1], localFile, "non-iCloud file stays in place");
      assert.ok(mixed.files[0].startsWith(mixed.stageDir) && path.basename(mixed.files[0]) === "itinerary.pdf");
      assert.ok(mixed.files[2].startsWith(mixed.stageDir) && path.basename(mixed.files[2]) === "itinerary.pdf");
      assert.notEqual(mixed.files[0], mixed.files[2], "duplicate basenames do not overwrite each other");
      assert.ok(mixed.files[3].startsWith(mixed.stageDir) && path.basename(mixed.files[3]) === "linked-pass.pdf");
      assert.equal(fs.readFileSync(mixed.files[0], "utf8"), "PDF-ONE");
      assert.equal(fs.readFileSync(mixed.files[2], "utf8"), "PDF-TWO");
      assert.equal(fs.readFileSync(mixed.files[3], "utf8"), "PDF-ONE");
    } finally {
      mixed.cleanup();
    }
    assert.equal(fs.existsSync(mixed.stageDir), false, "cleanup removes staging dir");
  } finally {
    fs.rmSync(sandbox, { recursive: true, force: true });
  }
});

test("composeDraft, replaceAttachments, and replyInThread stage iCloud paths before DOM.setFileInputFiles and wait for upload", async () => {
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "mail-attach-flow-"));
  const icloudDir = path.join(sandbox, "Library", "Mobile Documents", "com~apple~CloudDocs", "Trip");
  fs.mkdirSync(icloudDir, { recursive: true });
  const icloudPdf = path.join(icloudDir, "boarding-pass.pdf");
  fs.writeFileSync(icloudPdf, "%PDF-BOARDING");

  try {
    let seenStagedFiles = [];
    let stagedBytesAtAttach = "";
    let uploadPolls = 0;
    const uploadSequence = [
      { ready: false, hasSendButton: true, sendDisabled: true, visibleProgressbars: 1, totalChips: 1, pendingChips: 1, loadedLinksCount: 0, missingExpected: ["boarding-pass.pdf"] },
      { ready: true, hasSendButton: true, sendDisabled: false, visibleProgressbars: 0, totalChips: 1, pendingChips: 0, loadedLinksCount: 1, missingExpected: [] },
    ];
    const composeCtx = fakeCtx((expr) => {
      if (expr.includes("visibleProgressbars")) {
        const s = uploadSequence[Math.min(uploadPolls, uploadSequence.length - 1)];
        uploadPolls++;
        return JSON.stringify(s);
      }
      if (expr.includes("data-hovercard-id")) {
        return JSON.stringify({ from: "sender@example.com", recipients: ["to@example.com"], subject: "Trip", attachments: ["boarding-pass.pdf"], body: "Attached" });
      }
      return true;
    }, {
      onCdp: (method, params) => {
        if (method === "DOM.getDocument") return { root: { nodeId: 1 } };
        if (method === "DOM.querySelector") return { nodeId: 42 };
        if (method === "DOM.setFileInputFiles") {
          seenStagedFiles = params.files;
          stagedBytesAtAttach = fs.readFileSync(params.files[0], "utf8");
          return {};
        }
        return undefined;
      },
    });

    const draft = await composeDraft(composeCtx, { to: "to@example.com", subject: "Trip", body: "Attached", attachments: [icloudPdf] });
    assert.equal(draft.stop, undefined);
    assert.deepEqual(draft.attachments, ["boarding-pass.pdf"]);
    assert.equal(seenStagedFiles.length, 1);
    assert.ok(seenStagedFiles[0].startsWith("/tmp/bh-gmail-attach-"), "iCloud file staged into /tmp before setFileInputFiles");
    assert.equal(path.basename(seenStagedFiles[0]), "boarding-pass.pdf");
    assert.equal(stagedBytesAtAttach, "%PDF-BOARDING");
    assert.equal(uploadPolls, 2, "polled until upload finished");
    assert.equal(fs.existsSync(path.dirname(seenStagedFiles[0])), false, "staging dir cleaned up after upload completes");

    // Stalled upload stops loudly in replaceAttachments
    let stalledFiles = [];
    const stalledCtx = fakeCtx((expr) => {
      if (expr.includes("visibleProgressbars")) {
        return JSON.stringify({ ready: false, hasSendButton: true, sendDisabled: true, visibleProgressbars: 1, totalChips: 1, pendingChips: 1, loadedLinksCount: 0, missingExpected: ["boarding-pass.pdf"] });
      }
      if (expr.includes("isRemove")) return "null";
      return "[]";
    }, {
      onCdp: (method, params) => {
        if (method === "DOM.getDocument") return { root: { nodeId: 1 } };
        if (method === "DOM.querySelector") return { nodeId: 77 };
        if (method === "DOM.setFileInputFiles") {
          stalledFiles = params.files;
          return {};
        }
        return undefined;
      },
    });
    const stalled = await replaceAttachments(stalledCtx, { targetId: "T1", files: [icloudPdf] });
    assert.equal(stalled.stop, "attachments-still-uploading");
    assert.equal(stalled.visibleProgressbars, 1);
    assert.equal(stalled.sendDisabled, true);
    assert.deepEqual(stalled.missingExpected, ["boarding-pass.pdf"]);
    if (stalledFiles[0] && stalledFiles[0].startsWith("/tmp/bh-gmail-attach-")) {
      fs.rmSync(path.dirname(stalledFiles[0]), { recursive: true, force: true });
    }

    // replyInThread uses the LAST Filedata input with staged files
    let replyNodeId = null;
    let replyStaged = [];
    const replyCtx = fakeCtx((expr) => {
      if (expr.includes("data-legacy-thread-id")) return "th123";
      if (expr === "!!document.querySelector('div.a3s')") return true;
      if (expr.includes("span.ams.bkH")) return JSON.stringify({ x: 10, y: 10, width: 50, height: 20 });
      if (expr.includes("return !!ed;")) return true;
      if (expr.includes("written: made.length")) return JSON.stringify({ written: 1, missed: [] });
      if (expr.includes("visibleProgressbars")) {
        return JSON.stringify({ ready: true, hasSendButton: true, sendDisabled: false, visibleProgressbars: 0, totalChips: 1, pendingChips: 0, loadedLinksCount: 1, missingExpected: [] });
      }
      if (expr.includes("sel.collapseToEnd()")) return "true";
      if (expr.includes("signaturePresent")) {
        return JSON.stringify({ recipients: ["to@example.com"], body: "Hi", attachments: ["boarding-pass.pdf"], signaturePresent: false });
      }
      return true;
    }, {
      onCdp: (method, params) => {
        if (method === "DOM.getDocument") return { root: { nodeId: 1 } };
        if (method === "DOM.querySelectorAll") return { nodeIds: [11, 22, 99] };
        if (method === "DOM.setFileInputFiles") {
          replyNodeId = params.nodeId;
          replyStaged = params.files;
          return {};
        }
        return undefined;
      },
    });
    const replyOut = await replyInThread(replyCtx, { query: "subject:Trip", bodyLines: ["Hi"], attachments: [icloudPdf] });
    assert.equal(replyOut.stop, undefined);
    assert.equal(replyNodeId, 99);
    assert.ok(replyStaged[0] && replyStaged[0].startsWith("/tmp/bh-gmail-attach-"));
    assert.equal(fs.existsSync(path.dirname(replyStaged[0])), false);
  } finally {
    fs.rmSync(sandbox, { recursive: true, force: true });
  }
});

test("sendPreparedDraft waits for attachment uploads and scrolls an off-viewport Send button into view before clicking", async () => {
  const sendBtn = domEl({
    tag: "div",
    text: "Send",
    attrs: { role: "button", "aria-label": "Send" },
    rect: { x: 40, y: 821, width: 72, height: 36 },
    onScrollIntoView: () => ({ x: 40, y: 380, width: 72, height: 36 }),
  });
  const doc = domEl({ tag: "body", children: [sendBtn] });

  let uploadPoll = 0;
  const uploadStates = [
    { ready: false, hasSendButton: true, sendDisabled: true, visibleProgressbars: 2, totalChips: 4, pendingChips: 2, loadedLinksCount: 2, missingExpected: [] },
    { ready: false, hasSendButton: true, sendDisabled: true, visibleProgressbars: 0, totalChips: 4, pendingChips: 1, loadedLinksCount: 3, missingExpected: [] },
    { ready: true, hasSendButton: true, sendDisabled: false, visibleProgressbars: 0, totalChips: 4, pendingChips: 0, loadedLinksCount: 4, missingExpected: [] },
  ];
  const ctx = fakeCtx((expr) => {
    if (expr.includes("visibleProgressbars")) {
      const s = uploadStates[Math.min(uploadPoll, uploadStates.length - 1)];
      uploadPoll++;
      return JSON.stringify(s);
    }
    if (expr.includes("scrollIntoView") && expr.includes("innerText || '').trim() === 'Send'")) {
      return vm.runInNewContext(expr, { document: doc });
    }
    if (expr === "!!document.querySelector('input[name=from]')") return false;
    return undefined;
  });

  const out = await sendPreparedDraft(ctx, { targetId: "T1", confirm: true });
  assert.deepEqual(out, { sent: true });
  assert.equal(uploadPoll, 3, "waited across uploading polls before scrolling and clicking Send");
  assert.deepEqual(sendBtn.scrollCalls, [{ block: "center", behavior: "instant" }]);
  const press = ctx.log.find(([m, p]) => m === "Input.dispatchMouseEvent" && p.type === "mousePressed")[1];
  assert.deepEqual([press.x, press.y], [76, 398], "clicked post-scroll viewport coordinates, not off-fold y=821");

  const firstMouseIdx = ctx.log.findIndex(([m]) => m === "Input.dispatchMouseEvent");
  const lastUploadEvalIdx = ctx.log.map(([m, p], i) => ({ m, p, i })).filter(({ m, p }) => m === "Runtime.evaluate" && p.expression.includes("visibleProgressbars")).at(-1).i;
  const scrollEvalIdx = ctx.log.findIndex(([m, p]) => m === "Runtime.evaluate" && p.expression.includes("scrollIntoView"));
  assert.ok(lastUploadEvalIdx < scrollEvalIdx && scrollEvalIdx < firstMouseIdx, "order is upload-wait -> scrollIntoView -> CDP mouse click");

  const stuck = fakeCtx(sendAnswers({
    uploadStates: [{ ready: false, hasSendButton: true, sendDisabled: true, visibleProgressbars: 1, totalChips: 2, pendingChips: 1, loadedLinksCount: 1, missingExpected: [] }],
  }));
  const stuckOut = await sendPreparedDraft(stuck, { targetId: "T1", confirm: true });
  assert.deepEqual(stuckOut, {
    stop: "attachments-still-uploading",
    visibleProgressbars: 1,
    pendingChips: 1,
    sendDisabled: true,
    missingExpected: [],
  });
  assert.ok(!methods(stuck).includes("Input.dispatchMouseEvent"), "never clicks Send while attachments are still uploading");
  assert.ok(!methods(stuck).includes("Input.dispatchKeyEvent"));
});

test("in-page attachmentUploadStateJs and FIND_SEND_BUTTON_JS match Gmail uploading, loaded, and off-fold DOM states", () => {
  const uploadingDoc = domEl({
    tag: "body",
    children: [
      domEl({
        tag: "div",
        classes: ["dL"],
        children: [
          domEl({ tag: "div", text: "itinerary.pdf" }),
          domEl({ tag: "div", attrs: { role: "progressbar" } }),
          domEl({ tag: "div", attrs: { role: "button", "aria-label": "Remove attachment" } }),
        ],
      }),
      domEl({
        tag: "div",
        text: "Send",
        attrs: { role: "button", "aria-disabled": "true", "aria-label": "Send: uploading attachments..." },
      }),
    ],
  });
  const uploading = JSON.parse(vm.runInNewContext(_testPageJs.attachmentUploadStateJs(["itinerary.pdf"]), { document: uploadingDoc }));
  assert.equal(uploading.ready, false);
  assert.equal(uploading.visibleProgressbars, 1);
  assert.equal(uploading.pendingChips, 1);
  assert.equal(uploading.sendDisabled, true);
  assert.deepEqual(uploading.missingExpected, ["itinerary.pdf"]);

  const stillDisabledDoc = domEl({
    tag: "body",
    children: [
      domEl({
        tag: "div",
        classes: ["dL"],
        children: [
          domEl({ tag: "a", text: "itinerary.pdf (120K)", attrs: { href: "https://mail.google.com/mail/u/0?view=att&attid=0.1" } }),
          domEl({ tag: "div", attrs: { role: "button", "aria-label": "Remove attachment" } }),
        ],
      }),
      domEl({ tag: "div", text: "Send", attrs: { role: "button", "aria-disabled": "true" } }),
    ],
  });
  const stillDisabled = JSON.parse(vm.runInNewContext(_testPageJs.attachmentUploadStateJs(["itinerary.pdf"]), { document: stillDisabledDoc }));
  assert.equal(stillDisabled.ready, false);
  assert.equal(stillDisabled.visibleProgressbars, 0);
  assert.equal(stillDisabled.pendingChips, 0);
  assert.equal(stillDisabled.sendDisabled, true);

  const loadedDoc = domEl({
    tag: "body",
    children: [
      domEl({
        tag: "div",
        classes: ["dL"],
        children: [
          domEl({ tag: "a", text: "itinerary.pdf (120K)", attrs: { href: "https://mail.google.com/mail/u/0?view=att&attid=0.1" } }),
          domEl({ tag: "div", attrs: { role: "progressbar" }, style: { display: "none" } }),
          domEl({ tag: "div", attrs: { role: "button", "aria-label": "Remove attachment" } }),
        ],
      }),
      domEl({ tag: "div", text: "Send", attrs: { role: "button", "aria-label": "Send" } }),
    ],
  });
  const loaded = JSON.parse(vm.runInNewContext(_testPageJs.attachmentUploadStateJs(["itinerary.pdf"]), { document: loadedDoc }));
  assert.equal(loaded.ready, true);
  assert.equal(loaded.visibleProgressbars, 0);
  assert.equal(loaded.pendingChips, 0);
  assert.equal(loaded.sendDisabled, false);
  assert.deepEqual(loaded.missingExpected, []);

  const offscreenSend = domEl({
    tag: "div",
    text: "Send",
    attrs: { role: "button" },
    rect: { x: 24, y: 821, width: 76, height: 36 },
    onScrollIntoView: () => ({ x: 24, y: 390, width: 76, height: 36 }),
  });
  const foundRect = JSON.parse(vm.runInNewContext(_testPageJs.FIND_SEND_BUTTON_JS, { document: domEl({ tag: "body", children: [offscreenSend] }) }));
  assert.deepEqual(offscreenSend.scrollCalls, [{ block: "center", behavior: "instant" }]);
  assert.deepEqual(foundRect, { x: 24, y: 390, width: 76, height: 36 });
});

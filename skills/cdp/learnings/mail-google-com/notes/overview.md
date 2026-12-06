# mail-google-com

Sending a Gmail message as a send-as alias (a Google Group address, a shared team address) has
no clean API from a CDP session: it is the same signed-in web UI as any other Gmail send, with
one extra, hidden step. This registry exists because that step resists the usual click
techniques and is easy to get subtly wrong (right message, wrong sender).

```js
await learnings("mail-google-com")
await learnings("mail-google-com", "findAccountSlot", { email: "user@example.com" })
await learnings("mail-google-com", "prepareDraftAs", {
  authuser: 0, to: "someone@example.com", subject: "Subject",
  body: "Body text", alias: "alias@example.com",
})
// read back the {to, subject, from} above, get the human's go-ahead, then:
await learnings("mail-google-com", "sendPreparedDraft", { targetId, confirm: true })
await learnings("mail-google-com", "verifySent", { recipient: "someone@example.com" })

await learnings("mail-google-com", "searchRows", { query: "from:someone is:unread", limit: 10 })
await learnings("mail-google-com", "listInbox", { query: "in:inbox", limit: 100 })
await learnings("mail-google-com", "accountEmail", { authuser: 0 })
await learnings("mail-google-com", "readThread", { query: "subject:\"Invoice #123\"" })
await learnings("mail-google-com", "downloadAttachments", { query: "subject:\"Invoice #123\"", outDir: "/abs/dir", match: "\\.pdf$" })
// -> { saved: [{ name, mime, bytes, path }], found }: first result thread, bytes fetched in-page with the session cookies
const draft = await learnings("mail-google-com", "composeDraft", {
  to: "someone@example.com", subject: "Subject", body: "Body text",
  attachments: ["/absolute/path/to/file.pdf"],
})
// read back draft.{from, recipients, subject, attachments, body} before any further action
await learnings("mail-google-com", "replaceDraftBody", { targetId: draft.targetId, lines: ["Line one", "Line two"] })
await learnings("mail-google-com", "replaceDraftBody", { targetId: draft.targetId, html: "<div>-- <br>Signature</div>" })

// Draft polish: signature, body above it, attachments, forced save
await learnings("mail-google-com", "pickSignature", { targetId: draft.targetId, name: "Dwarves LLC (EN)" })
// -> { signature: "..." } or { stop: "no-sig-button" | "no-signature-item" }
await learnings("mail-google-com", "setBodyAboveSignature", { targetId: draft.targetId, html: "<div>Hi,<br><br>Body text</div>" })
// -> { length }; the signature block stays untouched
await learnings("mail-google-com", "replaceAttachments", {
  targetId: draft.targetId, files: ["/absolute/path/to/new.pdf"], removeMatch: "\\.(pdf|docx|xlsx)\\b",
})
// -> { attachments: [...] }: READ it, a leftover chip happened once
await learnings("mail-google-com", "saveDraftNow", { targetId: draft.targetId })
// -> { subject }

// Whole thread to disk (full text, plus PDF)
await learnings("mail-google-com", "exportThread", { query: "subject:\"Invoice #123\"", outDir: "/abs/dir" })
// -> { threadId, title, textPath, pdfPath, messages, chars }

// Reopen a saved draft, then edit it with the targetId verbs above
await learnings("mail-google-com", "openDraft", { subject: "Subject" })
// -> { targetId, subject, recipients, attachments, from } or { stop: "no-draft-row" | "not-opened" }

// Reply or forward inside a thread (never sends)
await learnings("mail-google-com", "replyInThread", { query: "subject:\"Invoice #123\"", bodyLines: ["Hi,", "", "Thanks."] })
await learnings("mail-google-com", "forwardMessage", { query: "subject:\"Invoice #123\"", to: "someone@example.com", noteLines: ["FYI."] })
```

## Limits (learned 2026-09-27)

- **Account picking is by index, not email.** `https://mail.google.com/mail/u/<n>/` selects the
  signed-in account at slot `n`; `document.title` ends with `- <email> - ...`, so
  `findAccountSlot` walks `n=0..3` and matches the title instead of guessing the slot.
- **The compose URL prefills but does not send.** `?view=cm&fs=1&to=...&su=...&body=...` opens a
  full-page compose with To/Subject/Body already filled; Gmail auto-saves it as a draft, so a
  failed or abandoned run leaves a draft behind, not a queued send.
- **The From selector is hidden on this view.** `element.click()` and dispatched `MouseEvent`s on
  the option do nothing. What works is a real `Input.dispatchMouseEvent`
  (`mouseMoved` -> `mousePressed` -> `mouseReleased`) at the element's own bounding-rect centre,
  three times in sequence: click inside the To row to expand the collapsed header (the From line
  then renders as its own leaf), click that From line to open the picker, click the alias option
  (`[role=menuitem]`/`[role=option]`, filtered to non-zero bounding width; the DOM keeps closed
  copies of the same items at width 0). Pressing Enter on the highlighted option did not select
  it.
- **Verify the switch actually happened before trusting it.**
  `[...document.querySelectorAll('input[name=from]')].map(x => x.value)` must include the alias
  address. Do this before Send, not after.
- **Screenshots are 2x device pixel ratio.** A coordinate read off a screenshot is device px, not
  CSS px; divide by the capture scale (2) before using it in `Input.dispatchMouseEvent`. Guessing
  from a screenshot picked the wrong alias once. Element bounding rects are already in CSS px and
  don't need this conversion, so prefer them over screenshot coordinates entirely.
- **Send verification is a Sent-folder search, not a toast.** Real-click the visible
  `[role=button]` whose `innerText` is exactly `Send`, then confirm by navigating to
  `#search/in%3Asent+to%3A<recipient>+newer_than%3A1d` and counting `tr.zA` rows.
- **The thread Reply button was unreliable from a background tab.** In a conversation view it did
  not open a real editor, only an `Ask Gemini` contenteditable was present. Composing a fresh
  `Re: <subject>` through the compose URL (`prepareDraftAs`) was the working fallback for
  replying to an existing thread.
- **Sending is outward and irreversible.** `prepareDraftAs` stops at the alias switch and returns
  `{to, subject, from}` for a read-back. `sendPreparedDraft` refuses unless `confirm: true`, and
  that confirmation should come from the human having reviewed From, To, and Subject in that one
  read, not from the agent's own judgment.

## Limits (learned 2026-09-28)

- **Background-tab rows need textContent, not innerText.** A search or thread list opened in a
  background target (`Target.createTarget({ background: true })`) returns empty `innerText` for
  every row after the first, because Chrome skips layout work for background tabs. `textContent`
  does not depend on layout, so `searchRows` and `readThread` read rows and messages with it.
- **`listInbox` is the read-only mailbox listing.** It uses the same background-tab textContent
  rule, skips rows hidden under `display:none`, never reloads, closes its tab, and takes the
  legacy thread id from `data-legacy-thread-id` or a descendant `thread-f:<id>` id.
- **Trusted Types blocks innerHTML, so use DOM nodes or `DOM.setOuterHTML`.** Gmail's compose body
  enforces a Trusted Types policy; a page-script `element.innerHTML = ...` assignment throws.
  Plain text goes in as real nodes (`replaceChildren` with text nodes and `<br>` elements). An
  HTML fragment needs the CDP escape hatch: swap a placeholder div in first, then
  `DOM.setOuterHTML` it -- that write goes through the DOM domain, not a page-script property
  assignment, so Trusted Types never sees it.
- **Attachments go through `DOM.setFileInputFiles` on `input[type=file][name=Filedata]`.** Never
  click the attach button or a file input -- that opens the OS picker, which CDP cannot dismiss.
  Locate the input with `DOM.getDocument({ depth: -1, pierce: true })` + `DOM.querySelector`, then
  set the absolute host paths directly.
- **The prefilled compose URL takes cc and bcc too**, not just to/su/body:
  `?view=cm&fs=1&to=&cc=&bcc=&su=&body=`, built with `URLSearchParams` then `+` swapped for `%20`
  (Gmail's own query parser is picky about literal `+` in a body).
- **A compose left open auto-saves as a draft.** Nothing here ever sends; an aborted or failed
  call at any point leaves recoverable state in Drafts, not a stray outbound message.
- **The REPL only prints a single expression.** A snippet with statements separated by `;` or
  newlines runs but prints nothing back to the caller -- wrap any multi-step read/compose work in
  one node-tool call (as above) instead of a multi-statement inline snippet.

## Limits (learned 2026-10-07)

- **Signature menu items have zero-size twins.** The "Insert signature" menu is a `[role=menu]`
  whose `innerText` reads like `Manage signatures | No signature | Dwarves LLC (EN) | Dwarves
  Vietnam (VI)`. The DOM holds more than one leaf with the same text and the first is often a
  zero-size copy, so `pickSignature` real-clicks the LAST visible leaf whose trimmed
  `textContent` equals the name. It also skips the button click when the menu is already open,
  because a second click closes it.
- **Keep Gmail's signature block, replace only what is above it.** `setBodyAboveSignature` finds
  the top-level body ancestor of `[data-smartmail=gmail_signature]`, removes every body child
  before it, drops in a placeholder div and swaps that via `DOM.setOuterHTML` (innerHTML is
  blocked by Trusted Types, see the 2026-09-28 limit). No signature in the body: it falls back
  to `replaceDraftBody` html mode.
- **A leftover attachment chip happened once.** `replaceAttachments` real-clicks each visible
  `Remove...` control (aria-label or data-tooltip) whose chip text matches `removeMatch` until
  none remain, then sets the files on `input[type=file][name=Filedata]`. Always read the
  returned `attachments` list and compare it to what you expect; do not assume it is clean.
  `removeMatch` is a regex source string (default every `.pdf`, `.docx`, `.xlsx` chip).
- **A DOM-only body edit is not autosaved.** Gmail saves on real input, not on DOM mutation or a
  synthetic `input` event. `saveDraftNow` focuses `input[name=subjectbox]`, puts the caret at the
  end, `Input.insertText` a space, sends a Backspace keyDown/keyUp, then waits 6s. Run it after
  `replaceDraftBody`, `setBodyAboveSignature` or `replaceAttachments` before trusting the draft
  is stored.
- **`readThread` returned no messages twice: a row click in a background tab does not open the
  thread.** It now reads `data-legacy-thread-id` from the first `tr.zA` row's descendant and
  navigates the same target to `#search/<encoded query>/<threadId>`, then reads as before. The
  result also carries `recipients`: the unique `[email]` attribute values with their `name`
  attribute, as `[{ email, name }]`. A first row with no thread id returns
  `{ stop: "no-thread-id" }`.
- **Not run live yet.** These five changes were written offline and checked with `node --check`
  and an export listing only; the first real use is their proof.

## Limits (learned 2026-10-09)

- **A prefilled `body=` drops the signature.** A compose opened with `body=` in the URL gets no signature, even after the From switch. Opened with to and su only, the alias switch swaps in that alias's default signature. `prepareDraftAs` now omits `body=` and writes the body through `setBodyAboveSignature`. It returns `signature` in the readback: an empty string means the draft has none, so check it before Send.
- **`from=` in the compose URL is ignored.** The compose always opens on the account's primary address.
- **Never infer "this alias has no signature" from a draft.** Read Settings > General > Signature defaults instead.
- **The header did not expand on a send-as alias.** The real click on the To row left the From line at width 0, so `prepareDraftAs` stopped at `from-line-not-found`. A synthetic `mousedown`/`mouseup`/`click` on the hidden `[role=option]` switched From three times out of three that day. It is now the fallback, and the `input[name=from]` check still guards it.
- **Proven live end to end** for the first time: `han@console.so` alias, signature "Console Labs" present, body escaped above it. No send.

## Limits (learned 2026-11-09)

- **The thread view can render zero `div.a3s`.** `readThread` then returned `messages: []` with attachments and recipients still filled. It now falls back to Gmail's print view (`?ui=2&view=pt&search=all&th=<legacy-thread-id>`, same background tab, polled for `table.message`): every message with sender, date, To and full body, quoted text collapsed to `[Quoted text hidden]`. `messages` stays `string[]` (`from | date | To: ...` then the body, body cut at `maxChars`); `printMessages` holds `{from, date, to, body}` and `source` is `"print-view"`. The DOM read stays first because it needs no second navigation. Proven live on a four-message thread.

## Limits (learned 2026-11-12)

- **`sendPreparedDraft` can report `compose-still-open-after-send` after a real send.** Its check looks for `input[name=from]` 3 s after the click, and an inbox page can still hold one. A `verifySent` right after also missed the message; the same check about 20 s later found it. Never resend on that stop: wait about 20 s, run `verifySent`, and resend only on a second miss. Seen live on a `composeDraft` with a PDF attachment, sent to the account's own address.
- **`composeDraft` readback lists can carry noise.** `recipients` repeated the address twice, and `attachments` held the address beside the real file name (the leaf scan in `ATTACHMENT_NAMES_JS`). Read them for the expected entries; do not treat an extra entry as a second recipient or file.

## Limits (learned 2026-11-16)

- **`replyInThread` then `sendPreparedDraft` worked live end to end.** An inline reply to the last message of a personal-Gmail thread, with an `.xlsx` attachment and `stripSignature: true`, read back the right recipient, body and file name, and `sendPreparedDraft({ targetId, confirm: true })` returned `{sent: true}`. The message showed in Sent, in the same thread, about 20 s later.
- **Use this path for any reply that needs a file.** The claude.ai Gmail connector takes attachments only as inline base64, and an agent's output masker replaces long base64 with a mask, so the file cannot reach the connector call. `replyInThread` takes a host path instead.

## In-thread `Cmd+Enter` send fallback and Gmail connector attachment caveat

- **In-thread `Cmd+Enter` fallback on `compose-still-open-after-send`.** When `sendPreparedDraft({ targetId, confirm: true })` clicks Send on an inline reply and `input[name=from]` is still present 3 s later, `sendPreparedDraft` checks whether a visible inline reply editor (`div[aria-label="Message Body"][contenteditable=true]`) is still open inside the thread view (not a standalone `view=cm` compose or `[role=dialog]` popup with a visible `subjectbox`; override with `inThread: true` or disable with `inThread: false`). When eligible, it enables focus emulation, focuses the active compose editor so the shortcut hits the reply box rather than the thread list, dispatches CDP `Input.dispatchKeyEvent` (`rawKeyDown` then `keyUp` for `Enter` with `modifiers: 4`, `windowsVirtualKeyCode: 13`, `nativeVirtualKeyCode: 13`), and polls up to 10 s for BOTH a visible `"Message sent"` toast (in `[role=alert]`, `[role=status]`, `[aria-live]`, or `span.bAq`, never inside `div.a3s` or `[contenteditable=true]`) AND the inline compose editor closing.
- **Toast and close verification are mandatory on the fallback path.** On success it returns `{ sent: true, method: "cmd-enter", toastVerified: true }`. If the `"Message sent"` toast does not appear or the compose editor stays open, it returns `{ stop: "compose-still-open-after-send", fallback: "cmd-enter", toastSeen, composeClosed }` and never treats a swallowed keystroke as sent. Standalone composes, missing Send buttons, and already-closed composes never fire `Cmd+Enter`.
- **Gmail connector `create_draft` drops attachments, whereas `send_message` delivers them.** When staging an email through the Gmail connector, `create_draft` reads back without attachment fields (attachments are dropped/absent on the saved draft), while `send_message` delivers attachments cleanly using the same file refs. Never rely on connector `create_draft` to stage attachments for review: when an in-thread reply needs both attachments and human draft review before sending, use `mail-google-com` (`replyInThread` to attach host files and read back the draft, then `sendPreparedDraft` with its `Cmd+Enter` fallback once approved). Use connector `send_message` only when direct send without staged draft review is appropriate and the connector has valid file refs.

## Attachment upload stall (iCloud Drive) and off-viewport Send button

- **iCloud Drive paths stall Gmail's uploader at 0%.** Passing a path whose resolved location (or symlink target) is under `~/Library/Mobile Documents/` directly to `DOM.setFileInputFiles` stalls Gmail's attachment uploader at 0% (`"Send: uploading attachments..."`, Send stays `aria-disabled="true"`). `composeDraft`, `replaceAttachments`, and `replyInThread` now copy any iCloud Drive path into a clean `/tmp` staging directory (`mkdtemp`, preserving the filename) before calling `DOM.setFileInputFiles`, then poll until visible `[role=progressbar]` count is 0, attachment links are loaded, and the Send button is no longer `aria-disabled="true"` (cleaning up the staging directory once upload finishes). `sendPreparedDraft` runs the same upload-readiness wait before clicking Send and stops with `{ stop: "attachments-still-uploading", visibleProgressbars, pendingChips, sendDisabled, missingExpected }` on timeout instead of clicking a disabled Send button.
- **Send button below viewport fold misses CDP clicks.** On a 767-852px tall viewport with multiple attachments (such as 4 attachments), Gmail's Send button can sit below the fold (for example at `y=821`), causing `Input.dispatchMouseEvent` at its raw bounding rect to miss. `sendPreparedDraft` now calls `scrollIntoView({ block: "center", behavior: "instant" })` on the Send button before reading `getBoundingClientRect()` and dispatching the click.

## Export a thread, open a saved draft (`exportThread`, `openDraft`)

- **The print view calls `window.print()` on load.** `Page.printToPDF` then fails with "Page is already being printed". Register `Page.addScriptToEvaluateOnNewDocument({ source: "window.print=function(){}" })` before navigating.
- **Print view URL:** `/mail/u/<n>/?ik=<ik>&view=pt&search=all&th=<legacy-thread-id>`. `ik` is `window.GM_ID_KEY` on any Gmail app page. It identifies the account, so never print it.
- **Quoted text stays collapsed** as `[Quoted text hidden]` in the export, same as `readThread`'s fallback.
- **`#drafts?compose=<draft id>` does not open the draft.** It opened a blank new compose (the hash became `compose=new`).
- **A draft opens on a real click in an activated tab.** Load `#drafts`, `Target.activateTarget`, then `Input.dispatchMouseEvent` on the row's `span.bog`. The same click on a background tab did nothing.
- **A draft row is known by attribute.** A standalone draft's row carries `data-standalone-draft-id` and `data-legacy-standalone-draft-id` on a span. The visible `Draft` word is not used: some rows drop it, and it changes with the UI language.
- **`openDraft` handles standalone drafts only.** Three live thread rows (they carry `data-legacy-last-non-draft-message-id`, taken to be reply drafts) had neither attribute, so they return `no-draft-row`. The subject match is exact. With another compose already open in a reused tab, the follow-up verbs may act on that one.
- **A compose in a hidden tab may not save.** `composeDraft` then `saveDraftNow` left no draft while the tab reported `visibilityState: hidden`. A second run with focus emulation on, a kept body space and a longer wait did save. Cause unknown: the hidden tab, the net-zero space plus Backspace edit, or closing about 6s after the save. Confirm with `searchRows` (`in:drafts`) before closing the tab.
- **Live status.** `exportThread` ran live on a one-message newsletter, by `query` and by `threadId`. `openDraft` ran live end to end on a throwaway standalone draft (open and readback), and to `no-draft-row` on a missing subject.

## Archive or trash in the background (`archiveOrTrashThreads`)

```js
await learnings("mail-google-com", "archiveOrTrashThreads", {
  authuser: 0, expectedEmail: "user@example.com", dryRun: true,
  moves: [{ id: "<legacy hex id from listInbox>", action: "archive" }, { id: "<id>", action: "trash" }],
})
// -> { dryRun, moved, planned, refused, skipped, inboxComplete }; run again with dryRun: false to move
```

- **Focus emulation replaces the foreground tab.** In a `background: true` tab with `Emulation.setFocusEmulationEnabled`, Gmail reports `visible`, renders the inbox in about 1.5 s, opens `#inbox/<id>` by hash, and takes a trusted `Input.dispatchMouseEvent` click. No `Page.bringToFront`, no `Target.activateTarget`.
- **Opening a thread is a write.** Gmail posts a mark-as-read to `/sync/u/<n>/i/s` a few seconds later, next to empty polls on the same path. So "a sync POST finished" does not prove a move. The tool waits for a 2xx POST whose body holds the thread's decimal id and the moved label (`"^i"` for archive, `"^k"` for trash).
- **Read `stop`.** A run that clicked something returns a result instead of throwing. `unconfirmed_moves`, `other_inbox_threads_lost` and `recount_failed` need a look at the mailbox. `sync_not_confirmed` means the rest of the batch was not attempted. Someone else archiving mail during the run also shows up in `lost`.
- **The recount is a fresh load** of `#inbox` through `about:blank`, because the open page drops the row before the server has the change. It covers the same view as `listInbox`, up to 500 threads; `inboxComplete: false` means the inbox was longer.
- **Trash checks every message's sender** through the print view, which left an unread thread unread. `subject:` lines in the never-trash file protect too, and a `!` exception does not lift them. Archive ignores the file.
- **Toolbar buttons** are `[act="7"]` (Archive) and `[act="10"]` (Delete) with the English title. Another UI language skips every move as `thread_not_ready`.
- **Pace:** about 2 s for a dry run and about 12 s for one archive, most of it Gmail's own delay before it posts the change.
- **Live status.** One archive ran live on Helium over the debug port while another app stayed frontmost. Dry runs also passed over the extension relay. Trash has not run live: its click and `"^k"` match are covered by the offline tests only.

## Concurrency

The harness REPL server is one long-lived process shared by every Claude session on the machine, and its active-session pointer is global. A tool that moved that pointer to its tab and then made plain `session.X(...)` calls raced other sessions: one session's `Page.navigate` landed in another session's draft tab, and `setBodyAboveSignature`, `replaceAttachments` and `replyInThread` hung or acted on the wrong tab.

- **Fix:** every tool attaches to its own target with `Target.attachToTarget({ targetId, flatten: true })` and sends each Page/DOM/Input/Runtime call to that explicit `sessionId` through `ctx.cdp(sessionId, method, params)`. The file never moves the active-session pointer. `Target.*` calls are browser-level and never read it.
- **Rule:** a caller passes its own `targetId` and never relies on the active tab. The tools that take a `targetId` (`replaceDraftBody`, `pickSignature`, `setBodyAboveSignature`, `replaceAttachments`, `saveDraftNow`, `sendPreparedDraft`) attach to that exact tab; the tools that open their own tab keep the id they created.
- **Focus:** only `replyInThread`, `forwardMessage` and `openDraft` call `Target.activateTarget`: `Input.insertText` into a background tab lands late, and a draft row ignores a click in a background tab. The read-only verbs stay in background tabs.
- **Gotcha:** a draft edit made from a stale tab can overwrite the operator's own edit in that draft. Reload the draft (`Page.reload`) before editing a draft the operator may have touched.

## Provenance

2026-09-27, live session sending as a Google Group send-as alias. Driven by hand through
`browser-harness-js` with an explicit `wsUrl`, then distilled here.

Tool status: `findAccountSlot` ran live (hit on slot 1, clean `not-found` on a miss).
`prepareDraftAs`, `sendPreparedDraft` and `verifySent` encode the recipe proven by hand
but have not yet run end to end as tools; the first real use is their proof.

2026-09-28, a session that hand-rolled search/read/compose/body-replace against Gmail roughly
fourteen times distilled `searchRows`, `readThread`, `composeDraft`, and `replaceDraftBody` here
from that session's working recipe. Not yet run end to end as tools; the first real use is their
proof.

2026-10-07, a session that drove Gmail compose by hand about eight times without these verbs
distilled `pickSignature`, `setBodyAboveSignature`, `replaceAttachments`, `saveDraftNow` and the
`readThread` fix. Offline code change, no browser touched.

## Reply and forward in a thread (`replyInThread`, `forwardMessage`)

```js
await learnings("mail-google-com", "replyInThread", {
  query: "from:someone subject:\"Invoice #123\"", cc: "a@example.com, b@example.com",
  bodyLines: ["Hi,", "", "Attached is the signed copy."], bold: ["signed copy"],
  attachments: ["/absolute/path/to/file.pdf"], stripSignature: false,
})
await learnings("mail-google-com", "forwardMessage", {
  query: "from:someone subject:\"Invoice #123\"", to: "finance@example.com", cc: "",
  noteLines: ["FYI, please file this."], stripSignature: true,
})
// -> { targetId, recipients, body (first 300 chars), attachments, signaturePresent, boldMissed }
// Neither verb sends. Read the readback, then send by hand or with sendPreparedDraft-style review.
```

- **One flow, two verbs.** Open `#search/<q>` in a background tab, read `data-legacy-thread-id`, navigate to `#search/<q>/<threadId>` (a row click does nothing there), then `Target.activateTarget`: `Input.insertText` into a background tab lands late.
- **Real clicks only.** Reply is `span.ams.bkH`, Forward is `span.ams.bkG`. Take the last visible match, `scrollIntoView`, then `Input.dispatchMouseEvent`. The bottom-of-thread button acts on the last message.
- **Cc is a keyboard shortcut.** Cmd+Shift+C (`modifiers: 12`, key `C`, code `KeyC`) opens and focuses Cc; type the addresses followed by `, ` so Gmail turns them into chips. Forward focuses To on its own: type `to` plus `, ` first.
- **Body goes at the top of the editor.** Lines are `<div>` nodes built with `createElement` and `createTextNode` (Trusted Types blocks innerHTML) and inserted before the editor's first child, so they sit above the signature and the quote. Bold is a `Range` over the first occurrence plus `document.execCommand("bold")`; substrings not found come back in `boldMissed`.
- **`stripSignature` stays inside the compose editor and skips `.gmail_quote`.** Otherwise a forward would lose the original sender's signature, which lives in the quote.
- **Attachments use the LAST file input.** `DOM.querySelectorAll('input[type=file][name=Filedata]')` on a pierced document, then `DOM.setFileInputFiles` on the last node: older nodes belong to other composes. Forwarded attachments carry over by themselves and show up in the readback.
- **Autosave needs a real keystroke.** Space then Backspace in the editor with the caret at the end, then wait 6s (an inline reply has no subject box, unlike `saveDraftNow`).
- **Not run live yet.** Written offline from a recipe proven by hand and checked statically only; the first real use is their proof. The recipients/attachments readback scopes to the compose container by climbing from the editor to the nearest ancestor holding a form or the `to`/`cc`/`subjectbox` fields; if that scope is wrong live, fix the climb in `readComposeBack` first.

## Forwarding and filters

```js
// Add a forwarding address (never answers the follow-on challenge itself):
await learnings("mail-google-com", "addForwardingAddress", { authuser: 0, address: "someone@example.com" })
// -> {status: "challenge", popupTargetId} (a Verify-it's-you accounts.google.com popup) or
//    {status: "sent"} (Google emailed a confirmation link instead). Answer the challenge/email
//    yourself, then:
await learnings("mail-google-com", "confirmForwarding", { verifyUrl: "https://mail-settings.google.com/mail/vf-..." })

// Forward matching mail via a filter, dry-run first:
await learnings("mail-google-com", "createForwardFilter", {
  authuser: 0, query: "from:(alerts@bank.com) subject:(Statement)",
  forwardTo: "finance@example.com", dryRun: true,
})
// once the asserted state looks right, re-run with dryRun: false (or omitted) to actually create it.
```

## Forwarding + filter limits (learned 2026-09-28)

- **The forwarding settings page (`#settings/fwdandpop`) can take 20-40s to render in a background
  tab.** Poll for `input[name=sx_em]` (the two forwarding radios: `value="0"` Disable, `value="1"`
  Forward a copy) instead of a fixed sleep.
- **Never type into the inline "Forward a copy of incoming mail to" textbox.** It looks like a
  plain field next to the radios, but confirmed live: focusing it and typing an address
  auto-checks the `value="1"` radio as a side effect (forwarding ALL mail, not just filtered mail),
  and saving an unverified address entered there fails with "Invalid forwarding address". Always
  go through the real "Add a forwarding address" button/dialog instead, and leave "Disable
  forwarding" selected on this page.
- **Adding a forwarding address ends in one of two places**, and `addForwardingAddress` returns
  before either resolves: a separate `accounts.google.com` "Verify it's you" popup target
  (`{status:"challenge", popupTargetId}`), or Google emailing a `mail-settings.google.com/mail/vf-...`
  confirmation link directly (`{status:"sent"}`). `confirmForwarding` opens that vf- link and
  clicks Confirm; neither verb answers the challenge itself.
- **Checkboxes in the Create-filter dialog are rendered off-screen.** Confirmed live: the "Forward
  it to:" checkbox's own bounding rect has `x` around -9675 (same off-screen-render trick as
  elsewhere in Gmail's UI). Real-click the associated `<label>` text instead; native `label[for]`
  click semantics toggle the input.
- **The forward-to listbox's own DOM node keeps its last-selected option as a same-width
  placeholder; the real options that appear on open are separate, wider (>200px CSS px) elements
  elsewhere in the DOM.** Filter `[role=option]` by width before matching text, same trick as the
  alias picker in `prepareDraftAs`.
- **Assert before touching Create filter.** Confirmed live: after ticking "Forward it to:" and
  picking an address, exactly one `input[type=checkbox]` in the dialog is checked and the listbox
  text equals the chosen address; `createForwardFilter` asserts this and refuses to proceed (even
  past `dryRun`) if it doesn't hold.
- **Create filter and its Continue confirmation need real `Input.dispatchMouseEvent` clicks, not
  `element.click()`.** A DOM click carries no user gesture, and Gmail's "verify it's you"
  confirmation for a forwarding filter is silently blocked without one.
- **`dryRun: true` stops right before the Create filter click** and returns the same asserted
  `{checkedOnes, listboxText}` state a real run would have proceeded past, so a caller can read it
  back before ever mutating anything.

### Provenance (forwarding verbs)

2026-09-28, live session on Han's running Helium (`ws://127.0.0.1:9222`, explicit `wsUrl`) adding
forwarding + filter verbs. `createForwardFilter` ran live end to end with `dryRun: true` against
authuser 0, query `from:(mailalert@acb.com.vn) subject:(e-Statement)`, `forwardTo:
finance@fromwu.com` (an address already verified on the account) and returned the asserted state
with exactly the "Forward it to:" checkbox ticked and the listbox reading `finance@fromwu.com `.
`addForwardingAddress` and `confirmForwarding` encode the recipe (the inline-textbox landmine and
the off-screen forwarding checkbox were both confirmed live by hand during discovery) but have not
yet run end to end as tools -- the first real use is their proof.

## Signature body from HTML (`setSignatureHtml`)

- **Paste, don't inject.** Gmail enforces Trusted Types, so `innerHTML` and `execCommand('insertHTML')` throw in the signature editor. Put the HTML on the macOS clipboard (`osascript` with `«class HTML»` hex data), focus `[contenteditable=true][aria-label=Signature]`, then send `Input.dispatchKeyEvent` with `modifiers:4` and `commands:['selectAll']`, then `['paste']`.
- **Warm the settings page.** Load the inbox first, then `#settings/general`; a cold load of the settings hash often renders nothing. Poll for the editor up to 15 s.
- **Select the signature by its list text:** the visible leaf whose text equals the name, outside any `<select>` or contenteditable. Then click `Save Changes` and wait about 5 s.
- **Verify by reload.** The tool reloads and returns the editor text, `<img>` count, loaded-image count (`naturalWidth>0`) and link count. It never returns clipboard contents.

Ported to the Page API (see ../PORTING.md). live: verified on findAccountSlot, verifySent and searchRows; write tools unverified.

`listInbox` lists the inbox through the `#inbox` view. Gmail never renders a search result in a background tab (checked live: `#search/...` stays at zero rows, the inbox view renders in about 5 s), so any other query rejects instead of returning an empty list. The existing `searchRows` hits the same limit.

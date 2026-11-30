# lu-ma (Luma event discovery and RSVP)

Notes only, no tools. Hosts: `lu.ma`, `luma.com`. React (Next.js).

STOP RULE: for paid events, never submit payment on the user's behalf. Stop before checkout and hand over. Never type card data.

## Live discovery

- Fetch `https://luma.com/<city>` and parse the `__NEXT_DATA__` script JSON for verified event URLs and times.
- Never trust web-search-synthesized `lu.ma/<slug>` URLs without checking them live; they frequently 404.

## Input mechanics

- Standard React controlled inputs and textareas work in background tabs without activating the tab.
- Set values using the native prototype value setters (`HTMLInputElement.prototype.value` or `HTMLTextAreaElement.prototype.value`), then dispatch `input` and `change` events.

## Event Terms modal

- On events with required host terms, clicking the terms checkbox opens a second modal containing a `TEXTAREA` (placeholder `"John Smith"`).
- Fill the attendee name with the native `HTMLTextAreaElement.prototype.value` setter plus `input` and `change` events, then click `"Sign & Accept"` before submitting registration.

# vietjetair-com (Vietjet Air booking flow)

Notes only, no tools: the booking flow is a React/MUI wizard with geo-switched currency, controlled inputs, dark-pattern add-on defaults, and a lazy-rendered seat map. Host: `www.vietjetair.com`.

STOP RULE: never submit a payment on the user's behalf. Drive up to `/en/payment-methods` and hand over. Never type card data.

## Flight selection and geo-currency

- **Geo-currency auto-switch.** When the origin or IP is in Singapore, Vietjet renders fares in SGD instead of VND. Match fare columns structurally (the rightmost priced cell on the flight row is Eco) instead of parsing or assuming VND formatting.
- Read the displayed currency and running total after each selection before continuing.

## Passenger page (`/en/passengers`)

- **React/MUI controlled inputs need native setter plus `_valueTracker` reset.** Setting `input.value` through the native `HTMLInputElement.prototype.value` setter alone is not enough: reset `el._valueTracker.setValue('')` (when present) before dispatching `input` and `change`. Without resetting `_valueTracker`, `input[name="firstName"]` snaps back to empty.
- **Gender:** options are `Male`, `Female`, and `Other` only.
- **Passport:** `documentNumber` is required.
- **Country:** MUI autocomplete (`input[id^="mui-autocomplete-"]`). Type/filter and pick the matching option rather than setting raw text alone.
- **Phone country code:** verify `input[type="tel"]` country code (`+84` vs `+65`) before submitting; geo-detection can default to the wrong dialing prefix.

## Add-ons and dark-pattern baggage removal (`/en/select-service`)

- **Auto-added 20 kg checked bag.** Vietjet pre-selects a 20 kg checked bag by default.
- To remove it completely:
  1. Open `"Select your baggage"`.
  2. Scroll and click the `MuiFormControlLabel` for `"No, thanks"` (this clears the checked bag back to 0).
  3. Click the bottom drawer `"No, thanks"` button to persist 0 checked bag.
- Re-check the running total after closing the drawer to confirm the baggage charge dropped to 0.

## Lazy seat map

- Seat icons for rows 4-10 do not render until scrolled into view.
- Scroll row 10 into view first, then pick the seat cell from the row container (`children[0,1,2,4,5,6]` map to seats `A..F`, `children[3]` is the row number) and click `"Confirm"`.

## Payment and confirmation

- Advance to `/en/payment-methods` and stop there (STOP RULE).
- Once the user completes payment, the confirmation page renders a real itinerary QR `<canvas>` (`>= 200px`) readable directly via `canvas.toDataURL('image/png')`.

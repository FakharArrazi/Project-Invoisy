# Administrator corrections

Every saved invoice and return can be corrected, whatever was paid, delivered, returned or cancelled. This replaces the
statements in the other documents that delivered, returned or cancelled records can't be edited, and that payments are never
edited.

## Invoice (Edit)

- Products, quantities, units, prices, custom lines and discount, on any invoice.
- **Delivered** on every stock line. Stock moves only by the difference. The delivery status is worked out from these figures.
- **Payments** (and refunds): amount, date and time, received by; add and remove. Nothing is written before Save changes.
- On an app that starts new sales as not delivered, a line added to a saved invoice starts as not delivered too.
- A cancelled sale from an earlier version becomes a sale again when saved.

## What follows a correction, in the same transaction

- **Returns** made from the invoice: their value follows a corrected price or discount, their quantity shrinks with the goods
  delivered, and a return whose goods are gone from the invoice is deleted (and logged). The changes are listed and confirmed
  before saving. Cash handed back is never rewritten: if it exceeds the new value, correct the return's cash first.
- **Carried debt**: if the old invoice now owes less than was carried forward, the carried amount is lowered on the newer
  invoice.
- **Return credit** above what an invoice asks for goes back to the customer's credit.

## Return (Edit, on the Invoices list or the saved return)

Products, quantities, restock/damaged, value per line, cash and credit on invoices. Its old effects are replaced, never added
twice. A cancelled return that is saved is in force again.

## History and rules that still apply

- Each correction adds an entry to `edits` on the record, with the earlier payments / delivery log when they changed.
- Still refused: not enough stock, more delivered than sold, amounts that don't add up, deleting an invoice with an active
  return or whose balance was carried forward, and a stock change on a line whose product changed stock unit.

## Permissions

There are no accounts yet; the person at the app is the administrator. A correction is marked `correction: true` on the write
(`database.js`, `commitInTx`), which lifts the history-is-append-only rules for that write only. Sales, payments, collections
and settlements stay held to them. A future role check belongs there and at `startEditInvoice` / `ReturnsUI.edit`.

Tests: `tests/admin-corrections.test.js`; browser: `python3 tests/e2e/admin_corrections_check.py`.

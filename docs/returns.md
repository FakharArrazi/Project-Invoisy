# Returns (Bon de retour), refunds and customer credit

> **Changed:** the administrator can now correct delivered, returned, cancelled and paid records. See `admin-corrections.md`.

## Model
- A return is its own record (IndexedDB store `returns`, database version 8), so no sales figure can count it.
- It takes its number from the invoice sequence (`INV-000032`) and is listed, opened and printed from the Invoices page.
- Its value is used up by settlements kept on it: `cash` (money out) or `invoice` (credit on an invoice). The rest is the
  customer's credit. No balance is stored; it is always derived.
- An invoice that received credit lists it in `credits[]`. It lowers the balance but is never counted as money received.
- The invoice's lines, prices, total and payments are never changed by a return.
- One IndexedDB transaction saves the return, the stock, the invoice credits and the counter, or nothing.
- A saved return is never edited. It is cancelled (dated reversals, stays listed) or deleted (see below).
- The customer chooses how to be settled: cash, invoices, or keep the credit. What is kept can be refunded or applied
  later from the return itself.

## RET numbers (before version 8)
- The database upgrade gives each `RET-` return the next free invoice number, oldest first, and keeps the old one in
  `legacyNumber` (shown in the list, searchable, printed as "Former reference"). Stock and money are not touched.
- A backup holding `RET-` numbers is converted the same way when restored.
- An older release of the app can't open the upgraded database.

## Scenarios
| # | Situation | Behaviour |
|---|---|---|
| 1, 2 | One or several products | One return, one line each. |
| 3 | Part of a carton | Boxes, or pieces when pieces per box is known. Value and stock are proportional. |
| 4, 5 | Different prices, several invoices | Each purchase is listed separately with its own price. |
| 6, 18 | Nothing unpaid | Refund in cash or keep as credit. |
| 7, 8, 9 | Unpaid or partly paid invoices | Type the amount per invoice, or use "Fill oldest first". Nothing is applied by itself. |
| 10, 11, 12 | Value below, equal to, above the debt | Never more than an invoice owes. The rest is cash or credit. |
| 13, 14, 15, 16 | Cash, invoices, mix, credit | Cash field, invoice fields, remainder is credit. |
| 17 | No purchase history | Manual line with a typed price and a required explanation. |
| 19, 20 | Damaged or resellable | Chosen per line: "Damaged: don't restock" or "Back to stock". |
| 21 | Old purchase | No time limit. |
| 22 | Already partly returned | Only the remainder can be returned. |
| 23 | Entered twice | Same draft saves once. A look-alike within 10 minutes asks first. |
| 24 | Correct or cancel | Cancel: stock, credit and cash are reversed. Refused if the goods were sold again. |
| 25 | Crash during saving | The transaction is all or nothing. |
| 26 | Edit after settlement | Returns can't be edited. Only further settlement or cancellation is added. |
| 27 | Credit on a later purchase | "Return credit" on the sale, or "Use return credit" on a saved invoice. |
| 28 | Invoice later edited or deleted | Credit above the new amount goes back to the customer's credit. Deleting restores it. |

## Rules that protect the money
- The value is the price on the invoice less its share of the invoice discount. Delivery fees are not refunded.
- Only goods actually handed over can be returned (partial deliveries).
- Cash refunds are capped at the money received for the customer's purchases, less earlier cash refunds. Manual lines are the
  explained exception.
- While a return is active, its invoice can't be deleted, and the returned goods can't be reduced, removed or made cheaper.
- Credit needs a named customer, and is offered only to a confirmed one (picked from the list, or same name and phone).

## Limits
- The app has no user accounts, so an exceptional return is controlled by the required explanation, not by a permission.
- Customers with the same name and no phone are treated as one person, as elsewhere in the app.
- Dashboard sales stay gross. Cash refunds count as money refunded.

## Deleting a return
Invoices → the red trash button of the return's row asks in the same dialog as for an invoice. Deleting:
- takes the restocked goods out of stock again (refused if they were sold since);
- removes its credit from any invoice, which is owed again;
- removes its cash refund from the books (the dialog says so);
- removes the return and leaves one entry in `settings.rollbackLog`; its number is not reused.
The original invoice keeps its lines, total and payments.

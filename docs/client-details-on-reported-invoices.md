# Client details on reported invoices

An invoice can carry the unpaid balance of older invoices (*reported* / carried-forward debt). Those invoices are linked: the
carried-forward lines of the new invoice and the debt ledger say exactly which invoice was reported into which. The ledger only
moves debt between invoices of the **same client**, so when the client's details change, the invoices that are linked through
reported debt have to change with them or the books would no longer agree about who the client is.

## What can be synchronised

The client's **name, phone and address**. (The "builder / group" name is the second customer of one invoice and the delivery details
belong to one delivery: neither is synchronised.)

## How it works

* On a sale that has reported invoices, and on a saved invoice that is linked to others, changing one of those details shows a box
  under the customer fields: *Client information has changed*, the details that changed (`Phone: 0550000000 → 0661234567`), the invoices
  concerned, and two choices:
  * **Also update the client information on all reported invoices** (for a name-only change the wording is *Also update the customer
    name on all reported invoices*): the new details are written on the linked invoices.
  * **Keep changes only on the current invoice**: the other invoices are left exactly as they are.
* The box is not shown when there is nothing to ask: no linked invoice, no real change (other capitals, spaces or another way of
  writing the same phone number are not changes).
* On a sale being prepared nothing is decided for the person: while the details differ and no choice was made, the sale can not be
  completed (the message says what to do: choose, put the details back, or remove the reported invoices).
* Which invoices are written: the ones linked to the reported ones through carried debt, in both directions and as far as the links go
  (`Debt.linkedInvoiceIds`). Never "every invoice with the same name or phone": another client with the same name has no link and is
  never touched, and neither is an invoice of the same client that was never reported.
* Only the details that **changed** are written (`Debt.syncedInvoices`). A box left empty never erases what is on record. When editing
  a saved invoice an emptied phone or address is emptied on that invoice (as it always was); the box then offers *Also clear the phone /
  address on the related invoices*, unticked, for the person who really wants that.
* Everything else about the linked invoices is the very same data: id, number, date, items, payments, deliveries, totals, carried lines,
  the client's id, the ledger records. The invoices and the sale are saved in one transaction, so a failure changes nothing.

## When the other invoices are kept as they are

*Keep changes only on the current invoice* works when the books still see one client (the invoices share a customer id, which a
returning client gets from its second invoice on). A client's first invoice has no id yet: if its reported invoice is left behind with
other details, the app says so and does not save, instead of leaving the ledger inconsistent. Update them too, put the details back, or
remove the reported invoices.

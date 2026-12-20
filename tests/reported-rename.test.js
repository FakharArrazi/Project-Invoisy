"use strict";

// Changing the customer's name on an invoice that carries reported (carried-forward) invoices: the person can write the new name on the
// invoices that were really reported into it, in the same transaction, and ONLY their customer name changes. The links come from the
// carried-forward lines and the ledger, never from "the same name". Runs the real page scripts against a disposable IndexedDB.
const test = require("node:test");
const assert = require("node:assert/strict");
const { sampleProduct } = require("./helpers/modules");
const { loadApp } = require("./helpers/app");

const plain = (x) => JSON.parse(JSON.stringify(x));
const PHONE = "0555 11 22 33";

async function shop() {
  const app = loadApp();
  const storage = await app.start();
  assert.equal(storage.mode, "ready", storage.reason);
  const { id, ...values } = sampleProduct({ name: "Marble slab", sellingPrice: 1000, priceUnit: "piece", stockUnit: "piece", tileSize: "", coveragePerBox: null, purchasePrice: null, sku: "MS-1", stock: 1000 });
  await app.api.addProduct(values);
  return { app, productId: app.api.getState().products[0].id };
}

const invoices = (app) => app.api.getState().invoices;
const byNumber = (app, n) => invoices(app).find((i) => i.invoiceNumber === n);
const last = (app) => invoices(app)[invoices(app).length - 1];
const pay = (app, inv) => app.api.Validation.paymentDetail(inv, app.api.getState().debtTransfers);

// Sells `qty` pieces (1,000 DA each) to a customer, optionally reporting invoices onto the sale first.
async function sell(app, productId, { name, phone = PHONE, qty = "1", paid, debts = [] }) {
  assert.equal(app.api.addToSale(productId, qty, "piece").ok, true);
  const c = app.api.getSale().customer;
  c.name = name; c.phone = phone;
  if (paid !== undefined) app.api.getSale().paidValue = paid;
  if (debts.length) {
    app.api.onCustomerSettled();
    const r = app.api.addDebtToSale(debts);
    assert.equal(r.error, undefined, r.error);
  }
  await app.api.completeSale();
  return last(app);
}

// The example of the feature: John owes 20,000 (INV-000001), 10,000 of 15,000 (INV-000002, partly paid) and 30,000 (INV-000003).
// Not reported and never to be touched: INV-000004 (the same John, the same phone, not reported) and INV-000005 (ANOTHER John, another
// phone), INV-000006 (another customer).
async function johnWithThreeDebts() {
  const ctx = await shop();
  const { app, productId } = ctx;
  await sell(app, productId, { name: "John", qty: "20" });
  await sell(app, productId, { name: "John", qty: "15", paid: "5000" });
  await sell(app, productId, { name: "John", qty: "30" });
  await sell(app, productId, { name: "John", qty: "1" });
  await sell(app, productId, { name: "John", phone: "0770 99 99 99", qty: "2" });
  await sell(app, productId, { name: "Karim Benali", phone: "0661 00 00 01", qty: "3" });
  return ctx;
}

const reportAll = (app) => ["INV-000001", "INV-000002", "INV-000003"].map((n) => ({ sourceInvoiceId: byNumber(app, n).id, amount: pay(app, byNumber(app, n)).remaining }));

// A new sale for John with the three invoices reported onto it, the name then typed as "John - Mercedes".
function reportAndRename(app, productId, to = "John - Mercedes") {
  assert.equal(app.api.addToSale(productId, "1", "piece").ok, true);
  const c = app.api.getSale().customer;
  c.name = "John"; c.phone = PHONE;
  app.api.onCustomerSettled();
  const added = app.api.addDebtToSale(reportAll(app));
  assert.equal(added.error, undefined, added.error);
  return typeName(app, to);
}
function typeName(app, to) {
  app.api.getSale().customer.name = to;
  app.api.onCustomerTyped("name");
  app.api.renderSaleDebts();
}

// Everything about an invoice except the customer's name.
const withoutName = (inv) => { const copy = plain(inv); delete copy.customer.name; return copy; };
const snapshot = (app, numbers) => Object.fromEntries(numbers.map((n) => [n, plain(byNumber(app, n))]));

/* ---------- On the sale being prepared ---------- */

test("the three reported invoices and the new one all get the new name; nothing else about them changes", async () => {
  const { app, productId } = await johnWithThreeDebts();
  const numbers = ["INV-000001", "INV-000002", "INV-000003", "INV-000004", "INV-000005", "INV-000006"];
  const before = snapshot(app, numbers);
  reportAndRename(app, productId);

  // The reported invoices stay on the sale (they are not dropped when only the name changes) and the box offers the rename.
  assert.equal(app.api.getSale().debts.length, 3);
  const box = app.field("renameReported");
  assert.equal(box.hidden, false);
  assert.match(box.innerHTML, /Also update the customer name on all reported invoices/);
  assert.match(box.innerHTML, /INV-000001, INV-000002, INV-000003/);
  assert.doesNotMatch(box.innerHTML, /INV-000004|INV-000005|INV-000006/, "only the invoices that are really reported are named");

  app.api.setRenameReported(true);
  assert.deepEqual(plain(app.api.validateSale()), []);
  await app.api.completeSale();
  assert.equal(app.api.getSale().items.length, 0, "the sale was completed");

  const fresh = last(app);
  assert.equal(fresh.invoiceNumber, "INV-000007");
  assert.equal(fresh.customer.name, "John - Mercedes");
  for (const n of ["INV-000001", "INV-000002", "INV-000003"]) {
    assert.equal(byNumber(app, n).customer.name, "John - Mercedes", n);
    assert.deepEqual(withoutName(byNumber(app, n)), withoutName(before[n]), n + ": only the customer name differs (id, number, items, payments, deliveries, totals, customer id/phone)");
    assert.equal(byNumber(app, n).customer.id, before[n].customer.id);
  }
  // Not reported, or another customer: untouched, whatever their name.
  for (const n of ["INV-000004", "INV-000005", "INV-000006"]) assert.deepEqual(plain(byNumber(app, n)), before[n], n + " is not touched");
  // The relationships are the same, and nothing was reported twice: three records, one per source.
  const transfers = plain(app.api.getState().debtTransfers);
  assert.equal(transfers.length, 3);
  assert.deepEqual(transfers.map((x) => [x.sourceInvoiceNumber, x.targetInvoiceNumber, x.amount]), [["INV-000001", "INV-000007", 20000], ["INV-000002", "INV-000007", 10000], ["INV-000003", "INV-000007", 30000]]);
  assert.ok(transfers.every((x) => x.targetInvoiceId === fresh.id && byNumber(app, x.sourceInvoiceNumber).id === x.sourceInvoiceId), "the same links, to the same invoices");
  assert.deepEqual(plain(fresh.carriedForward.map((l) => l.sourceInvoiceNumber)), ["INV-000001", "INV-000002", "INV-000003"]);
  // The balances moved once: 20,000 + 10,000 + 30,000 + the new piece.
  assert.equal(pay(app, fresh).due, 61000);
  for (const n of ["INV-000001", "INV-000002", "INV-000003"]) assert.equal(pay(app, byNumber(app, n)).remaining, 0, n + " is carried, not owed twice");
  // And it was saved, not only shown.
  const stored = (await app.api.db.loadAll()).invoices;
  assert.deepEqual(plain(stored.filter((i) => i.customer.name === "John - Mercedes").map((i) => i.invoiceNumber)).sort(), ["INV-000001", "INV-000002", "INV-000003", "INV-000007"]);
  assert.equal(app.api.Validation.ledgerProblems(stored, (await app.api.db.loadAll()).debtTransfers).length, 0);
});

test("one reported invoice: only that one is renamed", async () => {
  const { app, productId } = await johnWithThreeDebts();
  assert.equal(app.api.addToSale(productId, "1", "piece").ok, true);
  Object.assign(app.api.getSale().customer, { name: "John", phone: PHONE });
  app.api.onCustomerSettled();
  assert.equal(app.api.addDebtToSale([reportAll(app)[1]]).error, undefined);
  typeName(app, "John - Mercedes");
  assert.match(app.field("renameReported").innerHTML, /INV-000002/);
  app.api.setRenameReported(true);
  await app.api.completeSale();
  assert.deepEqual(invoices(app).filter((i) => i.customer.name === "John - Mercedes").map((i) => i.invoiceNumber), ["INV-000002", "INV-000007"]);
  assert.equal(byNumber(app, "INV-000001").customer.name, "John");
  assert.equal(byNumber(app, "INV-000003").customer.name, "John");
});

test("declining: the sale waits for a decision, nothing is renamed, nothing is dropped, nothing is saved", async () => {
  const { app, productId } = await johnWithThreeDebts();
  const before = plain(invoices(app));
  reportAndRename(app, productId);

  const problems = plain(app.api.validateSale());
  assert.equal(problems.length, 1);
  assert.match(problems[0], /“John” to “John - Mercedes”/);
  assert.match(problems[0], /INV-000001, INV-000002, INV-000003/);
  await app.api.completeSale();
  assert.equal(invoices(app).length, 6, "no invoice was made");
  assert.deepEqual(plain(invoices(app)), before, "no invoice was touched");
  assert.equal(app.api.getSale().debts.length, 3, "the reported invoices are still on the sale");
  assert.equal(app.api.getState().debtTransfers.length, 0);

  // Putting the name back is enough: the sale completes exactly as before and the box goes away.
  typeName(app, "John");
  assert.equal(app.field("renameReported").hidden, true);
  assert.deepEqual(plain(app.api.validateSale()), []);
  await app.api.completeSale();
  assert.equal(last(app).customer.name, "John");
  assert.equal(last(app).carriedForward.length, 3);
  for (const n of ["INV-000001", "INV-000002", "INV-000003"]) assert.equal(byNumber(app, n).customer.name, "John");
});

test("declining by removing the reported invoices: the new name is simply the new invoice's name", async () => {
  const { app, productId } = await johnWithThreeDebts();
  const before = plain(invoices(app));
  reportAndRename(app, productId);
  for (const l of reportAll(app)) app.api.removeDebtFromSale(l.sourceInvoiceId);
  assert.equal(app.api.getSale().debts.length, 0);
  assert.equal(app.field("renameReported").hidden, true, "nothing is reported any more: nothing to rename");
  await app.api.completeSale();
  assert.equal(last(app).customer.name, "John - Mercedes");
  assert.deepEqual(plain(invoices(app).slice(0, 6)), before, "the six invoices that existed are unchanged");
  assert.equal(app.api.getState().debtTransfers.length, 0);
});

test("the box ticked and unticked: only the last choice counts", async () => {
  const { app, productId } = await johnWithThreeDebts();
  reportAndRename(app, productId);
  app.api.setRenameReported(true);
  app.api.setRenameReported(false);
  assert.equal(app.api.validateSale().length, 1, "unticked again: the sale waits for the decision");
  app.api.setRenameReported(true);
  assert.equal(app.api.validateSale().length, 0);
});

test("the name changed more than once: the invoices get the last name, never an earlier one", async () => {
  const { app, productId } = await johnWithThreeDebts();
  reportAndRename(app, productId, "John - M");
  typeName(app, "John - Mercedes");
  typeName(app, "John - Mercedes 2");
  assert.equal(app.api.getSale().debts.length, 3, "still reported after every change");
  app.api.setRenameReported(true);
  await app.api.completeSale();
  for (const n of ["INV-000001", "INV-000002", "INV-000003", "INV-000007"]) assert.equal(byNumber(app, n).customer.name, "John - Mercedes 2", n);
});

test("a typo in the new name and then the same name with different capitals is still a rename, not a different customer", async () => {
  const { app, productId } = await johnWithThreeDebts();
  reportAndRename(app, productId, "JOHN");   // the same name, only the capitals: nothing to rename at all
  assert.equal(app.field("renameReported").hidden, true);
  assert.equal(app.api.getSale().debts.length, 3);
  assert.deepEqual(plain(app.api.validateSale()), []);
});

test("the name AND phone of another existing customer are another customer: the reported invoices come off, as before", async () => {
  const { app, productId } = await johnWithThreeDebts();
  const before = plain(invoices(app));
  reportAndRename(app, productId, "John - Mercedes");
  Object.assign(app.api.getSale().customer, { name: "Karim Benali", phone: "0661 00 00 01" });
  app.api.onCustomerTyped("name");
  app.api.renderSaleDebts();
  assert.deepEqual(plain(app.api.getSale().debts), []);
  assert.equal(app.api.getSale().reported, null);
  assert.equal(app.field("renameReported").hidden, true);
  assert.deepEqual(plain(invoices(app)), before);
});

test("picking another existing customer from the list is another customer: the reported invoices come off", async () => {
  const { app, productId } = await johnWithThreeDebts();
  reportAndRename(app, productId, "John - Mercedes");
  const karim = app.api.Debt.directory(app.api.getState().invoices, app.api.getState().debtTransfers).find((g) => g.name === "Karim Benali");
  app.api.pickCustomer(karim.keys[0]);
  app.api.renderSaleDebts();
  assert.deepEqual(plain(app.api.getSale().debts), []);
  assert.equal(app.field("renameReported").hidden, true);
});

test("a name that is exactly another existing customer's name and phone is another customer, not a correction", async () => {
  const ctx = await johnWithThreeDebts();
  const { app, productId } = ctx;
  await sell(app, productId, { name: "John - Mercedes", qty: "1" });   // a customer who already has that name AND John's phone
  const before = plain(invoices(app));
  assert.equal(app.api.addToSale(productId, "1", "piece").ok, true);
  Object.assign(app.api.getSale().customer, { name: "John", phone: PHONE });
  app.api.onCustomerSettled();
  assert.equal(app.api.addDebtToSale(reportAll(app)).error, undefined);
  typeName(app, "John - Mercedes");
  // That name belongs to an existing customer with this phone: the reported invoices can not follow it.
  assert.equal(app.field("renameReported").hidden, true);
  assert.deepEqual(plain(invoices(app)), before);
});

test("a rename needs a real name: while the field is empty the sale waits, and walk-in is never written on the reported invoices", async () => {
  const { app, productId } = await johnWithThreeDebts();
  const before = plain(invoices(app));
  reportAndRename(app, productId, "");   // the field was emptied to type another name
  assert.equal(app.api.reportedNameChange(), null, "an empty name is not a rename");
  assert.equal(app.api.getSale().debts.length, 3, "the reported invoices are not dropped while the person is typing");
  app.api.setRenameReported(true);
  const problems = plain(app.api.validateSale());
  assert.equal(problems.length, 1);
  assert.match(problems[0], /name is empty/);
  await app.api.completeSale();
  assert.deepEqual(plain(invoices(app)), before, "nothing was saved or renamed");
  typeName(app, "J");
  typeName(app, "John - Mercedes");
  app.api.setRenameReported(true);
  assert.deepEqual(plain(app.api.validateSale()), []);
  await app.api.completeSale();
  assert.equal(byNumber(app, "INV-000003").customer.name, "John - Mercedes");
});

test("a reported invoice that was edited, and one that is partly paid, keep their history when renamed", async () => {
  const { app, productId } = await johnWithThreeDebts();
  const target = byNumber(app, "INV-000002");
  // The partly paid one gets one more payment before it is reported.
  assert.equal((await app.api.addPayment(target.id, "1000", "Cash", "Amine")).error, undefined);
  const edited = plain(byNumber(app, "INV-000002"));
  assert.equal(edited.payments.length, 2);
  reportAndRename(app, productId);
  app.api.setRenameReported(true);
  await app.api.completeSale();
  const after = byNumber(app, "INV-000002");
  assert.deepEqual(plain(after.payments), edited.payments);
  assert.equal(after.customer.name, "John - Mercedes");
  assert.equal(pay(app, after).remaining, 0);
});

test("two linked invoices: reporting an invoice that itself carries an older one renames the whole chain, so the books stay consistent", async () => {
  const { app, productId } = await shop();
  const a = await sell(app, productId, { name: "John", qty: "10" });                                                         // INV-000001: 10,000 owed
  const b = await sell(app, productId, { name: "John", qty: "2", debts: [{ sourceInvoiceId: a.id, amount: 10000 }] });       // INV-000002 carries INV-000001
  assert.equal(pay(app, byNumber(app, "INV-000002")).due, 12000);
  assert.equal(app.api.addToSale(productId, "1", "piece").ok, true);
  Object.assign(app.api.getSale().customer, { name: "John", phone: PHONE });
  app.api.onCustomerSettled();
  assert.equal(app.api.addDebtToSale([{ sourceInvoiceId: b.id, amount: 12000 }]).error, undefined);
  typeName(app, "John - Mercedes");
  assert.match(app.field("renameReported").innerHTML, /INV-000001, INV-000002/, "the invoice behind the reported one is part of the link");
  app.api.setRenameReported(true);
  await app.api.completeSale();
  assert.deepEqual(invoices(app).map((i) => i.customer.name), ["John - Mercedes", "John - Mercedes", "John - Mercedes"]);
  const all = await app.api.db.loadAll();
  assert.equal(app.api.Validation.ledgerProblems(all.invoices, all.debtTransfers).length, 0);
});

test("a refused save (the database fails) renames nothing: the invoices, the ledger and the counter stay as they were", async () => {
  const { app, productId } = await johnWithThreeDebts();
  const before = plain(invoices(app));
  const counter = app.api.getState().counter;
  reportAndRename(app, productId);
  app.api.setRenameReported(true);
  const real = app.api.db.commitChanges;
  app.api.db.commitChanges = async () => { throw new Error("disk full"); };
  await app.api.completeSale();
  app.api.db.commitChanges = real;
  assert.deepEqual(plain(invoices(app)), before);
  assert.equal(app.api.getState().counter, counter);
  assert.equal(app.api.getState().debtTransfers.length, 0);
  const stored = await app.api.db.loadAll();
  assert.deepEqual(plain(stored.invoices.map((i) => i.customer.name)).sort(), before.map((i) => i.customer.name).sort());
  // And once the disk works again, the same sale still completes with the rename.
  await app.api.completeSale();
  assert.equal(byNumber(app, "INV-000001").customer.name, "John - Mercedes");
});

/* ---------- On a saved invoice being edited ---------- */

async function savedWithThreeReported() {
  const ctx = await johnWithThreeDebts();
  const { app, productId } = ctx;
  assert.equal(app.api.addToSale(productId, "1", "piece").ok, true);
  Object.assign(app.api.getSale().customer, { name: "John", phone: PHONE });
  app.api.onCustomerSettled();
  assert.equal(app.api.addDebtToSale(reportAll(app)).error, undefined);
  await app.api.completeSale();
  return { ...ctx, saved: last(app) };
}

test("editing the saved invoice: the box appears, the new name goes to the reported invoices only when ticked", async () => {
  const { app, saved } = await savedWithThreeReported();
  const before = snapshot(app, ["INV-000001", "INV-000002", "INV-000003", "INV-000004", "INV-000005", "INV-000006"]);
  assert.equal(app.api.startEditInvoice(saved.id).error, undefined);
  assert.equal(app.field("renameReported").hidden, true, "nothing changed yet");
  app.api.getSale().customer.name = "John - Mercedes";
  app.api.renderSaleDebts();
  assert.equal(app.field("renameReported").hidden, false);
  assert.match(app.field("renameReported").innerHTML, /INV-000001, INV-000002, INV-000003/);

  app.api.setRenameReported(true);
  assert.equal(app.api.editPlan().error, undefined);
  await app.api.saveInvoiceEdit();
  assert.equal(app.api.getInvoiceEdit(), null, "the edit was saved");
  for (const n of ["INV-000001", "INV-000002", "INV-000003", "INV-000007"]) assert.equal(byNumber(app, n).customer.name, "John - Mercedes", n);
  for (const n of ["INV-000001", "INV-000002", "INV-000003"]) assert.deepEqual(withoutName(byNumber(app, n)), withoutName(before[n]), n);
  for (const n of ["INV-000004", "INV-000005", "INV-000006"]) assert.deepEqual(plain(byNumber(app, n)), before[n], n + " is not touched");
  assert.equal(app.api.getState().debtTransfers.length, 3, "the relationships are still the same three");
  const all = await app.api.db.loadAll();
  assert.equal(app.api.Validation.ledgerProblems(all.invoices, all.debtTransfers).length, 0);
});

test("editing and declining: the invoice alone is renamed when the books allow it, the reported invoices are left exactly as they were", async () => {
  // John's earlier invoices share a customer id, so the renamed invoice stays in his group without touching them.
  const { app, saved } = await savedWithThreeReported();
  const before = snapshot(app, ["INV-000001", "INV-000002", "INV-000003", "INV-000004", "INV-000005", "INV-000006"]);
  assert.equal(app.api.startEditInvoice(saved.id).error, undefined);
  app.api.getSale().customer.name = "John - Mercedes";
  app.api.renderSaleDebts();
  assert.equal(app.api.getSale().renameReported, false);
  await app.api.saveInvoiceEdit();
  assert.equal(byNumber(app, "INV-000007").customer.name, "John - Mercedes");
  for (const n of Object.keys(before)) assert.deepEqual(plain(byNumber(app, n)), before[n], n);
  assert.equal(app.api.getState().debtTransfers.length, 3);
});

test("editing without a shared customer id: the invoice can not leave the customer its reported invoice belongs to, and the person is told what to do", async () => {
  const { app, productId } = await shop();
  const a = await sell(app, productId, { name: "Mona", qty: "5" });   // the only invoice of this customer: no customer id yet
  const b = await sell(app, productId, { name: "Mona", qty: "1", debts: [{ sourceInvoiceId: a.id, amount: 5000 }] });
  assert.equal(a.customer.id, undefined);
  assert.equal(app.api.startEditInvoice(b.id).error, undefined);
  app.api.getSale().customer.name = "Mona - Atelier";
  app.api.renderSaleDebts();
  assert.match(app.field("renameReported").innerHTML, /INV-000001/);
  const refused = app.api.editPlan();
  assert.match(refused.error, /still carry the old name/);
  assert.match(refused.error, /INV-000001/);
  await app.api.saveInvoiceEdit();
  assert.equal(byNumber(app, "INV-000002").customer.name, "Mona", "nothing was saved");
  assert.equal(byNumber(app, "INV-000001").customer.name, "Mona");

  app.api.setRenameReported(true);
  await app.api.saveInvoiceEdit();
  assert.equal(byNumber(app, "INV-000002").customer.name, "Mona - Atelier");
  assert.equal(byNumber(app, "INV-000001").customer.name, "Mona - Atelier");
  const all = await app.api.db.loadAll();
  assert.equal(app.api.Validation.ledgerProblems(all.invoices, all.debtTransfers).length, 0);
});

test("editing again later: the name can be changed once more, and back, with the same box", async () => {
  const { app, saved } = await savedWithThreeReported();
  for (const name of ["John - Mercedes", "John - Mercedes 2", "John"]) {
    assert.equal(app.api.startEditInvoice(saved.id).error, undefined);
    app.api.getSale().customer.name = name;
    app.api.renderSaleDebts();
    app.api.setRenameReported(true);
    await app.api.saveInvoiceEdit();
    for (const n of ["INV-000001", "INV-000002", "INV-000003", "INV-000007"]) assert.equal(byNumber(app, n).customer.name, name, name + " on " + n);
  }
  assert.equal(byNumber(app, "INV-000004").customer.name, "John");
  assert.equal(byNumber(app, "INV-000005").customer.name, "John");
});

test("the box is not shown for an invoice that has no link to others, and the tick never leaks into another edit", async () => {
  const { app } = await johnWithThreeDebts();
  const lone = byNumber(app, "INV-000004");
  assert.equal(app.api.startEditInvoice(lone.id).error, undefined);
  app.api.getSale().customer.name = "John - Mercedes";
  app.api.renderSaleDebts();
  assert.equal(app.field("renameReported").hidden, true);
  app.api.endEdit();
  const linked = byNumber(app, "INV-000001");
  assert.equal(app.api.startEditInvoice(linked.id).error, undefined);
  assert.equal(app.api.getSale().renameReported, false, "an edit always starts with the box unticked");
});

test("an edit that changes only the address never touches the names or phones of the linked invoices, even with the box ticked", async () => {
  const { app, saved } = await savedWithThreeReported();
  const before = plain(invoices(app));
  assert.equal(app.api.startEditInvoice(saved.id).error, undefined);
  app.api.getSale().renameReported = true;
  app.api.getSale().customer.address = "Sétif";
  await app.api.saveInvoiceEdit();
  assert.equal(byNumber(app, "INV-000007").customer.address, "Sétif");
  for (const n of ["INV-000001", "INV-000002", "INV-000003"]) {
    assert.equal(byNumber(app, n).customer.address, "Sétif", n);
    assert.equal(byNumber(app, n).customer.name, "John", n);
    assert.equal(byNumber(app, n).customer.phone, before.find((i) => i.invoiceNumber === n).customer.phone, n);
  }
  assert.deepEqual(plain(invoices(app).slice(3, 6)), before.slice(3, 6), "the invoices that are not linked are not touched");
});

/* ---------- The helpers ---------- */

test("Debt.linkedInvoiceIds follows the real links only, in both directions, and Debt.renamedInvoices changes the name and nothing else", async () => {
  const { app } = await savedWithThreeReported();
  const { Debt } = app.api;
  const s = app.api.getState();
  const ids = (n) => plain(Debt.linkedInvoiceIds([byNumber(app, n).id], s.invoices, s.debtTransfers).map((id) => s.invoices.find((i) => i.id === id).invoiceNumber));
  assert.deepEqual(ids("INV-000007"), ["INV-000001", "INV-000002", "INV-000003", "INV-000007"]);
  assert.deepEqual(ids("INV-000001"), ["INV-000001", "INV-000007", "INV-000002", "INV-000003"].sort(), "from a source: the invoice it was reported into, and what was reported with it");
  assert.deepEqual(ids("INV-000004"), ["INV-000004"], "no link: only itself, even though the name is the same");
  assert.deepEqual(plain(Debt.linkedInvoiceIds(["nope"], s.invoices, s.debtTransfers)), []);

  const copies = Debt.renamedInvoices([byNumber(app, "INV-000001").id, byNumber(app, "INV-000004").id], s.invoices, "John");
  assert.deepEqual(plain(copies.map((i) => i.invoiceNumber)), [], "an invoice that already has the name is left out");
  const [one] = Debt.renamedInvoices([byNumber(app, "INV-000001").id], s.invoices, "Zed");
  assert.equal(one.customer.name, "Zed");
  assert.deepEqual(withoutName(one), withoutName(byNumber(app, "INV-000001")));
  assert.notEqual(one, byNumber(app, "INV-000001"), "a copy: the invoice in memory is not edited behind the database's back");
  assert.equal(byNumber(app, "INV-000001").customer.name, "John");
});

test("the three languages have the new texts", () => {
  const { loadProductApi } = require("./helpers");
  for (const lang of ["en", "fr", "ar"]) {
    const { api } = loadProductApi();
    api.applyData({ products: [], invoices: [], settings: { ...api.DEFAULT_SETTINGS, language: lang }, counter: 0, lastSaved: "" });
    for (const key of ["debt.renameLabel", "debt.renameHint", "debt.renameNeeded", "debt.renameNoName", "debt.renameLinkedAria"]) {
      const text = api.t(key, { from: "A", to: "B", numbers: "INV-1" });
      assert.notEqual(text, key, lang + " " + key);
    }
    assert.match(api.t("debt.renameHint", { from: "A", to: "B", numbers: "INV-1" }), /A[\s\S]*B[\s\S]*INV-1/);
  }
});

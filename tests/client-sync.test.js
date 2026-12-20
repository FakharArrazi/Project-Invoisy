"use strict";

// The client's details (name, phone, address) can be written on the invoices linked to a sale / an invoice through carried debt, the same
// way the name already could (tests/reported-rename.test.js): the person sees which details changed and chooses "update all" or "keep
// the changes only on the current invoice". Only the details that changed are written, an empty box never erases what is on record, the
// links and the money are untouched, and another client with the same name is never reached. Runs the real page scripts against a
// disposable IndexedDB.
const test = require("node:test");
const assert = require("node:assert/strict");
const { sampleProduct } = require("./helpers/modules");
const { loadApp } = require("./helpers/app");

const plain = (x) => JSON.parse(JSON.stringify(x));
const A = { name: "John", phone: "0550000000", address: "Annaba" };
const NEW = { name: "John Mercedes", phone: "0661234567", address: "Alger" };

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

// A sale for `who` (name, phone, address); `debts` are reported onto it first (the client is recognised by the exact name and phone).
async function sell(app, productId, who, { qty = "1", paid, debts = [] } = {}) {
  assert.equal(app.api.addToSale(productId, qty, "piece").ok, true);
  Object.assign(app.api.getSale().customer, { name: who.name, phone: who.phone || "", address: who.address || "" });
  if (paid !== undefined) app.api.getSale().paidValue = paid;
  if (debts.length) {
    app.api.onCustomerSettled();
    const r = app.api.addDebtToSale(debts);
    assert.equal(r.error, undefined, r.error);
  }
  await app.api.completeSale();
  return last(app);
}

// The example of the feature: John (0550000000, Annaba) has INV-000001 (20,000 owed), INV-000002 (reports it, 5,000 paid) and INV-000003
// (reports that one). Around them, never to be touched: INV-000004 another John (another phone, Oran), INV-000005 a third John (no phone,
// Oran), INV-000006 the same John, same phone, NOT linked to the others, INV-000007 another customer.
async function johnChain() {
  const ctx = await shop();
  const { app, productId } = ctx;
  const one = await sell(app, productId, A, { qty: "20" });
  const two = await sell(app, productId, A, { qty: "10", paid: "5000", debts: [{ sourceInvoiceId: one.id, amount: 20000 }] });
  await sell(app, productId, A, { qty: "5", debts: [{ sourceInvoiceId: two.id, amount: pay(app, two).remaining }] });
  await sell(app, productId, { name: "John", phone: "0770999999", address: "Oran" }, { qty: "2" });
  await sell(app, productId, { name: "John", phone: "", address: "Oran" }, { qty: "1" });
  await sell(app, productId, A, { qty: "1" });
  await sell(app, productId, { name: "Karim Benali", phone: "0661000001", address: "Blida" }, { qty: "3" });
  return ctx;
}
const CHAIN = ["INV-000001", "INV-000002", "INV-000003"];
const OTHERS = ["INV-000004", "INV-000005", "INV-000006", "INV-000007"];
const snapshot = (app, numbers) => Object.fromEntries(numbers.map((n) => [n, plain(byNumber(app, n))]));

// Everything about an invoice except the client's details that can be synchronised.
const withoutDetails = (inv) => { const copy = plain(inv); for (const f of ["name", "phone", "address"]) delete copy.customer[f]; return copy; };
const details = (inv) => ({ name: inv.customer.name, phone: inv.customer.phone, address: inv.customer.address });

// A new sale for John reporting the last invoice of the chain (which carries the two before it).
function newSaleReporting(app, productId, typed = A) {
  assert.equal(app.api.addToSale(productId, "1", "piece").ok, true);
  Object.assign(app.api.getSale().customer, { name: A.name, phone: A.phone, address: A.address });
  app.api.onCustomerSettled();
  const three = byNumber(app, "INV-000003");
  const added = app.api.addDebtToSale([{ sourceInvoiceId: three.id, amount: pay(app, three).remaining }]);
  assert.equal(added.error, undefined, added.error);
  return type(app, typed);
}
function type(app, typed) {
  const customer = app.api.getSale().customer;
  for (const field of ["name", "phone", "address"]) {
    if (field in typed) { customer[field] = typed[field]; app.api.onCustomerTyped(field); }
  }
  app.api.renderSaleDebts();
}
const panel = (app) => app.field("renameReported");

// A saved invoice opened for editing, with the client's details typed.
function editing(app, number, typed) {
  assert.equal(app.api.startEditInvoice(byNumber(app, number).id).error, undefined);
  type(app, typed);
}

/* ---------- The details that changed, on a sale being prepared ---------- */

test("1. only the name changes: every linked invoice gets the new name and keeps its phone and address", async () => {
  const { app, productId } = await johnChain();
  const before = snapshot(app, [...CHAIN, ...OTHERS]);
  newSaleReporting(app, productId, { name: NEW.name });
  assert.equal(panel(app).hidden, false);
  assert.match(panel(app).innerHTML, /Client information has changed/);
  assert.match(panel(app).innerHTML, /Name:<\/strong> John → John Mercedes/);
  assert.match(panel(app).innerHTML, /Also update the customer name on all reported invoices/);
  assert.match(panel(app).innerHTML, /INV-000001, INV-000002, INV-000003/);
  app.api.setRenameReported(true);
  await app.api.completeSale();
  const fresh = last(app);
  assert.equal(fresh.invoiceNumber, "INV-000008");
  assert.deepEqual(details(fresh), { name: NEW.name, phone: A.phone, address: A.address });
  for (const n of CHAIN) assert.deepEqual(details(byNumber(app, n)), { name: NEW.name, phone: A.phone, address: A.address }, n);
  for (const n of OTHERS) assert.deepEqual(plain(byNumber(app, n)), before[n], n + " is not touched");
});

test("2. only the phone changes: the phone is written on the linked invoices, the name and address are not touched", async () => {
  const { app, productId } = await johnChain();
  newSaleReporting(app, productId, { phone: NEW.phone });
  assert.match(panel(app).innerHTML, /Phone:<\/strong> 0550000000 → 0661234567/);
  assert.doesNotMatch(panel(app).innerHTML, /Name:<\/strong>|Address:<\/strong>/, "only what changed is listed");
  assert.match(panel(app).innerHTML, /Also update the client information on all reported invoices/);
  app.api.setRenameReported(true);
  await app.api.completeSale();
  for (const inv of [...CHAIN.map((n) => byNumber(app, n)), last(app)]) assert.deepEqual(details(inv), { name: "John", phone: NEW.phone, address: "Annaba" }, inv.invoiceNumber);
  assert.equal(byNumber(app, "INV-000006").customer.phone, A.phone, "the same client's invoice that is not linked is not touched");
  const all = await app.api.db.loadAll();
  assert.equal(app.api.Validation.ledgerProblems(all.invoices, all.debtTransfers).length, 0);
});

test("3. a phone number added for the first time (the client had none) is written on the linked invoices; no phone is needed to recognise the client", async () => {
  const { app, productId } = await shop();
  const mona = { name: "Mona", phone: "", address: "Sétif" };
  const first = await sell(app, productId, mona, { qty: "5" });
  // Recognised by picking her from the list: there is no phone to recognise her by.
  assert.equal(app.api.addToSale(productId, "1", "piece").ok, true);
  Object.assign(app.api.getSale().customer, { name: "Mona", phone: "", address: "" });
  app.api.onCustomerSettled();
  const group = app.api.Debt.directory(app.api.getState().invoices, app.api.getState().debtTransfers).find((g) => g.name === "Mona");
  app.api.pickCustomer(group.keys[0]);
  assert.equal(app.api.addDebtToSale([{ sourceInvoiceId: first.id, amount: 5000 }]).error, undefined);
  type(app, { phone: "0661234567" });
  assert.match(panel(app).innerHTML, /Phone:<\/strong> \(empty\) → 0661234567/);
  app.api.setRenameReported(true);
  await app.api.completeSale();
  assert.equal(byNumber(app, "INV-000001").customer.phone, "0661234567");
  assert.equal(last(app).customer.phone, "0661234567");
  assert.equal(byNumber(app, "INV-000001").customer.name, "Mona");
  assert.equal(byNumber(app, "INV-000001").customer.address, "Sétif");
  const all = await app.api.db.loadAll();
  assert.equal(app.api.Validation.ledgerProblems(all.invoices, all.debtTransfers).length, 0);
});

test("4. only the address changes", async () => {
  const { app, productId } = await johnChain();
  newSaleReporting(app, productId, { address: NEW.address });
  assert.match(panel(app).innerHTML, /Address:<\/strong> Annaba → Alger/);
  app.api.setRenameReported(true);
  await app.api.completeSale();
  for (const inv of [...CHAIN.map((n) => byNumber(app, n)), last(app)]) assert.deepEqual(details(inv), { name: "John", phone: A.phone, address: "Alger" }, inv.invoiceNumber);
});

test("5. name, phone and address together: all three are listed and all three are written", async () => {
  const { app, productId } = await johnChain();
  const before = snapshot(app, [...CHAIN, ...OTHERS]);
  newSaleReporting(app, productId, NEW);
  const html = panel(app).innerHTML;
  assert.match(html, /Name:<\/strong> John → John Mercedes/);
  assert.match(html, /Phone:<\/strong> 0550000000 → 0661234567/);
  assert.match(html, /Address:<\/strong> Annaba → Alger/);
  assert.match(html, /INV-000001, INV-000002, INV-000003/);
  app.api.setRenameReported(true);
  assert.deepEqual(plain(app.api.validateSale()), []);
  await app.api.completeSale();
  for (const inv of [...CHAIN.map((n) => byNumber(app, n)), last(app)]) assert.deepEqual(details(inv), NEW, inv.invoiceNumber);
  for (const n of CHAIN) assert.deepEqual(withoutDetails(byNumber(app, n)), withoutDetails(before[n]), n + ": nothing but the details differs");
  for (const n of OTHERS) assert.deepEqual(plain(byNumber(app, n)), before[n], n);
});

test("6. other clients with the same name are never reached", async () => {
  const { app, productId } = await johnChain();
  const before = snapshot(app, OTHERS);
  newSaleReporting(app, productId, NEW);
  app.api.setRenameReported(true);
  await app.api.completeSale();
  assert.deepEqual(details(byNumber(app, "INV-000004")), { name: "John", phone: "0770999999", address: "Oran" }, "another John: another phone");
  assert.deepEqual(details(byNumber(app, "INV-000005")), { name: "John", phone: "", address: "Oran" }, "a third John: no phone");
  for (const n of OTHERS) assert.deepEqual(plain(byNumber(app, n)), before[n], n);
  // and the other way round: changing the other John changes nothing of the first one's invoices
  const second = await johnChain();
  assert.equal(second.app.api.addToSale(second.productId, "1", "piece").ok, true);
  Object.assign(second.app.api.getSale().customer, { name: "John", phone: "0770999999", address: "Oran" });
  second.app.api.onCustomerSettled();
  const other = byNumber(second.app, "INV-000004");
  assert.equal(second.app.api.addDebtToSale([{ sourceInvoiceId: other.id, amount: pay(second.app, other).remaining }]).error, undefined);
  type(second.app, { phone: "0555555555", address: "Constantine" });
  second.app.api.setRenameReported(true);
  const chainBefore = snapshot(second.app, [...CHAIN, "INV-000005", "INV-000006", "INV-000007"]);
  await second.app.api.completeSale();
  assert.deepEqual(details(byNumber(second.app, "INV-000004")), { name: "John", phone: "0555555555", address: "Constantine" });
  for (const n of Object.keys(chainBefore)) assert.deepEqual(plain(byNumber(second.app, n)), chainBefore[n], n);
});

test("7. the reporting relationships, the money and the history are exactly as they were", async () => {
  const { app, productId } = await johnChain();
  const before = snapshot(app, CHAIN);
  const transfers = plain(app.api.getState().debtTransfers);
  const owing = Object.fromEntries(CHAIN.map((n) => [n, plain(pay(app, byNumber(app, n)))]));
  newSaleReporting(app, productId, NEW);
  app.api.setRenameReported(true);
  await app.api.completeSale();
  const fresh = last(app);
  const after = plain(app.api.getState().debtTransfers);
  assert.deepEqual(after.slice(0, transfers.length), transfers, "the old ledger records are the very same");
  assert.equal(after.length, transfers.length + 1, "one new record: the invoice reported onto the new sale");
  for (const n of CHAIN) {
    const now = byNumber(app, n);
    assert.deepEqual(withoutDetails(now), withoutDetails(before[n]), n);
    assert.equal(now.id, before[n].id);
    assert.equal(now.invoiceNumber, before[n].invoiceNumber);
    assert.equal(now.date, before[n].date);
    assert.deepEqual(plain(now.items), before[n].items);
    assert.deepEqual(plain(now.payments), before[n].payments);
    assert.deepEqual(plain(now.carriedForward || []), before[n].carriedForward || []);
    assert.equal(now.customer.id, before[n].customer.id, "the client keeps its identity: no new client is made");
    // INV-000001 and INV-000002 were already carried forward: their money is exactly as it was. INV-000003 is the invoice reported onto
    // the new sale: it is carried forward by that (its 30,000 move to the new invoice, once), and nothing else about its money changes.
    const money = plain(pay(app, now));
    if (n === "INV-000003") {
      assert.equal(money.remaining + money.transferredOut, owing[n].remaining, n + ": the balance moved once, not twice");
      assert.equal(money.transferredOut, 30000);
      assert.equal(money.paid, owing[n].paid);
      assert.equal(money.due, owing[n].due);
      assert.equal(money.carried, owing[n].carried);
    } else {
      assert.deepEqual(money, owing[n], n + ": paid and remaining are unchanged");
    }
  }
  assert.equal(fresh.carriedForward.length, 1);
  assert.equal(fresh.carriedForward[0].sourceInvoiceNumber, "INV-000003");
  const ids = new Set(invoices(app).map((i) => i.id));
  assert.equal(ids.size, invoices(app).length, "no invoice was made twice");
  assert.equal(invoices(app).length, 8);
  const stored = await app.api.db.loadAll();
  assert.equal(app.api.Validation.ledgerProblems(stored.invoices, stored.debtTransfers).length, 0);
  assert.deepEqual(plain(stored.invoices.find((i) => i.invoiceNumber === "INV-000002").payments), before["INV-000002"].payments);
});

test("8. keeping the changes only on the current invoice leaves every other invoice as it was", async () => {
  const { app, productId } = await johnChain();
  const before = snapshot(app, [...CHAIN, ...OTHERS]);
  newSaleReporting(app, productId, NEW);
  app.api.setKeepHere(true);
  assert.equal(app.api.getSale().renameReported, false);
  assert.match(panel(app).innerHTML, /id="renameKeepBox" checked/);
  assert.deepEqual(plain(app.api.validateSale()), [], "a decision was made");
  await app.api.completeSale();
  assert.equal(invoices(app).length, 8);
  assert.deepEqual(details(last(app)), NEW, "the current invoice has the new details");
  for (const n of [...CHAIN, ...OTHERS]) assert.deepEqual(plain(byNumber(app, n)), before[n], n);
  assert.equal(last(app).carriedForward.length, 1, "the reported invoice is still reported");
  const all = await app.api.db.loadAll();
  assert.equal(app.api.Validation.ledgerProblems(all.invoices, all.debtTransfers).length, 0);
});

test("8b. a client with no customer id yet can not leave its reported invoices behind: the sale says so and nothing is saved", async () => {
  const { app, productId } = await shop();
  const lina = { name: "Lina", phone: "0662000001", address: "Batna" };
  const first = await sell(app, productId, lina, { qty: "4" });   // the only invoice of this client: no customer id yet
  assert.equal(first.customer.id, undefined);
  assert.equal(app.api.addToSale(productId, "1", "piece").ok, true);
  Object.assign(app.api.getSale().customer, lina);
  app.api.onCustomerSettled();
  assert.equal(app.api.addDebtToSale([{ sourceInvoiceId: first.id, amount: 4000 }]).error, undefined);
  type(app, { phone: "0662999999" });
  app.api.setKeepHere(true);
  await app.api.completeSale();
  assert.equal(invoices(app).length, 1, "nothing was saved");
  assert.match(app.field("saleError").textContent, /no longer match the client of the reported invoices \(INV-000001\)/);
  assert.equal(app.api.getSale().debts.length, 1, "the reported invoice is still on the sale");
  assert.deepEqual(details(byNumber(app, "INV-000001")), lina);
  // updating them too is the way through
  app.api.setRenameReported(true);
  await app.api.completeSale();
  assert.equal(invoices(app).length, 2);
  assert.equal(byNumber(app, "INV-000001").customer.phone, "0662999999");
});

test("9. an empty box never erases what is on record", async () => {
  const { app, productId } = await johnChain();
  const before = snapshot(app, [...CHAIN, ...OTHERS]);
  // typed nothing for the address and the phone (or only spaces): not a change, no question, the sale completes as it always did
  assert.equal(app.api.addToSale(productId, "1", "piece").ok, true);
  Object.assign(app.api.getSale().customer, { name: "John", phone: A.phone, address: "" });
  app.api.onCustomerSettled();
  const three = byNumber(app, "INV-000003");
  assert.equal(app.api.addDebtToSale([{ sourceInvoiceId: three.id, amount: pay(app, three).remaining }]).error, undefined);
  type(app, { address: "   " });
  assert.equal(panel(app).hidden, true);
  assert.deepEqual(plain(app.api.validateSale()), []);
  await app.api.completeSale();
  for (const n of [...CHAIN, ...OTHERS]) assert.deepEqual(plain(byNumber(app, n)), before[n], n + " keeps its details");
  assert.equal(last(app).carriedForward.length, 1);
});

test("9b. even with \"update all\" chosen, a box left empty is not written as empty", async () => {
  const { app, productId } = await johnChain();
  assert.equal(app.api.addToSale(productId, "1", "piece").ok, true);
  Object.assign(app.api.getSale().customer, A);
  app.api.onCustomerSettled();
  const three = byNumber(app, "INV-000003");
  app.api.addDebtToSale([{ sourceInvoiceId: three.id, amount: pay(app, three).remaining }]);
  type(app, { name: "John Mercedes", address: "" });
  app.api.setRenameReported(true);
  await app.api.completeSale();
  for (const n of CHAIN) assert.deepEqual(details(byNumber(app, n)), { name: "John Mercedes", phone: A.phone, address: "Annaba" }, n);
});

test("10. payments, totals and outstanding balances are unchanged by the synchronisation", async () => {
  // The same sale twice, once with the details changed and "update all", once without any change: the money comes out the same.
  const run = async (typed) => {
    const { app, productId } = await johnChain();
    newSaleReporting(app, productId, typed);
    if (Object.keys(typed).length) app.api.setRenameReported(true);
    await app.api.completeSale();
    // (the two runs happen at different moments: the times of the payments are left out)
    const amounts = (list) => plain(list.map((p) => p.amount));   // (plain: the two runs are two separate pages, their arrays are not of the same realm)
    return { app, money: Object.fromEntries(invoices(app).map((i) => {
      const m = plain(pay(app, i));
      return [i.invoiceNumber, { total: i.total, payments: amounts(i.payments), pay: { ...m, payments: amounts(m.payments) } }];
    })) };
  };
  const changed = await run(NEW);
  const unchanged = await run({});
  for (const n of Object.keys(unchanged.money)) assert.deepEqual(changed.money[n], unchanged.money[n], n + ": total, payments, paid, remaining, due, carried");
  assert.deepEqual(Object.keys(changed.money), Object.keys(unchanged.money));
  assert.equal(changed.money["INV-000008"].pay.due, 31000, "the new piece (1,000) plus the balance reported from INV-000003 (30,000)");
  assert.equal(changed.money["INV-000001"].pay.remaining, 0);
  assert.equal(changed.money["INV-000002"].pay.paid, 5000, "the payment is still there");
});

/* ---------- When nothing needs asking ---------- */

test("no question without linked invoices, without a real change, or for a cosmetic one", async () => {
  const { app, productId } = await johnChain();
  // 1. an invoice that is not linked to any other (INV-000006): its details can change without a question
  editing(app, "INV-000006", { phone: NEW.phone });
  assert.equal(panel(app).hidden, true);
  app.api.endEdit();
  // 2. the same phone written another way, other capitals, extra spaces: not a change
  newSaleReporting(app, productId, { phone: "0550 00 00 00", name: "  JOHN ", address: "annaba " });
  assert.equal(panel(app).hidden, true);
  assert.deepEqual(plain(app.api.validateSale()), []);
  // 3. a new sale with nothing reported: nothing to synchronise
  const bare = await johnChain();
  assert.equal(bare.app.api.addToSale(bare.productId, "1", "piece").ok, true);
  Object.assign(bare.app.api.getSale().customer, { name: "John Mercedes", phone: NEW.phone, address: NEW.address });
  bare.app.api.renderSaleDebts();
  assert.equal(panel(bare.app).hidden, true);
});

test("the sale waits for a decision when the client's details changed (no decision is not a refusal, and nothing is dropped)", async () => {
  const { app, productId } = await johnChain();
  const before = plain(invoices(app));
  newSaleReporting(app, productId, NEW);
  const problems = plain(app.api.validateSale());
  assert.equal(problems.length, 1);
  assert.match(problems[0], /Name: John → John Mercedes; Phone: 0550000000 → 0661234567; Address: Annaba → Alger/);
  assert.match(problems[0], /INV-000001, INV-000002, INV-000003/);
  await app.api.completeSale();
  assert.deepEqual(plain(invoices(app)), before);
  assert.equal(app.api.getSale().debts.length, 1);
  // putting the details back is enough
  type(app, A);
  assert.equal(panel(app).hidden, true);
  assert.deepEqual(plain(app.api.validateSale()), []);
  // updating all and then choosing to keep them only here: the last choice counts
  type(app, NEW);
  app.api.setRenameReported(true);
  app.api.setKeepHere(true);
  assert.equal(app.api.getSale().renameReported, false);
  assert.equal(app.api.getSale().keepHere, true);
  app.api.setRenameReported(true);
  assert.equal(app.api.getSale().keepHere, false);
});

test("the radio buttons of the box make the same choices as the buttons' functions", async () => {
  const { app, productId } = await johnChain();
  newSaleReporting(app, productId, { phone: NEW.phone });
  const html = panel(app).innerHTML;
  assert.match(html, /name="syncChoice" id="renameReportedBox"/);
  assert.match(html, /name="syncChoice" id="renameKeepBox"/);
  assert.match(html, /Keep changes only on the current invoice/);
  assert.doesNotMatch(html, /renameReportedBox" checked|renameKeepBox" checked/, "nothing is pre-selected: the person decides");
});

test("the details changed once, then again: the invoices get the last ones", async () => {
  const { app, productId } = await johnChain();
  newSaleReporting(app, productId, { phone: "0661111111", address: "Skikda" });
  type(app, { phone: NEW.phone, address: NEW.address, name: NEW.name });
  type(app, { address: "Alger Centre" });
  app.api.setRenameReported(true);
  await app.api.completeSale();
  for (const inv of [...CHAIN.map((n) => byNumber(app, n)), last(app)]) assert.deepEqual(details(inv), { name: NEW.name, phone: NEW.phone, address: "Alger Centre" }, inv.invoiceNumber);
});

test("the name and phone of another known client are another client: the reported invoices come off, as before", async () => {
  const { app, productId } = await johnChain();
  newSaleReporting(app, productId, A);
  type(app, { name: "Karim Benali", phone: "0661000001" });
  assert.deepEqual(plain(app.api.getSale().debts), []);
  assert.equal(panel(app).hidden, true);
});

test("the builder / group name (second customer) belongs to one invoice and is never synchronised", async () => {
  const { app, productId } = await johnChain();
  const three = byNumber(app, "INV-000003");
  assert.equal(app.api.startEditInvoice(three.id).error, undefined);
  app.api.getSale().secondCustomerName = "Builder Co";
  type(app, { name: NEW.name });
  app.api.setRenameReported(true);
  await app.api.saveInvoiceEdit();
  for (const n of ["INV-000001", "INV-000002"]) assert.equal(byNumber(app, n).secondCustomer, undefined, n);
});

/* ---------- On a saved invoice being edited ---------- */

test("editing a saved invoice: the three details are offered and written on the linked invoices only when chosen", async () => {
  const { app } = await johnChain();
  const before = snapshot(app, [...CHAIN, ...OTHERS]);
  editing(app, "INV-000003", NEW);
  assert.equal(panel(app).hidden, false);
  assert.match(panel(app).innerHTML, /INV-000001, INV-000002/);
  assert.doesNotMatch(panel(app).innerHTML, /INV-000003, /);
  app.api.setRenameReported(true);
  assert.equal(app.api.editPlan().error, undefined);
  await app.api.saveInvoiceEdit();
  assert.equal(app.api.getInvoiceEdit(), null, "saved");
  for (const n of CHAIN) assert.deepEqual(details(byNumber(app, n)), NEW, n);
  for (const n of ["INV-000001", "INV-000002"]) assert.deepEqual(withoutDetails(byNumber(app, n)), withoutDetails(before[n]), n + ": nothing but the details differs");
  const edited = withoutDetails(byNumber(app, "INV-000003"));
  const was = withoutDetails(before["INV-000003"]);
  assert.equal(edited.edits.length, (was.edits || []).length + 1, "the edited invoice records the edit in its own history, as every edit does");
  delete edited.edits; delete was.edits; delete edited.updatedAt; delete was.updatedAt;
  assert.deepEqual(edited, was);
  for (const n of OTHERS) assert.deepEqual(plain(byNumber(app, n)), before[n], n);
  assert.equal(app.api.getState().debtTransfers.length, 2, "the same two links");
  const all = await app.api.db.loadAll();
  assert.equal(app.api.Validation.ledgerProblems(all.invoices, all.debtTransfers).length, 0);
});

test("editing and keeping the changes only on the invoice: the linked invoices are left exactly as they were", async () => {
  const { app } = await johnChain();
  const before = snapshot(app, [...CHAIN, ...OTHERS]);
  editing(app, "INV-000003", NEW);
  app.api.setKeepHere(true);
  await app.api.saveInvoiceEdit();
  assert.deepEqual(details(byNumber(app, "INV-000003")), NEW);
  for (const n of ["INV-000001", "INV-000002", ...OTHERS]) assert.deepEqual(plain(byNumber(app, n)), before[n], n);
});

test("editing from the oldest invoice of the chain reaches the whole chain, and not the unlinked ones", async () => {
  const { app } = await johnChain();
  const before = snapshot(app, OTHERS);
  editing(app, "INV-000001", { phone: NEW.phone });
  assert.match(panel(app).innerHTML, /INV-000002, INV-000003/);
  app.api.setRenameReported(true);
  await app.api.saveInvoiceEdit();
  for (const n of CHAIN) assert.equal(byNumber(app, n).customer.phone, NEW.phone, n);
  for (const n of OTHERS) assert.deepEqual(plain(byNumber(app, n)), before[n], n);
});

test("editing: an emptied detail is emptied on the edited invoice only, unless the person asks for it on the others too", async () => {
  const { app } = await johnChain();
  editing(app, "INV-000003", { address: "", phone: NEW.phone });
  assert.match(panel(app).innerHTML, /Address:<\/strong> Annaba → \(empty\)/);
  assert.match(panel(app).innerHTML, /data-sync-clear="address"/);
  assert.doesNotMatch(panel(app).innerHTML, /data-sync-clear="address" checked/);
  app.api.setRenameReported(true);
  await app.api.saveInvoiceEdit();
  assert.equal(byNumber(app, "INV-000003").customer.address, "", "this invoice was emptied: that is what was typed on it");
  for (const n of ["INV-000001", "INV-000002"]) {
    assert.equal(byNumber(app, n).customer.address, "Annaba", n + " keeps its address");
    assert.equal(byNumber(app, n).customer.phone, NEW.phone, n + " gets the new phone");
  }
  // now the same, asking for the address to be emptied everywhere
  editing(app, "INV-000002", { address: "" });
  assert.equal(app.api.getSale().customer.address, "");
  app.api.setRenameReported(true);
  app.api.setSyncClear("address", true);
  await app.api.saveInvoiceEdit();
  for (const n of CHAIN) assert.equal(byNumber(app, n).customer.address, "", n);
  assert.equal(byNumber(app, "INV-000006").customer.address, "Annaba", "an invoice that is not linked is not emptied");
});

test("editing a client with no customer id: the details can not drift apart, and the person is told what to do", async () => {
  const { app, productId } = await shop();
  const lina = { name: "Lina", phone: "0662000001", address: "Batna" };
  const first = await sell(app, productId, lina, { qty: "4" });
  await sell(app, productId, lina, { qty: "1", debts: [{ sourceInvoiceId: first.id, amount: 4000 }] });
  editing(app, "INV-000002", { phone: "0662999999", address: "Tazoult" });
  const refused = app.api.editPlan();
  assert.match(refused.error, /Phone: 0662000001 → 0662999999; Address: Batna → Tazoult/);
  assert.match(refused.error, /INV-000001/);
  await app.api.saveInvoiceEdit();
  assert.deepEqual(details(byNumber(app, "INV-000002")), lina, "nothing was saved");
  app.api.setKeepHere(true);
  assert.match(app.api.editPlan().error, /no longer match the client of the reported invoices \(INV-000001\)/);
  app.api.setRenameReported(true);
  assert.equal(app.api.editPlan().error, undefined);
  await app.api.saveInvoiceEdit();
  assert.deepEqual(details(byNumber(app, "INV-000001")), { name: "Lina", phone: "0662999999", address: "Tazoult" });
  assert.deepEqual(details(byNumber(app, "INV-000002")), { name: "Lina", phone: "0662999999", address: "Tazoult" });
});

test("a refused save (the database fails) changes nothing: not the invoice, not the linked ones", async () => {
  const { app, productId } = await johnChain();
  const before = plain(invoices(app));
  newSaleReporting(app, productId, NEW);
  app.api.setRenameReported(true);
  const real = app.api.db.commitChanges;
  app.api.db.commitChanges = async () => { throw new Error("disk full"); };
  await app.api.completeSale();
  app.api.db.commitChanges = real;
  assert.deepEqual(plain(invoices(app)), before);
  const stored = await app.api.db.loadAll();
  assert.deepEqual(plain(stored.invoices.map((i) => details(i))), before.map((i) => details(i)));
  await app.api.completeSale();
  for (const n of CHAIN) assert.deepEqual(details(byNumber(app, n)), NEW, "and once the disk works again the same sale completes with the update");
});

test("the name-only wording is the one of the first version: label, hint and the message of an undecided sale", async () => {
  const { app, productId } = await johnChain();
  newSaleReporting(app, productId, { name: "John - Mercedes" });
  assert.match(panel(app).innerHTML, /Also update the customer name on all reported invoices/);
  assert.match(panel(app).innerHTML, /“John” becomes “John - Mercedes” on INV-000001, INV-000002, INV-000003/);
  const problems = plain(app.api.validateSale());
  assert.match(problems[0], /“John” to “John - Mercedes”/);
  assert.match(problems[0], /Choose “Also update the customer name on all reported invoices” or “Keep changes only on the current invoice”/);
});

/* ---------- The helpers ---------- */

test("Debt.clientChanges: what was typed against what is on record", () => {
  const { app } = { app: loadApp() };
  return app.start().then(() => {
    const { Debt } = app.api;
    const record = { name: "John", phone: "0550000000", address: "Annaba" };
    const out = (typed) => plain(Debt.clientChanges(record, typed));
    assert.deepEqual(out({ name: "John Mercedes", phone: "0661234567", address: "Alger" }).changes.map((c) => [c.field, c.from, c.to]), [["name", "John", "John Mercedes"], ["phone", "0550000000", "0661234567"], ["address", "Annaba", "Alger"]]);
    assert.deepEqual(out({ name: "  john ", phone: "0550 00 00 00", address: "ANNABA" }).changes, [], "capitals, spaces and phone formatting are not changes");
    assert.deepEqual(out({ name: "John", phone: "", address: "" }), { changes: [], cleared: [{ field: "phone", from: "0550000000" }, { field: "address", from: "Annaba" }] }, "empty is reported as emptied, never as a change");
    assert.deepEqual(out({ name: "", phone: "0550000000", address: "Annaba" }), { changes: [], cleared: [] }, "the name is never 'cleared'");
    assert.deepEqual(plain(Debt.clientChanges({ name: "Mona", phone: "", address: "" }, { name: "Mona", phone: "0661234567", address: "" }).changes), [{ field: "phone", from: "", to: "0661234567" }]);
    assert.deepEqual(plain(Debt.clientChanges(null, null)), { changes: [], cleared: [] });
  });
});

test("Debt.syncedInvoices writes only the given details, leaves out the invoices that already have them, and copies", async () => {
  const { app } = await johnChain();
  const { Debt } = app.api;
  const s = app.api.getState();
  const ids = CHAIN.map((n) => byNumber(app, n).id);
  const out = Debt.syncedInvoices(ids, s.invoices, { phone: "0661234567" });
  assert.deepEqual(plain(out.map((i) => i.invoiceNumber)), CHAIN);
  for (const copy of out) {
    const original = byNumber(app, copy.invoiceNumber);
    assert.equal(copy.customer.phone, "0661234567");
    assert.equal(copy.customer.name, original.customer.name);
    assert.equal(copy.customer.address, original.customer.address);
    assert.deepEqual(withoutDetails(copy), withoutDetails(original));
    assert.notEqual(copy, original, "a copy: the invoice in memory is not edited behind the database's back");
  }
  assert.equal(byNumber(app, "INV-000001").customer.phone, A.phone);
  assert.deepEqual(plain(Debt.syncedInvoices(ids, s.invoices, { phone: A.phone, name: "John" })), [], "already so: nothing to write");
  assert.deepEqual(plain(Debt.syncedInvoices(ids, s.invoices, {})), []);
  const erased = Debt.syncedInvoices(ids, s.invoices, { address: "" });
  assert.deepEqual(plain(erased.map((i) => i.customer.address)), ["", "", ""], "an empty value in the patch is an erasure: it is only passed when the person asked");
  assert.equal(erased[0].customer.phone, A.phone);
});

test("the three languages have the new texts", () => {
  const { loadProductApi } = require("./helpers");
  for (const lang of ["en", "fr", "ar"]) {
    const { api } = loadProductApi();
    api.applyData({ products: [], invoices: [], settings: { ...api.DEFAULT_SETTINGS, language: lang }, counter: 0, lastSaved: "" });
    for (const key of ["debt.syncTitle", "debt.syncQuestion", "debt.syncAllLabel", "debt.syncKeepLabel", "debt.syncClearLabel", "debt.syncEmpty", "debt.syncHint", "debt.syncNeeded", "debt.syncBlocked"]) {
      assert.notEqual(api.t(key, { numbers: "INV-1", changes: "x", field: "y" }), key, lang + " " + key);
    }
    assert.match(api.t("debt.syncNeeded", { changes: "CHANGES", numbers: "INV-1" }), /CHANGES[\s\S]*INV-1/);
    assert.match(api.t("debt.syncBlocked", { numbers: "INV-1" }), /INV-1/);
  }
});

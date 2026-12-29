"use strict";

// The administrator can correct any saved invoice or return: delivered, paid, returned, old or cancelled. These tests drive the
// application the way the screen does (with index.html's data-new-sales="hold") against a disposable in-memory IndexedDB.

const test = require("node:test");
const assert = require("node:assert/strict");
const { V, failPutWith } = require("./helpers/modules");
const { loadApp } = require("./helpers/app");
const { plain, boot, addTile, sellLines, stockOf, invoiceById, openEdit, typeQty, typePrice, removeLine } = require("./helpers/edit");

const AHMED = { name: "Ahmed", phone: "0555123456" };

async function start({ hold = true, stock = 100 } = {}) {
  const ctx = await boot();
  if (hold) ctx.app.page.body.dataset.newSales = "hold";
  const tile = await addTile(ctx, { stock });   // 2,000 DA per box, 4 pieces per box
  return { ...ctx, tile };
}

// A sale as the app makes it: nothing delivered yet, then `deliver` boxes collected.
async function sell(w, qty, { paid = "", deliver = qty } = {}) {
  assert.equal(w.api.addToSale(w.tile.id, String(qty), "box").ok, true);
  if (w.app.page.body.dataset.newSales === "hold") w.api.renderSale();
  Object.assign(w.api.getSale().customer, AHMED);
  w.api.getSale().paidValue = paid;
  await w.api.completeSale();
  const inv = w.api.getInvoices().at(-1);
  if (inv.deliveries && deliver > 0) {
    const r = await w.api.recordCollection(inv.id, [{ lineId: inv.items[0].lineId, qty: String(deliver) }]);
    assert.equal(r.error, undefined, r.error);
  }
  return invoiceById(w.api, inv.id);
}

const get = (w, inv) => invoiceById(w.api, inv.id);
const info = (w, inv) => w.api.paymentInfo(get(w, inv));
const delivered = (w, inv) => plain(V.deliveryDetail(get(w, inv)).lines.map((l) => l.delivered));
const status = (w, inv) => V.deliveryDetail(get(w, inv)).status;
const stock = (w, product = w.tile) => stockOf(w.api, product.id);
const deliver = (w, index, qty) => w.api.updateSaleDeliverNow(w.api.getSale().items[index].lineId, String(qty));

async function save(w) {
  const plan = w.api.editPlan();
  assert.equal(plan.error, undefined, plan.error);
  await w.api.saveInvoiceEdit();
  assert.equal(w.api.getState().invoiceEdit, null, "the edit is closed after saving");
  return plan;
}

// What is in the database, not only on screen: a second copy of the application opens the same database.
async function reopened(w) {
  const app = loadApp({ indexedDB: w.app.indexedDB });
  await app.start();
  return plain({ invoices: app.api.getState().invoices, products: app.api.getState().products, returns: app.api.getState().returns });
}

test("a delivered and paid invoice: a new product is added to it and the difference is owed", async () => {
  const w = await start();
  const inv = await sell(w, 5, { paid: "10000" });
  assert.equal(status(w, inv), "complete");
  const other = await addTile(w, { name: "Other", sku: "O-1", sellingPrice: 500, stock: 20 });
  openEdit(w, inv);
  assert.equal(w.api.addToSale(other.id, "3", "box").ok, true);
  w.api.renderSale();
  await save(w);
  const after = get(w, inv);
  assert.equal(after.invoiceNumber, inv.invoiceNumber);
  assert.equal(after.date, inv.date);
  assert.equal(after.total, 11500);
  assert.equal(info(w, inv).remaining, 1500);
  assert.equal(w.api.getInvoices().length, 1);
  assert.deepEqual(delivered(w, inv), [5, 0], "new goods start as not delivered, as on a new sale");
  assert.equal(stock(w, other), 20, "stock leaves only when delivered");

  openEdit(w, get(w, inv));
  deliver(w, 1, 3);
  await save(w);
  assert.equal(stock(w, other), 17);
  assert.equal(status(w, inv), "complete");
  assert.equal(stock(w), 95);
});

test("a delivered product is removed: its stock comes back once and the overpayment is shown as due back", async () => {
  const w = await start();
  const other = await addTile(w, { name: "Other", sku: "O-1", sellingPrice: 500, stock: 20 });
  assert.equal(w.api.addToSale(w.tile.id, "5", "box").ok, true);
  assert.equal(w.api.addToSale(other.id, "4", "box").ok, true);
  w.api.renderSale();
  w.api.getSale().paidValue = "12000";
  await w.api.completeSale();
  const inv = w.api.getInvoices()[0];
  await w.api.recordCollection(inv.id, [{ lineId: inv.items[0].lineId, qty: "5" }, { lineId: inv.items[1].lineId, qty: "4" }]);
  openEdit(w, get(w, inv));
  removeLine(w.api, 1);
  await save(w);
  assert.equal(stock(w, other), 20);
  assert.equal(stock(w), 95);
  assert.equal(get(w, inv).total, 10000);
  assert.equal(info(w, inv).refundDue, 2000);
  assert.equal(V.deliveryProblem(get(w, inv)), "");
});

test("quantity and price of a delivered product; 20 boxes marked delivered become 15", async () => {
  const w = await start();
  const inv = await sell(w, 20);
  openEdit(w, inv);
  assert.equal(deliver(w, 0, 15).error, undefined);
  await save(w);
  assert.equal(stock(w), 85);
  assert.equal(status(w, inv), "partial");
  assert.equal(info(w, inv).remaining, 40000, "delivery does not touch the money");
  assert.equal(get(w, inv).total, 40000);

  openEdit(w, get(w, inv));
  typeQty(w.api, 0, 25);
  typePrice(w.api, 0, 1800);
  await save(w);
  assert.equal(get(w, inv).total, 45000);
  assert.deepEqual(delivered(w, inv), [15]);
  assert.equal(stock(w), 85, "no stock moves for goods that were not delivered");

  openEdit(w, get(w, inv));
  typeQty(w.api, 0, 10);
  await save(w);
  assert.deepEqual(delivered(w, inv), [10]);
  assert.equal(stock(w), 90);
});

test("delivered, then not delivered, then delivered again: stock moves once each way", async () => {
  const w = await start();
  const inv = await sell(w, 8);
  for (const [qty, left, state] of [[0, 100, "pending"], [8, 92, "complete"], [3, 97, "partial"], [8, 92, "complete"]]) {
    openEdit(w, get(w, inv));
    deliver(w, 0, qty);
    await save(w);
    assert.equal(stock(w), left);
    assert.equal(status(w, inv), state);
    assert.equal(V.deliveryProblem(get(w, inv)), "");
  }
  const before = plain(get(w, inv));
  openEdit(w, get(w, inv));
  await w.api.saveInvoiceEdit();
  assert.deepEqual(plain(get(w, inv)), before, "saving without a change writes nothing");
});

test("an old invoice delivered without a log can be marked not delivered", async () => {
  const w = await start({ hold: false });
  const inv = await sell(w, 6);
  assert.equal(inv.deliveries, undefined);
  openEdit(w, inv);
  deliver(w, 0, 0);
  await save(w);
  assert.equal(stock(w), 100);
  assert.equal(status(w, inv), "pending");
  const r = await w.api.recordCollection(inv.id, [{ lineId: get(w, inv).items[0].lineId, qty: "6" }]);
  assert.equal(r.error, undefined, r.error);
  assert.equal(stock(w), 94);
});

test("payments: 5,000 corrected to 3,000, one added, one deleted; date and receiver changed; nothing duplicated", async () => {
  const w = await start();
  const inv = await sell(w, 5, { paid: "5000" });
  const first = plain(get(w, inv).payments[0]);

  openEdit(w, get(w, inv));
  w.api.getSale().payments[0].amount = "3000";
  await save(w);
  assert.deepEqual(plain(get(w, inv).payments), [{ ...first, amount: 3000 }]);
  assert.equal(info(w, inv).remaining, 7000);
  assert.equal(info(w, inv).cls, "partial");
  assert.equal(get(w, inv).edits.at(-1).paymentsBefore[0].amount, 5000, "the old figure stays in the history");

  openEdit(w, get(w, inv));
  const row = w.api.addEditMoney("payments");
  w.api.setEditMoney("payments", row.rowId, "amount", "7000");
  w.api.setEditMoney("payments", row.rowId, "receivedBy", "Karim");
  w.api.setEditMoney("payments", row.rowId, "at", "2026-03-04T10:30");
  await save(w);
  assert.equal(info(w, inv).cls, "paid");
  assert.equal(get(w, inv).payments.length, 2);
  assert.equal(get(w, inv).payments[1].receivedBy, "Karim");
  assert.equal(new Date(get(w, inv).payments[1].timestamp).getFullYear(), 2026);

  openEdit(w, get(w, inv));
  w.api.removeEditMoney("payments", w.api.getSale().payments[0].rowId);
  await save(w);
  assert.equal(get(w, inv).payments.length, 1);
  assert.equal(info(w, inv).paid, 7000);
  assert.equal(info(w, inv).remaining, 3000);
  assert.equal((await reopened(w)).invoices[0].payments.length, 1, "kept after a restart");

  openEdit(w, get(w, inv));
  w.api.getSale().payments[0].amount = "0";
  assert.match(w.api.editPlan().error, /above 0/);
  w.api.cancelInvoiceEdit();
});

test("a fully paid, fully delivered old invoice stays editable and keeps its date and number", async () => {
  const w = await start();
  const inv = await sell(w, 4, { paid: "8000" });
  const all = await w.api.db.loadAll();
  const old = { ...all.invoices[0], date: "2025-01-15T09:00:00.000Z" };
  await w.api.db.commitChanges({ invoices: { put: [old] } });
  const w2 = await (async () => { const app = loadApp({ indexedDB: w.app.indexedDB }); await app.start(); return { app, api: app.api, tile: w.tile }; })();
  openEdit(w2, old);
  typePrice(w2.api, 0, 2500);
  await save(w2);
  assert.equal(get(w2, inv).date, old.date);
  assert.equal(get(w2, inv).total, 10000);
  assert.equal(info(w2, inv).remaining, 2000);
});

async function withReturn(w, qty, options) {
  const inv = await sell(w, 10, { paid: "20000" });
  const goods = w.api.Returns.returnable(get(w, inv), [])[0];
  const draft = { id: "ret-1", customer: { ...AHMED, address: "" }, identity: null, note: "", cash: "", allocations: {},
    lines: [{ lineId: "l1", source: "invoice", invoiceId: inv.id, key: goods.key, qty: String(qty), unit: "box", restock: true }], ...options };
  const r = await w.api.commit((d) => w.api.Returns.apply(d, draft));
  assert.equal(r.error, undefined, r.error);
  return { inv: get(w, inv), draft };
}
const theReturn = (w) => w.api.getState().returns.find((r) => r.id === "ret-1");
const revise = (w, change) => {
  const ret = theReturn(w);
  const draft = { customer: ret.customer, note: ret.note, base: plain(ret), cash: "", allocations: {},
    lines: ret.items.map((i) => ({ lineId: i.id, source: i.source, invoiceId: i.invoiceId, key: i.key, qty: String(i.qty), unit: i.unit, restock: i.restock })) };
  change(draft);
  return w.api.commit((d) => w.api.Returns.revise(d, ret.id, draft));
};

test("a saved return is corrected: quantity, value and cash; stock moves by the difference only", async () => {
  const w = await start();
  await withReturn(w, 3, { cash: "6000" });
  assert.equal(stock(w), 93);
  const number = theReturn(w).returnNumber;

  assert.equal((await revise(w, (d) => { d.lines[0].qty = "2"; d.cash = "4000"; })).error, undefined);
  assert.equal(stock(w), 92);
  assert.equal(theReturn(w).total, 4000);
  assert.equal(theReturn(w).returnNumber, number);
  assert.equal(w.api.Returns.settledBy(theReturn(w), "cash"), 4000);
  assert.equal(theReturn(w).settlements.length, 1, "the refund is replaced, never added twice");

  assert.equal((await revise(w, (d) => { d.cash = "4000"; })).error, undefined);
  assert.equal(stock(w), 92, "saving again does not restock again");
  assert.equal(theReturn(w).settlements.length, 1);

  assert.equal((await revise(w, (d) => { d.lines[0].value = "3500"; d.cash = "3500"; })).error, undefined);
  assert.equal(theReturn(w).total, 3500);
  assert.equal((await reopened(w)).returns[0].total, 3500);
  assert.match((await revise(w, (d) => { d.cash = "9000"; })).error, /./, "never more handed back than the return is worth");
});

test("a cancelled return that is corrected is in force again", async () => {
  const w = await start();
  await withReturn(w, 3, { cash: "6000" });
  await w.api.commit((d) => w.api.Returns.cancel(d, "ret-1", "mistake"));
  assert.equal(stock(w), 90);
  assert.equal((await revise(w, (d) => { d.cash = "6000"; })).error, undefined);
  assert.equal(theReturn(w).status, "posted");
  assert.equal(theReturn(w).cancellation, undefined);
  assert.equal(stock(w), 93);
});

test("correcting the price of a returned product updates the return and the credit it gave, after saying so", async () => {
  const w = await start();
  const paidNot = await sell(w, 10);
  const goods = w.api.Returns.returnable(get(w, paidNot), [])[0];
  await w.api.commit((d) => w.api.Returns.apply(d, { id: "ret-1", customer: { ...AHMED, address: "" }, identity: null, note: "", cash: "", allocations: { [paidNot.id]: "6000" },
    lines: [{ lineId: "l1", source: "invoice", invoiceId: paidNot.id, key: goods.key, qty: "3", unit: "box", restock: true }] }));
  assert.equal(info(w, paidNot).remaining, 14000);
  openEdit(w, get(w, paidNot));
  typePrice(w.api, 0, 1500);
  w.app.answer(false);
  await w.api.saveInvoiceEdit();
  assert.equal(theReturn(w).total, 6000, "declining changes nothing");
  assert.equal(get(w, paidNot).total, 20000);
  assert.match(w.app.confirms.at(-1), /INV-000002/);

  await w.api.saveInvoiceEdit();
  assert.equal(get(w, paidNot).total, 15000);
  assert.equal(theReturn(w).total, 4500);
  assert.equal(info(w, paidNot).remaining, 10500);
  assert.equal(stock(w), 93);
  assert.deepEqual(plain(w.api.Returns.problems(w.api.getInvoices(), w.api.getState().returns)), []);
});

test("removing returned goods from the invoice removes their return and takes its stock back off", async () => {
  const w = await start();
  const other = await addTile(w, { name: "Other", sku: "O-1", sellingPrice: 500, stock: 20 });
  const { inv } = await withReturn(w, 3, {});
  openEdit(w, inv);
  removeLine(w.api, 0);
  w.api.addToSale(other.id, "2", "box");
  w.api.renderSale();
  await save(w);
  assert.equal(w.api.getState().returns.length, 0);
  assert.equal(stock(w), 100, "10 given back by the invoice, the 3 the return had restocked not counted twice");
  assert.ok(w.api.getState().settings.rollbackLog.some((e) => e.document === "return"));
});

test("if the write fails, the invoice, the stock and the return are all left as they were", async () => {
  const w = await start();
  const { inv } = await withReturn(w, 3, {});
  const before = await reopened(w);
  for (const onCall of [1, 2, 3]) {
    openEdit(w, get(w, inv));
    typePrice(w.api, 0, 1500);
    deliver(w, 0, 9);
    const restore = failPutWith("QuotaExceededError", onCall);
    try { await w.api.saveInvoiceEdit(); } finally { restore(); }
    assert.deepEqual(await reopened(w), before);
    w.api.endEdit();
  }
});

test("a product deleted since: its saved line can still be corrected, and no stock is invented", async () => {
  const w = await start();
  const inv = await sell(w, 5);
  await w.api.deleteProduct(w.tile.id);
  openEdit(w, get(w, inv));
  assert.equal(typeQty(w.api, 0, 4).error, undefined);
  assert.equal(deliver(w, 0, 2).error, undefined);
  typePrice(w.api, 0, 2100);
  await save(w);
  assert.equal(get(w, inv).total, 8400);
  assert.deepEqual(delivered(w, inv), [2]);
  assert.equal(w.api.getState().products.length, 0);
});

test("outside a correction the history is still protected by the database", async () => {
  const w = await start();
  const inv = await sell(w, 5);
  const stored = plain(get(w, inv));
  await assert.rejects(w.api.db.commitChanges({ invoices: { put: [{ ...stored, deliveries: [] }] } }));
  assert.deepEqual(plain((await w.api.db.loadAll()).invoices[0].deliveries), stored.deliveries);
});

test("a sale cancelled by an earlier version can be corrected: it is a sale again and takes its goods once", async () => {
  const w = await start({ hold: false });
  const inv = await sell(w, 5, { paid: "10000" });
  const at = new Date().toISOString();
  const all = await w.api.db.loadAll();
  await w.api.db.commitChanges({
    invoices: { put: [{ ...all.invoices[0], cancellation: { at, total: 10000, paid: 10000, refund: 10000 }, refunds: [{ id: "r1", amount: 10000, timestamp: at, reason: "cancellation" }] }] },
    products: { put: [{ ...all.products[0], stock: 100 }] },
  });
  const app = loadApp({ indexedDB: w.app.indexedDB });
  await app.start();
  const again = { app, api: app.api, tile: w.tile };
  openEdit(again, get(again, inv));
  await save(again);
  assert.equal(get(again, inv).cancellation, undefined);
  assert.equal(stock(again), 95);
  assert.equal(info(again, inv).remaining, 10000, "paid 10,000 and refunded 10,000");
  openEdit(again, get(again, inv));
  again.api.removeEditMoney("refunds", again.api.getSale().refunds[0].rowId);
  await save(again);
  assert.equal(info(again, inv).remaining, 0);
});

test("a backup of corrected data is accepted on restore", async () => {
  const w = await start();
  const { inv } = await withReturn(w, 3, { cash: "6000" });
  await revise(w, (d) => { d.lines[0].qty = "2"; d.cash = "4000"; });
  openEdit(w, get(w, inv));
  deliver(w, 0, 7);
  w.api.getSale().payments[0].amount = "18000";
  await save(w);
  const file = V.prepareBackupFile(await w.api.db.loadAll({ withAttachments: true }));
  const parsed = V.parseBackup(file.text);
  assert.deepEqual(plain(parsed.problems || []), []);
  assert.equal(parsed.data.invoices[0].payments[0].amount, 18000);
});

test("dashboard figures and the customer's balance follow a correction", async () => {
  const w = await start();
  const inv = await sell(w, 5, { paid: "5000" });
  require("../java script/analytics.js");
  const today = () => {
    const data = plain(w.api.getState());
    const day = globalThis.Analytics.dayOf(inv.date);
    return globalThis.Analytics.rangeTotals(globalThis.Analytics.scan(data), day, day);
  };
  const owes = () => w.api.Returns.directory(w.api.getInvoices(), w.api.getState().returns, [])[0].debt;
  assert.deepEqual([today().sales, today().collected, owes()], [10000, 5000, 5000]);
  openEdit(w, inv);
  w.api.getSale().payments[0].amount = "3000";
  typePrice(w.api, 0, 1600);
  await save(w);
  assert.deepEqual([today().sales, today().collected, owes()], [8000, 3000, 5000]);
});

test("goods marked not delivered after some were returned: the return shrinks to what was really handed over", async () => {
  const w = await start();
  const { inv } = await withReturn(w, 6, {});
  assert.equal(stock(w), 96);
  openEdit(w, inv);
  deliver(w, 0, 4);
  await save(w);
  assert.equal(theReturn(w).items[0].qty, 4);
  assert.equal(theReturn(w).total, 8000);
  assert.equal(stock(w), 100, "4 went out and the same 4 came back");
  assert.deepEqual(plain(w.api.Returns.problems(w.api.getInvoices(), w.api.getState().returns)), []);
});

test("retyping the quantity of a delivered line does not lower what was delivered", async () => {
  const w = await start();
  const inv = await sell(w, 20);
  openEdit(w, inv);
  typeQty(w.api, 0, "2");
  typeQty(w.api, 0, "25");
  await save(w);
  assert.deepEqual(delivered(w, inv), [20]);
  assert.equal(stock(w), 80);
});

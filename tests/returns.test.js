"use strict";

// Bon de retour: values at the original price, stock, cash, credit on invoices, customer credit, corrections and safety.
// Everything runs through the application's own functions against a disposable in-memory IndexedDB.

const test = require("node:test");
const assert = require("node:assert/strict");
const { V, failPutWith, newDb } = require("./helpers/modules");
const { plain, boot, addTile, sellLines, stockOf, invoiceById, openEdit, setQty } = require("./helpers/edit");

let serial = 0;
const AHMED = { name: "Ahmed", phone: "0555123456" };

async function start(options) {
  const ctx = await boot();
  const tile = await addTile(ctx, { stock: 100, ...options });   // 2,000 DA per box, 4 pieces per box
  return { ...ctx, ctx, tile };
}

const sell = (w, qty, extra = {}) => sellLines(w.ctx, [{ product: w.tile, qty: String(qty), unit: extra.unit }], { ...AHMED, ...extra });
const goods = (w, inv) => w.api.Returns.returnable(invoiceById(w.api, inv.id), w.api.getState().returns)[0];
const line = (w, inv, qty, extra = {}) => ({ lineId: "l" + ++serial, source: "invoice", invoiceId: inv.id, key: goods(w, inv).key, qty: String(qty), unit: "box", restock: true, ...extra });
const draft = (lines, extra = {}) => ({ id: "d" + ++serial, customer: { ...AHMED, address: "" }, identity: null, lines, cash: "", allocations: {}, note: "", ...extra });
const plan = (w, d) => w.api.Returns.plan(w.api.getState(), d);
async function save(w, d) {
  return w.api.commit((data) => w.api.Returns.apply(data, d));
}
async function must(w, d) {
  const r = await save(w, d);
  assert.equal(r.error, undefined, r.error);
  return w.api.getState().returns.find((x) => x.id === d.id);
}
const info = (w, inv) => w.api.paymentInfo(invoiceById(w.api, inv.id));
const creditOf = (w) => w.api.Returns.directory(w.api.getState().invoices, w.api.getState().returns, []).find((g) => g.name === "Ahmed").credit;
const cancel = (w, ret) => w.api.commit((d) => w.api.Returns.cancel(d, ret.id, "mistake"));

test("a return is its own record: original price, stock back once, the invoice untouched", async () => {
  const w = await start();
  const inv = await sell(w, 10, { paid: "20000" });
  const before = plain(inv);
  await w.api.updateProduct(w.tile.id, { ...w.tile, stock: 90, sellingPrice: 2600, sellingPrices: [{ unit: "box", price: 2600 }] });
  const ret = await must(w, draft([line(w, inv, 3)], { cash: "6000" }));
  assert.equal(ret.returnNumber, "INV-000002");
  assert.equal(ret.total, 6000, "the price it was sold at, not today's 2,600");
  assert.equal(stockOf(w.api, w.tile.id), 93);
  assert.deepEqual(plain(invoiceById(w.api, inv.id)), before);
  assert.equal(goods(w, inv).returnableQty, 7);
  assert.equal(creditOf(w), 0);
});

test("several products and several invoices at different prices, each at its own price", async () => {
  const w = await start();
  const other = await addTile(w.ctx, { name: "Tile B", sku: "B-1", sellingPrice: 500, stock: 50 });
  const first = await sellLines(w.ctx, [{ product: w.tile, qty: "4" }, { product: other, qty: "6" }], AHMED);
  w.api.addToSale(w.tile.id, "5", "box");
  w.api.updateSalePrice(w.api.getSale().items[0].lineId, "2300");
  Object.assign(w.api.getSale().customer, AHMED);
  await w.api.completeSale();
  const second = w.api.getInvoices().at(-1);
  const lines = w.api.Returns.returnable(invoiceById(w.api, first.id), []);
  const ret = await must(w, draft([
    line(w, first, 1), { ...line(w, first, 2), key: lines[1].key }, line(w, second, 1),
  ]));
  assert.equal(ret.total, 2000 + 1000 + 2300);
  assert.equal(stockOf(w.api, w.tile.id), 100 - 9 + 2);
  assert.equal(stockOf(w.api, other.id), 46);
});

test("part of a carton: pieces from a box sale, value and stock in proportion, no drift", async () => {
  const w = await start();
  const inv = await sell(w, 2);
  assert.equal((await must(w, draft([line(w, inv, 3, { unit: "piece" })]))).total, 1500);
  assert.equal(stockOf(w.api, w.tile.id), 98.75);
  await must(w, draft([line(w, inv, 1, { unit: "piece" })]));
  await must(w, draft([line(w, inv, 1)]));
  assert.equal(stockOf(w.api, w.tile.id), 100);
  assert.equal(w.api.getState().returns.reduce((n, r) => n + r.total, 0), inv.total);
  assert.equal(goods(w, inv).returnableQty, 0);
});

test("the invoice discount is shared out, so returning everything gives back exactly what was charged", async () => {
  const w = await start();
  const inv = await sell(w, 3, { discount: { type: "amount", value: "1000" } });   // 6,000 - 1,000
  const a = await must(w, draft([line(w, inv, 1)]));
  const b = await must(w, draft([line(w, inv, 1)]));
  const c = await must(w, draft([line(w, inv, 1)]));
  assert.equal(V.round2(a.total + b.total + c.total), 5000);
});

test("more than is left is refused; an explained manual line is the exception", async () => {
  const w = await start();
  const inv = await sell(w, 10);
  await must(w, draft([line(w, inv, 2)]));
  assert.match(plan(w, draft([line(w, inv, 9)])).errors[0], /8/);
  assert.ok(plan(w, draft([line(w, inv, 5), line(w, inv, 4)])).errors.length, "two lines of one purchase count together");
  const manual = { lineId: "m", source: "manual", productId: w.tile.id, name: "x", qty: "2", unit: "box", price: "1800", restock: true };
  assert.ok(plan(w, draft([manual])).errors.length, "needs an explanation");
  const ret = await must(w, draft([manual], { note: "Bought before the app was used" }));
  assert.equal(ret.items[0].priceSource, "manual");
  assert.equal(ret.total, 3600);
});

test("damaged goods are recorded but not restocked", async () => {
  const w = await start();
  const inv = await sell(w, 5);
  const ret = await must(w, draft([line(w, inv, 2, { restock: false })]));
  assert.equal(stockOf(w.api, w.tile.id), 95);
  assert.equal(ret.items[0].stockRestored, 0);
  assert.equal(goods(w, inv).returnableQty, 3, "they still count as returned");
});

test("split: cash, chosen invoices, and the rest kept as credit", async () => {
  const w = await start();
  const paidInv = await sell(w, 10, { paid: "20000" });
  const one = await sell(w, 5);                        // owes 10,000
  const two = await sell(w, 3, { paid: "1000" });      // owes 5,000
  const ret = await must(w, draft([line(w, paidInv, 10)], { cash: "3000", allocations: { [two.id]: "5000", [one.id]: "4000" } }));
  assert.equal(info(w, one).remaining, 6000);
  assert.equal(info(w, one).cls, "partial");
  assert.equal(info(w, two).remaining, 0);
  assert.equal(info(w, two).paid, 1000, "credit is not money received");
  assert.equal(info(w, two).credited, 5000);
  assert.equal(w.api.Returns.available(ret), 8000);
  assert.equal(creditOf(w), 8000);
});

test("never more on an invoice than it owes, never more settled than the return is worth", async () => {
  const w = await start();
  const inv = await sell(w, 5);
  const debt = await sell(w, 1);   // owes 2,000
  assert.ok(plan(w, draft([line(w, inv, 5)], { allocations: { [debt.id]: "2500" } })).errors.length);
  assert.ok(plan(w, draft([line(w, inv, 1)], { allocations: { [debt.id]: "2000" }, cash: "1" })).errors.length);
  assert.ok(plan(w, draft([line(w, inv, 1)], { cash: "-5" })).errors.length);
});

test("cash can only go back out of money that came in", async () => {
  const w = await start();
  const inv = await sell(w, 5, { paid: "3000" });
  assert.equal(plan(w, draft([line(w, inv, 5)])).cashLimit, 3000);
  assert.ok(plan(w, draft([line(w, inv, 5)], { cash: "3001" })).errors.length);
  const p = plan(w, draft([line(w, inv, 5)], { cash: "3000" }));
  assert.deepEqual(plain(p.errors), []);
  assert.equal(p.warnings.length, 1, "warns that the customer still owes");
});

test("a walk-in customer can be refunded but can't hold credit", async () => {
  const w = await start();
  const inv = await sell(w, 2, { name: "", phone: "", paid: "4000" });
  const none = { customer: { name: "", phone: "", address: "" } };
  assert.ok(plan(w, draft([line(w, inv, 1)], none)).errors.length);
  await must(w, draft([line(w, inv, 1)], { ...none, cash: "2000" }));
});

test("one person's purchases can't become another's credit", async () => {
  const w = await start();
  const inv = await sell(w, 2);
  assert.ok(plan(w, draft([line(w, inv, 1)], { customer: { name: "Karim", phone: "0661999999", address: "" } })).errors.length);
});

test("credit used on a later sale: less to pay, balance goes down, no cash counted", async () => {
  const w = await start();
  const inv = await sell(w, 4, { paid: "8000" });
  const ret = await must(w, draft([line(w, inv, 4)]));
  w.api.addToSale(w.tile.id, "7", "box");                 // 14,000
  const sale = w.api.getSale();
  Object.assign(sale.customer, AHMED);
  sale.useCredit = "8001";
  await w.api.completeSale();
  assert.equal(w.api.getInvoices().length, 1, "more than available is refused");
  sale.useCredit = "8000";
  sale.paidValue = "7000";
  await w.api.completeSale();
  assert.equal(w.api.getInvoices().length, 1, "credit plus cash above the total is refused");
  sale.paidValue = "";
  await w.api.completeSale();
  const later = w.api.getInvoices().at(-1);
  assert.equal(info(w, later).remaining, 6000);
  assert.equal(info(w, later).paid, 0);
  assert.equal(info(w, later).credited, 8000);
  assert.equal(creditOf(w), 0);
  assert.equal(w.api.getState().returns[0].settlements[0].invoiceNumber, later.invoiceNumber);
  assert.ok(w.api.invoiceHtml(invoiceById(w.api, later.id)).includes(ret.returnNumber), "the invoice history names the return");
});

test("existing credit settles a saved invoice", async () => {
  const w = await start();
  const inv = await sell(w, 3, { paid: "6000" });
  await must(w, draft([line(w, inv, 3)]));
  const later = await sell(w, 2);
  const r = await w.api.payWithCredit(later.id);
  assert.equal(r.error, undefined);
  assert.equal(info(w, later).remaining, 0);
  assert.equal(creditOf(w), 2000);
});

test("cancelling reverses stock, invoice credit and cash, once", async () => {
  const w = await start();
  const inv = await sell(w, 5, { paid: "10000" });
  const debt = await sell(w, 2);
  const ret = await must(w, draft([line(w, inv, 5)], { cash: "1000", allocations: { [debt.id]: "4000" } }));
  assert.equal((await cancel(w, ret)).error, undefined);
  assert.equal(stockOf(w.api, w.tile.id), 93);
  assert.equal(info(w, debt).remaining, 4000);
  assert.equal(creditOf(w), 0);
  assert.equal(goods(w, inv).returnableQty, 5);
  const again = await cancel(w, ret);
  assert.equal(again.skip, true);
  assert.equal(stockOf(w.api, w.tile.id), 93);
  assert.equal(w.api.getState().returns[0].status, "cancelled");
});

test("cancelling is refused when the returned goods were sold again", async () => {
  const w = await start({ stock: 5 });
  const inv = await sell(w, 5);
  const ret = await must(w, draft([line(w, inv, 5)]));
  await sell(w, 5, { name: "Sam", phone: "0770000000" });
  assert.ok((await cancel(w, ret)).error);
  assert.equal(stockOf(w.api, w.tile.id), 0);
});

test("the same draft saved twice (double click, retry) is one return", async () => {
  const w = await start();
  const inv = await sell(w, 5);
  const d = draft([line(w, inv, 2)]);
  const [a, b] = await Promise.all([save(w, d), save(w, d)]);
  assert.equal([a, b].filter((r) => r.skip).length, 1);
  assert.equal(w.api.getState().returns.length, 1);
  assert.equal(stockOf(w.api, w.tile.id), 97);
});

test("a write that fails half way saves nothing; the retry saves it all", async () => {
  const w = await start();
  const inv = await sell(w, 5);
  const debt = await sell(w, 1);
  const d = draft([line(w, inv, 2)], { allocations: { [debt.id]: "2000" } });
  const before = plain(await w.api.db.loadAll());
  for (const call of [1, 2, 3, 4]) {
    const restore = failPutWith("QuotaExceededError", call);
    const r = await save(w, d);
    restore();
    assert.ok(r.error, "put " + call);
    assert.deepEqual(plain(await w.api.db.loadAll()), before);
  }
  await must(w, d);
  assert.equal(stockOf(w.api, w.tile.id), 96);
  assert.equal(info(w, debt).remaining, 0);
});

test("an invoice with a return can't be deleted; it can be corrected while the cash already handed back still fits", async () => {
  const w = await start();
  const inv = await sell(w, 10, { paid: "20000" });
  const ret = await must(w, draft([line(w, inv, 3)], { cash: "6000" }));
  assert.ok(w.api.planInvoiceRollback(w.api.getState(), inv.id).error);
  // 6,000 in cash was handed back: a correction that makes the goods worth less than that is refused until the return is corrected.
  for (const change of [(s) => { s.items[0].unitPrice = 1500; }, (s) => { s.discountType = "percent"; s.discountValue = "50"; }]) {
    change(openEdit(w.ctx, invoiceById(w.api, inv.id)));
    assert.match(w.api.editPlan().error, /cash/);
    w.api.endEdit();
  }
  await setQty(w.ctx, invoiceById(w.api, inv.id), 12);
  assert.equal(invoiceById(w.api, inv.id).items[0].qty, 12);
  await setQty(w.ctx, invoiceById(w.api, inv.id), 7);
  assert.equal(invoiceById(w.api, inv.id).items[0].qty, 7);
  await cancel(w, ret);
});

test("editing an invoice paid with credit gives the excess back to credit, not as cash", async () => {
  const w = await start();
  const inv = await sell(w, 5, { paid: "10000" });
  await must(w, draft([line(w, inv, 5)]));
  const later = await sell(w, 5);
  await w.api.payWithCredit(later.id);
  await setQty(w.ctx, invoiceById(w.api, later.id), 2);
  assert.equal(info(w, later).credited, 4000);
  assert.equal(info(w, later).refundDue, 0);
  assert.equal(creditOf(w), 6000);
});

test("deleting an invoice paid with credit restores the credit and only refunds the cash", async () => {
  const w = await start();
  const inv = await sell(w, 3, { paid: "6000" });
  await must(w, draft([line(w, inv, 3)]));
  const later = await sell(w, 5, { paid: "1000" });
  await w.api.payWithCredit(later.id);
  const rollback = w.api.planInvoiceRollback(w.api.getState(), later.id);
  assert.equal(rollback.refund, 1000);
  assert.equal(rollback.creditBack, 6000);
  const r = await w.api.commit((d) => w.api.applyInvoiceRollback(d, later.id, { reason: "delete" }));
  assert.equal(r.error, undefined);
  assert.equal(creditOf(w), 6000);
  assert.equal(stockOf(w.api, w.tile.id), 100);
});

test("goods not collected yet can't be returned", async () => {
  const w = await start({ stock: 4 });
  w.api.addToSale(w.tile.id, "4", "box");
  Object.assign(w.api.getSale().customer, AHMED);
  const lineId = w.api.getSale().items[0].lineId;
  w.api.getSale().items[0].partial = true;
  w.api.getSale().items[0].deliverNow = "1";
  assert.ok(lineId);
  await w.api.completeSale();
  const inv = w.api.getInvoices().at(-1);
  assert.equal(goods(w, inv).returnableQty, 1);
  await must(w, draft([line(w, inv, 1)]));
  assert.equal(stockOf(w.api, w.tile.id), 4);
});

test("returns and the database rules: no deleting, no rewriting, no credit from nowhere", async () => {
  const w = await start();
  const inv = await sell(w, 5);
  const ret = plain(await must(w, draft([line(w, inv, 1)])));
  const db = w.api.db;
  await assert.rejects(db.commitChanges({ returns: { remove: [ret.id] } }));
  await assert.rejects(db.commitChanges({ returns: { put: [{ ...ret, total: 9000, items: [{ ...ret.items[0], value: 9000 }] }] } }));
  const fake = { ...plain(invoiceById(w.api, inv.id)), credits: [{ id: "z", returnId: ret.id, returnNumber: ret.returnNumber, amount: 500, timestamp: ret.date }] };
  await assert.rejects(db.commitChanges({ invoices: { put: [fake] } }));
});

test("backup and restore keep returns and credit; a file whose credit does not add up is refused", async () => {
  const w = await start();
  const inv = await sell(w, 5, { paid: "10000" });
  const debt = await sell(w, 1);
  await must(w, draft([line(w, inv, 3)], { allocations: { [debt.id]: "2000" } }));
  const data = await w.api.db.loadAll({ withAttachments: true });
  const file = V.prepareBackupFile(plain(data));
  assert.equal(file.error, undefined, file.error);
  const parsed = V.parseBackup(file.text);
  const other = newDb();
  await other.initDatabase();
  await other.restore(parsed.data);
  const back = await other.loadAll();
  assert.deepEqual(plain(back.returns), plain(data.returns));
  assert.equal(back.counter, 3);
  const broken = JSON.parse(file.text);
  broken.data.invoices[1].credits[0].amount = 4000;
  assert.ok(V.parseBackup(JSON.stringify(broken)).error);
});

test("a backup made before returns existed still restores, with none", async () => {
  const w = await start();
  await sell(w, 1);
  const file = V.prepareBackupFile(plain(await w.api.db.loadAll({ withAttachments: true })));
  assert.equal(JSON.parse(file.text).data.returns, undefined);
  const parsed = V.parseBackup(file.text);
  assert.equal(parsed.error, undefined);
  const other = newDb();
  await other.initDatabase();
  await other.restore(parsed.data);
  assert.deepEqual(plain((await other.loadAll()).returns), []);
});

test("money figures: cash refunds are money out, credit is neither money in nor out", async () => {
  const w = await start();
  const inv = await sell(w, 5, { paid: "10000" });
  const debt = await sell(w, 2);
  const ret = await must(w, draft([line(w, inv, 5)], { cash: "1000", allocations: { [debt.id]: "4000" } }));
  const month = () => globalThis.Analytics.compute(plain(w.api.getState()), { now: new Date() }).cards.collected;
  assert.equal(month().month, 9000);
  await cancel(w, ret);
  assert.equal(month().month, 10000);
});

test("cash refunded without a name still counts against the same invoice later", async () => {
  const w = await start();
  const inv = await sell(w, 2, { name: "", phone: "", paid: "3000" });
  const none = { customer: { name: "", phone: "", address: "" } };
  await must(w, draft([line(w, inv, 1)], { ...none, cash: "2000" }));
  assert.equal(plan(w, draft([line(w, inv, 1)])).cashLimit, 1000);
});

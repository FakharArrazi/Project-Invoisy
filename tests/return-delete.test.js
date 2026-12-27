"use strict";

// Deleting a Bon de retour from the Invoices page: everything it did is undone, the original invoice stays, nothing else moves.

const test = require("node:test");
const assert = require("node:assert/strict");
const { V, failPutWith, newDb } = require("./helpers/modules");
const { plain, boot, addTile, sellLines, stockOf, invoiceById } = require("./helpers/edit");

let serial = 0;
const JOHN = { name: "John", phone: "0555000111" };

async function start(options) {
  const ctx = await boot();
  const tile = await addTile(ctx, { stock: 100, ...options });   // 2,000 DA per box
  return { ...ctx, ctx, tile };
}
const sell = (w, qty, extra = {}) => sellLines(w.ctx, [{ product: w.tile, qty: String(qty) }], { ...JOHN, ...extra });
const data = (w) => w.api.getState();
async function giveBack(w, inv, qty, extra = {}, line = {}) {
  const goods = w.api.Returns.returnable(invoiceById(w.api, inv.id), data(w).returns)[0];
  const draft = { id: "d" + ++serial, customer: { ...JOHN, address: "" }, identity: null, cash: "", allocations: {}, note: "", ...extra,
    lines: [{ lineId: "l" + serial, source: "invoice", invoiceId: inv.id, key: goods.key, qty: String(qty), unit: "box", restock: true, ...line }] };
  const r = await w.api.commit((d) => w.api.Returns.apply(d, draft));
  assert.equal(r.error, undefined, r.error);
  return data(w).returns.find((x) => x.id === draft.id);
}
const del = (w, ret, options) => w.api.commit((d) => w.api.Returns.remove(d, ret.id, options));
const info = (w, inv) => w.api.paymentInfo(invoiceById(w.api, inv.id));
const creditOf = (w) => (w.api.Returns.directory(data(w).invoices, data(w).returns, []).find((g) => g.name === "John") || { credit: 0 }).credit;
const collected = (w) => globalThis.Analytics.compute(plain(data(w)), { now: new Date() }).cards.collected.month;
const stored = async (w) => plain(await w.api.db.loadAll());

test("deleting a return removes it, takes the goods back out and leaves the original invoice exactly as sold", async () => {
  const w = await start();
  const inv = await sell(w, 10, { paid: "20000" });
  const before = plain(inv);
  const ret = await giveBack(w, inv, 3);
  assert.equal(stockOf(w.api, w.tile.id), 93);
  assert.equal((await del(w, ret)).deleted, true);
  assert.equal(data(w).returns.length, 0);
  assert.equal((await stored(w)).returns.length, 0, "gone from the database, not only from the list");
  assert.equal(stockOf(w.api, w.tile.id), 90);
  assert.deepEqual(plain(invoiceById(w.api, inv.id)), before);
  assert.equal(w.api.Returns.returnable(invoiceById(w.api, inv.id), data(w).returns)[0].returnableQty, 10, "can be returned again");
  const log = V.rollbackLogOf(data(w).settings);
  assert.deepEqual(plain([log.length, log[0].document, log[0].invoiceNumber, log[0].refund]), [1, "return", ret.returnNumber, 0]);
  assert.equal((await sell(w, 1)).invoiceNumber, "INV-000003", "the number is not given out again");
});

test("a return refunded in cash: the refund leaves the books and the money figures are as before it", async () => {
  const w = await start();
  const inv = await sell(w, 5, { paid: "10000" });
  const ret = await giveBack(w, inv, 2, { cash: "4000" });
  assert.equal(collected(w), 6000);
  const plan = w.api.Returns.planDelete(data(w), ret.id);
  assert.equal(plan.cash, 4000);
  await del(w, ret);
  assert.equal(collected(w), 10000);
  assert.equal(info(w, inv).paid, 10000);
});

test("available credit disappears, and invoices that used it are owed again; others are not touched", async () => {
  const w = await start();
  const inv = await sell(w, 10, { paid: "20000" });
  const debt = await sell(w, 3);                                        // owes 6,000
  const other = await sell(w, 2, { paid: "1000" });                     // owes 3,000
  const keep = await giveBack(w, inv, 1);                               // another return, kept
  const ret = await giveBack(w, inv, 5, { allocations: { [debt.id]: "6000" } });
  assert.equal(creditOf(w), 6000);
  const untouched = plain(invoiceById(w.api, other.id));
  await del(w, ret);
  assert.equal(creditOf(w), 2000, "only the other return's credit is left");
  assert.equal(info(w, debt).remaining, 6000);
  assert.deepEqual(plain(invoiceById(w.api, debt.id).credits), []);
  assert.deepEqual(plain(invoiceById(w.api, other.id)), untouched);
  assert.deepEqual(plain(data(w).returns.map((r) => r.id)), [keep.id]);
  assert.deepEqual(plain(w.api.Returns.problems(data(w).invoices, data(w).returns)), []);
});

test("a cancelled return is deleted without moving stock or money a second time", async () => {
  const w = await start();
  const inv = await sell(w, 5, { paid: "10000" });
  const debt = await sell(w, 2);
  const ret = await giveBack(w, inv, 3, { cash: "1000", allocations: { [debt.id]: "4000" } });
  await w.api.commit((d) => w.api.Returns.cancel(d, ret.id));
  const stock = stockOf(w.api, w.tile.id);
  const money = collected(w);
  await del(w, ret);
  assert.deepEqual([stockOf(w.api, w.tile.id), collected(w), info(w, debt).remaining], [stock, money, 4000]);
  assert.equal(data(w).returns.length, 0);
});

test("damaged goods were never restocked, so stock does not move", async () => {
  const w = await start();
  const inv = await sell(w, 5);
  const ret = await giveBack(w, inv, 2, {}, { restock: false });
  await del(w, ret);
  assert.equal(stockOf(w.api, w.tile.id), 95);
});

test("refused when the returned goods were sold again; nothing changes", async () => {
  const w = await start({ stock: 5 });
  const inv = await sell(w, 5);
  const ret = await giveBack(w, inv, 5);
  await sell(w, 5, { name: "Sam", phone: "0660000000" });
  const before = await stored(w);
  assert.ok((await del(w, ret)).error);
  assert.deepEqual(await stored(w), before);
});

test("twice, changed meanwhile, or failing half way: nothing is undone twice or partly", async () => {
  const w = await start();
  const inv = await sell(w, 5, { paid: "10000" });
  const ret = await giveBack(w, inv, 2);
  const seen = w.api.Returns.deleteSignature(w.api.Returns.planDelete(data(w), ret.id));
  await w.api.commit((d) => w.api.Returns.settle(d, ret.id, { op: "x", cash: "1000" }));
  assert.ok((await del(w, ret, { confirmed: seen })).error, "a refund was recorded after the question was asked");
  const before = await stored(w);
  for (const call of [1, 2]) {
    const restore = failPutWith("QuotaExceededError", call);
    const r = await del(w, ret);
    restore();
    assert.ok(r.error, "put " + call);
    assert.deepEqual(await stored(w), before);
  }
  const [a, b] = await Promise.all([del(w, ret), del(w, ret)]);
  assert.equal([a, b].filter((r) => r.gone).length, 1);
  assert.equal(stockOf(w.api, w.tile.id), 95);
});

test("the database removes a return only with its record, and never while an invoice still carries its credit", async () => {
  const w = await start();
  const inv = await sell(w, 5);
  const debt = await sell(w, 1);
  const ret = await giveBack(w, inv, 1, { allocations: { [debt.id]: "2000" } });
  const db = w.api.db;
  await assert.rejects(db.commitChanges({ returns: { remove: [ret.id] } }));
  const settings = { ...plain(data(w).settings), rollbackLog: [{ id: "e1", at: new Date().toISOString(), reason: "delete", document: "return", invoiceId: ret.id, invoiceNumber: ret.returnNumber, refund: 0 }] };
  await assert.rejects(db.commitChanges({ returns: { remove: [ret.id] }, settings }), "the invoice would keep credit from nowhere");
  assert.equal((await db.loadAll()).returns.length, 1);
});

test("after its return is deleted the invoice can be deleted as before; history and backups stay consistent", async () => {
  const w = await start();
  const inv = await sell(w, 4, { paid: "8000" });
  const ret = await giveBack(w, inv, 4);
  assert.ok(w.api.planInvoiceRollback(data(w), inv.id).error);
  await del(w, ret);
  const group = w.api.Returns.directory(data(w).invoices, data(w).returns, [])[0];
  const event = w.api.Returns.history(group, data(w)).find((e) => e.type === "returnDeleted");
  assert.deepEqual(plain([event.number, event.amount]), [ret.returnNumber, 8000]);
  const file = V.prepareBackupFile(plain(await w.api.db.loadAll({ withAttachments: true })));
  assert.equal(file.error, undefined, file.error);
  const other = newDb();
  await other.initDatabase();
  await other.restore(V.parseBackup(file.text).data);
  assert.equal((await other.loadAll()).returns.length, 0);
  const r = await w.api.commit((d) => w.api.applyInvoiceRollback(d, inv.id, { reason: "delete" }));
  assert.equal(r.error, undefined);
  assert.equal(stockOf(w.api, w.tile.id), 100);
});

test("the return's row has the same delete button as an invoice", async () => {
  const w = await start();
  const inv = await sell(w, 2);
  const ret = await giveBack(w, inv, 1);
  assert.match(w.api.DocumentsUI.returnRowHtml(ret), /<button type="button" class="btn small danger" data-action="delete"[^>]*>Delete<\/button>/);
});

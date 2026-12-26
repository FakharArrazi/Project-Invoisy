"use strict";

// Returns as first-class documents: one number sequence, settling now or later, one customer history, and the move
// from the old RET numbers (database upgrade and backup restore).

const test = require("node:test");
const assert = require("node:assert/strict");
const { fake, V, newDb } = require("./helpers/modules");
const { plain, boot, addTile, sellLines, stockOf, invoiceById } = require("./helpers/edit");

let serial = 0;
const JOHN = { name: "John", phone: "0555000111" };

async function start() {
  const ctx = await boot();
  const tile = await addTile(ctx, { stock: 1000 });   // 2,000 DA per box
  return { ...ctx, ctx, tile };
}
const sell = (w, qty, extra = {}) => sellLines(w.ctx, [{ product: w.tile, qty: String(qty) }], { ...JOHN, ...extra });
const data = (w) => w.api.getState();
const draftFor = (w, inv, qty, extra = {}) => {
  const goods = w.api.Returns.returnable(invoiceById(w.api, inv.id), data(w).returns)[0];
  return { id: "d" + ++serial, customer: { ...JOHN, address: "" }, identity: null, cash: "", allocations: {}, note: "", method: "credit",
    lines: [{ lineId: "l" + serial, source: "invoice", invoiceId: inv.id, key: goods.key, qty: String(qty), unit: "box", restock: true }], ...extra };
};
async function giveBack(w, inv, qty, extra) {
  const draft = draftFor(w, inv, qty, extra);
  const r = await w.api.commit((d) => w.api.Returns.apply(d, draft));
  assert.equal(r.error, undefined, r.error);
  return data(w).returns.find((x) => x.id === draft.id);
}
const settle = (w, ret, request) => w.api.commit((d) => w.api.Returns.settle(d, ret.id, { op: "op" + ++serial, ...request }));
const fresh = (w, ret) => data(w).returns.find((r) => r.id === ret.id);
const info = (w, inv) => w.api.paymentInfo(invoiceById(w.api, inv.id));
const groupOf = (w) => w.api.Returns.directory(data(w).invoices, data(w).returns, data(w).debtTransfers).find((g) => g.name === "John");
const sums = (w) => plain(w.api.Returns.account(groupOf(w), data(w).debtTransfers));

test("invoices and returns share one sequence, and a return is never counted as a sale", async () => {
  const w = await start();
  const first = await sell(w, 10);
  const salesBefore = globalThis.Analytics.compute(plain(data(w)), { now: new Date() }).cards.month.sales;
  const ret = await giveBack(w, first, 2);
  const next = await sell(w, 1);
  assert.deepEqual([first.invoiceNumber, ret.returnNumber, next.invoiceNumber], ["INV-000001", "INV-000002", "INV-000003"]);
  assert.equal(data(w).counter, 3);
  assert.equal(await w.api.db.getNextInvoiceNumber(), "INV-000004");
  assert.equal(data(w).invoices.length, 2);
  const salesAfter = globalThis.Analytics.compute(plain(data(w)), { now: new Date() }).cards.month.sales;
  assert.equal(salesAfter - salesBefore, 2000, "only the second sale was added");
  await assert.rejects(w.api.db.commitChanges({ invoices: { put: [{ ...plain(next), id: "other", invoiceNumber: ret.returnNumber }] } }), "a number is used once");
});

test("how to settle must be chosen; cash defaults to all that can be refunded; nothing is forced", async () => {
  const w = await start();
  const inv = await sell(w, 5, { paid: "6000" });
  const plan = (extra) => w.api.Returns.plan(data(w), draftFor(w, inv, 5, extra));
  assert.match(plan({ method: "" }).errors.join(), /Choose how/);
  assert.equal(plan({ method: "cash" }).cash, 6000);
  assert.equal(plan({ method: "cash" }).credit, 4000, "the unpaid part stays as credit");
  assert.ok(plan({ method: "invoice" }).errors.length, "an invoice and an amount are needed");
  assert.deepEqual(plain([plan({ cash: "500" }).cash, plan({ cash: "500" }).credit]), [0, 10000], "keep as credit ignores typed cash");
});

test("credit kept on a return is settled later: partly in cash, partly on an older invoice, never twice", async () => {
  const w = await start();
  const paid = await sell(w, 10, { paid: "20000" });
  const older = await sell(w, 10, { paid: "5000" });      // owes 15,000
  const ret = await giveBack(w, paid, 6);                 // 12,000 of credit
  assert.equal((await settle(w, ret, { cash: "3000" })).error, undefined);
  const request = { op: "same-click", allocations: { [older.id]: "8000" } };
  await w.api.commit((d) => w.api.Returns.settle(d, ret.id, request));
  assert.equal((await w.api.commit((d) => w.api.Returns.settle(d, ret.id, request))).skip, true);
  assert.equal(info(w, older).remaining, 7000);
  assert.equal(info(w, older).paid, 5000, "credit is not a cash payment");
  assert.equal(w.api.Returns.available(fresh(w, ret)), 1000);
  assert.ok((await settle(w, ret, { cash: "1001" })).error);
  assert.ok((await settle(w, ret, { cash: "600", allocations: { [older.id]: "600" } })).error, "together more than is left");
  assert.ok((await settle(w, ret, { cash: "-1" })).error);
  assert.ok((await settle(w, ret, {})).error);
  assert.equal(w.api.Returns.methodOf(fresh(w, ret)), "mixed");
  assert.equal((await settle(w, ret, { cash: "1000" })).error, undefined);
  assert.equal(w.api.Returns.stateOf(fresh(w, ret)), "settled");
  assert.ok((await settle(w, ret, { cash: "1" })).error);
});

test("later settlement keeps the limits: own invoices only, no more than owed, no cash that never came in", async () => {
  const w = await start();
  const unpaid = await sell(w, 5);                                        // owes 10,000, nothing received
  const stranger = await sell(w, 5, { name: "Sam", phone: "0660000000" });
  const ret = await giveBack(w, unpaid, 5);
  assert.equal(w.api.Returns.settlementOptions(data(w), ret).cashLimit, 0);
  assert.ok((await settle(w, ret, { cash: "1" })).error);
  assert.ok((await settle(w, ret, { allocations: { [stranger.id]: "1000" } })).error);
  assert.ok((await settle(w, ret, { allocations: { [unpaid.id]: "10001" } })).error);
  assert.equal((await settle(w, ret, { allocations: { [unpaid.id]: "10000" } })).error, undefined);
  assert.equal(info(w, unpaid).remaining, 0);
});

test("one history and account for the customer, and cancelling reverses later settlements without erasing them", async () => {
  const w = await start();
  const a = await sell(w, 250, { paid: "200000" });       // 500,000
  const b = await sell(w, 100);                           // 200,000
  const ret = await giveBack(w, a, 60);                   // 120,000
  const c = await sell(w, 150);                           // 300,000
  await settle(w, ret, { cash: "20000", allocations: { [b.id]: "70000" } });
  assert.deepEqual(sums(w), { purchases: 1000000, returned: 120000, received: 200000, refunded: 20000, applied: 70000, credit: 30000, debt: 730000 });
  const events = w.api.Returns.history(groupOf(w), data(w));
  assert.deepEqual(plain(events.filter((e) => e.type === "invoice" || e.type === "return").map((e) => e.number)), [a.invoiceNumber, b.invoiceNumber, ret.returnNumber, c.invoiceNumber]);
  assert.deepEqual(plain(events.map((e) => e.type).sort()), ["cash", "credit", "invoice", "invoice", "invoice", "payment", "return"]);
  await w.api.commit((d) => w.api.Returns.cancel(d, ret.id, "wrong goods"));
  assert.equal(info(w, b).remaining, 200000);
  assert.equal(stockOf(w.api, w.tile.id), 500);
  const after = w.api.Returns.history(groupOf(w), data(w)).map((e) => e.type);
  for (const type of ["cash", "cashBack", "credit", "creditBack", "returnCancelled"]) assert.ok(after.includes(type), type);
  assert.equal(sums(w).credit, 0);
  assert.equal(sums(w).returned, 0);
});

test("the Invoices page lists both documents, finds them by either number, and the return prints as a Bon de retour", async () => {
  const w = await start();
  const inv = await sell(w, 3);
  const ret = await giveBack(w, inv, 1);
  const view = { type: "all", pay: "all", delivery: "all", sortKey: null, sortDir: 1 };
  const numbers = (query, extra) => w.api.DocumentsUI.search(query, { ...view, ...extra }).map((d) => d.returnNumber || d.invoiceNumber);
  assert.deepEqual(plain(numbers("john")), ["INV-000002", "INV-000001"]);
  assert.deepEqual(plain(numbers("INV-000001")), ["INV-000002", "INV-000001"], "a return is found by its original invoice");
  assert.deepEqual(plain(numbers("", { type: "invoice" })), ["INV-000001"]);
  assert.deepEqual(plain(numbers("", { type: "return" })), ["INV-000002"]);
  assert.deepEqual(plain(numbers("", { pay: "unpaid" })), ["INV-000001"]);
  assert.match(w.api.DocumentsUI.returnRowHtml(ret), /BON DE RETOUR/);
  const printed = w.api.ReturnsUI.pieces(ret).html;
  for (const text of ["BON DE RETOUR", "INV-000002", "INV-000001", "Available credit", "Kept as credit"]) assert.ok(printed.includes(text), text);
});

// Builds a version 7 database (the release with RET numbers) out of one made now: same stores, RET numbers, old counters.
async function version7From(source, factory, name) {
  const open = (f, n, version, upgrade) => new Promise((resolve, reject) => {
    const r = version ? f.open(n, version) : f.open(n);
    if (upgrade) r.onupgradeneeded = () => upgrade(r.result);
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
  const done = (req) => new Promise((resolve, reject) => { req.onsuccess = () => resolve(req.result); req.onerror = () => reject(req.error); });
  const from = await open(source.factory, source.name);
  const schema = [];
  const rows = {};
  for (const storeName of from.objectStoreNames) {
    const store = from.transaction(storeName).objectStore(storeName);
    schema.push({ name: storeName, keyPath: store.keyPath, indexes: [...store.indexNames].map((i) => { const x = store.index(i); return { name: i, keyPath: x.keyPath, unique: x.unique, multiEntry: x.multiEntry }; }) });
    rows[storeName] = await done(store.getAll());
  }
  from.close();
  const to = await open(factory, name, 7, (db) => {
    for (const s of schema) {
      const store = db.createObjectStore(s.name, { keyPath: s.keyPath });
      for (const i of s.indexes) store.createIndex(i.name, i.keyPath, { unique: i.unique, multiEntry: i.multiEntry });
    }
  });
  const tx = to.transaction(schema.map((s) => s.name), "readwrite");
  for (const s of schema) for (const row of rows[s.name]) tx.objectStore(s.name).put(row);
  await new Promise((resolve, reject) => { tx.oncomplete = resolve; tx.onerror = () => reject(tx.error); });
  to.close();
}

// Data as the previous release saved it: two invoices, two returns numbered RET-000001 / RET-000002 (one cancelled).
async function oldData() {
  const w = await start();
  const paid = await sell(w, 10, { paid: "20000" });
  const debt = await sell(w, 5);
  const one = await giveBack(w, paid, 2, { method: "invoice", allocations: { [debt.id]: "3000" }, cash: "500" });
  const two = await giveBack(w, paid, 1);
  await w.api.commit((d) => w.api.Returns.cancel(d, two.id, "mistake"));
  const now = plain(await w.api.db.loadAll({ withAttachments: true }));
  const rename = { [one.returnNumber]: "RET-000001", [two.returnNumber]: "RET-000002" };
  const old = JSON.parse(JSON.stringify(now).replace(/INV-00000[34]/g, (n) => rename[n]));
  old.counter = 2;
  return { old, now };
}

test("upgrading a version 7 database renumbers RET returns once and changes nothing else", async () => {
  const { old } = await oldData();
  const factory = new fake.IDBFactory();
  const source = newDb({ indexedDB: factory, name: "source" });
  await source.initDatabase();
  await source.commitChanges({ products: { put: old.products }, invoices: { put: old.invoices }, returns: { put: old.returns }, counter: { next: 2 } });
  const stored = await source.loadAll();
  assert.deepEqual(plain(stored.returns.map((r) => r.returnNumber)), ["RET-000001", "RET-000002"]);
  const target = new fake.IDBFactory();
  await version7From({ factory, name: stored ? await factory.databases().then((l) => l[0].name) : "" }, target, "legacy");

  const db = newDb({ indexedDB: target, name: "legacy" });
  await db.initDatabase();
  const after = plain(await db.loadAll());
  assert.deepEqual(after.returns.map((r) => [r.legacyNumber, r.returnNumber, r.status]), [["RET-000001", "INV-000003", "posted"], ["RET-000002", "INV-000004", "cancelled"]]);
  assert.equal(after.counter, 4);
  assert.equal(after.invoices[1].credits[0].returnNumber, "INV-000003");
  assert.deepEqual(after.products, plain(stored.products), "stock is not moved again");
  const strip = (r) => { const { returnNumber, legacyNumber, ...rest } = r; return rest; };
  assert.deepEqual(after.returns.map(strip), plain(stored.returns).map(strip), "items, settlements and cancellation are kept");
  assert.deepEqual(globalThis.Returns.problems(after.invoices, after.returns), []);

  const again = newDb({ indexedDB: target, name: "legacy" });
  await again.initDatabase();
  assert.deepEqual(plain((await again.loadAll()).returns), after.returns, "opening again changes nothing");
  const data = { returns: structuredClone(after.returns), invoices: after.invoices };
  assert.equal(globalThis.Returns.unifyNumbers(data, after.counter).returns.length, 0);
});

test("restoring a backup that has RET numbers brings them into the sequence above every number already issued", async () => {
  const { old } = await oldData();
  const file = V.prepareBackupFile(old);
  assert.equal(file.error, undefined, file.error);
  const db = newDb();
  await db.initDatabase();
  await db.commitChanges({ counter: { next: 40 } });
  await db.restore(V.parseBackup(file.text).data);
  const back = plain(await db.loadAll());
  assert.deepEqual(back.returns.map((r) => [r.legacyNumber, r.returnNumber]), [["RET-000001", "INV-000041"], ["RET-000002", "INV-000042"]]);
  assert.equal(back.counter, 42);
  assert.equal(back.invoices[1].credits[0].returnNumber, "INV-000041");
});

"use strict";

// The printed invoice shows delivery as ONE compact status next to the payment status (DELIVERED / PARTIALLY DELIVERED /
// NOT DELIVERED), worked out from the quantities really handed over, never from the payment. The delivery history and the
// delivery table are not printed on the invoice any more; the per-product delivery tracking (the delivery log, the amounts
// delivered and left to collect, recording a collection later) is untouched.
const assert = require("node:assert/strict");
const test = require("node:test");
const fs = require("node:fs");
const path = require("node:path");
const { loadProductApi, openDatabase } = require("./helpers");
const { V, sampleInvoice } = require("./helpers/modules");

const root = path.join(__dirname, "..");
const plain = (value) => JSON.parse(JSON.stringify(value));

// Two products, as in the examples: A (10 in stock) and B (5 in stock), 1,000 DA a box.
function load(language) {
  const { api } = loadProductApi();
  const tile = (id, name, stock) => api.normalizeProduct({
    id, name, sku: id.toUpperCase() + "-1", tileSize: "60*120", coveragePerBox: 2.88,
    sellingPrice: 1000, priceUnit: "box", stockUnit: "box", stock,
  });
  api.applyData({
    products: [tile("a", "Tile A", 10), tile("b", "Tile B", 5)], invoices: [],
    settings: { ...api.DEFAULT_SETTINGS, language: language || "en" }, counter: 0, lastSaved: "",
  });
  return api;
}

// Sells `sold` boxes of each product; `now` says how many of each leave with the sale (undefined = all of it, an ordinary line).
async function sell(api, { a, b, paid = "" }) {
  await openDatabase(api);
  for (const [id, [sold, now]] of Object.entries({ a, b })) {
    const added = api.addToSale(id, "1", "box");
    assert.equal(added.ok, true, added.error);
    const line = api.getSale().items.find((i) => i.productId === id);
    if (now !== undefined) {
      assert.deepEqual(plain(api.setSalePartial(line.lineId, true)), {});
      assert.equal(api.updateSaleQuantity(line.lineId, String(sold)).error, undefined);
      assert.equal(api.updateSaleDeliverNow(line.lineId, String(now)).error, undefined);
    } else {
      assert.equal(api.updateSaleQuantity(line.lineId, String(sold)).error, undefined);
    }
  }
  api.getSale().paidValue = String(paid);
  const result = await api.commit((d) => api.applySale(d, api.getSale()));
  assert.equal(result.error, undefined, result.error);
  return result.invoice;
}

const statusOf = (api, inv) => (api.invoiceHtml(inv).match(/DELIVERY: ([A-Z ]+)</) || [])[1];

test("example A: nothing delivered (0 of 10, 0 of 5) is NOT DELIVERED", async () => {
  const api = load();
  const inv = await sell(api, { a: [10, 0], b: [5, 0] });
  assert.equal(V.deliveryDetail(inv).status, "pending");
  assert.equal(statusOf(api, inv), "NOT DELIVERED");
});

test("example B: 10 of 10 and 2 of 5 is PARTIALLY DELIVERED", async () => {
  const api = load();
  const inv = await sell(api, { a: [10, 10], b: [5, 2] });
  assert.equal(V.deliveryDetail(inv).status, "partial");
  assert.equal(statusOf(api, inv), "PARTIALLY DELIVERED");
});

test("example C: 10 of 10 and 5 of 5 is DELIVERED, with or without a delivery log", async () => {
  const api = load();
  const ordinary = await sell(api, { a: [10], b: [5] });
  assert.equal("deliveries" in ordinary, false, "an ordinary sale keeps the shape it always had");
  assert.equal(statusOf(api, ordinary), "DELIVERED");

  const api2 = load();
  const logged = await sell(api2, { a: [10, 10], b: [5, 5] });   // marked partial but delivered in full: an ordinary sale as well
  assert.equal(statusOf(api2, logged), "DELIVERED");
});

test("the status follows the deliveries recorded over time, and the log keeps the amounts per product", async () => {
  const api = load();
  const inv = await sell(api, { a: [10, 4], b: [5, 0] });
  assert.equal(statusOf(api, inv), "PARTIALLY DELIVERED");
  const [lineA, lineB] = inv.items.map((i) => i.lineId);

  // A first pick-up: A is completed, B still has nothing: still partial.
  const stored = () => api.getInvoices()[0];
  let done = await api.recordCollection(inv.id, [{ lineId: lineA, qty: "6" }], "first");
  assert.equal(done.error, undefined, done.error);
  assert.equal(statusOf(api, stored()), "PARTIALLY DELIVERED");
  // A second one hands over part of B: the per-product amounts are exact, the status is the same.
  done = await api.recordCollection(inv.id, [{ lineId: lineB, qty: "2" }], "second");
  assert.equal(done.error, undefined, done.error);
  const mid = V.deliveryDetail(stored());
  assert.deepEqual(plain(mid.lines.map((l) => [l.qty, l.delivered, l.remaining])), [[10, 10, 0], [5, 2, 3]]);
  assert.equal(statusOf(api, stored()), "PARTIALLY DELIVERED");
  // The last pick-up delivers everything.
  done = await api.recordCollection(inv.id, [{ lineId: lineB, qty: "3" }], "third");
  assert.equal(done.error, undefined, done.error);
  assert.equal(V.deliveryDetail(stored()).status, "complete");
  assert.equal(statusOf(api, stored()), "DELIVERED");
  assert.equal(stored().deliveries.length, 4, "the delivery log still holds the sale and every collection");
});

test("payment and delivery are independent: an unpaid invoice can be delivered, a paid one not delivered", async () => {
  const api = load();
  const unpaidDelivered = await sell(api, { a: [10], b: [5], paid: "" });
  let html = api.invoiceHtml(unpaidDelivered);
  assert.match(html, /STATUS: UNPAID/);
  assert.match(html, /DELIVERY: DELIVERED</);

  const api2 = load();
  const paidNothing = await sell(api2, { a: [10, 0], b: [5, 0], paid: 15000 });
  html = api2.invoiceHtml(paidNothing);
  assert.match(html, /STATUS: PAID/);
  assert.match(html, /DELIVERY: NOT DELIVERED</);
});

test("the printed invoice has no delivery history and no delivery table, but still shows what is left under each quantity", async () => {
  const api = load();
  const inv = await sell(api, { a: [10, 10], b: [5, 2] });
  const html = api.invoiceHtml(inv);
  assert.doesNotMatch(html, /DELIVERY HISTORY/);
  assert.doesNotMatch(html, /Delivered with the sale|Nothing delivered yet|dlv-table|Invoiced<|Remaining<\/th>/);
  assert.match(html, /Delivered 2 Boxes · To collect 3 Boxes/, "the quantity delivered and left stays discreetly in the product row");
  assert.doesNotMatch(html, /Delivered 10 Boxes · To collect/, "a line delivered in full says nothing more");
  // Nothing is printed as a section of its own, on any page of the printed layout either.
  const items = api.printItems(inv);
  assert.equal(items.filter((x) => x.kind === "flow").length, 2, "only the product rows and the payment history flow");
  assert.equal(items.some((x) => /DELIVERY HISTORY/.test(x.html || "") || (x.build && /DELIVERY HISTORY/.test(x.build(x.entries, false)))), false);
  // The status is part of the summary block, beside the payment status.
  const summary = items.find((x) => /inv-summary/.test(x.html || "")).html;
  assert.match(summary, /<div class="inv-statuses"><div class="inv-status"><span class="[a-z]+">STATUS: [A-Z ]+<\/span><\/div><div class="inv-status inv-delivery-status">/);
});

test("an invoice saved before this update (no delivery field, or a delivery log) is read and printed like any other", () => {
  const api = load();
  const old = sampleInvoice();
  assert.equal("deliveries" in old, false);
  assert.equal(statusOf(api, old), "DELIVERED", "an older invoice without a delivery log was handed over in full");

  // The shape saved by the delivery feature: a log with one sale entry and a lineId on each line.
  const logged = {
    ...sampleInvoice(),
    items: sampleInvoice().items.map((item, n) => ({ ...item, lineId: "old-" + n, qty: 4, total: 4 * item.unitPrice })),
  };
  logged.deliveries = [{ id: "old-d", type: "sale", date: logged.date, lines: logged.items.map((i) => ({ lineId: i.lineId, qty: 1, stockDeducted: 1 })) }];
  assert.equal(V.deliveryDetail(logged).status, "partial");
  assert.equal(statusOf(api, logged), "PARTIALLY DELIVERED");
});

test("the delivery status follows the language", async () => {
  const fr = load("fr");
  assert.match(fr.invoiceHtml(await sell(fr, { a: [10, 0], b: [5, 0] })), /LIVRAISON\s:\sNON LIVRÉ/);
  const fr2 = load("fr");
  assert.match(fr2.invoiceHtml(await sell(fr2, { a: [10, 10], b: [5, 2] })), /LIVRAISON\s:\sPARTIELLEMENT LIVRÉ/);
  const fr3 = load("fr");
  const delivered = fr3.invoiceHtml(await sell(fr3, { a: [10], b: [5] }));
  assert.match(delivered, /LIVRAISON\s:\sLIVRÉ</);
  assert.doesNotMatch(delivered, /HISTORIQUE DES LIVRAISONS/);
  const ar = load("ar");
  assert.match(ar.invoiceHtml(await sell(ar, { a: [10, 10], b: [5, 2] })), /مُسلَّم جزئيًا/);
});

test("the collection document keeps its own record of the deliveries (it is not the invoice)", async () => {
  const api = load();
  const inv = await sell(api, { a: [10, 10], b: [5, 2] });
  const html = api.collectionHtml(inv);
  assert.match(html, /DELIVERY HISTORY/, "the document handed to the customer still lists what was delivered so far");
  assert.match(html, /3 Boxes/, "and what is left to collect");
});

test("the status line takes the place of the payment status row: it is not a section of its own", () => {
  const compact = fs.readFileSync(path.join(root, "css", "invoice-compact.css"), "utf8");
  assert.match(compact, /\.inv-summary \.inv-statuses \{ display: flex; flex: 1 0 100%;/);
  const style = fs.readFileSync(path.join(root, "css", "style.css"), "utf8");
  assert.doesNotMatch(style, /\.dlv-table/);
  assert.doesNotMatch(compact, /\.inv-sheets \.inv-delivery-status \{ margin-top/);
});

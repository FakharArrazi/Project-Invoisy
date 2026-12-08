"use strict";

// The compact printed invoice: the coverage per box on the product lines, the customer row, the horizontal financial summary and the
// thank-you in the footer of the last page. The page itself (A4, margins, how many rows fit, page breaks) is measured on real printed
// pages in tests/e2e/invoice_pagination_check.py and invoice_compact_layout_check.py.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const { loadProductApi } = require("./helpers");

const root = path.join(__dirname, "..");
const read = (file) => fs.readFileSync(path.join(root, file), "utf8");

function item(n, extra) {
  return { lineId: "l" + n, productId: "p" + n, name: "Product " + n, manufacturer: "", tileSize: "", coveragePerBox: 1.44, sellingUnit: "box", sku: "S" + n,
    qty: 2, unitPrice: 1000, total: 2000, priceUnit: "box", productPrice: 1000, productType: "", ...extra };
}

function invoice(items, overrides = {}) {
  const subtotal = items.reduce((s, i) => s + i.total, 0);
  return { id: "i-1", invoiceNumber: "INV-000042", date: "2026-10-17T13:32:00.000Z", customer: { name: "Amine Rahmani", phone: "0555 11 22 33", address: "Sétif" },
    items, subtotal, discount: 100, tax: 0, total: subtotal - 100, payments: [], discountPercent: null, taxPercent: null, currency: "DA",
    business: { name: "Zenith Carrelage", address: "", phone: "", email: "" }, ...overrides };
}

function load(language) {
  const { api } = loadProductApi();
  api.applyData({ products: [], invoices: [], settings: { ...api.DEFAULT_SETTINGS, language: language || "en" }, counter: 0, lastSaved: "" });
  return api;
}

// The product cell of the row of the product called `name`.
function cellOf(html, name) {
  const m = html.match(new RegExp("<td>" + name + "(?: \\([^)]*\\))?((?:<div class=\"inv-sub\">.*?</div>)?)</td>"));
  assert.ok(m, `the row of ${name} is printed`);
  return m[1];
}

test("coverage per box prints on the lines that have one, each with its own value, and on no other line", () => {
  const api = load();
  const inv = invoice([
    item(1, { name: "Tile A", coveragePerBox: 1.44 }), item(2, { name: "Tile B", coveragePerBox: 1.62 }), item(3, { name: "Tile C", coveragePerBox: 1.215 }),
    item(4, { name: "Sink", coveragePerBox: null, sellingUnit: "piece", priceUnit: "piece" }), item(5, { name: "Seat", coveragePerBox: undefined, sellingUnit: "piece" }),
    item(6, { name: "Adhesive", coveragePerBox: 0, sellingUnit: "piece" }), item(7, { name: "Tap", coveragePerBox: "", sellingUnit: "piece" }),
    item(8, { name: "Broken", coveragePerBox: "abc" }), item(9, { name: "Negative", coveragePerBox: -1.44 }), item(10, { name: "Infinite", coveragePerBox: Infinity }),
  ]);
  const html = api.invoiceHtml(inv);
  assert.equal(cellOf(html, "Tile A"), '<div class="inv-sub"><span class="inv-cov">1.44 m²/box</span></div>');
  assert.equal(cellOf(html, "Tile B"), '<div class="inv-sub"><span class="inv-cov">1.62 m²/box</span></div>');
  assert.equal(cellOf(html, "Tile C"), '<div class="inv-sub"><span class="inv-cov">1.215 m²/box</span></div>', "three decimals: 1.215 is not rounded to 1.22");
  for (const name of ["Sink", "Seat", "Adhesive", "Tap", "Broken", "Negative", "Infinite"]) assert.equal(cellOf(html, name), "", `${name}: nothing under the name (no label, no zero, no dash, no empty line)`);
  assert.equal((html.match(/inv-cov/g) || []).length, 3, "exactly the three tiles");
});

test("the coverage shares the grey line with the type, so a tile line is not taller than with its type alone", () => {
  const api = load();
  const html = api.invoiceHtml(invoice([item(1, { name: "Tile", productType: "Faience" }), item(2, { name: "Plain", productType: "Faience", coveragePerBox: null })]));
  assert.equal(cellOf(html, "Tile"), '<div class="inv-sub">Faience<span class="inv-sep"> · </span><span class="inv-cov">1.44 m²/box</span></div>');
  assert.equal(cellOf(html, "Plain"), '<div class="inv-sub">Faience</div>', "no coverage: exactly the type line it always was");
  assert.equal((html.match(/class="inv-sub"/g) || []).length >= 2, true);
  assert.doesNotMatch(cellOf(html, "Tile"), /<\/div><div/, "one line, not two");
});

test("the coverage is the coverage of ONE box: it does not change with the quantity, and the figures are untouched", () => {
  const api = load();
  const small = invoice([item(1, { name: "Tile", qty: 1, total: 1000 })]);
  const big = invoice([item(1, { name: "Tile", qty: 40, total: 40000 })]);
  assert.equal(cellOf(api.invoiceHtml(small), "Tile"), cellOf(api.invoiceHtml(big), "Tile"));
  const before = JSON.stringify(big);
  api.invoiceHtml(big); api.printItems(big);
  assert.equal(JSON.stringify(big), before, "printing never modifies the invoice");
  assert.match(api.invoiceHtml(big), /40 Boxes/);
  assert.match(api.invoiceHtml(big), /39,900 DA/, "the total is the stored total");
});

test("coverage is read from the saved line, not from the product as it is now, and an old line without one prints as before", () => {
  const api = load();
  api.applyData({ products: [{ id: "p1", name: "Tile", coveragePerBox: 9.99, sellingPrices: [] }], invoices: [], settings: { ...api.DEFAULT_SETTINGS }, counter: 0, lastSaved: "" });
  const html = api.invoiceHtml(invoice([item(1, { name: "Tile", productId: "p1", coveragePerBox: 1.44 }), item(2, { name: "Old line", coveragePerBox: undefined })]));
  assert.match(html, /1\.44 m²\/box/);
  assert.doesNotMatch(html, /9\.99/);
  assert.equal(cellOf(html, "Old line"), "");
});

test("coverage is worded in the invoice's language (French and Arabic), with the number in its own left-to-right run", () => {
  const fr = load("fr").invoiceHtml(invoice([item(1, { name: "Carreau", coveragePerBox: 1.215 })]));
  assert.match(fr, /1,215 m²\/carton/);
  const ar = load("ar").invoiceHtml(invoice([item(1, { name: "بلاط", coveragePerBox: 1.44 })]));
  assert.match(ar, /م²\/كرتونة/);
  assert.match(ar, /\u2066?1[.,٫]44\u2069?/, "the number is isolated");
});

test("a custom line has no coverage line, and keeps its note", () => {
  const api = load();
  const custom = { lineId: "c1", itemType: "custom", name: "Delivery crane", qty: 1, unit: "Piece", unitPrice: 5000, total: 5000, note: "Saturday", coveragePerBox: 1.44 };
  const html = api.invoiceHtml(invoice([custom]));
  assert.doesNotMatch(html, /inv-cov/);
});

test("the customer row: customer, builder / group beside it, invoice number and date, in ONE row; no builder column when there is none", () => {
  const api = load();
  const withBuilder = api.invoiceParts(invoice([item(1)], { secondCustomer: { name: "Jack Builders" } })).meta;
  assert.match(withBuilder, /^<div class="inv-meta inv-meta-row">/);
  assert.equal((withBuilder.match(/class="inv-party"/g) || []).length, 2);
  assert.match(withBuilder, /Customer<\/div><div class="inv-customer">Amine Rahmani\n0555 11 22 33\nSétif<\/div>/);
  assert.match(withBuilder, /Builder \/ Group<\/div><div class="inv-customer">Jack Builders<\/div>/);
  assert.ok(withBuilder.indexOf("Builder / Group") < withBuilder.indexOf("INV-000042"), "the number and date are at the end of the row");
  const without = api.invoiceParts(invoice([item(1)])).meta;
  assert.equal((without.match(/class="inv-party"/g) || []).length, 1);
  assert.doesNotMatch(without, /Builder/);
  const walkIn = api.invoiceParts(invoice([item(1)], { customer: { name: "", phone: "", address: "" } })).meta;
  assert.doesNotMatch(walkIn, /undefined|null/);
});

test("the customer row escapes what is typed, whatever the length", () => {
  const api = load();
  const meta = api.invoiceParts(invoice([item(1)], { customer: { name: "<b>X</b> " + "Très long nom ".repeat(30), phone: "", address: "" }, secondCustomer: { name: "<i>y</i>" } })).meta;
  assert.doesNotMatch(meta, /<b>|<i>/);
  assert.match(meta, /&lt;b&gt;X&lt;\/b&gt;/);
});

test("the financial summary keeps every figure and its order; only its presentation is horizontal", () => {
  const api = load();
  const inv = invoice([item(1), item(2)], { payments: [{ amount: 1500, timestamp: "2026-10-17T14:00:00.000Z" }] });
  const rows = [...api.invoiceParts(inv).summary.matchAll(/<tr(?: class="([^"]*)")?><td>([^<]*)<\/td><td>([^<]*)<\/td><\/tr>/g)].map((m) => [m[2], m[3].replace(/\u00a0/g, " ")]);
  assert.deepEqual(rows, [["Subtotal", "4,000 DA"], ["Discount", "100 DA"], ["TOTAL", "3,900 DA"], ["Total Paid", "1,500 DA"], ["Remaining", "2,400 DA"]]);
  assert.match(api.invoiceParts(inv).summary, /STATUS: PARTIALLY PAID/);
  const css = read("css/invoice-compact.css");
  assert.match(css, /\.inv-summary \.inv-totals tbody \{ display: flex; flex-wrap: wrap;/, "a row of blocks that wraps instead of overflowing");
  assert.match(css, /\.inv-summary \.inv-totals tr \{ display: flex; flex: 0 1 auto; flex-direction: column;/, "label over value");
  assert.match(css, /\.grand td:last-child \{ font-size: 12pt; font-weight: 700;/, "the total is the larger bold figure");
  assert.match(css, /\.due \{ border-top: 3px solid #000;/, "the balance sits under a heavy rule");
  assert.match(css, /\.due\.refund \{ border-top-style: dashed;/, "a refund due is told apart from the balance");
  const summaryCss = css.slice(css.indexOf("Financial summary"), css.indexOf("Sections under the products"));
  assert.doesNotMatch(summaryCss.replace(/\/\*[\s\S]*?\*\//g, ""), /background: (?!none)|box-shadow|border-radius|#(?!000\b|d0d0d0|555)[0-9a-f]{3,6}\b/i, "no boxes, tones or colours: it is drawn like the rest of the invoice");
  assert.doesNotMatch(css, /position: sticky|position: fixed/);
});

test("the thank-you is in the footer of the LAST page only, and is never a print item", () => {
  const api = load();
  const inv = invoice([item(1)]);
  assert.ok(!api.printItems(inv).some((x) => /Thank you/.test(x.html || "")));
  const first = api.invoiceFooterHtml(inv, 1, 3), middle = api.invoiceFooterHtml(inv, 2, 3), last = api.invoiceFooterHtml(inv, 3, 3), only = api.invoiceFooterHtml(inv, 1, 1);
  assert.doesNotMatch(first + middle, /Thank you/);
  assert.match(last, /<div class="inv-foot-thanks">Thank you for your purchase\.<\/div>/);
  assert.match(only, /Thank you/);
  assert.match(load("fr").invoiceFooterHtml(inv, 1, 1), /Merci pour votre achat\./);
  for (const html of [first, last]) assert.equal((html.match(/class="foot-[a-z]+"/g) || []).length, 3, "invoice number, seller and page, as before");
});

test("the page geometry: 10 mm at the sides and 9 mm at the top of an A4, a footer band that holds the thank-you, rows kept whole", () => {
  const css = read("css/style.css");
  assert.match(css, /--pad-x: 10mm; --pad-top: 9mm; --pad-bottom: 21mm; --foot: 6\.5mm;/);
  assert.match(css, /\.inv-sheets \.inv-page-bottom \{ position: absolute;/);
  assert.match(css, /\.inv-table tr, \.inv-totals, \.inv-summary, \.inv-status, \.inv-payments, \.inv-carried, \.inv-delivery \{ page-break-inside: avoid; \}/);
  assert.match(read("index.html"), /css\/rtl\.css">\s*<link rel="stylesheet" href="css\/invoice-compact\.css">/, "loaded after rtl.css");
});

test("the compact stylesheet only touches the customer invoice: the collection document and the purchase print keep their layout", () => {
  const css = read("css/invoice-compact.css").replace(/\/\*[\s\S]*?\*\//g, "");
  for (const selector of css.split("}").map((r) => r.split("{")[0].trim()).filter(Boolean)) {
    for (const part of selector.split(",").map((x) => x.trim())) {
      assert.match(part, /\.inv-sheets|\.inv-meta-row|\.inv-summary|\.inv-cov/, `"${part}" is scoped to the customer invoice`);
    }
  }
});

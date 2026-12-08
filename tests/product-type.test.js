"use strict";

// The optional Product type (None / Dalle de sol / Faience / Porcelain / Rock / Évier / Ciment-colle / Pâte à joint / Parquet): the Stock form field, saving and editing it,
// backups, products and invoices saved before the field existed, and the text printed on the invoice.

const test = require("node:test");
const assert = require("node:assert/strict");
const { loadApp } = require("./helpers/app");
const { fillProductForm } = require("./helpers");

const TYPES = ["DalleDeSol", "Faience", "Porcelain", "Rock", "Evier", "CimentColle", "PateAJoint", "Parquet"];
const plain = (value) => JSON.parse(JSON.stringify(value));   // the app runs in its own context: compare plain data

async function startedApp(options) {
  const app = loadApp(options);
  const storage = await app.start();
  assert.equal(storage.mode, "ready", storage.reason);
  return app;
}

// The Stock form filled like a person would; returns what readProductForm() made of it.
const form = (app, extra) => fillProductForm(app, {
  pName: "ACRA Beige", pTileSize: "45*45", pCoveragePerBox: "1.44", pStock: "10", pStockUnit: "box",
  priceRows: [{ unit: "m2", price: "1000" }], ...extra,
});

// Saves a product through the Stock form and returns it as the app holds it.
async function addViaForm(app, extra) {
  const read = form(app, extra);
  assert.equal(read.error, undefined, read.error);
  await app.api.addProduct(read.values);
  return app.api.getProducts().find((p) => p.name === (extra && extra.pName ? extra.pName : "ACRA Beige"));
}

// Switches the language the app is shown in, the way the Settings language picker does.
function setLang(app, code) {
  app.api.getState().settings.language = code;
  app.api.applyData({ ...app.api.getState() });
}

const legacyProduct = (overrides) => ({
  id: "old-1", name: "ROZALIA Marfil", manufacturer: "", tileSize: "30*90", coveragePerBox: 1.62, description: "", sku: "ROZ",
  category: "", sellingPrice: 1200, priceUnit: "m2", stockUnit: "box", purchasePrice: null, stock: 8, ...overrides,
});

/* ---------- The form field ---------- */

test("the Stock form has a Product type dropdown: None (default), Dalle de sol, Faience, Porcelain, Rock, Évier, Ciment-colle, Pâte à joint, Parquet, and it is optional", () => {
  const html = loadApp().api.stockForm.html();
  const select = html.match(/<select id="pType">([^]*?)<\/select>/);
  assert.ok(select, "a select with the id pType");
  const options = [...select[1].matchAll(/<option value="([^"]*)"([^>]*)>([^<]*)<\/option>/g)].map((m) => ({ value: m[1], selected: /selected/.test(m[2]), text: m[3] }));
  assert.deepEqual(options.map((o) => o.value), ["", ...TYPES]);
  assert.deepEqual(options.map((o) => o.text), ["None", "Dalle de sol", "Faience", "Porcelain", "Rock", "Évier", "Ciment-colle", "Pâte à joint", "Parquet"]);
  assert.deepEqual(options.filter((o) => o.selected).map((o) => o.value), [""], "None is the default");
  assert.match(html, /<label for="pType" data-i18n="stock\.productType">Product type<\/label>/);
  assert.doesNotMatch(html, /id="pType"[^>]*(aria-required|required)/, "not mandatory");
  assert.doesNotMatch(html.match(/<label for="pType"[^]*?<\/label>/)[0], /class="req"/, "no asterisk");
  assert.ok(html.indexOf('id="pName"') < html.indexOf('id="pType"') && html.indexOf('id="pType"') < html.indexOf('id="pManufacturer"'), "right after the product name");
});

test("the form reads the type; a blank (None) choice saves an empty type; an unknown value is refused", () => {
  const app = loadApp();
  assert.equal(form(app).values.productType, "", "None by default");
  for (const type of TYPES) assert.equal(form(app, { pType: type }).values.productType, type);
  assert.equal(form(app, { pType: "" }).values.productType, "");
  const bad = form(app, { pType: "Marble" });
  assert.equal(bad.field, "pType");
  assert.match(bad.error, /product type/i);
});

test("choosing a type changes nothing else the form reads (prices, stock, calculations)", () => {
  const app = loadApp();
  const { productType: none, ...withoutType } = form(app).values;
  const { productType: typed, ...withType } = form(app, { pType: "Faience" }).values;
  assert.equal(none, "");
  assert.equal(typed, "Faience");
  assert.deepEqual(plain(withType), plain(withoutType));
});

test("the dropdown shows a saved product's type, and None for a product saved before the field existed", () => {
  const { api } = loadApp();
  const raw = api.ProductForm.toRaw;
  assert.equal(raw({ ...legacyProduct(), productType: "Rock" }).productType, "Rock");
  assert.equal(raw(legacyProduct()).productType, "");
  assert.equal(raw(null).productType, "");
  assert.match(api.ProductForm.create({ prefix: "x-", holder: {} }).html({ ...legacyProduct(), productType: "Faience" }), /<option value="Faience" selected data-i18n="productType\.Faience">Faience<\/option>/);
});

/* ---------- Saving, editing, reloading ---------- */

test("the type is saved with the product, kept when editing, changed or cleared, and still there after a reload", async () => {
  const app = await startedApp();
  const saved = await addViaForm(app, { pType: "DalleDeSol" });
  assert.equal(saved.productType, "DalleDeSol");
  assert.equal(app.field("pType").value, "", "the form goes back to None after saving");

  // Edit opens the saved type in the dropdown; saving again without touching it keeps it.
  app.api.startEditProduct(saved.id);
  assert.equal(app.field("pType").value, "DalleDeSol");
  let read = app.api.readProductForm();
  assert.equal(read.values.productType, "DalleDeSol");
  await app.api.updateProduct(saved.id, read.values);
  assert.equal(app.api.getProducts()[0].productType, "DalleDeSol");

  // Changed to another type, then cleared.
  app.api.startEditProduct(saved.id);
  app.field("pType").value = "Faience";
  await app.api.updateProduct(saved.id, app.api.readProductForm().values);
  assert.equal(app.api.getProducts()[0].productType, "Faience");
  app.api.startEditProduct(saved.id);
  app.field("pType").value = "";
  await app.api.updateProduct(saved.id, app.api.readProductForm().values);
  assert.equal(app.api.getProducts()[0].productType, "");

  // Saved in IndexedDB: a second copy of the app on the same database reads it back.
  app.api.startEditProduct(saved.id);
  app.field("pType").value = "Porcelain";
  await app.api.updateProduct(saved.id, app.api.readProductForm().values);
  const again = await startedApp({ indexedDB: app.indexedDB });
  assert.equal(again.api.getProducts().length, 1);
  assert.equal(again.api.getProducts()[0].productType, "Porcelain");
  assert.equal(again.api.getProducts()[0].stock, 10, "stock is untouched");
});

test("a product saved before the field existed loads, shows None, and saves without gaining a type", async () => {
  const app = await startedApp();
  await app.api.db.initDatabase();
  await app.api.db.commitChanges({ products: { put: [legacyProduct()], remove: [] } });   // stored exactly as an older version saved it
  const again = await startedApp({ indexedDB: app.indexedDB });
  const [product] = again.api.getProducts();
  assert.equal(product.name, "ROZALIA Marfil");
  assert.equal(product.productType, undefined, "nothing is added behind the person's back");

  again.api.startEditProduct(product.id);
  assert.equal(again.field("pType").value, "", "None");
  const read = again.api.readProductForm();
  assert.equal(read.error, undefined);
  assert.equal(read.values.productType, "");
  await again.api.updateProduct(product.id, read.values);
  assert.equal(again.api.getProducts()[0].sellingPrice, 1200);
  assert.equal(again.api.getProducts()[0].stock, 8);
});

test("a product made while recording a purchase can carry a type too", () => {
  const { api } = loadApp();
  const raw = { name: "ACRA Beige", productType: "DalleDeSol", tileSize: "45*45", coveragePerBox: "1.44", stockUnit: "box", prices: [{ unit: "m2", price: "1000" }] };
  const made = api.Validation.readProductInput(raw, { products: [], stockFromPurchase: true });
  assert.equal(made.error, undefined);
  assert.equal(made.values.productType, "DalleDeSol");
  assert.equal(api.Validation.readProductInput({ ...raw, productType: "Granite" }, { products: [], stockFromPurchase: true }).field, "productType");
  assert.equal(api.Validation.readProductInput({ ...raw, productType: undefined }, { products: [], stockFromPurchase: true }).values.productType, "", "left out = None");
});

/* ---------- Backups ---------- */

test("Export Backup / Import keep the type of every product, and a backup from before the field still imports", async () => {
  const app = await startedApp();
  await addViaForm(app, { pName: "ACRA Beige", pType: "DalleDeSol" });
  await addViaForm(app, { pName: "ROZALIA Marfil", pTileSize: "30*90", pType: "Faience" });
  await addViaForm(app, { pName: "Plain Tile" });
  await app.api.exportBackup();
  const text = await app.downloadedText();
  const exported = JSON.parse(text).data.products;
  assert.deepEqual(exported.map((p) => [p.name, p.productType]).sort(), [["ACRA Beige", "DalleDeSol"], ["Plain Tile", ""], ["ROZALIA Marfil", "Faience"]]);

  const other = await startedApp();
  await other.api.importBackup(other.file(text));
  const types = Object.fromEntries(other.api.getProducts().map((p) => [p.name, p.productType]));
  assert.deepEqual(plain(types), { "ACRA Beige": "DalleDeSol", "ROZALIA Marfil": "Faience", "Plain Tile": "" });

  // An old backup: its products have no productType at all.
  const old = JSON.parse(text);
  old.data.products = old.data.products.map(({ productType, ...rest }) => rest);
  const third = await startedApp();
  await third.api.importBackup(third.file(JSON.stringify(old)));
  assert.equal(third.api.getProducts().length, 3, "every product of the old backup was imported");
  assert.ok(third.api.getProducts().every((p) => p.productType === ""), "and they default to None");
});

// Product types are now a list the person manages in Settings (tests/product-types-settings.test.js), so a product may carry a
// type that is not one of the built-in ones (one added in Settings, or one taken out of the list later). A backup keeps it.
test("a backup keeps whatever type a product has, even one that is not a built-in type; only a type that is not text, or far too long, is refused", () => {
  const { api } = loadApp();
  for (const ok of [undefined, "", ...TYPES, "Granite", "Électricité"]) assert.equal(api.Validation.productProblem({ ...legacyProduct(), productType: ok }), "", String(ok));
  for (const bad of [5, {}, ["Rock"], null, "x".repeat(api.Validation.MAX_PRODUCT_TYPE_LENGTH + 1)]) {
    assert.notEqual(api.Validation.productProblem({ ...legacyProduct(), productType: bad }), "", JSON.stringify(bad).slice(0, 14));
  }
});

/* ---------- Invoices ---------- */

test("the invoice line shows the type on its own line under the name, and nothing extra when there is none", () => {
  const { api } = loadApp();
  // the name label no longer carries the type: no prefix, no suffix
  assert.equal(api.invoiceItemLabel({ name: "ACRA Beige", tileSize: "45*45", manufacturer: "", productType: "DalleDeSol" }), "ACRA Beige (45 × 45)");
  assert.equal(api.invoiceItemLabel({ name: "Marfil", tileSize: "", manufacturer: "Vega", productType: "Porcelain" }), "Marfil Vega");
  assert.equal(api.invoiceItemTypeHtml({ productType: "DalleDeSol" }), '<div class="inv-sub">Dalle de sol</div>');
  assert.equal(api.invoiceItemTypeHtml({ productType: "Faience" }), '<div class="inv-sub">Faience</div>');
  assert.equal(api.invoiceItemTypeHtml({ productType: "Porcelain" }), '<div class="inv-sub">Porcelain</div>');
  assert.equal(api.invoiceItemTypeHtml({ productType: "Rock" }), '<div class="inv-sub">Rock</div>');
  assert.equal(api.invoiceItemTypeHtml({ productType: "Evier" }), '<div class="inv-sub">Évier</div>');
  assert.equal(api.invoiceItemTypeHtml({ productType: "CimentColle" }), '<div class="inv-sub">Ciment-colle</div>');
  assert.equal(api.invoiceItemTypeHtml({ productType: "PateAJoint" }), '<div class="inv-sub">Pâte à joint</div>');
  for (const none of ["", undefined, null, "   "]) assert.equal(api.invoiceItemTypeHtml({ productType: none }), "", "no type: no empty line, no placeholder");
  assert.equal(api.invoiceItemLabel({ name: "(deleted product)", tileSize: "", manufacturer: "", productType: "" }), "(deleted product)");
});

// Sells 2 boxes of each product; returns { api, invoice } with the invoice saved by the app's own sale code.
async function sell(app, products) {
  for (const p of products) assert.equal(app.api.addToSale(p.id, "2", "box").ok, true);
  const result = await app.api.commit((d) => app.api.applySale(d, app.api.getSale()));
  assert.equal(result.error, undefined, result.error);
  return result.invoice;
}

test("the live preview, the saved invoice and the printed invoice all show the type; the type is kept on the saved line", async () => {
  const app = await startedApp();
  const daldosol = await addViaForm(app, { pName: "ACRA Beige", pTileSize: "45*45", pType: "DalleDeSol" });
  const faience = await addViaForm(app, { pName: "ROZALIA Marfil", pTileSize: "30*90", pType: "Faience" });
  const plainTile = await addViaForm(app, { pName: "ROZALIA Marfil Decor", pTileSize: "30*90" });
  for (const p of [daldosol, faience, plainTile]) assert.equal(app.api.addToSale(p.id, "2", "box").ok, true);

  const preview = app.api.invoiceHtml(app.api.draftInvoice());   // what the page shows while the sale is being made
  assert.match(preview, /<td>ACRA Beige \(45 × 45\)<div class="inv-sub">Dalle de sol(?:<span class="inv-sep"> · <\/span><span class="inv-cov">[^<]*<\/span>)?<\/div><\/td>/);
  assert.match(preview, /<td>ROZALIA Marfil \(30 × 90\)<div class="inv-sub">Faience(?:<span class="inv-sep"> · <\/span><span class="inv-cov">[^<]*<\/span>)?<\/div><\/td>/);
  assert.match(preview, /<td>ROZALIA Marfil Decor \(30 × 90\)(?:<div class="inv-sub"><span class="inv-cov">[^<]*<\/span><\/div>)?<\/td>/, "no type: only the name (and the coverage, when there is one), no empty line");
  assert.doesNotMatch(preview, /None|—/);

  const result = await app.api.commit((d) => app.api.applySale(d, app.api.getSale()));
  assert.equal(result.error, undefined, result.error);
  const invoice = result.invoice;
  assert.deepEqual(plain(invoice.items.map((i) => i.productType)), ["DalleDeSol", "Faience", ""], "kept on each saved line");

  // The saved invoice is what viewing, printing and the PDF use (window.print() prints this same markup).
  const saved = app.api.getInvoices().find((i) => i.invoiceNumber === invoice.invoiceNumber);
  const html = app.api.invoiceHtml(saved);
  assert.match(html, /<td>ACRA Beige \(45 × 45\)<div class="inv-sub">Dalle de sol(?:<span class="inv-sep"> · <\/span><span class="inv-cov">[^<]*<\/span>)?<\/div><\/td>/);
  assert.match(html, /<td>ROZALIA Marfil \(30 × 90\)<div class="inv-sub">Faience(?:<span class="inv-sep"> · <\/span><span class="inv-cov">[^<]*<\/span>)?<\/div><\/td>/);
  assert.match(html, /<td>ROZALIA Marfil Decor \(30 × 90\)(?:<div class="inv-sub"><span class="inv-cov">[^<]*<\/span><\/div>)?<\/td>/);
  assert.doesNotMatch(html, /Dalle de sol — |— ACRA/, "the type is never before the name");
});

test("a saved invoice keeps the type it was sold with, even if the product's type is changed or removed later", async () => {
  const app = await startedApp();
  const product = await addViaForm(app, { pName: "ACRA Beige", pType: "DalleDeSol" });
  const invoice = await sell(app, [product]);
  app.api.startEditProduct(product.id);
  app.field("pType").value = "Faience";
  await app.api.updateProduct(product.id, app.api.readProductForm().values);
  assert.equal(app.api.getProducts()[0].productType, "Faience");
  const saved = app.api.getInvoices().find((i) => i.invoiceNumber === invoice.invoiceNumber);
  assert.match(app.api.invoiceHtml(saved), /<td>ACRA Beige \(45 × 45\)<div class="inv-sub">Dalle de sol(?:<span class="inv-sep"> · <\/span><span class="inv-cov">[^<]*<\/span>)?<\/div><\/td>/);
  assert.doesNotMatch(app.api.invoiceHtml(saved), /Faience/);

  // A new sale of the same product uses the product's current type.
  const next = await sell(app, [app.api.getProducts()[0]]);
  assert.equal(next.items[0].productType, "Faience");

  // The type also survives a backup of the invoices.
  await app.api.exportBackup();
  const items = JSON.parse(await app.downloadedText()).data.invoices.flatMap((i) => i.items);
  assert.deepEqual(plain(items.map((i) => i.productType).sort()), ["DalleDeSol", "Faience"]);
});

test("invoices saved before the field existed still load and print exactly as before", async () => {
  const app = await startedApp();
  const product = await addViaForm(app, { pName: "ACRA Beige", pType: "DalleDeSol" });
  const invoice = await sell(app, [product]);
  // The same invoice as an older version saved it: the line has no productType at all.
  const old = plain(app.api.getInvoices().find((i) => i.invoiceNumber === invoice.invoiceNumber));
  delete old.items[0].productType;
  const html = app.api.invoiceHtml(old);
  assert.match(html, /<td>ACRA Beige \(45 × 45\)(?:<div class="inv-sub"><span class="inv-cov">[^<]*<\/span><\/div>)?<\/td>/);
  assert.doesNotMatch(html, /Dalle de sol|None|<td>\s*—/);
  assert.equal(app.api.Validation.invoiceProblem(old), "", "an old invoice is still valid");
  assert.equal(app.api.Validation.invoiceProblem(invoice), "", "and so is one with the type");

  const restored = await startedApp();
  const file = JSON.parse((await (async () => { await app.api.exportBackup(); return app.downloadedText(); })()));
  file.data.invoices = [old];
  await restored.api.importBackup(restored.file(JSON.stringify(file)));
  assert.equal(restored.api.getInvoices().length, 1);
  assert.match(restored.api.invoiceHtml(restored.api.getInvoices()[0]), /<td>ACRA Beige \(45 × 45\)(?:<div class="inv-sub"><span class="inv-cov">[^<]*<\/span><\/div>)?<\/td>/);
});

test("the type changes no price, stock, total or payment on the invoice", async () => {
  const numbers = async (type) => {
    const app = await startedApp();
    const product = await addViaForm(app, { pName: "ACRA Beige", pType: type });
    const invoice = await sell(app, [product]);
    const { productType, productId, ...item } = invoice.items[0];   // the id is random for every product
    return plain({ item, total: invoice.total, subtotal: invoice.subtotal, stock: app.api.getProducts()[0].stock, price: app.api.getProducts()[0].sellingPrice });
  };
  const none = await numbers("");
  for (const type of TYPES) assert.deepEqual(await numbers(type), none, type);
});

test("the delivery and collection documents show the type too", async () => {
  const app = await startedApp();
  const product = await addViaForm(app, { pName: "ACRA Beige", pTileSize: "45*45", pType: "DalleDeSol", pStock: "1" });
  assert.equal(app.api.addToSale(product.id, "1", "box").ok, true);
  const line = app.api.getSale().items[0];
  app.api.setSalePartial(line.lineId, true);                              // "deliver only part now": 3 sold, 1 in stock
  assert.equal(app.api.updateSaleQuantity(line.lineId, "3").error, undefined);
  const result = await app.api.commit((d) => app.api.applySale(d, app.api.getSale()));
  assert.equal(result.error, undefined, result.error);
  const saved = app.api.getInvoices()[0];
  assert.match(app.api.collectionHtml(saved), /ACRA Beige \(45 × 45\)<div class="inv-sub">Dalle de sol(?:<span class="inv-sep"> · <\/span><span class="inv-cov">[^<]*<\/span>)?<\/div>/);
  assert.match(app.api.invoiceHtml(saved), /ACRA Beige \(45 × 45\)<div class="inv-sub">Dalle de sol(?:<span class="inv-sep"> · <\/span><span class="inv-cov">[^<]*<\/span>)?<\/div>/);
});

/* ---------- Names, French labels and the old spelling ---------- */

test("the dropdown labels: Dalle de sol, Faience, Porcelain, Rock in English and Dalle de sol, Faïence, Porcelaine, Pierre in French; Évier, Ciment-colle, Pâte à joint in both", () => {
  const options = (lang) => {
    const app = loadApp();
    setLang(app, lang);
    const html = app.api.stockForm.html();
    const select = html.match(/<select id="pType">([^]*?)<\/select>/)[1];
    return [...select.matchAll(/<option value="([^"]*)"[^>]*>([^<]*)<\/option>/g)].map((m) => [m[1], m[2]]);
  };
  assert.deepEqual(options("en"), [["", "None"], ["DalleDeSol", "Dalle de sol"], ["Faience", "Faience"], ["Porcelain", "Porcelain"], ["Rock", "Rock"], ["Evier", "Évier"], ["CimentColle", "Ciment-colle"], ["PateAJoint", "Pâte à joint"], ["Parquet", "Parquet"]]);
  assert.deepEqual(options("fr"), [["", "Aucun"], ["DalleDeSol", "Dalle de sol"], ["Faience", "Faïence"], ["Porcelain", "Porcelaine"], ["Rock", "Pierre"], ["Evier", "Évier"], ["CimentColle", "Ciment-colle"], ["PateAJoint", "Pâte à joint"], ["Parquet", "Parquet"]]);
});

test("the invoice shows the type in the language of the app, under the name", async () => {
  const app = await startedApp();
  const products = [];
  for (const [name, type] of [["ACRA Beige", "DalleDeSol"], ["ROZALIA", "Faience"], ["Slab", "Rock"], ["Gres", "Porcelain"]]) products.push(await addViaForm(app, { pName: name, pType: type }));
  const invoice = await sell(app, products);
  setLang(app, "fr");
  const fr = app.api.invoiceHtml(invoice);
  for (const [name, label] of [["ACRA Beige", "Dalle de sol"], ["ROZALIA", "Faïence"], ["Slab", "Pierre"], ["Gres", "Porcelaine"]]) {
    assert.match(fr, new RegExp(`<td>${name} \\(45 × 45\\)<div class="inv-sub">${label}(?:<span class="inv-sep"> · </span><span class="inv-cov">[^<]*</span>)?</div></td>`), `${name}: ${label}`);
  }
  setLang(app, "en");
  const en = app.api.invoiceHtml(invoice);
  assert.match(en, /<div class="inv-sub">Faience(?:<span class="inv-sep"> · <\/span><span class="inv-cov">[^<]*<\/span>)?<\/div>/);
  assert.match(en, /<div class="inv-sub">Rock(?:<span class="inv-sep"> · <\/span><span class="inv-cov">[^<]*<\/span>)?<\/div>/);
});

test("the type line uses the very same class as the converted quantity, with no badge, box or icon", async () => {
  const app = await startedApp();
  const product = await addViaForm(app, { pName: "ACRA Beige", pTileSize: "45*45", pType: "DalleDeSol" });
  const html = app.api.invoiceHtml(await sell(app, [product]));
  const cell = html.match(/<tr><td>(ACRA Beige[^]*?)<\/td><td class="num">/)[1];
  assert.equal(cell, 'ACRA Beige (45 × 45)<div class="inv-sub">Dalle de sol<span class="inv-sep"> · </span><span class="inv-cov">1.44 m²/box</span></div>', "the type, then the coverage per box, on the same grey line");
  assert.match(html, /<td class="num">[^<]*<div class="inv-sub">[\d.,\s]+ m²<\/div>/, "the quantity detail is the same inv-sub block");
  assert.doesNotMatch(cell, /badge|icon|<svg|<img/);
  assert.deepEqual([...cell.matchAll(/<span class="([^"]+)"/g)].map((m) => m[1]), ["inv-sep", "inv-cov"], "only the separator and the coverage are inside the line");
});

test("the old spellings Daldosol and DalleDeSol are read as Dalle de sol (DalleDeSol): products, backups and invoices saved before keep working", async () => {
  const { api } = loadApp();
  assert.equal(api.Validation.normalizeProductType("Daldosol"), "DalleDeSol");
  assert.equal(api.Validation.normalizeProductType("Daltosol"), "DalleDeSol");
  assert.equal(api.Validation.normalizeProductType("DalleDeSol"), "DalleDeSol");
  assert.equal(api.Validation.normalizeProductType("Granite"), "Granite", "a type that is not a built-in one is kept as it is, never blanked");
  assert.equal(api.Validation.normalizeProductType(undefined), "");
  assert.equal(api.normalizeProduct(legacyProduct({ productType: "Daldosol" })).productType, "DalleDeSol");
  assert.equal(api.Validation.productProblem({ ...legacyProduct(), productType: "Daltosol" }), "", "a backup saved by the first patch is not refused either");
  assert.equal(api.Validation.productProblem({ ...legacyProduct(), productType: "Daldosol" }), "", "an old backup is not refused");
  assert.equal(api.Validation.readProductInput({ name: "A", productType: "Daldosol", coveragePerBox: "1.44", stockUnit: "box", prices: [{ unit: "m2", price: "1000" }] }, { products: [], stockFromPurchase: true }).values.productType, "DalleDeSol");
  assert.equal(api.productTypeLabel("Daldosol"), "Dalle de sol");
  assert.equal(api.productTypeLabel("Daltosol"), "Dalle de sol");
  assert.equal(api.productTypeLabel("DalleDeSol"), "Dalle de sol");
  assert.equal(api.invoiceItemTypeHtml({ productType: "Daldosol" }), '<div class="inv-sub">Dalle de sol</div>');

  // a product stored with the old spelling is not rewritten behind the person's back, but it shows Dalle de sol when edited,
  // is saved as DalleDeSol when saved, and a new sale of it is snapshotted as DalleDeSol
  const app = await startedApp();
  await app.api.db.initDatabase();
  await app.api.db.commitChanges({ products: { put: [legacyProduct({ productType: "Daldosol" })], remove: [] } });
  const again = await startedApp({ indexedDB: app.indexedDB });
  const [product] = again.api.getProducts();
  assert.equal(product.name, "ROZALIA Marfil", "the product loads");
  again.api.startEditProduct(product.id);
  assert.equal(again.field("pType").value, "DalleDeSol", "the dropdown shows the corrected type, not None");
  const sold = await sell(again, [product]);
  assert.equal(sold.items[0].productType, "DalleDeSol");
  again.api.startEditProduct(product.id);
  await again.api.updateProduct(product.id, again.api.readProductForm().values);
  assert.equal(again.api.getProducts()[0].productType, "DalleDeSol");
  assert.equal(again.api.getProducts()[0].sellingPrice, 1200, "nothing else changed");

  // an invoice sold before the correction keeps its saved line and shows the correct spelling
  const invoice = plain(sold);
  invoice.items[0].productType = "Daldosol";
  assert.equal(again.api.Validation.invoiceProblem(invoice), "");
  assert.match(again.api.invoiceHtml(invoice), /<div class="inv-sub">Dalle de sol(?:<span class="inv-sep"> · <\/span><span class="inv-cov">[^<]*<\/span>)?<\/div>/);
  assert.doesNotMatch(again.api.invoiceHtml(invoice), /Daldosol/);
});

/* ---------- Évier, Ciment-colle, Pâte à joint ---------- */

test("the three added types are chosen in the Stock form, saved, shown when editing, kept after a reload, and cleared again", async () => {
  const app = await startedApp();
  const names = { Evier: "Évier Inox", CimentColle: "Ciment-colle Gris", PateAJoint: "Pâte Blanche" };
  const saved = {};
  for (const type of Object.keys(names)) saved[type] = await addViaForm(app, { pName: names[type], pType: type });
  for (const type of Object.keys(names)) assert.equal(saved[type].productType, type, type);

  for (const type of Object.keys(names)) {
    app.api.startEditProduct(saved[type].id);
    assert.equal(app.field("pType").value, type, "the dropdown shows the saved type when editing: " + type);
  }
  const again = await startedApp({ indexedDB: app.indexedDB });
  assert.deepEqual(plain(Object.fromEntries(again.api.getProducts().map((p) => [p.name, p.productType]))),
    { "Évier Inox": "Evier", "Ciment-colle Gris": "CimentColle", "Pâte Blanche": "PateAJoint" }, "still there after a reload");

  again.api.startEditProduct(saved.Evier.id);
  again.field("pType").value = "";
  await again.api.updateProduct(saved.Evier.id, again.api.readProductForm().values);
  assert.equal(again.api.getProducts().find((p) => p.name === "Évier Inox").productType, "", "None again");
});

test("the added types appear on the invoice line under the name in the app language, in the preview, saved invoice and backup", async () => {
  const app = await startedApp();
  const products = [];
  for (const [name, type] of [["Évier Inox", "Evier"], ["Colle Gris", "CimentColle"], ["Joint Blanc", "PateAJoint"]]) products.push(await addViaForm(app, { pName: name, pType: type }));
  const invoice = await sell(app, products);
  assert.deepEqual(plain(invoice.items.map((i) => i.productType)), ["Evier", "CimentColle", "PateAJoint"], "kept on each saved line");
  for (const lang of ["en", "fr"]) {
    setLang(app, lang);
    const html = app.api.invoiceHtml(invoice);
    for (const [name, label] of [["Évier Inox", "Évier"], ["Colle Gris", "Ciment-colle"], ["Joint Blanc", "Pâte à joint"]]) {
      assert.match(html, new RegExp(`<td>${name} \\(45 × 45\\)<div class="inv-sub">${label}(?:<span class="inv-sep"> · </span><span class="inv-cov">[^<]*</span>)?</div></td>`), `${lang}: ${name}`);
    }
  }

  await app.api.exportBackup();
  const restored = await startedApp();
  await restored.api.importBackup(restored.file(await app.downloadedText()));
  assert.deepEqual(plain(restored.api.getInvoices()[0].items.map((i) => i.productType)), ["Evier", "CimentColle", "PateAJoint"]);
  assert.deepEqual(plain(restored.api.getProducts().map((p) => p.productType).sort()), ["CimentColle", "Evier", "PateAJoint"]);
});

test("a product of an existing type is unaffected by the added types: same stored values, same labels", () => {
  const { api } = loadApp();
  assert.deepEqual(plain(api.Validation.PRODUCT_TYPES.slice(0, 4)), ["DalleDeSol", "Faience", "Porcelain", "Rock"], "the stored values of the existing types did not change");
  for (const type of TYPES) assert.equal(api.Validation.normalizeProductType(type), type, type);
  assert.equal(api.Validation.normalizeProductType("Evier "), "Evier", "spaces around a type are dropped; the value is never turned into another type");
});

/* ---------- Parquet ---------- */

test("Parquet is the last type in the list, with the same label in English, French and Arabic, and the existing stored values are untouched", () => {
  const { api } = loadApp();
  assert.deepEqual(plain(api.Validation.PRODUCT_TYPES), TYPES);
  assert.equal(api.Validation.PRODUCT_TYPES[api.Validation.PRODUCT_TYPES.length - 1], "Parquet");
  assert.equal(api.Validation.normalizeProductType("Parquet"), "Parquet");
  assert.equal(api.Validation.normalizeProductType("parquet"), "parquet", "another spelling is a different, custom type: kept as written, never blanked or turned into Parquet");
  assert.equal(api.Validation.isBuiltInProductType("parquet"), false, "and it is not the built-in type, so it has no translated label");
  assert.equal(api.productTypeLabel("Parquet"), "Parquet");
  const messages = (file) => {   // the language file registers its messages with I18n.register(code, name, messages)
    let loaded = {};
    const context = require("node:vm").createContext({ I18n: { register: (code, name, m) => { loaded = m; } } });
    require("node:vm").runInContext(require("node:fs").readFileSync(require("node:path").join(__dirname, "..", "java script", file), "utf8"), context, { filename: file });
    return loaded;
  };
  assert.equal(messages("lang/en.js")["productType.Parquet"], "Parquet");
  assert.equal(messages("lang/fr.js")["productType.Parquet"], "Parquet");
  assert.ok(messages("lang/ar.js")["productType.Parquet"], "Arabic has a label too");
});

test("a Parquet product is created through the Stock form, shown when editing, kept after a reload, edited without losing its other fields and cleared again", async () => {
  const app = await startedApp();
  const saved = await addViaForm(app, { pName: "Chêne Naturel", pTileSize: "", pCoveragePerBox: "2.2", pStock: "14", pType: "Parquet", pManufacturer: "Vega", pSku: "PQ-1" });
  assert.equal(saved.productType, "Parquet");

  app.api.startEditProduct(saved.id);
  assert.equal(app.field("pType").value, "Parquet", "the dropdown shows Parquet when editing");

  const again = await startedApp({ indexedDB: app.indexedDB });
  const reloaded = again.api.getProducts().find((p) => p.name === "Chêne Naturel");
  assert.equal(reloaded.productType, "Parquet", "still Parquet after a reload");

  again.api.startEditProduct(reloaded.id);
  again.field("pName").value = "Chêne Naturel Brossé";
  await again.api.updateProduct(reloaded.id, again.api.readProductForm().values);
  const edited = again.api.getProducts().find((p) => p.id === reloaded.id);
  assert.equal(edited.productType, "Parquet", "editing another field keeps the type");
  for (const key of ["manufacturer", "sku", "coveragePerBox", "stock", "stockUnit", "sellingPrice", "priceUnit"]) assert.deepEqual(plain(edited[key]), plain(reloaded[key]), key + " unchanged");

  again.api.startEditProduct(edited.id);
  again.field("pType").value = "";
  await again.api.updateProduct(edited.id, again.api.readProductForm().values);
  assert.equal(again.api.getProducts().find((p) => p.id === edited.id).productType, "", "None again");
});

test("an existing product can be switched to Parquet without changing anything else about it", async () => {
  const app = await startedApp();
  const tile = await addViaForm(app, { pName: "ACRA Beige", pTileSize: "45*45", pType: "DalleDeSol" });
  app.api.startEditProduct(tile.id);
  app.field("pType").value = "Parquet";
  await app.api.updateProduct(tile.id, app.api.readProductForm().values);
  const after = app.api.getProducts().find((p) => p.id === tile.id);
  assert.equal(after.productType, "Parquet");
  assert.deepEqual(plain({ ...after, productType: "" }), plain({ ...tile, productType: "" }), "every other field is exactly as it was");
});

test("a Parquet product is found by its name and by its type, and shows the type in the suggestions", async () => {
  const app = await startedApp();
  await addViaForm(app, { pName: "Chêne Naturel", pTileSize: "", pType: "Parquet" });
  await addViaForm(app, { pName: "ACRA Beige", pTileSize: "45*45", pType: "DalleDeSol" });
  const found = (query) => plain(app.api.Validation.suggestProducts(query, app.api.getProducts()).map((p) => p.name));
  assert.deepEqual(found("chene"), ["Chêne Naturel"]);
  assert.deepEqual(found("parquet"), ["Chêne Naturel"], "the type is searchable");
  assert.deepEqual(found("dalle"), ["ACRA Beige"], "the other types still are");
});

test("a Parquet product is sold with the existing calculation: type on the invoice line, price, total and stock as for any other product", async () => {
  const app = await startedApp();
  const parquet = await addViaForm(app, { pName: "Chêne Naturel", pTileSize: "", pCoveragePerBox: "2", pStock: "10", pType: "Parquet", priceRows: [{ unit: "m2", price: "1500" }] });
  const control = await addViaForm(app, { pName: "Chêne Naturel Témoin", pTileSize: "", pCoveragePerBox: "2", pStock: "10", pType: "", priceRows: [{ unit: "m2", price: "1500" }] });
  const invoice = await sell(app, [parquet, control]);
  const [line, plainLine] = invoice.items;
  assert.equal(line.productType, "Parquet", "kept on the saved line");
  for (const key of ["qty", "sellingUnit", "unitPrice", "unitPriceUnit", "priceUnit", "total", "stockDeducted"]) assert.deepEqual(plain(line[key]), plain(plainLine[key]), key + " is the same as for a product without a type");
  assert.equal(line.total, 6000, "2 boxes of 2 m² at 1,500 DA/m²");
  assert.equal(app.api.getProducts().find((p) => p.id === parquet.id).stock, 8, "2 boxes taken out of 10");
  assert.equal(app.api.getProducts().find((p) => p.id === control.id).stock, 8, "same deduction as without a type");
  for (const lang of ["en", "fr"]) {
    setLang(app, lang);
    assert.match(app.api.invoiceHtml(invoice), /<td>Chêne Naturel<div class="inv-sub">Parquet(?:<span class="inv-sep"> · <\/span><span class="inv-cov">[^<]*<\/span>)?<\/div><\/td>/, lang);
  }
  assert.match(app.api.invoiceHtml(invoice), /<td>Chêne Naturel Témoin(?:<div class="inv-sub"><span class="inv-cov">[^<]*<\/span><\/div>)?<\/td>/, "no type: only the name (and the coverage, when there is one)");
  await app.api.exportBackup();
  const restored = await startedApp();
  await restored.api.importBackup(restored.file(await app.downloadedText()));
  assert.equal(restored.api.getInvoices()[0].items[0].productType, "Parquet", "kept in a backup");
  assert.equal(restored.api.getProducts().find((p) => p.name === "Chêne Naturel").productType, "Parquet");
  assert.equal(restored.api.Validation.invoiceProblem(restored.api.getInvoices()[0]), "");
});

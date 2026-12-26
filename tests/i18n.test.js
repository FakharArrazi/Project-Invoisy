"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

let fakeIndexedDB = null;
try { fakeIndexedDB = require("fake-indexeddb"); } catch { /* only needed by tests that save data */ }

const SCRIPT_DIR = path.join(__dirname, "..", "java script");
// Add a new language's file here (and in index.html and tests/helpers.js).
const LANGUAGE_FILES = ["i18n.js", "lang/en.js", "lang/fr.js", "lang/ar.js"];
const read = (file) => fs.readFileSync(path.join(SCRIPT_DIR, file), "utf8");

// Loads only the language files: enough to check the dictionaries.
function loadI18n() {
  const context = { Intl };
  vm.createContext(context);
  for (const file of LANGUAGE_FILES) vm.runInContext(read(file), context, { filename: file });
  return context.I18n;
}

// The app itself, with the same small stand-ins for the page that product-model.test.js uses.
function loadApp() {
  const fields = new Map();
  const element = (id) => {
    if (!fields.has(id)) fields.set(id, {
      id, value: "", textContent: "", innerHTML: "", className: "", hidden: false, dataset: {}, style: {}, offsetHeight: 0,
      classList: { toggle() {} }, reset() {}, focus() {}, querySelectorAll() { return []; }, setAttribute() {}, removeAttribute() {},
    });
    return fields.get(id);
  };
  const values = new Map();
  const exports = {};
  const root = { style: { setProperty() {} }, dataset: {} };       // <html>: applyLanguage writes lang and dir here
  const context = {
    __INVOISY_TEST_EXPORTS__: exports,
    console,
    Intl,
    document: { getElementById: element, querySelectorAll: () => [], documentElement: root },
    window: {},
    localStorage: { getItem: (k) => (values.has(k) ? values.get(k) : null), setItem: (k, v) => values.set(k, String(v)), removeItem: (k) => values.delete(k) },
    navigator: {},
    indexedDB: fakeIndexedDB ? new fakeIndexedDB.IDBFactory() : undefined,
    setTimeout, clearTimeout, structuredClone,
  };
  vm.createContext(context);
  for (const file of LANGUAGE_FILES.concat(["calc.js", "purchases.js", "workers.js", "validation.js", "product-form.js", "debt.js", "returns.js", "analytics.js", "database.js", "autobackup.js", "purchases-ui.js", "workers-ui.js", "dashboard.js", "returns-ui.js", "documents-ui.js", "script.js"])) vm.runInContext(read(file), context, { filename: file });
  const api = exports;
  const useLanguage = (language) => api.applyData({
    products: [], invoices: [], settings: { ...api.DEFAULT_SETTINGS, language }, counter: 0, lastSaved: "",
  });
  return { api, I18n: context.I18n, Calc: context.Calc, useLanguage, field: element, root };
}

const placeholders = (text) => [...text.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort().join(",");

/* ---------- The dictionaries ---------- */

test("every language has exactly the keys English has", () => {
  const I18n = loadI18n();
  const en = loadMessages("lang/en.js");
  for (const { code } of I18n.languages()) {
    const keys = Object.keys(loadMessages(`lang/${code}.js`));
    // Arabic may add the plural forms English does not have (".two", ".few", ...) for text English counts with ".other".
    const extraForm = (k) => /\.(zero|two|few|many)$/.test(k) && k.replace(/\.[a-z]+$/, ".other") in en;
    assert.deepEqual(keys.filter((k) => !(k in en) && !extraForm(k)), [], `${code} has keys English does not`);
    assert.deepEqual(Object.keys(en).filter((k) => !keys.includes(k)), [], `${code} is missing keys`);
  }
});

test("every translation keeps the {placeholders} of the English text", () => {
  const en = loadMessages("lang/en.js");
  for (const code of ["fr"]) {
    const messages = loadMessages(`lang/${code}.js`);
    for (const key of Object.keys(en)) {
      assert.equal(placeholders(messages[key]), placeholders(en[key]), `${code}: placeholders differ for ${key}`);
    }
  }
  // Arabic: the same, except that a counted text may leave {n} out when the word itself carries the number
  // ("يوم واحد", "يومين"), and may never use a placeholder English does not have.
  const ar = loadMessages("lang/ar.js");
  for (const [key, text] of Object.entries(ar)) {
    const base = key in en ? key : key.replace(/\.[a-z]+$/, ".other");
    const counted = /\.(one|two|few|many|zero|other)$/.test(key);
    if (!counted) assert.equal(placeholders(text), placeholders(en[base]), `ar: placeholders differ for ${key}`);
    else {
      const allowed = new Set(placeholders(en[base]).split(",").filter(Boolean));
      for (const name of placeholders(text).split(",").filter(Boolean)) assert.ok(allowed.has(name), `ar: ${key} uses {${name}}, which English does not`);
    }
  }
});

test("counted text always comes as a .one and a .other pair", () => {
  for (const file of ["lang/en.js", "lang/fr.js", "lang/ar.js"]) {
    const keys = Object.keys(loadMessages(file));
    for (const key of keys.filter((k) => k.endsWith(".one"))) assert.ok(keys.includes(key.replace(/\.one$/, ".other")), `${file}: ${key} has no .other`);
    for (const key of keys.filter((k) => k.endsWith(".other"))) assert.ok(keys.includes(key.replace(/\.other$/, ".one")), `${file}: ${key} has no .one`);
  }
});

test("French has no empty values and uses non-breaking spaces before : ? ! ; and inside « »", () => {
  const fr = loadMessages("lang/fr.js");
  for (const [key, text] of Object.entries(fr)) {
    assert.ok(text.length > 0, `${key} is empty`);
    assert.doesNotMatch(text, / [:;?!»]|« /, `${key} has a breaking space before punctuation`);
  }
});

// Reads a language file's messages by running it against a stand-in I18n.register.
function loadMessages(file) {
  let messages;
  const context = { I18n: { register: (code, name, m) => { messages = m; } } };
  vm.createContext(context);
  vm.runInContext(read(file), context, { filename: file });
  return messages;
}

/* ---------- The code only asks for text that exists ---------- */

test("every text key used in the code or in index.html exists in English", () => {
  const en = loadMessages("lang/en.js");
  // A key ending in "." is the start of a key built at run time ("demo.cat." + category, "unit." + unit);
  // the "units and demo products are translated" test checks those.
  const known = (key) => key.endsWith(".") || key in en || (`${key}.one` in en && `${key}.other` in en);
  const namespaces = [...new Set(Object.keys(en).map((k) => k.split(".")[0]))];
  const literal = new RegExp(`"((?:${namespaces.join("|")})\\.[A-Za-z0-9.]+)"`, "g");

  const used = new Map();   // key -> where
  for (const file of ["script.js", "calc.js", "purchases.js", "purchases-ui.js", "workers.js", "workers-ui.js", "dashboard.js", "validation.js", "product-form.js", "debt.js", "returns.js", "returns-ui.js", "documents-ui.js", "analytics.js", "database.js", "autobackup.js"]) {
    for (const m of read(file).matchAll(literal)) used.set(m[1], file);
  }
  const html = fs.readFileSync(path.join(__dirname, "..", "index.html"), "utf8");
  for (const m of html.matchAll(/data-i18n(?:-[a-z-]+)?="([^"]+)"/g)) used.set(m[1], "index.html");

  const missing = [...used].filter(([key]) => !known(key)).map(([key, file]) => `${key} (${file})`);
  assert.deepEqual(missing, []);
  assert.ok(used.size > 100, "the scan should find the keys the app uses");
});

test("units and demo products are translated", () => {
  const { api } = loadApp();
  const en = loadMessages("lang/en.js");
  const fr = loadMessages("lang/fr.js");
  for (const unit of ["piece", "box", "m2", "kg", "m"]) {
    assert.ok(`unit.${unit}` in en && `price.${unit}` in en, `unit ${unit}`);
    assert.ok(`unit.${unit}` in fr && `price.${unit}` in fr, `unit ${unit} (fr)`);
  }
  for (const demo of api.DEMO_PRODUCTS) {
    assert.ok(`demo.${demo.sku}.name` in en && `demo.${demo.sku}.name` in fr, `demo name ${demo.sku}`);
    if (demo.description) assert.ok(`demo.${demo.sku}.description` in fr, `demo description ${demo.sku}`);
    assert.ok(`demo.cat.${demo.category.toLowerCase()}` in fr, `demo category ${demo.category}`);
  }
});

/* ---------- The engine ---------- */

test("the language switches, falls back to English, and ignores unknown codes", () => {
  const I18n = loadI18n();
  assert.equal(I18n.language(), "en");
  assert.equal(I18n.t("nav.settings"), "Settings");
  I18n.setLanguage("fr");
  assert.equal(I18n.t("nav.settings"), "Paramètres");
  assert.equal(I18n.setLanguage("de"), "en");              // unknown: back to English
  assert.equal(I18n.t("no.such.key"), "no.such.key");       // unknown key: shows the key, never crashes
  assert.equal(I18n.t("stock.n", { n: 3 }), "Stock: 3");
  assert.deepEqual(Array.from(I18n.languages(), (l) => l.name), ["English", "Français", "العربية"]);
});

test("plurals follow the language: French 0 and 1 are singular, English only 1", () => {
  const I18n = loadI18n();
  assert.equal(I18n.tn("storage.countProducts", 0), "0 products");
  assert.equal(I18n.tn("storage.countProducts", 1), "1 product");
  I18n.setLanguage("fr");
  assert.equal(I18n.tn("storage.countProducts", 0), "0 produit");
  assert.equal(I18n.tn("storage.countProducts", 1), "1 produit");
  assert.equal(I18n.tn("storage.countProducts", 2), "2 produits");
});

/* ---------- The app in French ---------- */

test("numbers and money follow the language", () => {
  const { api, useLanguage } = loadApp();
  assert.equal(api.money(1152.5), "1,152.5 DA");
  useLanguage("fr");
  assert.equal(api.money(1152.5), "1\u00a0152,5 DA");     // no-break space between groups, comma decimal
});

test("sale errors and form checks speak French", () => {
  const { api, useLanguage, field } = loadApp();
  useLanguage("fr");
  api.applyData({
    products: [api.normalizeProduct({ id: "t1", name: "Tile", sellingPrice: 800, priceUnit: "m2", stock: 3, tileSize: "60*60", coveragePerBox: 1.44 })],
    invoices: [], settings: { ...api.DEFAULT_SETTINGS, language: "fr" }, counter: 0, lastSaved: "",
  });
  assert.equal(api.addToSale("t1", "9", "box").error, "Stock insuffisant. Quantité disponible\u00a0: 3 Cartons.");   // the stock is shown with its unit
  assert.equal(api.addToSale("t1", "0", "box").error, "La quantité doit être un nombre entier d’au moins 1.");
  assert.equal(api.productProblem({ ...api.normalizeProduct({ id: "x", name: "A", sellingPrice: 1 }), priceUnit: "bogus" }), "unité de prix non valide");
  field("pName").value = "";
  assert.equal(api.readProductForm().error, "Le nom du produit est obligatoire.");
});

test("price conversion messages use the unit names of the language", () => {
  const { api, useLanguage } = loadApp();
  const cement = { id: "c1", name: "Ciment", sellingPrice: 300, priceUnit: "kg", stock: 10 };
  useLanguage("en");
  api.applyData({ products: [api.normalizeProduct(cement)], invoices: [], settings: { ...api.DEFAULT_SETTINGS }, counter: 0, lastSaved: "" });
  assert.equal(api.addToSale("c1", "1", "piece").error, "Ciment is priced per kg, so it can't be sold by piece.");
  api.applyData({ products: [api.normalizeProduct(cement)], invoices: [], settings: { ...api.DEFAULT_SETTINGS, language: "fr" }, counter: 0, lastSaved: "" });
  assert.equal(api.addToSale("c1", "1", "piece").error, "Ciment est tarifé par kg\u00a0: il ne peut pas être vendu par pièce.");
});

test("the message about an area turned into boxes follows the language and its plural rule", () => {
  const { api, I18n } = loadApp();
  const tile = { id: "t1", name: "Carrelage", tileSize: "60*60", coveragePerBox: 1.44, sellingPrice: 1500, priceUnit: "m2", stockUnit: "box", stock: 20 };
  api.applyData({ products: [api.normalizeProduct(tile)], invoices: [], settings: { ...api.DEFAULT_SETTINGS }, counter: 0, lastSaved: "" });
  const params = { requested: "25", exact: "17.36", area: "25.92" };
  assert.equal(I18n.tn("sale.areaToBoxes", 18, params), "25 m² needs 17.36 boxes: 18 boxes (25.92 m²) were added to the sale.");
  assert.equal(I18n.tn("sale.areaToBoxes", 1, { ...params, area: "1.44" }), "25 m² needs 17.36 boxes: 1 box (1.44 m²) was added to the sale.");
  api.addToSale("t1", "2", "box");
  assert.match(api.lineUnitProblem(api.getProducts()[0], "m2"), /supplied in whole boxes/);
  api.applyData({ products: [api.normalizeProduct(tile)], invoices: [], settings: { ...api.DEFAULT_SETTINGS, language: "fr" }, counter: 0, lastSaved: "" });
  assert.equal(I18n.tn("sale.areaToBoxes", 18, params), "25 m² nécessitent 17.36 cartons\u00a0: 18 cartons (25.92 m²) ont été ajoutés à la vente.");
  assert.equal(I18n.tn("sale.areaToBoxes", 1, { ...params, area: "1.44" }), "25 m² nécessitent 17.36 cartons\u00a0: 1 carton (1.44 m²) a été ajouté à la vente.");
  assert.match(api.lineUnitProblem(api.getProducts()[0], "m2"), /fourni par cartons entiers/);
});

test("unit names, plurals and conversion messages of calc.js follow the language", () => {
  const { Calc, useLanguage } = loadApp();
  const tile = { id: "t1", name: "Carrelage", tileSize: "60*60", coveragePerBox: 1.44, sellingPrice: 1500, priceUnit: "m2", stockUnit: "box", stock: 20 };

  assert.equal(Calc.unitLabel("box", 2), "Boxes");
  assert.equal(Calc.unitLabel("piece", 1), "Piece");
  useLanguage("fr");
  assert.equal(Calc.unitLabel("box", 2), "Cartons");
  assert.equal(Calc.unitLabel("box", 1), "Carton");
  assert.equal(Calc.unitLabel("box", 0.75), "Carton");      // French: anything below 2 is singular
  assert.equal(Calc.unitLabel("m2", 3), "m²");              // units that never change with the count
  assert.equal(Calc.unitLabel("piece"), "Pièce");

  assert.equal(Calc.getUnitPrice({ ...tile, coveragePerBox: undefined }, "box").error,
    "Carrelage n’a pas de couverture par carton. Modifiez le produit pour pouvoir convertir vers ou depuis les cartons.");
  assert.equal(Calc.getUnitPrice({ ...tile, priceUnit: "kg", stockUnit: "kg" }, "box").error,
    "Carrelage est tarifé par kg\u00a0: il ne peut pas être vendu par carton.");
  assert.equal(Calc.getPiecesPerBox({ ...tile, coveragePerBox: 1.5 }).error,
    "Carrelage\u00a0: la couverture par carton (1.5 m²) n’est pas un nombre entier de pièces de 0.36 m². Vérifiez les dimensions du carreau et la couverture par carton.");
  assert.equal(Calc.validateQuantity("1.5", "box").error, "La quantité doit être un nombre entier d’au moins 1.");
  assert.equal(Calc.validateQuantity("0", "kg").error, "La quantité doit être supérieure à 0.");
  assert.equal(Calc.boxesForArea(tile, 0).error, "Saisissez la surface en m², supérieure à 0.");
});

test("stock is shown with its unit in French, and the new product-form checks speak French", () => {
  const { api, useLanguage, field } = loadApp();
  useLanguage("fr");
  const tile = api.normalizeProduct({ id: "t1", name: "Carrelage", tileSize: "60*60", coveragePerBox: 1.44, sellingPrice: 1500, priceUnit: "m2", stockUnit: "box", stock: 20 });
  assert.equal(api.stockLabel(tile), "20 Cartons (80 Pièces)");
  assert.equal(api.priceNote({ productId: "none" }), "");

  api.applyData({ products: [tile], invoices: [], settings: { ...api.DEFAULT_SETTINGS, language: "fr" }, counter: 0, lastSaved: "" });
  assert.equal(api.addToSale("t1", "1", "piece").ok, true);
  const line = api.getSale().items[0];
  assert.equal(api.updateSalePrice(line.lineId, "500").error, undefined);
  assert.equal(api.priceNote(line), "Prix personnalisé pour cette vente uniquement (prix enregistré\u00a0: 1\u00a0500 DA/m²)");

  const fill = (extra) => {
    const base = { pName: "Tile", pManufacturer: "", pTileSize: "60*60", pCoveragePerBox: "1.44", pDesc: "", pCost: "", pStock: "5", pStockUnit: "box", pSku: "", pCategory: "" };
    for (const [id, value] of Object.entries({ ...base, ...extra })) field(id).value = value;
    api.setPriceRows(extra.rows || [{ unit: "m2", price: "800" }]);
    return api.readProductForm();
  };
  assert.equal(fill({ pStockUnit: "" }).error, "Choisissez l’unité dans laquelle le stock est compté.");
  assert.equal(fill({ pStockUnit: "kg" }).error, "Un stock compté en kg ne correspond pas à un prix par m².");
  assert.equal(fill({ pStock: "2.5" }).error, "Le stock doit être un nombre entier, 0 ou plus.");
  assert.equal(api.productProblem({ ...tile, stockUnit: "bogus" }), "unité de stock non valide");

  // the selling price messages (several prices) speak French too
  assert.equal(fill({ rows: [{ unit: "m2", price: "" }] }).error, "Saisissez le prix par m².");
  assert.equal(fill({ rows: [{ unit: "m2", price: "800" }, { unit: "piece", price: "-1" }] }).error, "Le prix par pièce ne peut pas être négatif.");
  assert.equal(fill({ rows: [{ unit: "m2", price: "800" }, { unit: "m2", price: "900" }] }).error, "Il y a deux prix par m². Chaque unité ne peut avoir qu’un seul prix.");
  assert.equal(fill({ rows: [] }).error, "Saisissez le prix par m².", "no rows at all gives one empty m² row, which is asked for its price");
  assert.equal(api.productProblem({ ...tile, sellingPrices: [{ unit: "m2", price: 1500 }, { unit: "m2", price: 9 }] }), "deux prix de vente pour la même unité");
});

test("the printed invoice is in French but the saved invoice data stays language-neutral", () => {
  const { api, useLanguage } = loadApp();
  api.applyData({
    products: [api.normalizeProduct({ id: "p1", name: "Chips", sellingPrice: 120, priceUnit: "piece", stock: 5 })],
    invoices: [], settings: { ...api.DEFAULT_SETTINGS, language: "fr" }, counter: 0, lastSaved: "",
  });
  assert.equal(api.addToSale("p1", "2", "piece").ok, true);
  api.getSale().paidValue = "240";                       // paid in full, typed explicitly (an empty field means nothing paid)
  const invoice = api.buildInvoiceData(api.getSale(), "INV-000001", new Date().toISOString());

  // What is saved in the data file does not change with the language.
  assert.equal(invoice.customer.name, "Walk-in Customer");
  assert.equal(invoice.payments.length, 1);

  const french = api.invoiceHtml(invoice);
  assert.match(french, />BON DE LIVRAISON</);
  assert.match(french, /Client de passage/);
  assert.match(french, /Sous-total/);
  assert.match(french, /STATUT\u00a0: PAYÉE/);
  assert.match(french, /Merci pour votre achat\./);
  assert.doesNotMatch(french, /Walk-in|Thank you|INVOICE/);

  useLanguage("en");
  const english = api.invoiceHtml(invoice);
  assert.match(english, />DELIVERY NOTE</);
  assert.match(english, /Walk-in Customer/);
  assert.match(english, /STATUS: PAID/);
});

test("an invoice line for a deleted product is shown translated but saved as before", () => {
  const { api, useLanguage } = loadApp();
  const line = { name: "(deleted product)", tileSize: "", manufacturer: "" };
  assert.equal(api.invoiceItemLabel(line), "(deleted product)");
  useLanguage("fr");
  assert.equal(api.invoiceItemLabel(line), "(produit supprimé)");
});

test("the language is a saved setting; old files without it and unknown codes still load", () => {
  const { api, I18n } = loadApp();
  assert.equal(api.DEFAULT_SETTINGS.language, "en");

  // An existing data file from before this setting: loads, as English.
  const old = { version: 1, lastSaved: "2026-01-01T00:00:00.000Z", products: [], invoices: [], invoiceCounter: 0, settings: { businessName: "Shop", currency: "DA", paper: "A4" } };
  const parsed = api.Validation.parseBackup(JSON.stringify(old));
  assert.equal(parsed.error, undefined);
  assert.equal(parsed.data.settings.language, "en");

  // A code this version doesn't know (for example from a newer version) falls back instead of blocking the file.
  const future = { ...old, settings: { ...old.settings, language: "xx" } };
  assert.equal(api.Validation.parseBackup(JSON.stringify(future)).data.settings.language, "en");

  // A French setting is written to a backup file and read back.
  const draft = { products: [], invoices: [], settings: { ...api.DEFAULT_SETTINGS, language: "fr" }, counter: 0 };
  const built = api.Validation.prepareBackupFile(draft, new Date("2026-02-02T00:00:00.000Z"));
  assert.equal(built.error, undefined);
  const back = api.Validation.parseBackup(built.text);
  assert.equal(back.data.settings.language, "fr");
  api.applyData(back.data);
  assert.equal(I18n.language(), "fr");
});

test("demo products are saved in the active language", () => {
  const { api, useLanguage } = loadApp();
  const tile = api.DEMO_PRODUCTS.find((d) => d.sku === "TILE6060");
  assert.equal(api.localizedDemo(tile).name, "Demo Floor Tile");
  useLanguage("fr");
  const french = api.localizedDemo(tile);
  assert.equal(french.name, "Carrelage de démonstration");
  assert.equal(french.category, "Carrelage");
  assert.equal(french.sku, "TILE6060");                      // identity and numbers never change
  assert.equal(french.sellingPrice, 800);
  assert.equal(api.localizedDemo(api.DEMO_PRODUCTS[0]).description, "Bouteille de Coca Cola 330 ml");
});

test("data-check messages speak French and describeData counts correctly", () => {
  const { api, useLanguage } = loadApp();
  useLanguage("fr");
  const built = api.buildData({ products: [{ id: "a", name: "", sellingPrice: 1, stock: 1 }], invoices: [], settings: {}, invoiceCounter: 0, version: 1 }, false);
  assert.equal(built.problems[0], "Produit 1\u00a0: nom manquant.");
  assert.equal(api.describeData({ products: [], invoices: [{}] }), "0 produit, 1 facture");
  assert.equal(api.Validation.parseBackup("not json").error, "Le fichier n’est pas un JSON valide.");
});

test("the supplier and purchase screens' run-time texts exist in every language", () => {
  const en = loadMessages("lang/en.js");
  const fr = loadMessages("lang/fr.js");
  const sets = {
    "pur.status.": ["draft", "confirmed", "cancelled"],
    "pur.pay.": ["unpaid", "partial", "paid"],
    "pur.delivery.": ["pending", "partial", "received"],
    "sup.filter.": ["active", "archived", "all"],
    "sup.dup.": ["name", "phone", "taxId"],
    "sup.tab.": ["overview", "purchases", "payments", "products", "documents"],
    "pur.log.": ["created", "draftSaved", "confirmed", "received", "receiptReversed", "cancelled", "edited"],
    "db.what.": ["suppliers", "purchases", "supplierPayments", "attachments", "purchaseCounter"],
    "stockunit.": ["piece", "box", "m2", "kg", "m"],
    "price.": ["piece", "box", "m2", "kg", "m"],
  };
  for (const [prefix, names] of Object.entries(sets)) {
    for (const name of names) {
      assert.ok(prefix + name in en, `English text ${prefix}${name}`);
      assert.ok(prefix + name in fr, `French text ${prefix}${name}`);
    }
  }
  for (const key of ["pur.overdueDays", "sup.terms.days", "storage.countSuppliers", "storage.countPurchases"]) {
    for (const messages of [en, fr]) assert.ok(`${key}.one` in messages && `${key}.other` in messages, `${key} has both forms`);
  }
});

/* ---------- Arabic: right-to-left ---------- */

test("Arabic is a selectable language with its own name, and only Arabic is right-to-left", () => {
  const I18n = loadI18n();
  const arabic = Array.from(I18n.languages()).find((l) => l.code === "ar");
  assert.equal(arabic.name, "العربية");
  assert.equal(I18n.dir(), "ltr");
  I18n.setLanguage("fr");
  assert.equal(I18n.dir(), "ltr");
  I18n.setLanguage("ar");
  assert.equal(I18n.dir(), "rtl");
  assert.equal(I18n.t("nav.settings"), "الإعدادات");
  I18n.setLanguage("en");
  assert.equal(I18n.dir(), "ltr");
});

test("Arabic has no empty values and every counted text works for 0, 1, 2, 3-10, 11 and 100", () => {
  const I18n = loadI18n();
  const ar = loadMessages("lang/ar.js");
  for (const [key, text] of Object.entries(ar)) assert.ok(text.trim().length > 0, `${key} is empty`);
  I18n.setLanguage("ar");
  assert.equal(I18n.tn("storage.countProducts", 1), "منتج واحد");
  assert.equal(I18n.tn("storage.countProducts", 2), "منتجان");
  assert.equal(I18n.tn("storage.countProducts", 5), "5 منتجات");
  assert.equal(I18n.tn("storage.countProducts", 11), "11 منتجًا");
  assert.equal(I18n.tn("storage.countProducts", 100), "100 منتجًا");
  assert.equal(I18n.tn("storage.countProducts", 0), "0 منتجًا");
  // A text with no ".two" / ".few" form falls back to ".other"; English and French are not changed by the new forms.
  I18n.setLanguage("en");
  assert.equal(I18n.tn("storage.countProducts", 2), "2 products");
  I18n.setLanguage("fr");
  assert.equal(I18n.tn("storage.countProducts", 1000000), "1000000 produits");
});

test("in Arabic, values with Latin letters or digits are isolated so they keep their order; English and French are untouched", () => {
  const I18n = loadI18n();
  I18n.setLanguage("ar");
  const text = I18n.t("sell.completed", { number: "INV-000123" });
  assert.equal(text, "تم إتمام البيع. تم حفظ \u2068INV-000123\u2069.");
  assert.equal(I18n.t("product.deleted", { name: "بلاط" }), "تم حذف بلاط.");          // pure Arabic: nothing added
  I18n.setLanguage("en");
  assert.equal(I18n.t("sell.completed", { number: "INV-000123" }), "Sale completed. INV-000123 saved.");
  I18n.setLanguage("fr");
  assert.doesNotMatch(I18n.t("sell.completed", { number: "INV-000123" }), /[\u2066-\u2069]/);
});

test("Arabic sets the page direction; switching back restores left-to-right", () => {
  const { api, I18n, useLanguage, root } = loadApp();
  assert.equal(api.DEFAULT_SETTINGS.language, "en");                 // the default does not change
  useLanguage("ar");
  api.renderAll();
  assert.equal(root.lang, "ar");
  assert.equal(root.dir, "rtl");
  useLanguage("fr");
  api.renderAll();
  assert.equal(root.lang, "fr");
  assert.equal(root.dir, "ltr");
  useLanguage("en");
  api.renderAll();
  assert.equal(root.dir, "ltr");
  assert.equal(I18n.dir(), "ltr");
});

test("numbers and money in Arabic use Latin digits and the English grouping", () => {
  const { api, useLanguage } = loadApp();
  useLanguage("ar");
  assert.equal(api.money(1152.5), "\u20661,152.5 DA\u2069");      // an amount keeps its left-to-right order inside Arabic text
  assert.equal(api.money(1234567.891), "\u20661,234,567.89 DA\u2069");
  assert.equal(api.money(7), "\u20667 DA\u2069");
});

test("the app speaks Arabic: sale errors, product labels, invoice text and data-check messages", () => {
  const { api, Calc, useLanguage } = loadApp();
  useLanguage("ar");
  const tile = api.normalizeProduct({ id: "t1", name: "بلاط", sellingPrice: 800, priceUnit: "m2", stock: 3, tileSize: "60*120", coveragePerBox: 1.44, manufacturer: "TimgadCeram" });
  api.applyData({ products: [tile], invoices: [], settings: { ...api.DEFAULT_SETTINGS, language: "ar" }, counter: 0, lastSaved: "" });
  // The tile size keeps its own order inside the Arabic label (left-to-right isolate around it).
  assert.equal(api.productLabel(tile), "بلاط — \u206660*120\u2069 — TimgadCeram");
  assert.equal(api.formatTileSize("60*120"), "\u206660 × 120\u2069");
  assert.equal(Calc.unitLabel("box"), "كرتونة");
  const built = api.buildData({ products: [{ id: "a", name: "", sellingPrice: 1, stock: 1 }], invoices: [], settings: {}, invoiceCounter: 0, version: 1 }, false);
  assert.match(built.problems[0], /^المنتج \u2068?1\u2069?: الاسم مفقود\.$/);
  assert.equal(api.describeData({ products: [], invoices: [{}] }), "0 منتجًا, فاتورة واحدة");
});

test("English and French output is identical with and without the Arabic language loaded", () => {
  const withArabic = loadApp();
  for (const language of ["en", "fr"]) {
    withArabic.useLanguage(language);
    const tile = withArabic.api.normalizeProduct({ id: "t1", name: "Tile", sellingPrice: 800, priceUnit: "m2", stock: 3, tileSize: "60*120", coveragePerBox: 1.44, manufacturer: "TimgadCeram" });
    assert.equal(withArabic.api.productLabel(tile), "Tile — 60*120 — TimgadCeram");
    assert.equal(withArabic.api.formatTileSize("60*120"), "60 × 120");
    assert.doesNotMatch(withArabic.I18n.t("sell.completed", { number: "INV-1" }), /[\u2066-\u2069]/);
  }
});

test("Arabic keeps every key the code asks for, including the ones built at run time", () => {
  const en = loadMessages("lang/en.js");
  const ar = loadMessages("lang/ar.js");
  for (const prefix of ["demo.cat.", "unit.", "price.", "stockunit.", "productType."]) {
    const keys = Object.keys(en).filter((k) => k.startsWith(prefix));
    assert.ok(keys.length > 0, `English has ${prefix} keys`);
    for (const key of keys) assert.ok(key in ar, `Arabic is missing ${key}`);
  }
});

test("the page loads Arabic and its right-to-left stylesheet, and the RTL rules only apply to dir=rtl", () => {
  const html = fs.readFileSync(path.join(__dirname, "..", "index.html"), "utf8");
  assert.match(html, /<script src="java script\/lang\/ar\.js"><\/script>/);
  assert.ok(html.indexOf("lang/en.js") < html.indexOf("lang/ar.js"), "Arabic loads after English");
  assert.match(html, /<link rel="stylesheet" href="css\/rtl\.css">/);
  const css = fs.readFileSync(path.join(__dirname, "..", "css", "rtl.css"), "utf8");
  const selectors = css.replace(/\/\*[\s\S]*?\*\//g, "").split("{").slice(0, -1).map((chunk) => chunk.split("}").pop().trim());
  for (const group of selectors) {
    if (group.startsWith("@media")) continue;
    for (const selector of group.split(",").map((x) => x.trim())) {
      assert.match(selector, /^html\[(dir="rtl"|lang="ar")\]/, `rtl.css rule is not scoped: ${selector}`);
    }
  }
});

"use strict";

// Safety net: if the two Workers files (java script/workers.js and java script/workers-ui.js) were not copied next to this file,
// the rest of Invoisy must still start and work. The Workers page then only explains what is missing.
if (typeof globalThis.WorkersUI === "undefined" || typeof globalThis.Workers === "undefined") {
  globalThis.WorkersUI = {
    init() {}, bind() {}, reset() {}, home() {},
    render() {
      const root = document.getElementById("workersRoot");
      if (root && document.getElementById("view-workers") && !document.getElementById("view-workers").hidden) {
        root.textContent = "The Workers page needs these two files in the \"java script\" folder: workers.js and workers-ui.js.";
      }
    },
  };
  console.warn("Invoisy: workers.js / workers-ui.js are missing, so the Workers page is switched off.");
}


/* ==========================================================================
   Simple Invoice - products, stock, sales and invoices in the browser.
   Data is saved in the browser's IndexedDB database (database.js); backups are JSON files.
   No backend, no dependencies.
   ========================================================================== */

/* ---------- Configuration ---------- */

// The data rules (setting defaults, units, ids, invoice numbers) live in validation.js; unit and price maths in calc.js.
const { CURRENCY, DEFAULT_SETTINGS, SELLING_UNITS, round2, toNumber, uid, formatInvoiceNumber, invoiceSequence } = Validation;
// A custom item is an invoice line that is not a Stock product (see "Invoice item types" in validation.js): it never touches inventory.
const isCustomItem = Validation.isCustomItem;
// These two names are saved inside invoices exactly as written here, so the data file does not depend on the
// language. They are translated only when shown (see customerLabel and invoiceItemLabel).
const WALK_IN = "Walk-in Customer";
const DELETED_PRODUCT = "(deleted product)";
const LOW_STOCK = 5;              // stock at or below this shows "Low stock"
const LOGO_MAX_W = 320;           // stored logo size (shown at 160x100 max, 2x keeps it sharp)
const LOGO_MAX_H = 200;

const DEMO_PRODUCTS = [
  { name: "Coca Cola 33cl", description: "330ml Coca Cola bottle", sku: "COCA33",   category: "Drinks", sellingPrice: 80,  priceUnit: "piece", stockUnit: "piece", purchasePrice: 60, stock: 50 },
  { name: "Chips",          description: "Salted potato chips",    sku: "CHIPS01",  category: "Snacks", sellingPrice: 120, priceUnit: "piece", stockUnit: "piece", purchasePrice: 90, stock: 24 },
  { name: "Water 1.5L",     description: "Bottled water 1.5L",     sku: "WATER15",  category: "Drinks", sellingPrice: 50,  priceUnit: "piece", stockUnit: "piece", purchasePrice: 35, stock: 40 },
  { name: "Coffee",         description: "Ground coffee, 250g",    sku: "COFFEE01", category: "Drinks", sellingPrice: 350, priceUnit: "piece", stockUnit: "piece", purchasePrice: 280, stock: 15 },
  { name: "Chocolate",      description: "Milk chocolate bar",     sku: "CHOC01",   category: "Snacks", sellingPrice: 100, priceUnit: "piece", stockUnit: "piece", purchasePrice: 70, stock: 30 },
  { name: "Demo Floor Tile", tileSize: "60*60", coveragePerBox: 1.44, sku: "TILE6060", category: "Tiles", sellingPrice: 800, priceUnit: "m2", stockUnit: "box", purchasePrice: 600, stock: 20 },
];

/* ---------- Helpers ---------- */

const $ = (id) => document.getElementById(id);
const t = (key, params) => I18n.t(key, params);                       // text in the current language
const tn = (key, count, params) => I18n.tn(key, count, params);      // text with a count (singular or plural)

// Numbers follow the language: 1,152.5 in English, 1 152,5 in French. French separates digit groups with a
// narrow no-break space; it is swapped for a regular no-break space, which more fonts and PDF printers draw correctly.
const numberFormatters = {};
const numberFormat = {
  format(n) {
    const locale = I18n.locale();
    const formatter = numberFormatters[locale] || (numberFormatters[locale] = new Intl.NumberFormat(locale, { maximumFractionDigits: 2 }));
    return formatter.format(n).replace(/\u202f/g, "\u00a0");
  },
};

// Text that must keep its own left-to-right order inside right-to-left text (Arabic): tile sizes like 60 × 120 and phone
// numbers. The browser's text direction rules would otherwise swap the parts around ("120 × 60"). English and French are
// returned exactly as given.
function ltr(text) {
  return text && I18n.dir() === "rtl" ? "\u2066" + text + "\u2069" : text;
}

function esc(value) {
  const map = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
  return String(value == null ? "" : value).replace(/[&<>"']/g, (c) => map[c]);
}

function money(amount, currency) {
  return plainMoney(displayAmount(amount), displayCurrency(currency));
}

function plainMoney(amount, currency) {
  // An amount reads left to right in every language ("1,152.5 DA"), also inside Arabic text.
  return ltr(numberFormat.format(amount) + " " + (currency || state.settings.currency));
}

/* ---------- Currency display (Settings -> Currency display) ----------
   Invoices can show amounts in dinars (1,500 DA) or in centimes (150,000 centimes). This is a DISPLAY choice only: every
   amount is stored and calculated in dinars, and the conversion (x 100) happens here, on the way to the screen and the
   printed page. Nothing that is saved is ever multiplied. Typing fields (prices, payments, refunds) stay in dinars. */

// "dinars" or "centimes": a setting that is missing or unknown (older saved data) counts as dinars.
function currencyUnit() {
  return state.settings && state.settings.currencyUnit === "centimes" ? "centimes" : "dinars";
}

// The number to show for an amount that is stored in dinars. cleanNumber removes floating point noise (1.15 x 100 =
// 114.99999999999999) without rounding real values, so no precision is lost.
function displayAmount(amount) {
  const n = toNumber(amount);
  return currencyUnit() === "centimes" ? Calc.cleanNumber(n * Validation.CENTIMES_PER_DINAR) : n;
}

// The label that goes with displayAmount(): the currency's own label ("DA") or "centimes".
function displayCurrency(currency) {
  return currencyUnit() === "centimes" ? Validation.CENTIMES_LABEL : (currency || state.settings.currency);
}

// An amount of money as it reads on an invoice, in the chosen unit: "1,500 DA" or "150,000 centimes".
function invoiceMoney(amount, currency) {
  return money(amount, currency);
}

function formatDate(iso) {
  const d = new Date(iso);
  if (isNaN(d)) return "";
  const pad = (n) => String(n).padStart(2, "0");
  return pad(d.getDate()) + "/" + pad(d.getMonth() + 1) + "/" + d.getFullYear();
}

function formatDateTime(iso) {
  const d = new Date(iso);
  if (isNaN(d)) return "";
  const pad = (n) => String(n).padStart(2, "0");
  return ltr(formatDate(iso) + " " + pad(d.getHours()) + ":" + pad(d.getMinutes()));
}

let toastTimer = null;
function notify(message, type) {
  const toast = $("toast");
  toast.textContent = message;
  toast.className = "toast show" + (type === "error" ? " error" : "");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { toast.className = "toast"; }, type === "error" ? 8000 : 3500);
}

function showError(id, message) {
  $(id).textContent = message || "";
}

// A customer name as shown: no name, or the stored walk-in name, reads in the current language.
function customerLabel(name) {
  return !name || name === WALK_IN ? t("sell.walkIn") : name;
}

// The optional second customer name of an invoice or of the sale being prepared ("" when there is none).
function secondCustomerName(record) {
  const second = record && record.secondCustomer;
  return second && typeof second.name === "string" ? second.name.trim() : "";
}

// The seller's name of an invoice, of the sale being prepared or of the settings, as it prints: trimmed, runs of spaces made
// single. "" when there is none (an older invoice, or no name typed): nothing is printed then.
function sellerNameOf(record) {
  const name = record && record.sellerName;
  return typeof name === "string" ? name.replace(/\s+/g, " ").trim() : "";
}

// The customer block of an invoice or collection document. One customer reads exactly as before; with a second
// name, a labelled line is added below the first customer's details.
function customerBlockHtml(inv, cust) {
  const second = secondCustomerName(inv);
  return `<div><div class="label">${esc(t("inv.customer"))}</div>${customerLinesHtml(cust)}` +
    (second ? `<div class="label inv-second-label">${esc(t("inv.secondCustomer"))}</div><div class="inv-customer">${esc(second)}</div>` : "") + `</div>`;
}

// The customer's lines (name, phone, address), one per line. Shared by every document that prints a customer.
function customerLinesHtml(cust) {
  return `<div class="inv-customer">${esc(customerLabel(cust.name))}${cust.phone ? "\n" + esc(ltr(cust.phone)) : ""}${cust.address ? "\n" + esc(cust.address) : ""}</div>`;
}

// The printed invoice's customer row: the customer, the optional builder / group beside it (not under it), and the invoice number and
// date on the right, all in ONE row that is only as tall as its tallest column. Nothing is printed for a builder that is not there.
// A long name wraps inside its own column (css/invoice-compact.css), never into the next one.
function invoiceMetaHtml(inv, cust) {
  const second = secondCustomerName(inv);
  const party = (label, body) => `<div class="inv-party"><div class="label">${esc(label)}</div>${body}</div>`;
  return `<div class="inv-meta inv-meta-row">
      ${party(t("inv.customer"), customerLinesHtml(cust))}
      ${second ? party(t("inv.secondCustomer"), `<div class="inv-customer">${esc(second)}</div>`) : ""}
      <div class="right"><div><span class="label">${esc(t("inv.number"))}</span> ${esc(inv.invoiceNumber)}</div><div><span class="label">${esc(t("inv.date"))}</span> ${esc(formatDateTime(inv.date))}</div></div>
    </div>`;
}

// The phone line of a business header (an invoice, a collection document). One number, or the single number older invoices have,
// reads exactly as before. Several numbers share one compact line, each kept whole, separated by a dot, so the header stays tidy.
function businessPhonesHtml(biz) {
  const phones = Validation.businessPhones(biz);
  if (!phones.length) return "";
  if (phones.length === 1) return `<div>${esc(ltr(phones[0]))}</div>`;
  return `<div class="inv-phones">${phones.map((p) => `<span class="inv-phone">${esc(ltr(p))}</span>`).join('<span class="inv-sep"> · </span>')}</div>`;
}

// The numbers of one staff member on the invoice: one line, a dot between numbers. Each number stays whole (never broken inside),
// and the dot belongs to the number before it, so a line that wraps ends with a dot instead of starting with one.
function staffPhonesHtml(phones) {
  return phones.map((p) => `<span class="inv-phone">${esc(ltr(p))}</span>`).join('<span class="inv-sep">\u00A0· </span>');
}

// The company header of the printed invoice (the invoice only: the collection document keeps its own header).
//   left column:  business name, then the phone and email it always had, then the staff contacts (one person per line), then the address
//                 - the staff and the address print nothing at all when there are none
//   right column: the logo square (fixed size), with the document title directly under it, centred on it
// The title is the ONLY thing that differs between the two documents one saved invoice can be printed as: "delivery" (delivery
// note, the default everywhere) and "invoice". It is chosen for one print and is never saved. The title box reserves the same
// room for both (the width of the invoice title, two lines high; see css), so logo, columns and page breaks are identical.
// The logo box is always drawn, empty or not. Its size is set in css from the width and height saved in Settings for the paper size in use
// (applyLogoSize: 3 x 3 cm on A4 and 2.5 x 2.5 cm on A5 until they are changed), never by the image.
function invoiceHeadHtml(biz, logoSrc, docType = "delivery") {
  const staff = Validation.businessStaff(biz).filter((c) => c.phones.length);
  const staffHtml = staff.length
    ? `<div class="inv-staff">${staff.map((c) => `<div class="inv-staff-line">${c.name ? `<span class="inv-staff-name">${esc(c.name)}:</span> ` : ""}${staffPhonesHtml(c.phones)}</div>`).join("")}</div>`
    : "";
  const address = String(biz.address || "").trim();
  const addressHtml = address ? `<div class="inv-address">${esc(address)}</div>` : "";
  const logo = logoSrc ? `<img src="${esc(logoSrc)}" alt="${esc(t("logo.alt"))}">` : "";
  return `<header class="inv-head inv-head-stack">
      <div class="inv-head-row">
        <div class="inv-head-name"><div class="inv-biz-name">${esc(biz.name)}</div>${businessPhonesHtml(biz)}${biz.email ? `<div>${esc(biz.email)}</div>` : ""}${staffHtml}${addressHtml}</div>
        <div class="inv-head-side">
          <div class="inv-logo-box">${logo}</div>
          <div class="inv-title" data-fit="${esc(t("inv.title"))}"><span class="${docType === "invoice" ? "inv-title-invoice" : "inv-title-delivery"}">${esc(t(docType === "invoice" ? "inv.title" : docType === "return" ? "ret.title" : "inv.deliveryTitle"))}</span></div>
        </div>
      </div>
    </header>`;
}

/* ---------- Data model ---------- */

// Units a line on a sale can be sold in. The unit belongs to the sale line, not to the product.
// m² is a real selling unit: a line sold by the m² keeps its area and its price per m²; stock is taken out
// converted to the product's stock unit by Calc (fractions of a box included).
const SALE_LINE_UNITS = ["piece", "box", "m2", "kg", "m"];
// "Box", or "Boxes" when given a quantity other than 1, in the current language; "" for no/unknown unit.
const unitLabel = Calc.unitLabel;

// What a product, an invoice, the settings and a backup file may contain is defined in validation.js.
const { normalizeProduct, normalizeTileSize, isTileSize, productProblem, buildData } = Validation;

// A display label is derived at render time; it is never the persisted product value.
function productLabel(product) {
  if (!product) return "";
  return [product.name, ltr(product.tileSize), product.manufacturer].filter(Boolean).join(" — ");
}

function productDetails(product) {
  if (!product) return "";
  const details = [];
  if (product.coveragePerBox != null) details.push(t("stock.coverageDetail", { n: numberFormat.format(product.coveragePerBox) }));
  return details.join(", ");
}

// "1,000 DA / m² · 300 DA / piece · 1,440 DA / box": every price the product has, each with its own unit.
// A product saved without a price unit shows just the amount.
function priceLines(product) {
  const prices = Calc.getSellingPrices(product);
  if (prices.length === 0) return [money(product.sellingPrice)];
  return prices.map((entry) => `${money(entry.price)} / ${Calc.unitLabel(entry.unit)}`);
}

function priceLabel(product) {
  return priceLines(product).join(" · ");
}

// "20 Boxes" (stock counted in boxes), or just "20" for an old product with no stock unit.
function stockText(product, amount = product.stock) {
  const unit = Calc.unitLabel(product.stockUnit, amount);
  return numberFormat.format(amount) + (unit ? ` ${unit}` : "");
}

// The stock as { main: "20 Boxes", sub: "80 Pieces" }: the stock also shown in pieces when it is counted in boxes ("" otherwise).
function stockParts(product) {
  const main = stockText(product);
  if (product.stockUnit !== "box") return { main, sub: "" };
  const pieces = Calc.stockIn(product, "piece");
  return { main, sub: pieces.error ? "" : stockText({ stockUnit: "piece" }, pieces.value) };
}

// "20 Boxes (80 Pieces)"
function stockLabel(product) {
  const { main, sub } = stockParts(product);
  return sub ? `${main} (${sub})` : main;
}

// "60*120" or "60 × 120 cm" -> "60 × 120"
function formatTileSize(size) {
  const m = String(size || "").match(/^\s*(\d+(?:[.,]\d+)?)\s*[*×x]\s*(\d+(?:[.,]\d+)?)/i);
  return ltr(m ? `${m[1]} × ${m[2]}` : String(size || "").trim());
}

// Invoice wording: golden era (60 × 120) garnada
function invoiceItemLabel(item) {
  const size = formatTileSize(item.tileSize);
  const name = item.name === DELETED_PRODUCT ? t("sell.deletedProduct") : item.name;
  return [name, size ? `(${size})` : "", item.manufacturer].filter(Boolean).join(" ");
}

// A product type in the language shown now: Dalle de sol, Faience / Faïence, Porcelain / Porcelaine, Rock / Pierre, Évier, Ciment-colle, Pâte à joint.
// A type saved under an old spelling (Daldosol, Daltosol) reads as the current one; "" when the product has no type.
// A type the person added in Settings (Électricité ...) has no translation: it is shown as it was typed.
function productTypeLabel(type) {
  return Validation.productTypeLabel(type);
}

// The type under the product name, in the same small grey style as the converted quantity ("1,42 m²").
// No type: nothing at all, so the line is exactly what it always was.
function invoiceItemTypeHtml(item) {
  // A custom line has no product type: the optional note typed with it is shown there, in the same small grey style.
  if (isCustomItem(item)) return item.note ? `<div class="inv-sub">${esc(item.note)}</div>` : "";
  const label = productTypeLabel(item.productType);
  return label ? `<div class="inv-sub">${esc(label)}</div>` : "";
}

// Coverage per box as a line prints it ("1.44 m²/box"). Only a real value prints: a number above zero. A product without coverage (a sink, a
// seat, an adhesive) gets "" - no label, no zero, no dash. Up to three decimals, because a box of 90 x 45 tiles covers 1.215 m² and
// rounding that to two would print a coverage the product does not have. It is the coverage of ONE box, never the area of the quantity sold.
const coverageFormatters = {};
function coverageLabel(coveragePerBox) {
  const n = Number(coveragePerBox);
  if (coveragePerBox == null || coveragePerBox === "" || !Number.isFinite(n) || n <= 0) return "";
  const locale = I18n.locale();
  const formatter = coverageFormatters[locale] || (coverageFormatters[locale] = new Intl.NumberFormat(locale, { maximumFractionDigits: 3 }));
  return t("inv.coverage", { n: ltr(formatter.format(n).replace(/\u202f/g, "\u00a0")) });
}

// What goes on the small grey line under a product's name: its type and its coverage per box, side by side on the ONE line (so a tile
// line is no taller than it was with its type alone). Without a coverage this is exactly the type line; without either it is "".
function invoiceItemSubHtml(item) {
  if (isCustomItem(item)) return invoiceItemTypeHtml(item);
  const coverage = coverageLabel(item.coveragePerBox);
  if (!coverage) return invoiceItemTypeHtml(item);
  const type = productTypeLabel(item.productType);
  return `<div class="inv-sub">${type ? `${esc(type)}<span class="inv-sep"> · </span>` : ""}<span class="inv-cov">${esc(coverage)}</span></div>`;
}

// "10 Boxes", "2.5 m²": a quantity with the unit it is counted in.
function qtyText(qty, unit) {
  return numberFormat.format(qty) + (unit ? ` ${unitLabel(unit, qty)}` : "");
}

// The quantity of a custom line with the unit text it was typed with ("3 Box", "2.5 m²"): the unit is free text, never translated.
function customQtyText(item, qty = item.qty) {
  return numberFormat.format(qty) + (item.unit ? ` ${item.unit}` : "");
}

/* ---------- State ---------- */

function newSale() {
  return {
    items: [],                              // { lineId, productId, qty, sellingUnit, unitPrice, priceUnit, priceQty, requestedArea, ... }: qty is sold / taken from stock in sellingUnit; unitPrice is per priceUnit and is billed for priceQty, the quantity the goods really contain in that unit (see addToSale); requestedArea is the m² the customer asked for, kept only while the line is exactly what that request produced; a line sold beyond the stock also has partial / deliverNow (see deliverNowQty)
    customer: { name: "", phone: "", address: "" },
    secondCustomer: { name: "" },           // optional second name on the same invoice (e.g. the builder when an architect buys); never a debt identity
    sellerName: "",                         // who handles this sale ("Nom du vendeur"): follows the saved setting (see renderSellerName); copied onto the invoice when it is made
    discountType: "amount", discountValue: "",
    delivery: { person: "", phone: "", fee: "" },   // optional delivery information, as typed (see saleDelivery): the fee is paid by the customer with the invoice
    paidValue: "",                          // amount paid now; empty = 0 (nothing paid yet)
    identity: null,                         // the returning customer the person confirmed: { key, name, phone } (see debt.js)
    debts: [],                              // old debt to carry onto this invoice: [{ sourceInvoiceId, amount }]. Draft only until the sale is saved.
    reported: null,                         // who the invoices on `debts` were reported for: { key of their client, name, phone } (see reportedCustomer)
    renameReported: false,                  // chosen "update all": the changed client details are written on the invoices linked to the reported ones too, in the same transaction (see applySale)
    keepHere: false,                        // chosen "keep changes only on the current invoice": the linked invoices are left exactly as they are
    useCredit: "",                          // return credit of this customer to use on the sale, as typed (see saleCredit); never applied by itself
    syncClear: {},                          // editing a saved invoice: { phone: true, address: true } = a detail the person emptied AND wants emptied on the linked invoices too
  };
}

const state = {
  products: [],
  invoices: [],
  debtTransfers: [],      // the debt-transfer ledger: which unpaid balance of an older invoice was carried to which new invoice
  settings: { ...DEFAULT_SETTINGS },
  counter: 0,
  suppliers: [],          // who the shop buys from (purchases.js); purchases are never mixed with sales
  purchases: [],          // supplier invoices: drafts, confirmed purchases and cancelled ones
  supplierPayments: [],   // money paid to suppliers for ONE purchase, one record per payment
  supplierDeposits: [],   // money given to suppliers without naming an invoice (deposits / advances) and refunds back
  advanceAllocations: [], // the part of a deposit applied to a purchase; the deposit itself is never changed
  workers: [],            // the people the shop pays (workers.js); payroll is never mixed with sales, purchases or suppliers
  workerTransactions: [], // their salary advances, salary payments, adjustments and debt recoveries; balances are worked out from these
  returns: [],            // customer returns (returns.js): what came back and what was done with its value; credit is worked out from these
  purchaseCounter: 0,     // numbers the internal purchase references (PUR-000001), never goes backwards
  lastSaved: "",          // when the data in the database was last changed
  revision: 0,            // the database revision this page has loaded; every save has to start from it
  view: "dashboard",
  sale: newSale(),
  results: [],            // products currently listed in the picker
  selectedId: null,       // product selected in the picker
  previewInvoice: null,   // saved invoice shown in the preview (null = live sale)
  previewReturn: null,    // id of the saved Bon de retour shown in the preview instead
  editingId: null,        // product being edited in the Stock form
  productFormOpen: false, // the Stock page's product form is open above the table (screen-only)
  stockSort: "name-asc",  // how the Stock table is ordered (screen-only; the stored product order never changes)
  stockFocusId: null,     // a product opened from the Dashboard: its Stock row is marked until the search changes (screen-only)
  priceRows: [],          // the selling price rows of the Stock form, as typed: { rowId, unit, price } (kept by stockForm)
  addUnitFor: null,       // product the Sell page unit list was last set up for
  debtUi: { armed: false, dismissedKey: null, suggestions: [], suggestIndex: -1 },   // screen-only: never saved
  invoiceEdit: null,      // set while a saved invoice is edited on the Sell page (state.sale is that invoice; screen-only until Save changes): see startEditInvoice
  saleDone: null,         // the sale just saved while its "What would you like to do?" dialog is open: { id, number } (screen-only)
  phoneRows: [],          // the business phone numbers of the Settings form, as typed: { rowId, value } (screen-only until saved)
  staffRows: [],          // the staff contacts of the Settings form, as typed: { rowId, name, phones: [{ rowId, value }] } (screen-only until saved)
};

function applyData(d) {
  state.products = d.products;
  state.invoices = d.invoices;
  state.debtTransfers = d.debtTransfers || [];
  state.settings = d.settings;
  state.counter = d.counter;
  state.suppliers = d.suppliers || [];
  state.purchases = d.purchases || [];
  state.supplierPayments = d.supplierPayments || [];
  state.supplierDeposits = d.supplierDeposits || [];
  state.advanceAllocations = d.advanceAllocations || [];
  state.workers = d.workers || [];
  state.workerTransactions = d.workerTransactions || [];
  state.purchaseCounter = d.purchaseCounter || 0;
  state.returns = d.returns || [];
  state.lastSaved = d.lastSaved || "";
  if (d.revision !== undefined) state.revision = d.revision;
  I18n.setLanguage(state.settings.language);
  if (state.previewInvoice) state.previewInvoice = state.invoices.find((i) => i.id === state.previewInvoice.id) || null;
}

function draftFromState() {
  const draft = structuredClone({
    products: state.products, invoices: state.invoices, debtTransfers: state.debtTransfers, settings: state.settings, counter: state.counter,
    suppliers: state.suppliers, purchases: state.purchases, supplierPayments: state.supplierPayments, purchaseCounter: state.purchaseCounter,
    supplierDeposits: state.supplierDeposits, advanceAllocations: state.advanceAllocations,
    workers: state.workers, workerTransactions: state.workerTransactions, returns: state.returns,
  });
  // Scanned supplier invoices are not kept in memory. A change that adds or removes one lists it here, and
  // it is saved in the same transaction as the purchase it belongs to.
  draft.attachments = { put: [], remove: [] };
  return draft;
}

/* ---------- Persistence: the browser database ----------
   The browser's IndexedDB database (database.js) is the only place Invoisy saves data. Every change is built
   on a copy of the data (a draft), then only the records that changed are saved in ONE transaction. The draft
   becomes the live state only after that transaction has committed. Nothing is kept in localStorage or in a
   file any more; if the database can not be used, changes are refused rather than saved somewhere else. */

const db = InvoisyDB.create();

// The automatic backup file (autobackup.js). It listens to the database's "commit" event (see below), so every
// change saved through database.js is covered without any screen having to ask for it.
// In the desktop application (Electron, see desktop-bridge.js) the backup file is the one in the application's own
// backup folder: there is nothing to choose. In a browser desktopApp is null and everything works as before.
const desktopApp = globalThis.DesktopBridge && globalThis.DesktopBridge.isDesktop ? globalThis.DesktopBridge : null;
const autoBackup = AutoBackup.create({ db, hold: backupShouldWait, ...(desktopApp ? desktopApp.autoBackupOptions() : {}) });

const storage = {
  mode: "connecting",     // connecting | ready | unavailable | failed | outdated
  reason: "",             // why the database can not be used (shown to the person)
  wasReady: false,        // this page has been connected before (so a lost connection can be reopened in place)
  reloadNeeded: false,    // outdated, and reconnecting can not help: the data was made by a newer version than this page's code
  migrationFailed: false,
  migrationUnreadable: false,   // the older data exists but none of it could be read
  migration: null,        // record of the move from the storage older versions used
  backup: { lastBackupAt: null, lastBackupFile: "", lastBackupCounts: null, intervalDays: Validation.DEFAULT_BACKUP_DAYS },
  persisted: null,        // true / false once the browser says whether it will keep the data; null = unknown
  usage: null,
  quota: null,
  ready: Promise.resolve(),
};

function errorText(e) {
  return (e && e.message) || "";
}

function setStorageMode(mode, reason, options) {
  storage.mode = mode;
  storage.reason = reason || "";
  storage.reloadNeeded = Boolean(options && options.reloadNeeded);
  if (mode === "ready") storage.wasReady = true;
  renderStorage();
}

function canWrite() {
  return storage.mode === "ready";
}

function blockedMessage() {
  const why = storage.mode === "connecting" ? t("storage.opening") : storage.reason;
  return t("storage.notChanged", { reason: why });
}

// Reads the older browser storage. window.localStorage can be blocked by browser settings, which is not an error here.
function legacyStorage() {
  try {
    if (typeof localStorage !== "undefined" && localStorage) return localStorage;
  } catch { /* blocked by the browser */ }
  return { getItem() { return null; }, removeItem() {} };
}

// Reloads everything from the database. Used at start, after a restore and when another window saved first.
async function loadFromDatabase() {
  applyData(await db.loadAll());
}

// Turns a failed save into a message. A conflict means another window saved first: its data is loaded so the
// screen is up to date, and nothing from this change was saved.
async function describeSaveFailure(e) {
  const err = e instanceof InvoisyDB.DbError ? e : new InvoisyDB.DbError("ABORTED", InvoisyDB.MSG.ABORTED + " " + errorText(e));
  if (err.code === "CONFLICT") {
    try {
      await loadFromDatabase();
      refreshAfterLoad();
    } catch { /* the message below still tells the person what to do */ }
    return t("storage.conflictReload", { message: err.message });
  }
  if (err.code === "CLOSED") setStorageMode("outdated", err.message);
  return err.message;
}

async function persistData(draft, options = {}) {
  const changes = InvoisyDB.diff(
    {
      products: state.products, invoices: state.invoices, debtTransfers: state.debtTransfers, settings: state.settings, counter: state.counter,
      suppliers: state.suppliers, purchases: state.purchases, supplierPayments: state.supplierPayments, purchaseCounter: state.purchaseCounter,
      supplierDeposits: state.supplierDeposits, advanceAllocations: state.advanceAllocations,
      workers: state.workers, workerTransactions: state.workerTransactions, returns: state.returns,
    },
    draft
  );
  if (InvoisyDB.isEmptyChange(changes)) return { unchanged: true };
  try {
    const saved = await db.commitChanges(changes, { expectedRevision: state.revision, ...(options.correction ? { correction: true } : {}) });
    return { revision: saved.revision, lastSaved: saved.lastSaved };
  } catch (e) {
    return { error: await describeSaveFailure(e) };
  }
}

/* -- Transactions: every change goes through enqueue() and commit() -- */

let queue = Promise.resolve();
function enqueue(task) {
  const run = async () => {
    await storage.ready;
    return task();
  };
  const result = queue.then(run, run);
  queue = result.catch(() => {});
  return result;
}

// mutate(draft) edits a copy of the data and returns { error } to cancel, { skip: true } for "nothing to do",
// or any extra result fields. The live state only changes after the database has committed the change.
function commit(mutate) {
  return enqueue(async () => {
    if (!canWrite()) return { error: blockedMessage() };
    const draft = draftFromState();
    let result;
    try {
      result = mutate(draft) || {};
    } catch (e) {
      return { error: t("app.somethingWrongNotSaved", { error: errorText(e) }) };
    }
    if (result.error || result.skip) return result;
    const saved = await persistData(draft, { correction: result.correction });
    if (saved.error) return { error: saved.error };
    if (saved.unchanged) return result;
    applyData({ ...draft, lastSaved: saved.lastSaved, revision: saved.revision });
    try { renderStorage(); } catch { /* the data is saved; only the status line failed to refresh */ }
    return result;
  });
}

let busy = false;
async function guard(task) {
  if (busy) return;
  busy = true;
  try { renderStorage(); } catch { /* status only */ }
  try {
    await task();
  } catch (e) {
    notify(t("app.somethingWrong", { error: errorText(e) }), "error");
  } finally {
    busy = false;
    try { renderStorage(); } catch { /* status only */ }
  }
}

/* -- Starting up: open the database, move older data over once, load -- */

// "12 products, 40 invoices", plus suppliers and purchases when there are any. `d` holds lists or counts.
function describeData(d) {
  const count = (v) => (Array.isArray(v) ? v.length : Number(v) || 0);
  const parts = [tn("storage.countProducts", count(d.products)), tn("storage.countInvoices", count(d.invoices))];
  if (count(d.suppliers)) parts.push(tn("storage.countSuppliers", count(d.suppliers)));
  if (count(d.purchases)) parts.push(tn("storage.countPurchases", count(d.purchases)));
  return parts.join(", ");
}

function reportDataProblem(message) {
  showError("dataError", message);
  notify(message, "error");
  return false;
}

async function refreshBackupInfo() {
  try {
    storage.backup = await db.getBackupInfo();
    $("backupDays").value = storage.backup.intervalDays;
  } catch { /* keep what was known */ }
}

// Asks whether the browser promises to keep the data. This only reads; it never shows a browser prompt.
async function refreshQuota() {
  try {
    if (typeof navigator !== "undefined" && navigator.storage) {
      if (navigator.storage.persisted) storage.persisted = await navigator.storage.persisted();
      if (navigator.storage.estimate) {
        const estimate = await navigator.storage.estimate();
        storage.usage = estimate.usage;
        storage.quota = estimate.quota;
      }
    }
  } catch { /* optional information */ }
  renderStorage();
}

// Only when the person presses the button: some browsers show a permission prompt for this.
async function askBrowserToKeepData() {
  try {
    if (navigator.storage && navigator.storage.persist) storage.persisted = await navigator.storage.persist();
  } catch { /* the answer stays "not protected" */ }
  await refreshQuota();
  notify(t(storage.persisted ? "storage.keepYes" : "storage.keepNo"), storage.persisted ? undefined : "error");
}

function migrationNotice(result) {
  const record = result.record;
  if (!record || record.noticeShown) return "";
  if (result.status === "migrated") return t("storage.noticeMigrated", { counts: describeData(record.counts) });
  if (result.status === "conflict") return t("storage.noticeConflict");
  if (record.legacyDataFile) return t("storage.noticeDataFile", { file: record.legacyDataFile });
  return "";
}

async function initStorage() {
  try {
    await db.initDatabase();
  } catch (e) {
    // Reconnecting after this page had been working, and the database now belongs to a newer version of Invoisy
    // (another window updated it): this page still runs the old code, so only reloading it can help. This is the
    // only situation in which the page asks for a reload; it is never done automatically, and the browser still
    // asks first when there is work on screen that is not saved.
    if (e.code === "VERSION" && storage.wasReady) setStorageMode("outdated", errorText(e), { reloadNeeded: true });
    else setStorageMode(e.code === "UNAVAILABLE" ? "unavailable" : "failed", errorText(e));
    return;
  }

  let notice = "";
  try {
    const migrated = await db.migrateLegacy(legacyStorage());
    storage.migration = migrated.record;
    storage.migrationFailed = false;
    storage.migrationUnreadable = false;
    notice = migrationNotice(migrated);
    if (notice) db.updateMigrationRecord({ noticeShown: true }).catch(() => {});
  } catch (e) {
    const unreadable = e && e.code === "MIGRATION";
    storage.migrationFailed = true;
    storage.migrationUnreadable = unreadable;
    setStorageMode("failed", t(unreadable ? "storage.migrationUnreadable" : "storage.migrationFailed", { error: errorText(e) }));
    return;
  }

  try {
    await loadFromDatabase();
  } catch (e) {
    setStorageMode("failed", t("storage.readFailed", { error: errorText(e) }));
    return;
  }
  await refreshBackupInfo();
  setStorageMode("ready");
  refreshAfterLoad();
  restoreSaleDone();
  refreshQuota();
  // Reconnects to the backup file chosen earlier and, if the database is ahead of it, brings it up to date. This
  // never waits for the file, never prompts, and a problem with the file never affects the database.
  autoBackup.start().catch(() => {});
  if (notice) notify(notice);
  offerRestoreFromBackups().catch(() => {});
  // A reload right after a save is no longer announced: the data is safe, so no message is shown. The call only
  // clears the remembered save time.
  reloadedRightAfterSave();
}

let storageStarting = null;
function startStorage() {
  if (storageStarting) return storageStarting;
  storageStarting = initStorage()
    .catch((e) => {
      setStorageMode("failed", t("storage.openFailed", { error: errorText(e) }));
    })
    .finally(() => { storageStarting = null; });
  storage.ready = storageStarting;
  return storageStarting;
}

/* -- Backup: export and restore -- */

// Hands a text file to the browser as a download. The temporary address is released afterwards.
function downloadText(text, name, type) {
  // Desktop application: the Windows "Save as" dialog. Resolves true when saved, false when the dialog was closed.
  if (desktopApp) return desktopApp.saveText(text, name);
  const url = URL.createObjectURL(new Blob([text], { type: type || "application/json" }));
  try {
    const link = document.createElement("a");
    link.href = url;
    link.download = name;
    document.body.appendChild(link);
    link.click();
    link.remove();
  } finally {
    setTimeout(() => URL.revokeObjectURL(url), 10000);
  }
}

// Export Backup: reads the database (not the copy on screen), checks the file, downloads it, and only then
// records the backup date. Invoisy can not see where the downloaded file ends up or whether it is kept.
function exportBackup() {
  return guard(async () => {
    showError("dataError", "");
    await storage.ready;
    if (storage.mode !== "ready") { reportDataProblem(blockedMessage()); return; }
    let snapshot;
    try {
      snapshot = await db.loadAll({ withAttachments: true });
    } catch (e) {
      reportDataProblem(t("storage.exportReadFailed", { error: errorText(e) }));
      return;
    }
    const file = Validation.prepareBackupFile(snapshot, new Date());
    if (file.error) { reportDataProblem(t("storage.exportNoDate", { error: file.error })); return; }
    try {
      // Desktop: false means the Save dialog was closed. Nothing was exported, so no backup date is recorded.
      if (await downloadText(file.text, file.name) === false) return;
    } catch (e) {
      reportDataProblem(t("storage.exportDownloadFailed", { error: errorText(e) }));
      return;
    }
    try {
      await db.recordBackup({ at: new Date().toISOString(), fileName: file.name, counts: file.counts });
      await refreshBackupInfo();
    } catch (e) {
      renderStorage();
      notify(t("storage.exportDateFailed", { error: errorText(e) }), "error");
      return;
    }
    renderStorage();
    notify(t("storage.backupExported", { name: file.name, counts: describeData(file.counts) }));
  });
}

// Import / Restore Backup: checks the whole file first, asks, downloads a safety copy of the current data,
// then replaces everything in ONE transaction. A restore that fails changes nothing.
function importBackup(file, options) {
  return guard(async () => {
    showError("dataError", "");
    if (!file) return;
    await storage.ready;
    if (!canWrite()) { reportDataProblem(blockedMessage()); return; }
    let text;
    try {
      text = await file.text();
    } catch {
      reportDataProblem(t("storage.fileUnreadable"));
      return;
    }
    const parsed = Validation.parseBackup(text);
    if (parsed.error) {
      reportDataProblem(t("storage.badBackup", { error: parsed.error }));
      return;
    }
    const incoming = parsed.data;
    const made = formatDateTime(parsed.exportedAt) || t("storage.unknown");
    // Returns still carrying RET numbers are given the next invoice numbers when restored.
    const nextNumber = formatInvoiceNumber(Math.max(state.counter, incoming.counter) + (incoming.returns || []).filter(Returns.isLegacy).length + 1);
    const noted = parsed.warnings.slice(0, 3).map((w) => "\n- " + w).join("") + (parsed.warnings.length > 3 ? "\n- " + t("storage.andMore", { n: parsed.warnings.length - 3 }) : "");
    const ok = confirm((options && options.intro ? options.intro + "\n\n" : "") + t(desktopApp ? "desktop.confirmRestore" : "storage.confirmRestore", {
      backup: describeData(incoming), made, current: describeData(state), next: nextNumber,
      notes: noted ? "\n\n" + t("storage.noteHeading") + noted : "",
    }));
    if (!ok) return;

    const outcome = await enqueue(async () => {
      let before;
      try {
        before = await db.loadAll({ withAttachments: true });
      } catch (e) {
        return { error: t("storage.restoreReadFailed", { error: errorText(e) }) };
      }
      let safetyName = "";
      if (Validation.hasMeaningfulData(before)) {
        const safety = Validation.prepareBackupFile(before, new Date(), "invoisy-before-restore");
        if (safety.error) return { error: t("storage.safetyMakeFailed", { error: safety.error }) };
        try {
          // Desktop: the safety copy goes to the safety folder inside the application's backup folder, without a dialog.
          if (desktopApp) safetyName = await desktopApp.saveSafetyCopy(safety.text, safety.name);
          else { downloadText(safety.text, safety.name); safetyName = safety.name; }
        } catch (e) {
          return { error: t("storage.safetyDownloadFailed", { error: errorText(e) }) };
        }
      }
      try {
        const done = await db.restore(incoming, { expectedRevision: before.revision });
        await loadFromDatabase();
        return { done, safetyName };
      } catch (e) {
        return { error: await describeSaveFailure(e) };
      }
    });
    if (outcome.error) { reportDataProblem(outcome.error); return; }
    PurchasesUI.reset();   // an open supplier, purchase or form may point at data the backup replaced
    WorkersUI.reset();     // the same for an open worker
    settingsTouched = false;   // a restore replaces everything, including business details that were being typed
    // A restore starts the database revision again from its own number, which can be lower than the revision the backup
    // file holds. The person just chose this data, so the file is brought in line with it (the older file is archived).
    if (desktopApp) autoBackup.replaceNewer().catch(() => {});
    refreshAfterLoad();
    notify(t("storage.restored", { counts: describeData(outcome.done.counts) }) + (outcome.safetyName ? " " + t("storage.restoredSafety", { name: outcome.safetyName }) : ""));
  });
}

// Import / Restore Backup button. Desktop: the Windows "Open" dialog, then the same checks as for any file.
function chooseBackupToImport() {
  if (!desktopApp) { $("importFile").click(); return; }
  desktopApp.openBackupFile()
    .then((picked) => { if (picked) return importBackup(picked); return undefined; })
    .catch((e) => reportDataProblem(t("desktop.openFailed", { error: errorText(e) })));
}

// Desktop only. The database holds nothing (a new installation, or its storage was lost) but the application's backup
// folder holds a valid backup: offer to restore it. Nothing is restored without the person agreeing, and a database
// that already holds data is never offered a restore.
async function offerRestoreFromBackups() {
  if (!desktopApp || storage.mode !== "ready") return;
  let latest;
  try {
    if (Validation.hasMeaningfulData(await db.loadAll({ withAttachments: false }))) return;
    latest = await desktopApp.latestBackup();
  } catch { return; }
  if (!latest) return;
  const parsed = Validation.parseBackup(latest.text);
  if (parsed.error || !Validation.hasMeaningfulData(parsed.data)) return;
  await importBackup({ name: latest.name, text: async () => latest.text }, { intro: t("desktop.restoreFound") });
}

// Saves the chosen documents of the invoice on screen as files, one per document, from what the Print button prints.
//   PDF, desktop application: Electron prints each document to a vector PDF through its own Save dialog.
//   PDF, browser, and PNG everywhere: the pages are drawn by invoice-export.js and downloaded.
function exportInvoice(docs = ["delivery"], format = "pdf") {
  return guard(async () => {
    const inv = previewedInvoice();
    const button = $("pdfBtn");
    button.disabled = true;
    button.setAttribute("aria-busy", "true");
    try {
      if (format !== "png" && desktopApp) await saveInvoicePdfs(inv, docs);
      else {
        const file = await drawInvoiceFile(inv, docs, format);
        if (await saveFile(file)) notify(t("export.saved", { name: file.name }));
      }
    } catch (e) {
      notify(t("export.failed", { error: errorText(e) }), "error");
    } finally {
      button.disabled = false;
      button.removeAttribute("aria-busy");
      state.printDoc = null;
    }
  });
}

// The name a document is saved under, so that the documents of one invoice never overwrite each other.
const DOC_FILE = { delivery: "bon-de-livraison", invoice: "facture", collection: "bon-de-retrait" };
const docFileName = (inv, doc) => `${inv.invoiceNumber}-${DOC_FILE[doc]}`;

// Desktop: one Save dialog per document. Closing one stops there.
async function saveInvoicePdfs(inv, docs) {
  const original = document.title;
  let saved = 0;
  try {
    for (const doc of docs) {
      await imagesReady();
      document.title = docFileName(inv, doc);
      try {
        if (doc === "collection") showCollectionPage(inv);
        else { state.printDoc = doc; buildPrintPages(); }
        if (doc === "collection") await imagesReady($("collectionPrint"));
        if (!(await desktopApp.savePdf(docFileName(inv, doc) + ".pdf"))) break;
        saved += 1;
      } finally {
        if (doc === "collection") delete document.body.dataset.printing;
        state.printDoc = null;
      }
    }
  } finally {
    document.title = original;
  }
  if (saved) notify(t("desktop.pdfSaved"));
}

// The store logo decoded before anything is measured or drawn: a picture still loading has no height and no pixels.
async function imagesReady(root) {
  const images = root ? Array.from(root.querySelectorAll("img")) : [];
  if (!root && state.settings.logo) images.push(Object.assign(new Image(), { src: state.settings.logo }));
  await Promise.all(images.map((image) => image.decode().catch(() => {})));
  if (document.fonts) await document.fonts.ready;
}

async function drawInvoiceFile(inv, docs, format) {
  await imagesReady();
  const paper = document.documentElement.dataset.paper;
  const hosts = [];
  // The pages of each document are laid out in a place of their own (off screen, at real size) and drawn from there.
  const place = (className) => {
    const host = document.createElement("div");
    host.className = className;
    document.body.appendChild(host);
    hosts.push(host);
    return host;
  };
  try {
    const documents = [];
    for (const doc of docs) {
      let host;
      if (doc === "collection") {
        host = place("export-pages");
        layOutCollectionPages(inv, host);
      } else {
        state.printDoc = doc;
        buildPrintPages();
        await imagesReady($("invoicePages"));
        buildPrintPages();   // measured again with every picture in place
        host = place("inv-sheets invoice-sheets export-pages");
        host.append(...Array.from($("invoicePages").children));
        clearPrintPages();   // the print area is free again while the pages are drawn
        state.printDoc = null;
      }
      await imagesReady(host);
      documents.push({ name: docFileName(inv, doc), pages: Array.from(host.children) });
    }
    return await InvoiceExport.build(documents, { number: inv.invoiceNumber, format, paper });
  } finally {
    hosts.forEach((host) => host.remove());
  }
}

// The Bon de retrait as pages for a picture or a browser PDF: the same content and look as when it is printed, with the table
// (and its heading) and the history carried over to a next page when they do not fit on one.
function layOutCollectionPages(inv, host) {
  const source = document.createElement("div");
  source.innerHTML = collectionHtml(inv);
  let page;
  const newPage = () => {
    page = document.createElement("div");
    page.className = "invoice collection-print slip-page";
    host.appendChild(page);
  };
  const overflows = () => {
    const last = page.lastElementChild;
    return Boolean(last) && last.offsetTop + last.offsetHeight > page.clientHeight - parseFloat(getComputedStyle(page).paddingBottom) + 0.5;
  };
  // A block with many entries (the table, the history): `shell()` makes an empty one, entries move to a new one as pages fill.
  const flow = (entries, shell) => {
    let { box, list } = shell();
    for (const entry of entries) {
      list.appendChild(entry);
      if (!overflows() || (list.children.length === 1 && page.children.length === 1)) continue;
      entry.remove();
      if (!list.children.length) box.remove();
      newPage();
      ({ box, list } = shell());
      list.appendChild(entry);
    }
  };
  newPage();
  for (const block of Array.from(source.children)) {
    if (block.tagName === "TABLE") {
      flow(Array.from(block.tBodies[0].rows), () => {
        const box = block.cloneNode(false);
        box.appendChild(block.tHead.cloneNode(true));
        const list = box.appendChild(document.createElement("tbody"));
        page.appendChild(box);
        return { box, list };
      });
    } else if (block.tagName === "SECTION") {
      flow(Array.from(block.querySelectorAll(".inv-pay")), () => {
        const box = block.cloneNode(false);
        box.appendChild(block.querySelector("h3").cloneNode(true));
        page.appendChild(box);
        return { box, list: box };
      });
    } else {
      page.appendChild(block);
      if (overflows() && page.children.length > 1) { newPage(); page.appendChild(block); }
    }
  }
}

// A made file on the person's computer: the Windows "Save as" dialog in the desktop application, a download in a browser.
// Resolves false when the dialog was closed.
async function saveFile({ name, type, data }) {
  const blob = new Blob([data], { type });
  if (desktopApp) {
    const dataUrl = await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.onerror = () => reject(reader.error);
      reader.readAsDataURL(blob);
    });
    return desktopApp.saveAttachment({ name, dataUrl });
  }
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
  return true;
}

// A save that fails is reported instead of lost, for callers that do not wait for the result (CSV exports).
function downloadAndReport(text, name, type) {
  const result = downloadText(text, name, type);
  if (result && typeof result.catch === "function") result.catch((e) => notify(t("desktop.saveFailed", { error: errorText(e) }), "error"));
  return result;
}

// Desktop only: "Replace the newer backup" (the latest backup file holds newer data than the database).
function replaceNewerBackup() {
  return guard(async () => {
    if (!confirm(t("auto.confirmReplaceNewer"))) return;
    reportAutoBackupResult(await autoBackup.replaceNewer());
  });
}

/* -- Automatic backup file: choose it, grant access again, retry -- */

// Is what a file holds the same data as the database? Both sides went through the same reader, so they compare directly.
function sameBackupData(a, b) {
  const pick = (d) => ({
    products: d.products, invoices: d.invoices, debtTransfers: d.debtTransfers || [], settings: d.settings, counter: d.counter,
    suppliers: d.suppliers || [], purchases: d.purchases || [], supplierPayments: d.supplierPayments || [],
    attachments: d.attachments || [], purchaseCounter: d.purchaseCounter || 0,
    supplierDeposits: d.supplierDeposits || [], advanceAllocations: d.advanceAllocations || [],
    workers: d.workers || [], workerTransactions: d.workerTransactions || [],
  });
  return Validation.sameValue(pick(a), pick(b));
}

// Choose backup file. A file that already holds something is never replaced quietly: it must be an Invoisy backup,
// Invoisy must have data of its own (an empty Invoisy never overwrites a file that has data: restore it first),
// the person confirms, and a copy of the file as it is now is downloaded. Nothing is ever restored from here.
function connectBackupFile() {
  return guard(async () => {
    showError("dataError", "");
    let chosen;
    try {
      chosen = await autoBackup.pickFile();   // first, while the click still counts
    } catch (e) {
      reportDataProblem(t("auto.pickFailed", { error: errorText(e) }));
      return;
    }
    if (!chosen) return;   // cancelled
    await storage.ready;
    if (!canWrite()) { reportDataProblem(blockedMessage()); return; }

    let current;
    try {
      current = await db.loadAll({ withAttachments: true });
    } catch (e) {
      reportDataProblem(t("storage.readFailed", { error: errorText(e) }));
      return;
    }
    const seen = await autoBackup.inspect(chosen);
    if (seen.kind === "unreadable") { reportDataProblem(seen.error); return; }
    if (seen.kind === "foreign") { reportDataProblem(t("auto.notBackup", { error: seen.error })); return; }

    if (seen.kind === "invoisy") {
      const mine = Validation.prepareBackupFile(current, new Date());
      if (mine.error) { reportDataProblem(mine.error); return; }
      if (!sameBackupData(Validation.parseBackup(mine.text).data, seen.parsed.data)) {
        const inFile = describeData(seen.parsed.data);
        if (!Validation.hasMeaningfulData(current)) { reportDataProblem(t("auto.fileHasData", { file: inFile })); return; }
        const made = formatDateTime(seen.parsed.exportedAt) || t("storage.unknown");
        if (!confirm(t("auto.confirmReplace", { file: inFile, made, current: describeData(current) }))) return;
        try {
          if (await downloadText(seen.text, Validation.backupFileName(new Date(), "invoisy-before-autobackup")) === false) return;
        } catch (e) {
          reportDataProblem(t("auto.safetyFailed", { error: errorText(e) }));
          return;
        }
      }
    }

    let result;
    try {
      result = await autoBackup.attach(chosen);
    } catch (e) {
      reportDataProblem(errorText(e));
      return;
    }
    const parts = [];
    let kind;
    if (result.status.state === "current") {
      parts.push(t("auto.connected", { name: result.status.fileName }));
    } else {
      parts.push(t("auto.connectedPending", { error: result.status.error }));
      kind = "error";
    }
    if (!result.remembered) { parts.push(t("auto.notRemembered")); kind = "error"; }
    notify(parts.join(" "), kind);
  });
}

function reportAutoBackupResult(status) {
  if (status.state === "needs-permission") notify(t("auto.permissionStillNeeded"), "error");
  else if (status.error) notify(status.error, "error");
}

// Needs a click: the browser only shows its permission question after one.
function grantBackupPermission() {
  return guard(async () => { reportAutoBackupResult(await autoBackup.grant()); });
}

function retryBackupFile() {
  return guard(async () => { reportAutoBackupResult(await autoBackup.retry()); });
}

function saveBackupInterval() {
  return guard(async () => {
    const days = Number($("backupDays").value);
    if (!Number.isInteger(days) || days < 1 || days > 365) { reportDataProblem(t("storage.intervalInvalid")); return; }
    try {
      await db.setBackupInterval(days);
    } catch (e) {
      reportDataProblem(errorText(e));
      return;
    }
    showError("dataError", "");
    await refreshBackupInfo();
    renderStorage();
  });
}

/* -- Older browser data (what earlier versions saved in localStorage) -- */

function downloadLegacyCopy() {
  return guard(async () => {
    showError("dataError", "");
    const file = Validation.prepareLegacyCopy(legacyStorage(), new Date());
    if (file.error) { reportDataProblem(file.error); return; }
    try {
      if (await downloadText(file.text, file.name) === false) return;   // desktop: the Save dialog was closed
    } catch (e) {
      reportDataProblem(t("storage.downloadFailed", { error: errorText(e) }));
      return;
    }
    try {
      if (storage.migration) storage.migration = await db.updateMigrationRecord({ legacyCopyDownloadedAt: new Date().toISOString() }) || storage.migration;
    } catch { /* the copy was still downloaded */ }
    renderStorage();
    notify(t("storage.legacyCopyDownloaded", { name: file.name }));
  });
}

function removeLegacyCopy() {
  return guard(async () => {
    showError("dataError", "");
    if (!confirm(t("storage.confirmRemoveLegacy"))) return;
    try {
      await db.removeLegacyData(legacyStorage());
      storage.migration = await db.getMigrationRecord();
    } catch (e) {
      reportDataProblem(errorText(e));
      return;
    }
    renderStorage();
    notify(t("storage.legacyRemoved"));
  });
}

// For data that could not be read at all: starts with an empty database. The older data stays where it is.
function skipLegacyMigration() {
  return guard(async () => {
    if (!confirm(t("storage.confirmSkip"))) return;
    try {
      await db.skipMigration("The older data could not be read and the person chose to start empty.");
    } catch (e) {
      reportDataProblem(errorText(e));
      return;
    }
    await startStorage();
  });
}

db.on("blocked", () => { if (storage.mode === "connecting") setStorageMode("connecting", InvoisyDB.MSG.BLOCKED); });
db.on("versionchange", () => setStorageMode("outdated", t("storage.versionChanged")));
db.on("closed", () => { if (storage.mode === "ready") setStorageMode("outdated", t("storage.connectionClosed")); });
// Another window saved: pick up its data (queued behind anything this window is saving).
db.on("change", (message) => {
  if (message.revision <= state.revision) return;
  enqueue(async () => {
    if (!canWrite()) return;
    await loadFromDatabase();
    refreshAfterLoad();
  }).catch(() => {});
});
// The automatic backup file. "commit" comes from database.js after a transaction in THIS window really committed
// a change; "change" is another window's commit (that window may not have the file connected, this one may).
db.on("commit", (message) => { markCommit(); autoBackup.notifyCommitted(message.revision); });
db.on("change", (message) => autoBackup.notifyCommitted(message.revision));
autoBackup.on(() => { try { renderStorage(); } catch { /* status only */ } });

/* ==========================================================================
   PRODUCTS
   ========================================================================== */

function findProduct(id, data = state) {
  return data.products.find((p) => p.id === id);
}

/* ---------- Product search (the Sell page box and the Stock filter share it) ----------
   Text is only normalized to be COMPARED: nothing stored (name, manufacturer, type) is ever changed. */

// Search text: lower case, accents removed (é → e, ï → i, à → a), every run of spaces or punctuation (a hyphen, a comma) one
// space, and a tile size written 60*60, 60x60 or 60 × 60 the same way ("60x60"). Letters of any script are kept (Arabic works).
function normalizeSearchText(value) {
  return String(value == null ? "" : value)
    .normalize("NFD").replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/(\d)\s*[x×*]\s*(?=\d)/g, "$1x")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

// The words typed, normalized: "  Pâte à  JOINT " → ["pate", "a", "joint"].
function searchTerms(query) {
  return normalizeSearchText(query).split(" ").filter(Boolean);
}

// The words a stored product type is known by, in EVERY language ("PateAJoint" → "Pâte à joint Pâte à joint ..."), so a type is found
// whichever language the app is in. The type itself stays what it was: the existing productType value is the only type there is.
// A type the person added in Settings has no translations: it is searched as it was typed.
const typeSearchCache = new Map();
function productTypeSearchText(type) {
  const value = Validation.normalizeProductType(type);
  if (!value) return "";
  if (!typeSearchCache.has(value)) {
    const words = Validation.isBuiltInProductType(value) ? I18n.languages().map((l) => I18n.textIn(l.code, "productType." + value)) : [value];
    typeSearchCache.set(value, words.filter(Boolean).join(" "));
  }
  return typeSearchCache.get(value);
}

// Everything a search looks in, as one normalized text: name, manufacturer, tile size, SKU, category and product type. A field an
// older product does not have is simply left out (it never turns into the word "undefined").
function productSearchText(p) {
  const parts = [p.name, p.manufacturer, p.tileSize, p.sku, p.category, productTypeSearchText(p.productType)];
  return normalizeSearchText(parts.filter((v) => v != null && v !== "").join(" "));
}

// The products matching EVERY word typed, each word somewhere in the product's search text, in stored order.
function filterProducts(query) {
  const terms = searchTerms(query);
  return state.products.filter((p) => {
    const haystack = productSearchText(p);
    return terms.every((t) => haystack.includes(t));
  });
}

function searchProducts(query) {
  return filterProducts(query).sort((a, b) => productLabel(a).localeCompare(productLabel(b)));
}

/* ---------- Stock table: tile size and sorting ----------
   Sorting only orders the list that is drawn; state.products (and what is saved) keeps its own order. */

// "60 × 120 cm": the stored size (kept in cm as "60*120") in one readable format. Text that is not a size (an old product) is shown as typed.
function tileSizeLabel(product) {
  const raw = String((product && product.tileSize) || "").trim();
  if (!raw) return "";
  const size = Calc.parseTileSize(raw);
  if (!size) return ltr(raw);
  const n = (value) => numberFormat.format(Calc.cleanNumber(value));
  return ltr(`${n(size.width)} × ${n(size.height)} cm`);
}

// The area of one piece in cm² (30 × 60 = 1800), or null when the product has no readable size.
function tileArea(product) {
  const size = Calc.parseTileSize(product && product.tileSize);
  return size ? size.width * size.height : null;
}

const STOCK_SORTS = ["name-asc", "name-desc", "manufacturer-asc", "manufacturer-desc", "size-asc", "size-desc", "qty-asc", "qty-desc"];

// A copy of the list in the order the Stock page asks for ("name-asc", "size-desc" ...). A product with nothing to compare (no
// manufacturer, no readable size) goes last whichever way the list is sorted; ties keep the usual name / size / manufacturer order.
function sortProducts(list, key) {
  const [field, direction] = String(STOCK_SORTS.includes(key) ? key : "name-asc").split("-");
  const sign = direction === "desc" ? -1 : 1;
  const text = (value) => String(value == null ? "" : value).trim();
  const number = (value) => (value === null || value === "" || !Number.isFinite(Number(value)) ? null : Number(value));
  const valueOf = {
    name: (p) => text(p.name),
    manufacturer: (p) => text(p.manufacturer),
    size: (p) => tileArea(p),
    qty: (p) => number(p.stock),
  }[field];
  const missing = (v) => v === null || v === "";
  const byLabel = (a, b) => productLabel(a).localeCompare(productLabel(b));
  return [...list].sort((a, b) => {
    const va = valueOf(a);
    const vb = valueOf(b);
    if (missing(va) !== missing(vb)) return missing(va) ? 1 : -1;
    if (!missing(va)) {
      const order = typeof va === "number" ? va - vb : va.localeCompare(vb);
      if (order !== 0) return order * sign;
    }
    return byLabel(a, b);
  });
}

// Sell page search: nothing is listed until the user types. Best matches first:
// names that start with the text, then names with a word that starts with it, then the rest (a product found only through its
// manufacturer or type). EVERY match is listed: the list scrolls, and ordering decides what is seen first, never what is dropped.
function findMatches(query) {
  const terms = searchTerms(query);
  if (terms.length === 0) return [];
  const rank = (p) => {
    const name = normalizeSearchText(p.name);
    const words = name.split(" ");
    return terms.reduce((sum, t) => {
      if (name.startsWith(t)) return sum;
      if (words.some((w) => w.startsWith(t))) return sum + 1;
      return sum + 2;
    }, 0);
  };
  return searchProducts(query)
    .map((p) => ({ p, score: rank(p) }))
    .sort((a, b) => a.score - b.score)   // stable: ties stay alphabetical
    .map((m) => m.p);
}

// The Stock form is the shared product form (product-form.js) with its prices kept in this page's state. A product made
// while recording a purchase uses the same form and the same rules (see purchases-ui.js).
const stockForm = ProductForm.create({
  prefix: "p",
  holder: state,
  products: () => state.products,
  editing: () => (state.editingId ? findProduct(state.editingId) : null),
  productTypes: () => Validation.productTypesOf(state.settings),   // the list managed in Settings -> Product types
  onError: (message) => showError("productError", message),
});

// { values } to save, or { field: id of the box, error }.
function readProductForm(asNew) {
  return stockForm.read(asNew ? { asNew: true } : undefined);
}

// Returns true when the product was saved, false when it was not (the form then stays open with what was typed).
async function addProduct(values) {
  const r = await commit((d) => { d.products.push({ id: uid(), manufacturer: "", ...values }); });
  if (r.error) {
    showError("productError", r.error);
    notify(r.error, "error");
    return false;
  }
  closeProductForm({ force: true });
  renderAll();
  $("stockAddToggle").focus();
  return true;
}

// "Save as New Product" while a product is being edited: what the form shows becomes a separate, new product (new id, stock 0,
// none of the original's invoices, purchases or stock history) through the same create path and the same rules as "Add New
// Product". The product being edited is never touched. On success the form closes and clears, so nothing typed afterwards can
// be saved over the original; on any problem the form stays open with what was typed and nothing is saved.
async function addProductAsNew() {
  if (!state.editingId) return false;   // the button only exists while a product is being edited
  clearProductErrors();
  const result = readProductForm(true);
  if (result.error) {
    showError("productError", result.error);
    $(result.field).setAttribute("aria-invalid", "true");
    $(result.field).focus();
    return false;
  }
  const saved = await addProduct(result.values);
  if (saved) notify(t("stock.addedAsNew", { name: result.values.name }));
  return saved;
}

async function updateProduct(id, values) {
  const r = await commit((d) => {
    const product = findProduct(id, d);
    if (!product) return { error: t("product.gone") };
    Object.assign(product, values);
  });
  if (r.error) {
    showError("productError", r.error);
    notify(r.error, "error");
    return;
  }
  closeProductForm({ force: true });
  renderAll();
  $("stockAddToggle").focus();
}

async function deleteProduct(id) {
  const product = findProduct(id);
  if (!product) return;
  if (!confirm(t("product.confirmDelete", { name: product.name }))) return;
  const r = await commit((d) => { d.products = d.products.filter((p) => p.id !== id); });
  if (r.error) { notify(r.error, "error"); return; }
  state.sale.items = state.sale.items.filter((i) => i.productId !== id);
  if (state.selectedId === id) state.selectedId = null;
  if (state.editingId === id) closeProductForm({ force: true });
  renderAll();
}

// Adds boxes / pieces / ... to a product's stock (checked, saved atomically). The Stock page no longer has a screen for it (a product's
// stock is changed by editing the product); this is the one tested way to add to a stock quantity.
async function addStock(id, rawQty) {
  if (!findProduct(id)) return { error: t("product.selectFirst") };
  const stockUnit = findProduct(id).stockUnit;
  const checked = Calc.validateQuantity(rawQty, stockUnit);
  if (checked.error) return { error: t(Calc.isWholeUnit(stockUnit) ? "restock.qtyWhole" : "restock.qtyPositive") };
  const qty = checked.value;
  return commit((d) => {
    const product = findProduct(id, d);
    if (!product) return { error: t("product.gone") };
    const before = product.stock;
    product.stock = Calc.cleanNumber(before + qty);
    return { message: `${product.name}: ${numberFormat.format(before)} + ${numberFormat.format(qty)} = ${stockText(product)}` };
  });
}

/* ---------- Similar products (Stock form) ----------
   While a name is typed the form lists the products already in stock that look like it (Validation.suggestProducts), so a
   duplicate is noticed before it is made. It reads state.products, which is already in memory (no database read per key),
   and it only shows: a suggestion can be opened to review/edit or used to add stock, nothing is merged or deleted. A new
   variant (another size) can still be added. */

function productSuggestions() {
  return Validation.suggestProducts($("pName").value, state.products, { exceptId: state.editingId });
}

function suggestionHtml(p, typedSize) {
  const details = [p.tileSize, Validation.productTypeLabel(p.productType), p.manufacturer].filter(Boolean);
  const same = typedSize && Calc.normalizeTileSize(p.tileSize) === typedSize;
  return `<li class="similar-item" data-id="${esc(p.id)}">` +
    `<div class="similar-text"><strong>${esc(p.name)}</strong>` +
    `<span class="muted small">${esc(details.length ? details.join(" · ") : t("stock.similar.noDetails"))}</span>` +
    (same ? `<span class="similar-same small">${esc(t("stock.similar.sameSize"))}</span>` : "") + `</div>` +
    `<div class="similar-actions"><button type="button" class="btn small" data-similar="view">${esc(t("stock.similar.view"))}</button></div></li>`;
}

function renderProductSuggestions() {
  const box = $("productSimilar");
  if (!box) return;
  const query = $("pName").value;
  if (!query.trim()) { box.hidden = true; box.innerHTML = ""; return; }
  const found = productSuggestions();
  const typedSize = Calc.normalizeTileSize($("pTileSize").value);
  box.hidden = found.length === 0;
  box.innerHTML = found.length
    ? `<p class="small"><strong>${esc(t("stock.similar.title"))}</strong></p><ul class="similar-list">${found.map((p) => suggestionHtml(p, typedSize)).join("")}</ul>`
    : "";
}

// A suggestion's button opens that product to review or edit it (its stock is changed there too).
function useSuggestion(id) {
  if (!findProduct(id)) return false;
  startEditProduct(id);
  return true;
}

// Typed work in the product form is never thrown away silently: leaving it asks first.
function confirmDiscardProductForm() {
  return !(state.productFormOpen && productFormTouched) || confirm(t("stock.discardConfirm"));
}

// Brings the (open) product form into view; the table below it simply moves down.
function revealProductForm() {
  const panel = $("stockFormPanel");
  if (panel && typeof panel.scrollIntoView === "function") panel.scrollIntoView({ block: "nearest" });
}

function openProductForm() {
  state.productFormOpen = true;
  renderProductFormMode();
  revealProductForm();
  $("pName").focus();
}

// Closes the form and clears it. force: true skips the question (the product was just saved, or no longer exists).
function closeProductForm(options) {
  if (!(options && options.force) && !confirmDiscardProductForm()) return false;
  state.productFormOpen = false;
  resetProductForm();
  return true;
}

function startEditProduct(id) {
  const p = findProduct(id);
  if (!p) return;
  if (!confirmDiscardProductForm()) return;
  state.editingId = id;
  state.productFormOpen = true;
  productFormTouched = false;
  stockForm.fill(p);
  renderProductFormMode();
  clearProductErrors();
  renderProductSuggestions();
  revealProductForm();
  $("pName").focus();
}

// Empties the form and goes back to "new product" (whether the form is shown is state.productFormOpen's business).
function resetProductForm() {
  state.editingId = null;
  productFormTouched = false;
  stockForm.blank();   // a new product starts with a price per m² (stock counted in boxes)
  renderProductFormMode();
  clearProductErrors();
  renderProductSuggestions();
  resumeBackup();   // nothing typed is left on this form: a waiting backup file may be written
}

// The Stock page's button, the form's title and its Save button depend on whether the form is open and whether a product is being edited.
function renderProductFormMode() {
  ReturnsUI.renderStockHistory();   // the returns that moved the stock of the product in the form
  const editing = Boolean(state.editingId);
  const open = Boolean(state.productFormOpen);
  $("stockFormPanel").hidden = !open;
  $("stockAddToggle").setAttribute("aria-expanded", open ? "true" : "false");
  $("stockAddPlus").hidden = open;
  $("stockAddClose").hidden = !open;
  $("stockAddLabel").textContent = t(open ? "stock.closeForm" : "stock.addNewProduct");
  $("productFormTitle").textContent = t(editing ? "stock.editProduct" : "stock.addProduct");
  $("productSubmit").textContent = t(editing ? "stock.saveChanges" : "stock.saveProduct");
  $("productSaveAsNew").hidden = !editing;
}

function clearProductErrors() {
  showError("productError", "");
  $("productForm").querySelectorAll("[aria-invalid]").forEach((el) => el.removeAttribute("aria-invalid"));
}

// Demo products are saved in the language that is active when they are loaded.
function localizedDemo(demo) {
  const pick = (key, fallback) => {
    const text = t(key);
    return text === key ? fallback : text;
  };
  const id = "demo." + demo.sku;
  return {
    ...demo,
    name: pick(id + ".name", demo.name),
    ...(demo.description ? { description: pick(id + ".description", demo.description) } : {}),
    category: pick("demo.cat." + demo.category.toLowerCase(), demo.category),
  };
}

function loadDemoData() {
  return guard(async () => {
    const r = await commit((d) => {
      const have = new Set(d.products.map((p) => p.sku.toLowerCase()).filter(Boolean));
      let added = 0;
      for (const demo of DEMO_PRODUCTS) {
        if (have.has(demo.sku.toLowerCase())) continue;
        d.products.push(normalizeProduct({ id: uid(), ...localizedDemo(demo) }));
        added++;
      }
      return added ? { added } : { skip: true };
    });
    if (r.error) { notify(r.error, "error"); return; }
    if (r.skip) { notify(t("demo.already")); return; }
    renderAll();
  });
}

/* ==========================================================================
   CURRENT SALE
   ========================================================================== */

// A sale line is one product in one unit, so the same product can appear on several lines
// (for example 5 boxes and 2 pieces). Lines are found by lineId.
function findSaleItem(lineId) {
  return state.sale.items.find((i) => i.lineId === lineId);
}

/* ---------- Editing a saved invoice on the Sell page ----------
   Editing an invoice reuses the Sell page: the saved invoice is loaded into state.sale (see saleFromInvoice) and every
   Sell function (adding a product, the quantity, the unit, the price, the totals, the preview) works on it as it does on a
   new sale. The one difference is the stock: what the saved invoice already took out of stock is available again to the
   edited sale, so a line can be raised from 6 to 10 boxes when only 4 are on the shelf. (More on this at "EDITING A SAVED INVOICE".) */

// Stock (in the product's stock unit) that the saved invoice being edited holds now, for one product. 0 when no invoice is edited.
function stockCredit(productId) {
  const edit = state.invoiceEdit;
  if (!edit) return 0;
  const held = stockHeld(edit.base).get(productId);
  return held ? held.qty : 0;
}

// What the sale on screen may use of a product: the shelf stock, plus what the invoice being edited has taken already.
function stockAvail(product) {
  return product ? Calc.cleanNumber(product.stock + stockCredit(product.id)) : 0;
}

// A product as the Sell page shows its stock while an invoice is edited (the shelf stock plus what the invoice holds).
const stockShown = (product) => (state.invoiceEdit && product ? { ...product, stock: stockAvail(product) } : product);

/* ---------- Delivering only part of a line now ----------
   Normally a sale line leaves with the customer at once, so all of it has to be in stock. When the goods are paid but the
   warehouse has only part of them, the line can be marked "deliver only part now" (partial): the customer takes
   deliverNow, and the rest stays on the invoice to be collected later. Only the quantity delivered now is checked
   against the stock and taken out of it; the quantity, the price and the total of the line stay those of the sale. */

// How much of a line leaves with the customer now, in the unit it is sold in. A line that is not marked hands over everything.
function deliverNowQty(item) {
  return item.partial ? Calc.cleanNumber(Math.max(0, toNumber(item.deliverNow))) : item.qty;
}

// The most of this line that `left` (stock in the product's stock unit) can deliver, in the unit sold; never more than the line.
// Whole units round down, other units to 3 decimals. 0 when the stock can not deliver anything.
function deliverableFrom(product, item, left) {
  if (!(left > 0)) return 0;
  const c = Calc.isUnit(product.stockUnit) ? Calc.convertQuantity(left, product.stockUnit, item.sellingUnit, product) : { value: left };
  if (c.error) return 0;
  const fit = Calc.isWholeUnit(item.sellingUnit) ? Math.floor(c.value + 1e-9) : Math.floor(c.value * 1000 + 1e-9) / 1000;
  return Math.max(0, Math.min(fit, item.qty));
}

// What the stock can deliver now for this line, after the other lines of the same product.
function maxDeliverableNow(item, sale = state.sale, data = state) {
  const p = findProduct(item.productId, data);
  if (!p) return 0;
  return deliverableFrom(p, item, Calc.cleanNumber(stockAvail(p) - stockUsedInSale(p.id, [item.lineId], sale, data)));
}

// After the quantity, the unit or the stock changed: a line the person never typed a delivery for follows the stock
// (delivers as much as is available); one they typed keeps their number, lowered if it no longer fits.
function refitDeliverNow(item) {
  const max = maxDeliverableNow(item);
  // `deliverWanted` (a saved invoice being corrected) is the figure to come back to: typing a new quantity passes through smaller
  // numbers ("2" on the way to "25"), which must not lower what was delivered.
  const wanted = item.deliverWanted != null ? item.deliverWanted : item.deliverNow;
  const typed = Calc.cleanNumber(Math.min(Math.max(0, toNumber(wanted)), item.qty, max));
  item.deliverNow = item.deliverTouched ? typed : max;
}

// A line that will leave something to collect later.
const leavesRemainder = (item) => Boolean(item.partial) && deliverNowQty(item) < item.qty - Validation.DELIVERY_EPSILON;

// Ticks or unticks "deliver only part now". Unticking a line that is more than the stock brings its quantity back to the stock.
function setSalePartial(lineId, on) {
  const item = findSaleItem(lineId);
  const product = item && findProduct(item.productId);
  if (!item || !product) return { error: t("sale.productUnavailable") };
  if (on) {
    item.partial = true;
    item.deliverTouched = false;
    refitDeliverNow(item);
    return {};
  }
  item.partial = false;
  delete item.deliverNow;
  delete item.deliverTouched;
  const others = stockUsedInSale(item.productId, [lineId]);
  const taken = Calc.stockDeduction(product, item.qty, item.sellingUnit);
  if (!taken.error && !Calc.hasEnoughStock(stockAvail(product), others + taken.value)) {
    item.qty = fitQuantity(product, item.sellingUnit, Calc.cleanNumber(stockAvail(product) - others));
    delete item.requestedArea;
    rebillLine(item, product);   // the line is billed for what it now supplies
    return { error: stockMessage(product, others), clamped: true };
  }
  return {};
}

// The quantity typed in "Deliver now". Returns { error } when it is refused, { error, clamped } when it was brought back to a valid number.
function updateSaleDeliverNow(lineId, rawQty) {
  const item = findSaleItem(lineId);
  const product = item && findProduct(item.productId);
  // While a saved invoice is corrected, "Delivered" can be typed on any of its lines (a deleted product's line included).
  const editing = Boolean(state.invoiceEdit);
  if (!item || (!product && !(editing && item.fromInvoice))) return { error: t("sale.productUnavailable") };
  if (!item.partial && !editing) return { error: t("sale.notPartial") };
  const raw = String(rawQty).trim();
  const qty = Number(raw);
  if (raw === "" || !Number.isFinite(qty) || qty < 0) return { error: t("sale.deliverInvalid") };
  if (Calc.isWholeUnit(item.sellingUnit) && !Number.isInteger(qty)) return { error: t("sale.deliverWhole") };
  if (!item.partial) Object.assign(item, { partial: true, deliverNow: item.qty });
  item.deliverTouched = true;
  if (!product) {
    item.deliverNow = item.deliverWanted = Calc.cleanNumber(Math.min(qty, item.qty));
    return qty > item.qty + Validation.DELIVERY_EPSILON ? { error: t("sale.deliverTooMany", { n: qtyText(item.qty, item.sellingUnit) }), clamped: true } : {};
  }
  if (qty > item.qty + Validation.DELIVERY_EPSILON) {
    item.deliverNow = maxDeliverableNow(item);   // the quantity sold, or less when the stock can not deliver that much
    return { error: t("sale.deliverTooMany", { n: qtyText(item.qty, item.sellingUnit) }), clamped: true };
  }
  const max = maxDeliverableNow(item);
  if (qty > max + Validation.DELIVERY_EPSILON) {
    item.deliverNow = max;
    return { error: t("sale.deliverNoStock", { available: stockText(product) }), clamped: true };
  }
  item.deliverNow = Calc.cleanNumber(qty);
  if (editing) item.deliverWanted = item.deliverNow;
  return {};
}

// Problems with the "deliver now" quantity of the partial lines of a sale.
function deliveryErrors(sale = state.sale, data = state) {
  const errors = [];
  for (const item of sale.items) {
    if (!item.partial) continue;
    const p = findProduct(item.productId, data);
    const now = Number(item.deliverNow);
    const whole = Calc.isWholeUnit(item.sellingUnit);
    if (!Number.isFinite(now) || now < 0 || now > item.qty + Validation.DELIVERY_EPSILON || (whole && !Number.isInteger(now))) {
      errors.push(t("sale.deliverLine", { name: p ? p.name : t("sell.deletedProduct") }));
    }
  }
  return errors;
}

// Stock a product's lines take, in the product's own stock unit (2 boxes = 8 pieces of a piece-counted product).
// Lines in `exceptLineIds` are left out, so one line can be checked against all the others.
function stockUsedInSale(productId, exceptLineIds = [], sale = state.sale, data = state) {
  const product = findProduct(productId, data);
  if (!product) return 0;
  let used = 0;
  for (const i of sale.items) {
    if (i.productId !== productId || exceptLineIds.includes(i.lineId)) continue;
    const d = Calc.stockDeduction(product, deliverNowQty(i), i.sellingUnit);
    if (!d.error) used += d.value;
  }
  return Calc.cleanNumber(used);
}

// Stock needed per product for these sale lines, in each product's stock unit.
// errors lists lines that can't be converted (for example a tile size removed after the line was added).
function stockNeeds(items, data = state) {
  const totals = new Map();
  const errors = [];
  for (const item of items) {
    if (isCustomItem(item)) continue;   // a custom line is not in stock: it needs none
    const p = findProduct(item.productId, data);
    if (!p) continue;
    const d = Calc.stockDeduction(p, deliverNowQty(item), item.sellingUnit);
    if (d.error) errors.push(d.error);
    else totals.set(p.id, Calc.cleanNumber((totals.get(p.id) || 0) + d.value));
  }
  return { totals, errors: [...new Set(errors)] };
}

function stockMessage(product, inSale) {
  return t("sale.stockLow", { available: stockText(stockShown(product)) }) + (inSale ? t("sale.stockInSale", { n: stockText(product, inSale) }) : "");
}

// Largest quantity of `unit` that fits in `remaining` stock (in the product's stock unit).
// Whole units round down (at least 1, so the line stays visible and checkout reports the shortage).
function fitQuantity(product, unit, remaining) {
  const whole = Calc.isWholeUnit(unit);
  const c = Calc.isUnit(product.stockUnit) ? Calc.convertQuantity(remaining, product.stockUnit, unit, product) : { value: remaining };
  if (c.error) return whole ? 1 : 0.001;
  const fit = whole ? Math.floor(c.value + 1e-9) : Math.floor(c.value * 1000 + 1e-9) / 1000;
  return Math.max(fit, whole ? 1 : 0.001);
}

// What a sale line's catalogue price came from, kept on the line so the saved invoice can show it later:
// the unit the price is per, the price, and whether it was saved for that unit ("explicit"), worked out from
// the main price ("calculated") or the price of an old product with no unit ("legacy").
const catalogOf = (priced) => ({ unit: priced.priceUnit, price: priced.basePrice, source: priced.source });

// How many of the line's price unit are in ONE unit sold, for a line loaded from a saved invoice: worked out from what that line
// was sold with (its own saved size and coverage), never from the product as it is today. null when it can't be worked out.
function lineFactor(item) {
  const unit = item.priceUnit || item.sellingUnit;
  if (unit === item.sellingUnit) return 1;
  const f = Calc.getUnitFactor(item.orig, item.sellingUnit, unit);
  return f.error ? null : f.value;
}

// More goods were added to a line: the quantity billed grows with them. `requested` = the m² typed for this addition (only when
// an area was typed). The line keeps the total area the customer asked for only while every addition was an area typed in m²;
// once boxes were added by hand there is no single request left to remember.
function addBilled(item, billed, requested) {
  item.priceQty = Calc.cleanNumber(toNumber(item.priceQty) + billed);
  if (requested != null && item.requestedArea != null) item.requestedArea = Calc.cleanNumber(item.requestedArea + requested);
  else delete item.requestedArea;
}

// The quantity sold changed: the quantity billed follows it, counted in the price unit. For a product priced per m² that
// is the area the whole boxes contain (qty x coverage per box), so the line is always billed for what is supplied.
function rebillLine(item, product) {
  if (item.fromInvoice) {
    const factor = lineFactor(item);
    if (factor !== null) {
      item.priceQty = Calc.cleanNumber(item.qty * factor);
      return;
    }
  }
  const priced = Calc.getUnitPrice(product, item.sellingUnit);
  if (priced.error) return;
  item.priceQty = Calc.cleanNumber(item.qty * priced.factor);
}

function addToSale(productId, rawQty, rawUnit) {
  const product = findProduct(productId);
  if (!product) return { error: t("product.selectFirst") };
  const typedUnit = SALE_LINE_UNITS.includes(rawUnit) ? rawUnit : "piece";
  const checked = Calc.validateQuantity(rawQty, typedUnit);
  if (checked.error) return { error: checked.error };

  // What is really supplied. A product counted in boxes is handed over in whole boxes, so an area typed in m² becomes
  // boxes here, once (10 m² -> 7 boxes with 1.44 m² per box, see Calc.roundBoxes). From this point the line is a box
  // line: its price, the stock check, the stock taken out, the invoice preview and the print all read the same boxes,
  // and nothing converts or rounds them again. Every other unit is added as typed.
  const supplied = Calc.toSuppliedQuantity(product, checked.value, typedUnit);
  if (supplied.error) return { error: supplied.error };
  const sellingUnit = supplied.unit;
  const qty = supplied.qty;

  // The price of one unit: the price saved for that unit when there is one, else worked out from the main price
  // (1,500 DA per m² -> 2,160 DA per box). Nothing is saved to the product either way.
  const priced = Calc.getUnitPrice(product, sellingUnit);
  if (priced.error) return { error: priced.error };
  // Stock is checked in the product's own stock unit, so 1 box is not the same as 1 piece.
  const taken = Calc.stockDeduction(product, qty, sellingUnit);
  if (taken.error) return { error: taken.error };

  // What the customer is billed for. The price stays the product's own (1,400 DA/m²) and is billed for the quantity in
  // that unit that is really supplied: the area the whole boxes contain (7 boxes = 10.08 m², although 10 m² were asked
  // for), or for any other line the quantity sold converted to the price unit. The stock above never reads this.
  let billed = Calc.cleanNumber(qty * priced.factor);
  const requested = supplied.converted ? supplied.requested : null;

  const item = state.sale.items.find((i) => i.productId === productId && i.sellingUnit === sellingUnit);
  // Goods added to a line loaded from a saved invoice are billed in that line's own price unit, with what it was sold with.
  if (item && item.fromInvoice) {
    const factor = lineFactor(item);
    if (factor !== null) billed = Calc.cleanNumber(qty * factor);
    if (item.priceQty == null) item.priceQty = item.qty;   // billed for what it sells until now
  }
  // A line marked "deliver only part now" may grow beyond the stock: only what is delivered now has to be in stock.
  if (item && item.partial) {
    item.qty = Calc.cleanNumber(item.qty + qty);
    addBilled(item, billed, requested);
    refitDeliverNow(item);
    return { ok: true };
  }
  const inSale = stockUsedInSale(productId);
  if (!Calc.hasEnoughStock(stockAvail(product), inSale + taken.value)) return { error: stockMessage(product, inSale), lowStock: !state.invoiceEdit };

  if (item) {
    item.qty = Calc.cleanNumber(item.qty + qty);
    addBilled(item, billed, requested);
  } else {
    state.sale.items.push({
      lineId: uid(), productId, qty, sellingUnit,
      unitPrice: priced.basePrice, listPrice: priced.basePrice, priceOverridden: false, catalog: catalogOf(priced),
      priceUnit: priced.priceUnit || sellingUnit, priceQty: billed,
      ...(requested != null ? { requestedArea: requested } : {}),
    });
  }
  // `converted` tells the caller an area was turned into boxes, so the person is told what was added to the sale.
  return supplied.converted ? { ok: true, converted: { requested: supplied.requested, exact: supplied.exact, boxes: qty, area: supplied.area } } : { ok: true };
}

// Why a line already on the sale can't be switched to this unit ("" when it can). A product supplied in boxes is never
// switched to m²: that would bring back an area that is not a whole number of boxes. The area is typed in the add form
// (unit m²), which turns it into boxes. Other problems are the ones the Sell page already reports (unitProblem).
function lineUnitProblem(product, unit) {
  if (unit === "m2" && Calc.suppliesInBoxes(product)) return t("sale.areaInBoxes", { name: product.name });
  return unitProblem(product, unit);
}

// Changing the unit keeps the quantity typed and works out the price (and stock use) for the new unit.
// Returns { merged: true } when the line joined an existing line of the same product and unit;
// { error, revert: true } when the unit can't be used (the line keeps its old unit).
function updateSaleUnit(lineId, rawUnit) {
  const line = state.invoiceEdit ? findSaleItem(lineId) : null;
  const share = line && line.partial && line.qty > 0 ? deliverNowQty(line) / line.qty : null;
  const result = changeSaleUnit(lineId, rawUnit);
  // Changing the unit of a saved line delivers nothing new: the same share stays delivered.
  if (share !== null && !result.error && !result.merged && line.partial) {
    const qty = line.qty * share;
    line.deliverNow = line.deliverWanted = Calc.isWholeUnit(line.sellingUnit) ? Math.floor(qty + 1e-9) : Calc.cleanNumber(qty);
    line.deliverTouched = true;
  }
  return result;
}

function changeSaleUnit(lineId, rawUnit) {
  const item = findSaleItem(lineId);
  if (!item) return { error: t("sale.lineGone") };
  if (!SALE_LINE_UNITS.includes(rawUnit)) return { error: t("sale.chooseUnit") };
  const product = findProduct(item.productId);
  const twin = state.sale.items.find((i) => i !== item && i.productId === item.productId && i.sellingUnit === rawUnit);
  const newQty = twin ? Calc.cleanNumber(twin.qty + item.qty) : item.qty;
  const partial = Boolean(item.partial || (twin && twin.partial));   // such a line is not limited by the stock, only what it delivers now is
  let priced = { value: item.unitPrice };
  if (product) {
    if (rawUnit === "m2" && rawUnit !== item.sellingUnit && Calc.suppliesInBoxes(product)) return { error: lineUnitProblem(product, rawUnit), revert: true };
    priced = Calc.getUnitPrice(product, rawUnit);
    if (priced.error) return { error: priced.error, revert: true };
    const checked = Calc.validateQuantity(newQty, rawUnit);
    if (checked.error) return { error: `${checked.error} (${Calc.unitLabel(rawUnit)})`, revert: true };
    const taken = Calc.stockDeduction(product, newQty, rawUnit);
    if (taken.error) return { error: taken.error, revert: true };
    const others = stockUsedInSale(item.productId, [item.lineId, twin && twin.lineId]);
    if (!partial && !Calc.hasEnoughStock(stockAvail(product), others + taken.value)) return { error: stockMessage(product, others), revert: true };
  }
  // A line loaded from a saved invoice: back in the unit it was sold in it is the saved line again (its saved price and
  // conversions, never today's price); in any other unit it is priced like a new Sell line, from the product as it is now.
  if (item.orig && !twin) {
    if (rawUnit === item.orig.sellingUnit) {
      Object.assign(item, saleLineFromItem(item.orig, item.origIndex), { lineId: item.lineId, qty: item.qty });
      rebillLine(item, product);
      return {};
    }
    item.fromInvoice = false;
  }
  item.sellingUnit = rawUnit;
  delete item.requestedArea;
  if (twin) {
    delete twin.requestedArea;
    twin.qty = newQty;
    if (product) rebillLine(twin, product);
    state.sale.items = state.sale.items.filter((i) => i !== item);
    if (partial) {
      twin.partial = true;
      twin.deliverTouched = false;
      refitDeliverNow(twin);
    }
    return { merged: true };
  }
  if (partial) {
    item.deliverTouched = false;   // the number typed was for the old unit
    refitDeliverNow(item);
  }
  // The price of the line is for the unit the product is priced in (DA/m²), not for the unit it is sold in, so changing
  // the unit sold keeps the price, a price typed by hand included, while the price unit stays the same. When the new
  // unit has a price of its own (a saved price per piece, say) the price unit changes: a price typed by hand was for the
  // old price unit, so it is replaced by the new unit's price and the caller tells the person.
  if (!product) {
    item.listPrice = item.unitPrice;
    item.priceOverridden = false;
    return {};
  }
  const priceUnit = priced.priceUnit || rawUnit;
  const keepsPrice = Boolean(item.priceOverridden) && priceUnit === item.priceUnit;
  const priceReset = Boolean(item.priceOverridden) && !keepsPrice;
  item.priceUnit = priceUnit;
  item.listPrice = priced.basePrice;
  item.catalog = catalogOf(priced);
  if (!keepsPrice) {
    item.unitPrice = priced.basePrice;
    item.priceOverridden = false;
  }
  rebillLine(item, product);
  return priceReset ? { priceReset: true } : {};
}

function removeFromSale(lineId) {
  state.sale.items = state.sale.items.filter((i) => i.lineId !== lineId);
}

// Returns { error } when the value is rejected; { error, clamped } when it was capped to stock.
function updateSaleQuantity(lineId, rawQty) {
  const item = findSaleItem(lineId);
  // A custom line has no stock to check: any quantity above 0 is fine, decimals included.
  if (item && isCustomItem(item)) {
    const typed = String(rawQty).trim();
    const n = Number(typed);
    if (typed === "" || !Number.isFinite(n) || n <= 0) return { error: t("custom.qtyPositive") };
    item.qty = Calc.cleanNumber(n);
    return {};
  }
  const product = item && findProduct(item.productId);
  if (item && !product && state.invoiceEdit && item.fromInvoice) {
    // The product was deleted since: the saved line can still be corrected (there is no stock to move).
    const checked = Calc.validateQuantity(rawQty, item.sellingUnit);
    if (checked.error) return { error: checked.error };
    item.qty = checked.value;
    if (item.partial) item.deliverNow = Math.min(toNumber(item.deliverWanted != null ? item.deliverWanted : item.deliverNow), item.qty);
    const factor = lineFactor(item);
    if (factor !== null && item.priceQty != null) item.priceQty = Calc.cleanNumber(item.qty * factor);
    return {};
  }
  if (!item || !product) return { error: t("sale.productUnavailable") };
  const checked = Calc.validateQuantity(rawQty, item.sellingUnit);
  if (checked.error) return { error: checked.error };
  const qty = checked.value;
  const taken = Calc.stockDeduction(product, qty, item.sellingUnit);
  if (taken.error) return { error: taken.error };
  const before = item.qty;
  // The quantity billed follows the quantity sold, and the area typed when the line was added no longer applies once it changes.
  const set = (n) => {
    item.qty = n;
    if (n !== before) {
      delete item.requestedArea;   // the quantity is now what was typed here, not what an area produced
      rebillLine(item, product);
    }
  };
  if (item.partial) {
    set(qty);
    refitDeliverNow(item);
    return {};
  }
  const others = stockUsedInSale(item.productId, [lineId]);
  if (!Calc.hasEnoughStock(stockAvail(product), others + taken.value)) {
    set(fitQuantity(product, item.sellingUnit, Calc.cleanNumber(stockAvail(product) - others)));
    return { error: stockMessage(product, others), clamped: true };
  }
  set(qty);
  return {};
}

function updateSalePrice(lineId, rawPrice) {
  const item = findSaleItem(lineId);
  if (!item) return { error: t("sale.lineGone") };
  const price = Number(rawPrice);
  if (rawPrice === "" || !Number.isFinite(price)) return { error: t("sale.enterPrice") };
  if (price < 0) return { error: t("sale.priceNegative") };
  // A hand-typed price belongs to this sale line only. The product's own price is never touched. It is a price per the
  // line's price unit (DA/m²), billed for the quantity in that unit. Money has 2 decimals everywhere
  // in the app, so the price is kept to 2 decimals: the line, the subtotal and the invoice then agree.
  const rounded = Calc.roundMoney(price);
  if (!Number.isFinite(Calc.calculateLineTotal(Calc.lineQuantity(item), rounded))) return { error: t("sale.enterPrice") };
  item.unitPrice = rounded;
  if (!isCustomItem(item)) item.priceOverridden = rounded !== round2(toNumber(item.listPrice));   // a custom line has no catalogue price to differ from
  return {};
}

/* ---------- Custom items on the sale ----------
   A custom line is { lineId, itemType: "custom", name, note?, qty, unit, unitPrice }: what was typed, nothing else. It has no productId, so no
   function that looks a product up, checks stock, converts a unit or takes stock out ever finds anything to act on (and each of them also
   skips it explicitly). Its total is qty x unitPrice, like every line, so the subtotal, the discount, the amount due and the balance treat
   it as any other line. */

// Adds a custom line from what the person typed. { item } or { field, error }.
function addCustomToSale(raw) {
  const read = Validation.readCustomItemInput(raw);
  if (read.error) return read;
  const { total, ...typed } = read.item;
  const line = { lineId: uid(), ...typed };
  state.sale.items.push(line);
  return { item: line };
}

// Replaces what a custom line says (the same checks as when it is added). { item } or { field, error }.
function updateCustomLine(lineId, raw) {
  const line = findSaleItem(lineId);
  if (!line || !isCustomItem(line)) return { field: "", error: t("sale.lineGone") };
  const read = Validation.readCustomItemInput(raw);
  if (read.error) return read;
  const { total, ...typed } = read.item;
  delete line.note;
  Object.assign(line, typed);
  return { item: line };
}

// The unit typed on a custom line (free text). { error } leaves the line as it was.
function updateCustomUnit(lineId, rawUnit) {
  const line = findSaleItem(lineId);
  if (!line || !isCustomItem(line)) return { error: t("sale.lineGone") };
  const unit = String(rawUnit == null ? "" : rawUnit).replace(/\s+/g, " ").trim();
  if (!unit) return { error: t("custom.unitRequired") };
  if (unit.length > Validation.CUSTOM_UNIT_MAX) return { error: t("custom.unitTooLong", { max: Validation.CUSTOM_UNIT_MAX }) };
  line.unit = unit;
  return {};
}

// What the line of a custom item keeps on an invoice: its own snapshot (name, note, quantity, unit, unit price, total) and nothing about stock.
function customInvoiceLine(item, tracked) {
  const read = Validation.readCustomItemInput({ name: item.name, note: item.note, qty: item.qty, unit: item.unit, unitPrice: item.unitPrice });
  const line = read.item || { itemType: "custom", name: item.name, qty: item.qty, unit: item.unit, unitPrice: item.unitPrice, total: Calc.calculateLineTotal(item.qty, item.unitPrice) };
  return { ...line, ...(tracked ? { lineId: item.lineId } : {}) };
}

function amountFrom(type, value, base) {
  const v = Number(value);
  if (!Number.isFinite(v) || v < 0) return 0;
  return round2(type === "percent" ? (base * Math.min(v, 100)) / 100 : v);
}

function calculateTotals(sale) {
  const subtotal = Calc.calculateSubtotal(sale.items);
  const discount = Math.min(amountFrom(sale.discountType, sale.discountValue, subtotal), subtotal);
  const total = Math.max(0, round2(subtotal - discount));
  // `tax` stays on the result (always 0) only because a saved invoice has always carried that field; nothing is taxed any more.
  return { subtotal, discount, tax: 0, total };
}

// Old debt carried onto this sale (a draft until the sale is saved) is NOT part of calculateTotals: those totals
// describe the products sold, and the discount applies to them only. What the customer owes on this invoice is
// the total of this purchase plus the carried-forward debt.
function saleCarried(sale) {
  return round2((sale.debts || []).reduce((sum, d) => sum + toNumber(d.amount), 0));
}

// Optional delivery information of a sale: { person, phone, fee } as an invoice keeps it, or null when the three boxes are empty.
// The fee is paid by the customer as part of the invoice, but it is NOT part of calculateTotals (those are the products): it is
// kept out of the sales figures and out of every refund (see Validation.refundableOf).
function saleDelivery(sale) {
  return Validation.cleanDeliveryInfo(sale.delivery);
}

function saleDeliveryFee(sale) {
  const info = saleDelivery(sale);
  return info ? info.fee : 0;
}

// What is wrong with a typed delivery fee ("" when it is fine or empty). Never silently counted as 0.
function deliveryFeeProblem(delivery) {
  const raw = String(delivery && delivery.fee != null ? delivery.fee : "").trim();
  if (raw === "") return "";
  const v = Number(raw);
  return Number.isFinite(v) && v >= 0 ? "" : t("sell.deliveryFeeInvalid");
}

// What the customer owes on this sale: the products, the delivery fee and the old debt carried onto it.
function saleDue(sale) {
  return round2(calculateTotals(sale).total + saleDeliveryFee(sale) + saleCarried(sale));
}

// The carried-forward lines a sale will print, worked out from its draft debts (the ids are replaced by real
// transfer ids when the sale is saved, see applySale).
function draftCarriedLines(sale, data = state) {
  const lines = [];
  for (const d of sale.debts || []) {
    const source = data.invoices.find((i) => i.id === d.sourceInvoiceId);
    if (!source) continue;
    lines.push({ transferId: "draft-" + source.id, sourceInvoiceId: source.id, sourceInvoiceNumber: source.invoiceNumber, sourceDate: source.date, amount: round2(toNumber(d.amount)) });
  }
  return lines.sort((a, b) => invoiceSequence(a.sourceInvoiceNumber) - invoiceSequence(b.sourceInvoiceNumber));
}

// Return credit of the customer on the sale: what they hold, what was typed to be used, and what is wrong with that.
// Only a sure customer (picked from the list, or the same name and phone) has credit; nothing is used unless typed.
function saleCredit(sale, data = state) {
  const holds = (data.returns || []).some((r) => Returns.available(r) > 0);
  const group = holds ? Returns.confirmedGroup(data, sale.customer, sale.identity) : null;
  const available = group ? group.credit : 0;
  const raw = String(sale.useCredit == null ? "" : sale.useCredit).trim();
  const typed = raw === "" ? 0 : Number(raw);
  const due = round2(calculateTotals(sale).total + saleDeliveryFee(sale) + saleCarried(sale));
  let error = "";
  if (!Number.isFinite(typed) || typed < 0) error = t("ret.err.amount");
  else if (round2(typed) > available + 0.001) error = t("ret.err.noCredit");
  else if (round2(typed) > due) error = t("ret.err.creditOverSale");
  return { group, available, use: error ? 0 : round2(typed), error };
}

// Amount received with the sale. An empty field means nothing was paid (never "paid in full").
function salePaid(sale, total) {
  if (String(sale.paidValue).trim() === "") return 0;
  const v = Number(sale.paidValue);
  return Number.isFinite(v) && v > 0 ? Math.min(round2(v), total) : 0;
}

// Total paid, remaining balance and status are always calculated from the payments list
// (the sums are in validation.js; the status is worded here in the current language).
function paymentInfo(inv) {
  const { payments, paid, refunded, credited, remaining, cls, due, transferredOut, carried, refundDue } = Validation.paymentDetail(inv, state.debtTransfers);
  const status = t({ paid: "inv.status.paid", partial: "inv.status.partial", unpaid: "inv.status.unpaid", transferred: "inv.status.transferred", cancelled: "inv.status.cancelled" }[cls]);
  return { payments, paid, refunded, credited, remaining, status, cls, due, transferredOut, carried, refundDue };
}
// "INV-000030" or "INV-000030, INV-000031": where an invoice's balance was carried forward to.
function carriedToNumbers(inv, transfers = state.debtTransfers) {
  return [...new Set(Debt.carriedTo(inv, transfers).map((x) => x.number))].join(", ");
}

// What the debt rules need to know about the sale on screen: the invoices, the ledger and the confirmed customer.
function debtContext(sale = state.sale) {
  const resolved = Debt.resolve(sale.customer, Debt.directory(state.invoices, state.debtTransfers), sale.identity);
  let group = resolved.status === "confirmed" ? resolved.group : null;
  // Only the NAME was changed after invoices were reported onto the sale: they still belong to the customer they were reported for.
  // (Completing the sale then needs the name to be written on them as well, or put back: see validateSale.)
  if (!group) {
    const kept = reportedCustomer(sale);
    if (kept) group = kept.group;
  }
  return { invoices: state.invoices, transfers: state.debtTransfers, group, money: (n) => money(n) };
}

/* ---------- Changing the client's details on invoices that carry reported invoices ----------
   A client can be written differently on the invoice being made than on the older invoices that are reported onto it ("John", 0550000000,
   Annaba on INV-000001..3; "John Mercedes", 0661234567, Alger on the new one). The ledger only lets debt move between invoices of the SAME
   client, so the new details have to be written on those invoices too, or the reported invoices can not stay on the sale. The person
   decides: "update all" or "keep the changes only on the current invoice", and sees which details change. Which invoices are meant comes
   from the real links (the carried-forward lines and the ledger: Debt.linkedInvoiceIds), never from "everything with the same name or
   phone"; only the details that really changed are written (Debt.syncedInvoices: name, phone, address; an empty box never erases what is on
   record), and the change is saved in the same transaction as the invoice (applySale / applyInvoiceEdit). */

// Remembers who the reported invoices belong to when the first one is added, and forgets it when the last one is taken off.
function rememberReportedCustomer(sale, group) {
  if (!(sale.debts || []).length) { sale.reported = null; sale.renameReported = false; sale.keepHere = false; sale.syncClear = {}; return; }
  if (sale.reported || !group) return;
  sale.reported = { key: group.keys[0], name: String(sale.customer.name || "").trim(), phone: Validation.phoneDigits(sale.customer.phone) };
}

const invoiceNumbersOf = (ids, invoices) => ids.map((id) => (invoices.find((i) => i.id === id) || {}).invoiceNumber).filter(Boolean);

// The client the invoices reported onto the sale belong to, as long as the details typed on the sale are not those of ANOTHER known
// customer (that would be another customer, not a correction of this one's details):
// { group, record: the details of the latest reported invoice, ids: the invoices linked to the reported ones through carried debt (the
// reported ones included), numbers }. null when nothing is reported or the typed details are another customer's.
function reportedCustomer(sale = state.sale, data = state) {
  const reported = sale.reported;
  if (!reported || !(sale.debts || []).length) return null;
  const directory = data === state ? debtDirectory() : Debt.directory(data.invoices, data.debtTransfers);
  const group = Validation.findGroup(directory, reported.key);
  if (!group) return null;
  const sources = sale.debts.map((d) => data.invoices.find((i) => i.id === d.sourceInvoiceId)).filter(Boolean);
  if (!sources.length) return null;
  const latest = sources.reduce((best, inv) => (Validation.invoiceSequence(inv.invoiceNumber) >= Validation.invoiceSequence(best.invoiceNumber) ? inv : best), sources[0]);
  const record = latest.customer || {};
  const typed = sale.customer || {};
  // What the sale would be recorded under: what was typed, and for an empty box the details on record.
  const identity = { name: String(typed.name || "").trim() || record.name, phone: String(typed.phone || "").trim() || record.phone };
  for (const key of Validation.customerKeys(identity)) {
    const other = Validation.findGroup(directory, key);
    if (other && other !== group && !other.keys.some((k) => group.keys.includes(k))) return null;
  }
  const ids = Debt.linkedInvoiceIds(sources.map((i) => i.id), data.invoices, data.debtTransfers);
  return { group, record, ids, numbers: invoiceNumbersOf(ids, data.invoices) };
}

// While the name box is emptied (to type another name) the reported invoices stay on the sale: it just can not be completed until a name
// is typed (or the reported invoices are removed).
function reportedNameBlank(sale = state.sale, data = state) {
  const normalized = Validation.normalizeName(String((sale.customer || {}).name || "").trim());
  if (normalized && !Validation.isWalkInName(normalized)) return false;
  return Boolean(reportedCustomer(sale, data));
}

// What is offered to the person: the details that changed ({ field, from, to }), the ones emptied ({ field, from }), the invoices that
// would get them. `from` / `to` are the name before and after (what the name-only wording shows).
function syncSummary(changes, cleared, base, typedName) {
  const name = changes.find((c) => c.field === "name");
  return {
    ...base, changes, cleared,
    nameOnly: changes.length === 1 && name && !cleared.length,
    from: name ? name.from : String((base.record || {}).name || ""), to: name ? name.to : typedName,
  };
}

// The details typed on the sale that differ from those of the reported invoices; null when nothing differs or nothing is reported.
function reportedClientChange(sale = state.sale, data = state) {
  const base = reportedCustomer(sale, data);
  if (!base) return null;
  const { changes } = Debt.clientChanges(base.record, sale.customer);
  return changes.length ? syncSummary(changes, [], base, String((sale.customer || {}).name || "").trim()) : null;
}
const reportedNameChange = reportedClientChange;   // the name was the first detail to be synchronised

// What the box under the customer fields offers right now, or null (the box is hidden):
//   - on a sale being prepared: details changed after invoices were reported onto it;
//   - on a saved invoice being edited: details changed on an invoice that is linked to others through carried debt.
function syncOption() {
  if (state.invoiceEdit) {
    const inv = state.invoices.find((i) => i.id === state.invoiceEdit.id);
    if (!inv) return null;
    const ids = Debt.linkedInvoiceIds([inv.id], state.invoices, state.debtTransfers).filter((id) => id !== inv.id);
    if (!ids.length) return null;
    const { changes, cleared } = Debt.clientChanges(inv.customer, state.sale.customer);
    if (!changes.length && !cleared.length) return null;
    return syncSummary(changes, cleared, { record: inv.customer || {}, ids, numbers: invoiceNumbersOf(ids, state.invoices), edit: true }, String(state.sale.customer.name || "").trim());
  }
  return reportedClientChange();
}
const renameOption = syncOption;

// What is written on the linked invoices: the details that changed, and the emptied ones the person asked to empty too.
function syncPatch(option, sale) {
  const patch = {};
  for (const c of option.changes) patch[c.field] = c.to;
  for (const c of option.cleared) if (sale.syncClear && sale.syncClear[c.field]) patch[c.field] = "";
  return patch;
}

const syncChangesText = (changes) => changes.map((c) => `${t("sell." + c.field)}: ${c.from || t("debt.syncEmpty")} → ${c.to}`).join("; ");

// The sale waits for a decision about the details that changed.
function syncNeededMessage(change) {
  const numbers = change.numbers.join(", ");
  return change.nameOnly
    ? t("debt.renameNeeded", { from: change.from, to: change.to, numbers })
    : t("debt.syncNeeded", { changes: syncChangesText(change.changes), numbers });
}

let renameBoxCache = "";
function renderRenameReported() {
  const box = $("renameReported");
  if (!box) return;
  const option = syncOption();
  if (!option) { box.hidden = true; if (renameBoxCache) { box.innerHTML = ""; renameBoxCache = ""; } return; }
  const sale = state.sale;
  const numbers = option.numbers.join(", ");
  const detail = (c) => `<strong>${esc(t("sell." + c.field))}:</strong> `;
  const changed = option.changes.map((c) => `<li>${detail(c)}${esc(c.from || t("debt.syncEmpty"))} → ${esc(c.to)}</li>`);
  const emptied = option.cleared.map((c) => `<li>${detail(c)}${esc(c.from)} → ${esc(t("debt.syncEmpty"))}` +
    `<label class="check sync-clear"><input type="checkbox" data-sync-clear="${c.field}"${sale.syncClear && sale.syncClear[c.field] ? " checked" : ""}> <span>${esc(t("debt.syncClearLabel", { field: t("sell." + c.field).toLowerCase() }))}</span></label></li>`);
  const html = `<p class="sync-title"><strong>${esc(t("debt.syncTitle"))}</strong> ${esc(t("debt.syncQuestion", { numbers }))}</p>` +
    `<ul class="sync-changes">${changed.concat(emptied).join("")}</ul>` +
    `<div role="radiogroup" aria-label="${esc(t("debt.renameLinkedAria"))}">` +
    `<label class="check"><input type="radio" name="syncChoice" id="renameReportedBox"${sale.renameReported ? " checked" : ""}> <span>${esc(t(option.nameOnly ? "debt.renameLabel" : "debt.syncAllLabel"))}</span></label>` +
    `<label class="check"><input type="radio" name="syncChoice" id="renameKeepBox"${sale.keepHere ? " checked" : ""}> <span>${esc(t("debt.syncKeepLabel"))}</span></label></div>` +
    `<p class="muted small">${esc(option.nameOnly ? t("debt.renameHint", { from: option.from, to: option.to, numbers }) : t("debt.syncHint", { numbers }))}</p>`;
  box.hidden = false;
  // Only touched when it changed, so the box under the person's finger is not replaced.
  if (html !== renameBoxCache) { box.innerHTML = html; renameBoxCache = html; }
}

function afterSyncChoice() {
  showError("saleError", "");
  if (state.invoiceEdit) refreshLive();
  renderRenameReported();
}
// "Update all": the changed details are written on the linked invoices too. (false puts the decision back to "not decided yet".)
function setRenameReported(on) {
  state.sale.renameReported = Boolean(on);
  if (on) state.sale.keepHere = false;
  afterSyncChoice();
}
// "Keep changes only on the current invoice": the linked invoices stay exactly as they are.
function setKeepHere(on) {
  state.sale.keepHere = Boolean(on);
  if (on) state.sale.renameReported = false;
  afterSyncChoice();
}
// An emptied detail is only emptied on the linked invoices when the person says so.
function setSyncClear(field, on) {
  state.sale.syncClear = { ...(state.sale.syncClear || {}), [field]: Boolean(on) };
  afterSyncChoice();
}

function paidError() {
  const raw = String(state.sale.paidValue).trim();
  if (raw === "") return "";
  const v = Number(raw);
  if (!Number.isFinite(v) || v < 0) return t("sale.paidNegative");
  if (round2(v) > round2(saleDue(state.sale) - saleCredit(state.sale).use)) return t("sale.paidTooMuch");
  return "";
}

function adjustmentError() {
  const s = state.sale;
  if (s.discountValue !== "") {
    const v = Number(s.discountValue);
    if (!Number.isFinite(v) || v < 0) return t("sale.discountNegative");
    if (s.discountType === "percent" && v > 100) return t("sale.discountPercent");
  }
  return deliveryFeeProblem(s.delivery);
}

function validateSale() {
  const errors = [];
  if (state.sale.items.length === 0) errors.push(t("sale.addOne"));
  for (const item of state.sale.items) {
    if (isCustomItem(item)) {
      const read = Validation.readCustomItemInput({ name: item.name, note: item.note, qty: item.qty, unit: item.unit, unitPrice: item.unitPrice });
      if (read.error) errors.push(t("edit.lineError", { name: String(item.name || "").trim() || t("sell.customBadge"), error: read.error }));
      continue;
    }
    const p = findProduct(item.productId);
    if (!p) { errors.push(t("sale.productMissing")); continue; }
    if (Calc.validateQuantity(item.qty, item.sellingUnit).error) {
      errors.push(t(Calc.isWholeUnit(item.sellingUnit) ? "sale.lineQty" : "sale.lineQtyPositive", { name: p.name }));
    }
    if (!Number.isFinite(item.unitPrice) || item.unitPrice < 0) errors.push(t("sale.linePrice", { name: p.name }));
  }
  errors.push(...deliveryErrors());
  const needs = stockNeeds(state.sale.items);
  errors.push(...needs.errors);
  for (const [productId, total] of needs.totals) {
    const p = findProduct(productId);
    if (p && !Calc.hasEnoughStock(stockAvail(p), total)) errors.push(t("sale.nameMessage", { name: p.name, message: stockMessage(p) }));
  }
  const adj = adjustmentError() || saleCredit(state.sale).error || paidError();
  if (adj) errors.push(adj);
  if (!Number.isFinite(calculateTotals(state.sale).total)) errors.push(t("sale.totalInvalid"));
  errors.push(...Debt.draftProblems(state.sale.debts, debtContext()));
  // The name was changed after invoices were reported onto the sale: they can only stay on it when their name is changed too
  // (or the name is put back). Nothing is dropped behind the person's back: the sale just waits for the decision.
  const changed = reportedClientChange();
  if (changed && !state.sale.renameReported && !state.sale.keepHere && !confirmedGroupOf(state.sale)) errors.push(syncNeededMessage(changed));
  if (reportedNameBlank()) errors.push(t("debt.renameNoName", { from: state.sale.reported.name }));
  return errors;
}

// The customer group the typed name and phone identify on their own (a returning customer), or null.
function confirmedGroupOf(sale, data = state) {
  const resolved = Debt.resolve(sale.customer, Debt.directory(data.invoices, data.debtTransfers), sale.identity);
  return resolved.status === "confirmed" ? resolved.group : null;
}

// A product's price can change in Stock while it sits in the sale. A line at the normal price follows the
// new saved price; a line with a hand-typed price keeps exactly what was typed (only its reference changes).
function repriceLine(item, product) {
  if (item.fromInvoice) return;   // a line of a saved invoice keeps the price it was sold at, whatever the product costs now
  const priced = Calc.getUnitPrice(product, item.sellingUnit);
  if (priced.error) return;
  const priceUnit = priced.priceUnit || item.sellingUnit;
  const unitChanged = priceUnit !== item.priceUnit;   // the price is now set in another unit: a price typed for the old one no longer applies
  item.listPrice = priced.basePrice;
  item.catalog = catalogOf(priced);   // what the line's catalogue price now is (it may be a newly saved price for this unit)
  item.priceUnit = priceUnit;
  rebillLine(item, product);   // the area the boxes contain follows the product's current coverage
  if (!unitChanged && item.priceOverridden && round2(item.unitPrice) !== round2(priced.basePrice)) return;
  item.unitPrice = priced.basePrice;
  item.priceOverridden = false;
}

// Keeps the sale in line with the inventory (deleted products, stock lowered elsewhere).
function syncSaleWithProducts() {
  const notes = [];
  const used = new Map();   // stock (in the product's stock unit) already given to earlier lines of the same product
  state.sale.items = state.sale.items.filter((item) => {
    if (isCustomItem(item)) return true;   // not a product: nothing in the inventory can change or remove it
    const p = findProduct(item.productId);
    // A line of the invoice being edited is never dropped, repriced or shortened behind the person's back: its price and
    // quantity are the saved ones. A problem with it (stock, a deleted product) is reported when the changes are saved.
    if (item.fromInvoice) {
      const kept = p ? Calc.stockDeduction(p, deliverNowQty(item), item.sellingUnit) : null;
      if (p && kept && !kept.error) used.set(p.id, Calc.cleanNumber((used.get(p.id) || 0) + kept.value));
      return true;
    }
    if (!p) { notes.push(t("sale.removedGone")); return false; }
    repriceLine(item, p);
    const left = Calc.cleanNumber(stockAvail(p) - (used.get(p.id) || 0));
    let need = Calc.stockDeduction(p, item.qty, item.sellingUnit);
    if (need.error) { notes.push(t("sale.removedError", { error: need.error })); return false; }
    if (item.partial) {
      // Only what is delivered now has to be in stock: it follows the stock, the quantity sold stays as it is.
      const cap = deliverableFrom(p, item, left);
      const wanted = Calc.cleanNumber(Math.max(0, toNumber(item.deliverNow)));
      const next = item.deliverTouched ? Math.min(wanted, item.qty, cap) : cap;
      if (next < wanted - Validation.DELIVERY_EPSILON) notes.push(t("sale.deliverReduced", { name: p.name, stock: stockText(p) }));
      item.deliverNow = Calc.cleanNumber(next);
      const now = Calc.stockDeduction(p, item.deliverNow, item.sellingUnit);
      if (now.error) { notes.push(t("sale.removedError", { error: now.error })); return false; }
      used.set(p.id, Calc.cleanNumber((used.get(p.id) || 0) + now.value));
      return true;
    }
    if (!Calc.hasEnoughStock(left, need.value)) {
      const fit = fitQuantity(p, item.sellingUnit, left);
      const fitNeed = Calc.stockDeduction(p, fit, item.sellingUnit);
      if (fitNeed.error || !Calc.hasEnoughStock(left, fitNeed.value)) { notes.push(t("sale.removedOut", { name: p.name })); return false; }
      item.qty = fit;
      delete item.requestedArea;
      rebillLine(item, p);
      need = fitNeed;
      notes.push(t("sale.reduced", { name: p.name, stock: stockText(p) }));
    }
    used.set(p.id, Calc.cleanNumber((used.get(p.id) || 0) + need.value));
    return true;
  });
  return notes;
}

function clearSale() {
  if (state.invoiceEdit) return;
  const seller = state.sale.sellerName;   // the seller is a setting, not part of what is cleared: the next sale starts with the same name
  state.sale = newSale();
  state.sale.sellerName = seller || "";
  $("custName").value = "";
  $("custPhone").value = "";
  $("custAddress").value = "";
  $("custName2").value = "";
  $("discountValue").value = "";
  $("deliveryPerson").value = "";
  $("deliveryPhone").value = "";
  $("deliveryFee").value = "";
  $("amountPaid").value = "";
  $("saleReceiver").value = "";
  $("useCredit").value = "";
  $("discountType").value = "amount";
  showError("saleError", "");
  showError("addError", "");
  state.previewInvoice = state.previewReturn = null;
  state.debtUi = { armed: false, dismissedKey: null, suggestions: [], suggestIndex: -1 };   // the next sale starts with a clean slate: the warning shows again
  renderSale();
  renderInvoice();
  renderDebtUi();
  resumeBackup();   // the sale on screen is empty again
}

/* ==========================================================================
   INVOICES
   ========================================================================== */

// One line of a saved invoice, from a sale line (productId, qty, sellingUnit, unitPrice, listPrice, priceOverridden, catalog) and its
// product. Everything the line needs later is saved in it, so a saved invoice never depends on the product's current data.
// `stockDeducted` is what the sale took out of stock for this line (null when it could not be worked out).
// Used when a sale is saved and when a line is added while editing a saved invoice.
function invoiceLineData(item, p, stockDeducted) {
  const sellingUnit = SELLING_UNITS.includes(item.sellingUnit) ? item.sellingUnit : "piece";
  const priceUnit = item.catalog ? item.catalog.unit : p ? p.priceUnit : null;
  // A line priced in another unit than it is sold in (1,400 DA/m² on boxes) keeps the price that was charged per price unit and,
  // for an area, the m² the goods contain, so the printed invoice can show "7 Boxes, 10.08 m², 1,400 DA/m²" from the line alone.
  const inPriceUnit = Number.isFinite(Number(item.chargedPrice)) && Calc.isUnit(priceUnit) && priceUnit !== sellingUnit;
  return {
    itemType: "inventory",
    productId: item.productId,
    name: p ? p.name : DELETED_PRODUCT,
    productType: p ? Validation.normalizeProductType(p.productType) : "",   // a snapshot, like the name: editing the product later never changes a saved invoice
    manufacturer: p ? p.manufacturer : "",
    tileSize: p ? p.tileSize : "",
    coveragePerBox: p ? p.coveragePerBox : null,
    sellingUnit: SELLING_UNITS.includes(item.sellingUnit) ? item.sellingUnit : "piece",
    sku: p ? p.sku : "",
    qty: item.qty,
    unitPrice: item.unitPrice,
    // The unit the charged unitPrice is for (always the unit sold), kept next to the price so the
    // line never depends on the product's current data to say what the price is per.
    unitPriceUnit: SELLING_UNITS.includes(item.sellingUnit) ? item.sellingUnit : "piece",
    total: item.lineTotal != null ? item.lineTotal : Calc.calculateLineTotal(item.qty, item.unitPrice),
    // What the price was worked out from, kept so the line can be audited later. A saved invoice
    // is never recalculated from the product's current price, size or coverage.
    // `priceUnit` / `productPrice` are the catalogue price the line used (the price saved for the unit sold, or the
    // main price it was converted from). `priceSource` says which: explicit, calculated, legacy, or custom (typed here).
    priceUnit: item.catalog ? item.catalog.unit : p ? p.priceUnit : null,
    productPrice: item.catalog ? item.catalog.price : p ? p.sellingPrice : item.unitPrice,
    ...(item.priceOverridden || item.catalog ? { priceSource: item.priceOverridden ? "custom" : item.catalog.source } : {}),
    calculatedUnitPrice: item.listPrice != null ? item.listPrice : item.unitPrice,
    priceOverridden: Boolean(item.priceOverridden),
    stockUnit: p ? p.stockUnit : null,
    // What this line took out of stock with the sale (for a partial line: only what was delivered now).
    stockDeducted,
    ...(inPriceUnit ? { chargedPrice: Number(item.chargedPrice) } : {}),
    ...(inPriceUnit && priceUnit === "m2" && item.priceQty != null ? { suppliedArea: Number(item.priceQty) } : {}),
    // What the customer asked for, when it was an area typed in m²: the boxes and suppliedArea are what was really sold.
    ...(item.requestedArea != null ? { requestedArea: Number(item.requestedArea) } : {}),
  };
}

// A sale line prices its billed quantity in the product's price unit (9 m² x 1,150 DA/m²); a saved invoice line keeps
// the price per unit sold, as invoice lines always have (see invoiceLineData). Printing, returns and backups therefore
// read exactly what they always read, and the line total saved is the one the sale showed.
//   billed for the quantity sold: the price of ONE unit sold, worked out from the price unit (1,150 DA/m² -> 1,403 DA/box)
//   billed for another quantity (the m² the boxes contain): the price really charged per unit sold (14,112 DA / 7 boxes = 2,016)
function soldLine(item, product) {
  if (item.priceQty === undefined || item.priceQty === null) return item;   // already per unit sold
  const priced = product ? Calc.getUnitPrice(product, item.sellingUnit) : null;
  // A line of a saved invoice converts with what it was sold with (lineFactor), not with today's product.
  const saved = item.fromInvoice ? lineFactor(item) : null;
  const known = saved !== null ? true : Boolean(priced) && !priced.error;
  const factor = saved !== null ? saved : known ? priced.factor : 1;
  const total = Calc.calculateLineAmount(item);
  const atFactor = Math.abs(Calc.cleanNumber(item.qty * factor) - item.priceQty) < 1e-9;
  // The saved quantity x price must give the saved line total (the invoice's subtotal, the returns and the backup check all
  // read it that way), so a price that does not (cents lost to rounding) is kept exact instead of rounded.
  const exact = Calc.cleanNumber(total / item.qty);
  let perUnit = atFactor ? Calc.roundMoney(item.unitPrice * factor) : exact;
  if (Calc.calculateLineTotal(item.qty, perUnit) !== total) perUnit = exact;
  // `chargedPrice` keeps the price per price unit that was charged (1,400 DA/m², a price typed for this sale included): the saved
  // line is read per unit sold (above), and the printed invoice shows this price instead of a price per box.
  return { ...item, chargedPrice: item.unitPrice, unitPrice: perUnit, listPrice: saved !== null ? perUnit : known ? priced.value : perUnit, lineTotal: total };
}

function buildInvoiceData(sale, invoiceNumber, dateIso, data = state) {
  const totals = calculateTotals(sale);
  const carried = draftCarriedLines(sale, data);
  const deliveryInfo = saleDelivery(sale);
  const credit = saleCredit(sale, data).use;
  const paid = salePaid(sale, round2(totals.total + (deliveryInfo ? deliveryInfo.fee : 0) + round2(carried.reduce((sum, l) => sum + l.amount, 0)) - credit));
  // When some line leaves something to collect later, the invoice keeps a delivery log (see Validation.deliveryDetail).
  const tracked = sale.items.some(leavesRemainder);
  const handedOver = [];
  const items = sale.items.map((item) => {
    // A custom line is copied as typed: no product is looked up, no stock is worked out, nothing is handed over later.
    if (isCustomItem(item)) return customInvoiceLine(item, tracked);
    const p = findProduct(item.productId, data);
    const handed = deliverNowQty(item);
    const taken = p ? Calc.stockDeduction(p, handed, item.sellingUnit) : { error: true };
    if (tracked && handed > 0) handedOver.push({ lineId: item.lineId, qty: handed, stockDeducted: taken.error ? 0 : taken.value });
    return { ...invoiceLineData(soldLine(item, p), p, taken.error ? null : taken.value), ...(tracked ? { lineId: item.lineId } : {}) };
  });
  const s = data.settings;
  return {
    invoiceNumber,
    date: dateIso,
    customer: {
      name: sale.customer.name.trim() || WALK_IN,
      phone: sale.customer.phone.trim(),
      address: sale.customer.address.trim(),
    },
    // Second customer: its own field, only present when filled in, so older invoices and one-customer invoices keep their shape.
    ...(secondCustomerName(sale) ? { secondCustomer: { name: secondCustomerName(sale) } } : {}),
    // The seller, as it was when the invoice was made: only present when a name was typed, so older invoices keep their shape and
    // changing the name later never rewrites an invoice that is already saved.
    ...(sellerNameOf(sale) ? { sellerName: sellerNameOf(sale) } : {}),
    items,
    // Debt carried forward from older invoices: its own lines, never products. subtotal, discount and total
    // above stay the figures of this purchase; what the customer owes is total + the carried lines.
    ...(carried.length ? { carriedForward: carried } : {}),
    // Delivery information: only present when something was filled in, so invoices without a delivery keep their shape. The fee is not in
    // subtotal / total (the products); the invoice asks the customer for total + fee (see Validation.amountDue).
    ...(deliveryInfo ? { deliveryInfo } : {}),
    ...(tracked ? { deliveries: handedOver.length ? [{ id: uid(), type: "sale", date: dateIso, lines: handedOver }] : [] } : {}),
    subtotal: totals.subtotal,
    discount: totals.discount,
    tax: totals.tax,
    total: totals.total,
    payments: paid > 0 ? [{ amount: paid, timestamp: dateIso, ...(String(sale.receivedBy || "").trim() ? { receivedBy: String(sale.receivedBy).trim() } : {}) }] : [],
    discountPercent: sale.discountType === "percent" ? toNumber(sale.discountValue) : null,
    // For the preview of a sale using return credit; applySale replaces it with the real entries (one per return used).
    ...(credit > 0 ? { credits: [{ id: "draft", returnId: "draft", returnNumber: "", amount: credit, timestamp: dateIso }] } : {}),
    currency: s.currency,
    business: Validation.businessSnapshot(s),
  };
}

function draftInvoice() {
  return buildInvoiceData(state.sale, formatInvoiceNumber(state.counter + 1), new Date().toISOString());
}

// Turns a sale into a saved invoice on the data draft `d`: checks the stock again, takes the stock out
// (converted to each product's stock unit) and moves the invoice counter on. { invoice } or { error }.
//
// A sale that carries old debt forward also adds its ledger records to the same draft, so the invoice, the stock,
// the counter and the debt transfers are saved in ONE transaction (see persistData / database.js): all or nothing.
// The debt is checked again here against the latest data, and once more inside the database transaction.
function applySale(d, sale) {
  d.debtTransfers = d.debtTransfers || [];
  if (sale.items.some((i) => !isCustomItem(i) && !findProduct(i.productId, d))) return { error: t("sale.productMissing") };
  // A custom line is checked again here as typed; it takes nothing from the stock below (stockNeeds leaves it out).
  for (const i of sale.items) {
    if (!isCustomItem(i)) continue;
    const read = Validation.readCustomItemInput({ name: i.name, note: i.note, qty: i.qty, unit: i.unit, unitPrice: i.unitPrice });
    if (read.error) return { error: read.error };
  }
  const badDelivery = deliveryErrors(sale, d);
  if (badDelivery.length) return { error: badDelivery[0] };
  const needs = stockNeeds(sale.items, d);
  if (needs.errors.length) return { error: needs.errors[0] };
  for (const [productId, total] of needs.totals) {
    const p = findProduct(productId, d);
    if (!Calc.hasEnoughStock(p.stock, total)) return { error: t("sale.nameMessage", { name: p.name, message: stockMessage(p) }) };
  }
  const createdAt = new Date().toISOString();
  const credit = saleCredit(sale, d);
  if (credit.error) return { error: credit.error };
  const invoice = { id: uid(), ...buildInvoiceData(sale, formatInvoiceNumber(d.counter + 1), createdAt, d) };
  delete invoice.credits;
  // The seller of this sale is also the seller of the next one until it is changed: it is saved with the invoice, in the same
  // transaction, so the name on the page and the name that is kept can never differ after a sale.
  if (typeof sale.sellerName === "string" && sellerNameOf(sale) !== sellerNameOf(d.settings)) d.settings.sellerName = sellerNameOf(sale);
  // A returning customer (confirmed from the list, or the exact same name and phone) keeps one id from now on.
  const resolved = Debt.resolve(sale.customer, Debt.directory(d.invoices, d.debtTransfers), sale.identity);
  let group = resolved.status === "confirmed" ? resolved.group : null;
  let customerId = Debt.customerIdFor(resolved);
  // The details typed on the sale are not those the reported invoices were reported for (another name, phone or address of the same
  // client): with "update all" they are written on the invoices linked to the reported ones as well (below, in this same transaction);
  // with "keep only here" the linked invoices stay as they are; with no decision the sale is refused: nothing is saved or changed.
  const kept = (sale.debts || []).length ? reportedCustomer(sale, d) : null;
  const change = kept ? reportedClientChange(sale, d) : null;
  if (kept && !group) {
    if (reportedNameBlank(sale, d)) return { error: t("debt.renameNoName", { from: sale.reported.name }) };
    if (change && !sale.renameReported && !sale.keepHere) return { error: syncNeededMessage(change) };
    group = kept.group;
    customerId = group.ids[0] || (change && sale.renameReported ? "cust-" + uid() : "");
  }
  if (customerId) invoice.customer.id = customerId;
  if ((sale.debts || []).length) {
    const ctx = { invoices: d.invoices, transfers: d.debtTransfers, group, money: (n) => money(n) };
    const carried = Debt.buildTransfers(sale.debts, invoice, ctx, createdAt);
    if (carried.error) return { error: carried.error };
    invoice.carriedForward = carried.lines;
    d.debtTransfers.push(...carried.transfers);
  }
  if (change && sale.renameReported) {
    for (const copy of Debt.syncedInvoices(change.ids, d.invoices, syncPatch(change, sale))) d.invoices[d.invoices.findIndex((i) => i.id === copy.id)] = copy;
  }
  // The reported invoices and this one must still be one client (the ledger only moves debt inside a client): say so plainly instead of
  // leaving it to the database to refuse.
  if (kept && Validation.ledgerProblems(d.invoices.concat(invoice), d.debtTransfers).length) return { error: t("debt.syncBlocked", { numbers: kept.numbers.join(", ") }) };
  // Stock goes down by what was sold converted to each product's stock unit (never by the typed quantity).
  for (const [productId, total] of needs.totals) {
    const p = findProduct(productId, d);
    p.stock = Math.max(0, Calc.cleanNumber(p.stock - total));
  }
  d.invoices.push(invoice);
  d.counter = Math.max(d.counter, invoiceSequence(invoice.invoiceNumber));
  if (credit.use > 0) {
    const used = Returns.applyCredit(d, invoice.id, credit.use, credit.group.returns.map((r) => r.id), createdAt);
    if (used.error) return { error: used.error };
  }
  return { invoice };
}

function completeSale() {
  return guard(async () => {
    if (state.invoiceEdit) return;   // an invoice is being edited: it is saved with Save changes, never as a new sale
    // A dialog about the previous sale that is still open is treated as "Later" (the invoice stays saved).
    if (state.saleDone) { state.saleDone = null; rememberSaleDone(null); closeSaleDoneDialog(); }
    // Validate the sale and check the stock one final time.
    const errors = validateSale();
    if (errors.length) {
      showError("saleError", errors.join("\n"));
      return;
    }
    showError("saleError", "");

    // One transaction: invoice added + stock decreased + counter increased, saved together or not at all.
    const sale = state.sale;
    const r = await commit((d) => applySale(d, sale));

    if (r.error) {
      showError("saleError", r.error);
      notify(r.error, "error");
      return;
    }

    clearSale();
    state.previewInvoice = r.invoice;
    state.selectedId = null;
    $("search").value = "";
    renderAll();
    // Only now, with the invoice and its stock committed, is the person asked what to do next.
    openSaleDoneDialog(r.invoice);
  });
}

/* ---------- After a sale: Print Invoice / New Sale / Later ----------
   The dialog opens only after the transaction has committed, so printing always starts from a saved invoice. It remembers
   the id of THAT invoice. Whatever is pressed, the pending record is cleared first, so a second Enter or a rapid second
   click finds nothing to do: no second print, and the sale was already saved once, so no second invoice. */

function openSaleDoneDialog(invoice) {
  state.saleDone = { id: invoice.id, number: invoice.invoiceNumber };
  rememberSaleDone(state.saleDone);
  $("saleDoneNumber").textContent = t("saleDone.number", { number: invoice.invoiceNumber });
  const dialog = $("saleDoneDialog");
  if (typeof dialog.showModal === "function") dialog.showModal(); else dialog.setAttribute("open", "");
  $("saleDonePrint").focus();   // Print Invoice is the default action: Enter prints the invoice that was just saved
}

function closeSaleDoneDialog() {
  const dialog = $("saleDoneDialog");
  if (typeof dialog.close === "function") dialog.close(); else dialog.removeAttribute("open");
}

// action: "print" | "new" | "later". { ignored: true } when nothing is pending (a repeated press).
function saleDoneAction(action) {
  const done = state.saleDone;
  if (!done) return { ignored: true };
  state.saleDone = null;
  rememberSaleDone(null);
  closeSaleDoneDialog();
  try {
    return answerSaleDone(done, action);
  } finally {
    // The choice is made and printing, if asked for, is over: a backup file that waited can be written now.
    resumeBackup();
  }
}

function answerSaleDone(done, action) {
  if (action === "new") {
    state.previewInvoice = state.previewReturn = null;
    renderInvoice();
    const search = $("search");
    if (search && search.focus) search.focus();
    return { action: "new" };
  }
  if (action === "print") {
    const invoice = state.invoices.find((i) => i.id === done.id);
    if (!invoice) {
      notify(t("saleDone.gone", { number: done.number }), "error");
      return { action: "print", error: true };
    }
    let failed = false;
    choosePrintDocument((docs) => {
      try {
        printDocuments(invoice, docs);
      } catch (e) {
        // The browser refused to print. The invoice is saved and shown in the preview: Print / PDF there tries again.
        failed = true;
        notify(t("saleDone.printFailed", { number: done.number }), "error");
      }
    }, { invoice });
    return failed ? { action: "print", error: true } : { action: "print", invoice };
  }
  return { action: "later" };
}

// The question before an invoice is deleted (and the explanation when it can not be). It is the page's own dialog (#invoiceDeleteDialog),
// not the browser's box. A browser without <dialog> falls back to confirm() / a message. Resolves true only when Delete was pressed.
let invoiceDeleteAsk = null;   // set while the dialog is open: a second request, click or key press is ignored

function askAboutInvoice(inv, { blocked = false, body, question }) {
  return askBeforeDelete({
    title: t(blocked ? "invoice.deleteBlockedTitle" : "invoice.deleteTitle"),
    // The invoice number comes first, with the customer, the date and the total, so the right invoice can be checked.
    subject: inv.invoiceNumber,
    detail: [customerLabel(inv.customer && inv.customer.name), formatDate(inv.date), money(paymentInfo(inv).due, inv.currency)].join(" · "),
    blocked, body, question,
  });
}

// The same dialog for every document of the Invoices page.
function askBeforeDelete({ title, subject, detail, blocked = false, body, question }) {
  const dialog = $("invoiceDeleteDialog");
  if (typeof dialog.showModal !== "function") {
    if (blocked) { notify(body, "error"); return Promise.resolve(false); }
    return Promise.resolve(confirm(question));
  }
  if (invoiceDeleteAsk) return Promise.resolve(false);
  $("invoiceDeleteTitle").textContent = title;
  $("invoiceDeleteSubject").textContent = subject;
  $("invoiceDeleteDetail").textContent = detail;
  $("invoiceDeleteBody").textContent = body;
  $("invoiceDeleteCancel").textContent = t(blocked ? "common.close" : "common.cancel");
  $("invoiceDeleteConfirm").hidden = blocked;
  return new Promise((resolve) => {
    invoiceDeleteAsk = { resolve };
    dialog.showModal();
    $("invoiceDeleteCancel").focus();   // Enter must not delete by accident: Cancel has the focus
  });
}

function answerInvoiceDelete(yes) {
  const ask = invoiceDeleteAsk;
  if (!ask) return;   // already answered
  invoiceDeleteAsk = null;
  const dialog = $("invoiceDeleteDialog");
  if (typeof dialog.close === "function") dialog.close(); else dialog.removeAttribute("open");
  ask.resolve(yes);
}

// The stock a rollback gives back, as text: "Tile 60x60 20 Boxes, Screed 100 m²".
function rollbackStockList(plan) {
  return plan.stock.map((s) => `${s.name} ${stockText({ stockUnit: s.unit }, s.qty)}`).join(", ");
}

// What a rollback does, in plain sentences with the real figures: shown in the question before it and in the order of the books.
function rollbackSentences(plan, currency) {
  return [
    plan.stock.length ? t("rollback.stockBack", { list: rollbackStockList(plan) }) : t("rollback.noStock"),
    plan.notRestored.length ? t("rollback.notRestored", { names: plan.notRestored.join(", ") }) : "",
    plan.refund > 0 ? t("rollback.refund", { amount: money(plan.refund, currency) }) : t("rollback.noRefund"),
    plan.creditBack > 0 ? t("ret.creditRestored", { amount: money(plan.creditBack, currency) }) : "",
    plan.deliveryFee > 0 ? t("rollback.feeNote", { fee: money(plan.deliveryFee, currency) }) : "",
  ].filter(Boolean);
}

// The short message after a rollback: the invoice is gone and, when money was collected, how much is to be handed back.
function rollbackMessage(r) {
  const entry = r.entry;
  return [
    t("invoice.deleted", { number: entry.invoiceNumber }),
    r.refund > 0 ? t("rollback.toastRefund", { amount: money(r.refund, entry.currency) }) : "",
    r.notRestored && r.notRestored.length ? t("rollback.notRestored", { names: r.notRestored.join(", ") }) : "",
  ].filter(Boolean).join(" ");
}

// Delete = roll the invoice back (see "Rolling an invoice back"): the invoice is removed, its stock returns, the money collected is
// recorded as refunded. It works for every invoice, whatever its status. The question says what will happen with the real figures;
// Cancel / Esc touches nothing. The only invoice that is refused is one whose unpaid balance was carried to a newer invoice: the person
// is told why. The invoice counter is not touched, so the number of a deleted invoice is never given out again.
async function deleteInvoice(id) {
  const inv = state.invoices.find((i) => i.id === id);
  if (!inv) return;
  const plan = planInvoiceRollback(state, id, { reason: "delete" });
  if (plan.gone) return;
  if (plan.error) {
    await askAboutInvoice(inv, { blocked: true, body: plan.error });
    return;
  }
  const carriedFrom = Validation.carriedLines(inv).map((l) => l.sourceInvoiceNumber).join(", ");
  const restores = carriedFrom ? t("invoice.confirmDeleteRestores", { number: inv.invoiceNumber, from: carriedFrom }) : "";
  const sentences = [...rollbackSentences(plan, inv.currency), restores].filter(Boolean);
  const body = [t("invoice.deleteBody"), ...sentences].join(" ");
  const question = t("invoice.confirmDelete", { number: inv.invoiceNumber }) + "\n\n" + sentences.join("\n");
  if (!(await askAboutInvoice(inv, { body, question }))) return;   // Cancel / Esc: nothing was touched
  // ONE transaction: the invoice, the ledger records that carried debt into it, the stock and the refund record. The plan is made again
  // from the latest data inside it, so a second delete (a double click, another window) finds nothing and changes nothing.
  const r = await commit((d) => applyInvoiceRollback(d, id, { reason: "delete", confirmedRefund: plan.refund }));
  if (r.error) { notify(r.error, "error"); return; }   // not saved: the invoice stays in the list, stock and payments as they were
  renderAll();
  onDebtDataChanged();
  if (r.gone) { notify(t("invoice.alreadyDeleted", { number: inv.invoiceNumber })); return; }
  notify(rollbackMessage(r));
}

// Deletes a Bon de retour, as deleteInvoice does an invoice: the same question, one transaction, and a record in the
// rollback log. What it gave back (stock, credit, cash) is undone; the invoice it came from stays. See Returns.planDelete.
async function deleteReturn(id) {
  const plan = Returns.planDelete(state, id);
  if (plan.gone) return;
  const ret = plan.ret || state.returns.find((r) => r.id === id);
  const number = ret.returnNumber;
  const about = {
    title: t("ret.delete.title"), subject: number,
    detail: [customerLabel(ret.customer.name), formatDate(ret.date), money(ret.total, ret.currency)].join(" · "),
  };
  if (plan.error) {
    await askBeforeDelete({ ...about, title: t("ret.delete.blockedTitle"), blocked: true, body: plan.error });
    return;
  }
  const sentences = [
    plan.stock.length ? t("ret.cancelStock", { list: rollbackStockList(plan) }) : "",
    plan.notRestored.length ? t("ret.delete.productGone", { names: plan.notRestored.join(", ") }) : "",
    plan.credits.length ? t("ret.cancelCredit", { list: plan.credits.map((c) => `${c.invoiceNumber} (${money(c.amount, ret.currency)})`).join(", ") }) : "",
    plan.cash > 0 ? t("ret.delete.cash", { amount: money(plan.cash, ret.currency) }) : "",
    plan.unused > 0 ? t("ret.delete.credit", { amount: money(plan.unused, ret.currency) }) : "",
    plan.originals.length ? t("ret.delete.original", { numbers: plan.originals.join(", ") }) : "",
  ].filter(Boolean);
  const body = [t("invoice.deleteBody"), ...sentences].join(" ");
  const question = t("invoice.confirmDelete", { number }) + "\n\n" + sentences.join("\n");
  if (!(await askBeforeDelete({ ...about, body, question }))) return;   // Cancel / Esc: nothing was touched
  const r = await commit((d) => Returns.remove(d, id, { confirmed: Returns.deleteSignature(plan) }));
  if (r.error) { notify(r.error, "error"); return; }
  if (state.previewReturn === id) state.previewReturn = null;
  renderAll();
  onDebtDataChanged();
  notify(t(r.gone ? "invoice.alreadyDeleted" : "ret.delete.done", { number }));
}

// Adds a cash payment (current date/time) to a saved invoice. Items and stock are never touched.
async function addPayment(id, rawAmount, rawReceiver) {
  const receivedBy = String(rawReceiver || "").trim();
  const inv = state.invoices.find((i) => i.id === id);
  if (!inv) return { error: t("pay.notFound") };
  const { remaining, transferredOut } = paymentInfo(inv);
  // Money owed on a balance that was carried forward is collected on the NEW invoice, never on both.
  if (remaining <= 0 && Validation.isCancelled(inv)) return { error: t("pay.cancelledMsg") };
  if (remaining <= 0) return { error: transferredOut > 0 ? t("pay.transferredMsg", { numbers: carriedToNumbers(inv) }) : t("pay.alreadyPaid") };
  const amount = Number(rawAmount);
  if (rawAmount === "" || !Number.isFinite(amount) || amount <= 0) return { error: t("pay.enterAmount") };
  if (round2(amount) > remaining) return { error: t("pay.tooMuch") };

  const saved = await commit((d) => {
    const target = d.invoices.find((i) => i.id === id);
    if (!target) return { error: t("pay.notFound") };
    if (round2(amount) > Validation.paymentSummary(target, d.debtTransfers).remaining) return { error: t("pay.tooMuch") };
    target.payments.push({ amount: round2(amount), timestamp: new Date().toISOString(), ...(receivedBy ? { receivedBy } : {}) });
  });
  // A payment may lower what can still be carried onto the sale on screen.
  if (!saved.error) onDebtDataChanged();
  return saved;
}

// Settles a saved invoice with the customer's return credit (as much as fits), oldest return first. No cash is recorded.
async function payWithCredit(id) {
  const saved = await commit((d) => {
    const group = Returns.directory(d.invoices, d.returns, d.debtTransfers).find((g) => g.invoices.some((i) => i.id === id));
    if (!group) return { error: t("ret.err.noCredit") };
    const inv = d.invoices.find((i) => i.id === id);
    const amount = Math.min(group.credit, Validation.paymentDetail(inv, d.debtTransfers).remaining);
    return Returns.applyCredit(d, id, amount, group.returns.map((r) => r.id));
  });
  if (!saved.error) onDebtDataChanged();
  return saved;
}

/* ---------- Goods collected later (partial delivery) ----------
   Payment and delivery are separate. Recording a collection never touches the invoice's items, prices, total or
   payments: it only appends one entry to the delivery log and takes the delivered goods out of stock, in one transaction. */

// Records one pick-up on the data draft `d` (entries: [{ lineId, qty }], qty as typed; blank = nothing for that line).
// Everything is checked again against the latest data: nothing is delivered beyond what is left to collect, and stock
// can never go below zero. All or nothing: { delivery, invoice } or { error }.
function applyCollection(d, invoiceId, entries, note) {
  const inv = d.invoices.find((i) => i.id === invoiceId);
  if (!inv) return { error: t("collect.notFound") };
  const detail = Validation.deliveryDetail(inv);
  if (!detail.tracked || !detail.toCollect.length) return { error: t("collect.nothingLeft") };
  const lines = [];
  const needs = new Map();
  const seen = new Set();
  for (const entry of entries || []) {
    const raw = String(entry && entry.qty != null ? entry.qty : "").trim();
    if (raw === "") continue;
    const line = detail.lines.find((l) => l.lineId && l.lineId === entry.lineId);
    if (!line || seen.has(line.lineId) || isCustomItem(line.item)) return { error: t("collect.badLine") };   // a custom line has nothing to collect later
    seen.add(line.lineId);
    const name = invoiceItemLabel(line.item);
    const unit = line.item.sellingUnit;
    const checked = Calc.validateQuantity(raw, unit);
    if (checked.error) return { error: t("collect.lineError", { name, error: checked.error }) };
    const qty = Calc.cleanNumber(checked.value);
    if (qty > line.remaining + Validation.DELIVERY_EPSILON) return { error: t("collect.tooMuch", { name, remaining: qtyText(line.remaining, unit) }) };
    const p = findProduct(line.item.productId, d);
    if (!p) return { error: t("collect.productGone", { name }) };
    const taken = Calc.stockDeduction(p, qty, unit);
    if (taken.error) return { error: t("collect.lineError", { name, error: taken.error }) };
    needs.set(p.id, Calc.cleanNumber((needs.get(p.id) || 0) + taken.value));
    lines.push({ lineId: line.lineId, qty, stockDeducted: taken.value });
  }
  if (!lines.length) return { error: t("collect.enterQty") };
  for (const [productId, total] of needs) {
    const p = findProduct(productId, d);
    if (!Calc.hasEnoughStock(p.stock, total)) return { error: t("collect.noStock", { name: p.name, needed: stockText(p, total), available: stockText(p) }) };
  }
  for (const [productId, total] of needs) {
    const p = findProduct(productId, d);
    p.stock = Math.max(0, Calc.cleanNumber(p.stock - total));
  }
  const text = String(note || "").trim().slice(0, Validation.DELIVERY_NOTE_MAX);
  const delivery = { id: uid(), type: "collection", date: new Date().toISOString(), lines, ...(text ? { note: text } : {}) };
  inv.deliveries.push(delivery);
  return { delivery, invoice: inv };
}

async function recordCollection(id, entries, note) {
  return commit((d) => applyCollection(d, id, entries, note));
}

/* ==========================================================================
   EDITING A SAVED INVOICE
   Corrects an invoice after it was saved (and maybe printed) WITHOUT making a new one: the id, the number, the date, the
   customer link, the payments, the carried-forward debt and the delivery log all stay. The invoice is edited on the Sell
   page itself: it is loaded into state.sale (saleFromInvoice) and everything the Sell page does (search, add, remove,
   quantity, unit, price, discount, the live preview) works on it. What can change is the customer's details, the lines
   (products, quantities, units, prices), the discount, what was delivered and what was paid; removing EVERY line deletes the
   invoice and refunds the sale.

   The rules, all in planInvoiceEdit() so the screen, the tests and the database transaction share them:
     - Stock: what the invoice originally took out of stock (the `stockDeducted` saved on each line, never recalculated from
       today's product data) is given back and what the corrected lines need is taken out, per product, as ONE net change.
       Not enough stock = the whole edit is refused and nothing is changed.
     - History: a line that is kept keeps every saved detail (unit, the price it was sold at, where that price came from, the
       size and coverage it was sold with). Only a quantity or price that was edited changes, and the line total follows. A
       new line (or a line sold in another unit now) is made like a sale line, from the product as it is now.
     - Money: subtotal, discount and total are recalculated only when something financial was edited. Payments are only
       changed where the administrator changed them in the list of payments. When the new amount due is lower than what is already held (a box returned on a paid invoice), the
       edit is allowed and the difference is a REFUND OR CREDIT DUE to the customer: shown on the screen and the printed
       invoice. It becomes a refund record (separate from the payments) only when it is handed back (recordRefund).
     - Rollback: with no line left the whole sale is reversed (planInvoiceRollback): the invoice is DELETED, all the stock it took
       goes back, and the money collected and not yet handed back is recorded as refunded in the rollback log, exactly as Delete
       does. An invoice with no line is never kept. (Cancelled sales saved by earlier versions stay readable and can be deleted.)
     - History: each saved edit adds one entry to invoice.edits (when, totals before and after, what was paid, the quantity and
       price of every line that changed, and the stock moved), so the original values stay available for troubleshooting.
     - The administrator can correct EVERY invoice, whatever was paid, delivered, returned or cancelled: payments, refunds and the
       goods handed over are corrected here too, and linked returns and carried debt follow (see planInvoiceEdit).
   applyInvoiceEdit() saves through commit(): invoice + stock in ONE transaction, with the usual revision check and backup. */

// What a saved line took out of stock, in the product's stock unit. Lines saved by older versions may not say: they are
// worked out from the line's OWN saved size and unit, or (no unit known) one-for-one, as such stock always was.
function lineStockTaken(item) {
  return Returns.stockTaken(item);
}

// The discount of a saved invoice as the Sell page box shows it (text).
function invoiceAdjustInputs(inv) {
  const part = (percent, amount) => (percent != null && percent !== "" ? { type: "percent", value: String(percent) } : { type: "amount", value: toNumber(amount) ? String(amount) : "" });
  const d = part(inv.discountPercent, inv.discount);
  return { discountType: d.type, discountValue: d.value };
}

const clean = (v) => String(v == null ? "" : v).trim();

// The delivery information of a saved invoice as the Sell page boxes show it (text); empty boxes for an invoice without any.
function deliveryInputs(inv) {
  const info = Validation.deliveryInfoOf(inv);
  return info ? { person: info.person, phone: info.phone, fee: info.fee > 0 ? String(info.fee) : "" } : { person: "", phone: "", fee: "" };
}

// A saved invoice line as a Sell page line, with the pricing it was sold with (never today's price):
//   - sold at the product's price in the unit it is priced in (2,500 DA/m² for 10 boxes = 14.4 m²): the line shows
//     2,500 DA/m² and bills 14.4 m², as the Sell page does;
//   - anything else (a price typed by hand, a price per box, an area typed in m²): the price really charged per unit sold.
// `orig` is the saved line, `origIndex` its place on the invoice and `fromInvoice` says the line is still in its saved form.
function saleLineFromItem(item, index) {
  // A custom line stays a custom line: it comes back exactly as saved (name, note, quantity, unit, price) and never gets a product.
  if (isCustomItem(item)) {
    return {
      lineId: uid(), origIndex: index, orig: item, fromInvoice: true, itemType: "custom", name: item.name, ...(item.note ? { note: item.note } : {}),
      qty: item.qty, unit: item.unit, unitPrice: item.unitPrice,
    };
  }
  const unit = SELLING_UNITS.includes(item.sellingUnit) ? item.sellingUnit : "piece";
  const line = { lineId: uid(), origIndex: index, orig: item, fromInvoice: true, productId: item.productId, qty: item.qty, sellingUnit: unit };
  const savedTotal = round2(item.total != null ? toNumber(item.total) : Calc.calculateLineTotal(item.qty, item.unitPrice));
  const shown = invoiceLinePrice(item);
  if (shown.qtyInPriceUnit != null && Calc.isUnit(shown.unit)) {
    const priced = {
      ...line, unitPrice: shown.price, listPrice: shown.price, priceOverridden: false, priceUnit: shown.unit,
      priceQty: shown.qtyInPriceUnit,
    };
    if (Calc.calculateLineAmount(priced) === savedTotal) return priced;
  }
  const overridden = Boolean(item.priceOverridden);
  return {
    ...line, unitPrice: item.unitPrice, listPrice: overridden && item.calculatedUnitPrice != null ? toNumber(item.calculatedUnitPrice) : item.unitPrice,
    priceOverridden: overridden, priceUnit: unit, priceQty: item.qty,
  };
}

// The sale the Sell page edits for a saved invoice.
function saleFromInvoice(inv) {
  const sale = newSale();
  const c = inv.customer || {};
  sale.customer = { name: !c.name || c.name === WALK_IN ? "" : c.name, phone: c.phone || "", address: c.address || "" };
  sale.secondCustomer = { name: secondCustomerName(inv) };
  sale.sellerName = sellerNameOf(inv);   // shown, never changed: a saved invoice keeps the seller it was made with
  Object.assign(sale, invoiceAdjustInputs(inv));
  sale.delivery = deliveryInputs(inv);
  // What each line has handed over. An invoice with a delivery log keeps that figure while its quantity is corrected; a line of any
  // other invoice was handed over whole, and keeps following its quantity until "Delivered" is typed.
  const handed = Validation.isTracked(inv) ? Validation.deliveryDetail(inv).lines : null;
  sale.items = inv.items.map((item, index) => {
    const line = saleLineFromItem(item, index);
    if (handed && !isCustomItem(item)) Object.assign(line, { partial: true, deliverNow: handed[index].delivered, deliverWanted: handed[index].delivered, deliverTouched: true });
    return line;
  });
  sale.payments = (Array.isArray(inv.payments) ? inv.payments : []).map((p, i) => moneyRow("payments", p, i));
  sale.refunds = Validation.refundsOf(inv).map((r, i) => moneyRow("refunds", r, i));
  return sale;
}

// Puts a sale's customer, discount and payment into the Sell page boxes.
function loadSaleIntoForm(sale) {
  $("custName").value = sale.customer.name;
  $("custPhone").value = sale.customer.phone;
  $("custAddress").value = sale.customer.address;
  $("custName2").value = secondCustomerName(sale);
  $("discountValue").value = sale.discountValue;
  $("discountType").value = sale.discountType;
  const delivery = sale.delivery || { person: "", phone: "", fee: "" };
  $("deliveryPerson").value = delivery.person;
  $("deliveryPhone").value = delivery.phone;
  $("deliveryFee").value = delivery.fee;
  $("amountPaid").value = sale.paidValue;
  $("saleReceiver").value = sale.receivedBy || "";
  $("useCredit").value = sale.useCredit || "";
  $("sellerName").value = sale.sellerName || "";
  sellerDirty = false;
  showSellerLock();
}

// While a saved invoice is edited the seller box shows that invoice's seller and can not be typed in: the name of the setting is
// not touched, and the invoice keeps the seller it was made with. A short note says why.
function showSellerLock() {
  const locked = Boolean(state.invoiceEdit);
  $("sellerName").disabled = locked;
  $("sellerLocked").hidden = !locked;
  updateSellerButton();
}

// The Save button: ready ("Save") when the box holds a name that is not the kept one yet, quiet ("Saved") otherwise.
function updateSellerButton() {
  const button = $("sellerSave");
  const changed = sellerNameOf({ sellerName: $("sellerName").value }) !== sellerNameOf(state.settings);
  const ready = changed && !state.invoiceEdit;
  button.disabled = !ready;
  button.textContent = t(ready || state.invoiceEdit ? "sell.sellerSave" : "sell.sellerSaved");
  button.classList.toggle("primary", ready);
}

// The seller box follows the saved name (the setting), so a new sale, a reload, a restored backup or a change made in another
// window all show the right name. A name that was typed and not saved yet is left alone (it is not lost by clicking elsewhere,
// or by starting another sale), and so is the box while an invoice is edited.
let sellerDirty = false;   // something was typed in the box since the last Save
function renderSellerName() {
  showSellerLock();
  if (state.invoiceEdit || sellerDirty) return;
  state.sale.sellerName = sellerNameOf(state.settings);
  $("sellerName").value = state.sale.sellerName;
  updateSellerButton();
}

// Typing only updates the button: no redraw of the preview, no write.
function onSellerInput() {
  if (state.invoiceEdit) return;
  sellerDirty = true;
  updateSellerButton();
}

// Save (the button, or Enter in the box): the name becomes the seller of this sale and of the next ones, and the preview shows it.
// Not wrapped in guard(): that would ignore a click on Complete Sale made while this small save is still running. commit()
// already runs saves one after another, so the order is kept.
function submitSellerName() {
  if (state.invoiceEdit) return Promise.resolve();
  state.sale.sellerName = $("sellerName").value;
  sellerDirty = false;
  refreshLive();
  return saveSellerName();
}

// Keeps the seller of the sale as the seller from now on (the setting). One small write, never part of an invoice: an invoice only
// gets the name when it is made.
function saveSellerName() {
  if (state.invoiceEdit) return Promise.resolve();
  const name = sellerNameOf(state.sale);
  return commit((d) => {
    if (sellerNameOf(d.settings) === name) return { skip: true };
    d.settings.sellerName = name;
  }).then((r) => {
    if (r.error) notify(r.error, "error");
    else renderSellerName();
    return r;
  }, (e) => {
    notify(t("app.somethingWrong", { error: errorText(e) }), "error");
  });
}

// What is typed on the edited sale, as text, so a change can be told from no change (the "unsaved changes" warnings).
function editSignature(sale = state.sale) {
  return JSON.stringify({
    customer: sale.customer, second: secondCustomerName(sale),
    items: sale.items.map((i) => [i.origIndex == null ? null : i.origIndex, i.productId, i.sellingUnit, i.qty, i.unitPrice, i.priceQty, isCustomItem(i) ? [i.name, i.unit, i.note || ""] : null, isCustomItem(i) ? null : deliverNowQty(i)]),
    money: [sale.payments, sale.refunds].map((rows) => (rows || []).map((r) => [r.origIndex, r.amount, r.at, r.receivedBy || ""])),
    adjust: [sale.discountType, sale.discountValue],
    delivery: [sale.delivery.person, sale.delivery.phone, sale.delivery.fee],
  });
}

// True when something was typed that is not on the saved invoice.
function editDirty() {
  return Boolean(state.invoiceEdit) && editSignature() !== state.invoiceEdit.initial;
}

// The customer's details as the edit typed them. A blank name is the walk-in customer, as on the Sell page; a detail an old
// invoice never had stays absent while it is blank.
function editedCustomer(inv, sale) {
  const customer = { ...(inv.customer || {}) };
  const typedName = clean(sale.customer && sale.customer.name);
  customer.name = typedName || (inv.customer && inv.customer.name === "" ? "" : WALK_IN);
  for (const key of ["phone", "address"]) {
    const value = clean(sale.customer && sale.customer[key]);
    if (value || key in customer) customer[key] = value;
  }
  return customer;
}

// What an invoice holds out of stock RIGHT NOW, from the invoice's own record of what it took (never from today's product data):
// Map(productId -> { qty (in the product's stock unit), unit (the stock unit it was saved with), name }).
//   - a cancelled sale saved by an earlier version already gave everything back: it holds nothing;
//   - an invoice sold in several deliveries took stock only for what was handed over: the sum of its delivery log;
//   - any other invoice took the `stockDeducted` of each line (the same figure the edit and the old cancellation used).
// Several lines of the same product add up. Goods never taken out of stock (nothing delivered yet) are never given back.
function stockHeld(inv) {
  const held = new Map();
  const add = (item, qty) => {
    if (!item || isCustomItem(item) || !(qty > 0)) return;   // a custom line never held any stock: there is nothing to give back
    const entry = held.get(item.productId) || { qty: 0, unit: Calc.isUnit(item.stockUnit) ? item.stockUnit : null, name: invoiceItemLabel(item) };
    entry.qty = Calc.cleanNumber(entry.qty + qty);
    held.set(item.productId, entry);
  };
  if (Validation.isCancelled(inv)) return held;
  if (Validation.isTracked(inv)) {
    const byLine = new Map(inv.items.map((item) => [item.lineId, item]));
    for (const delivery of inv.deliveries) {
      for (const line of Array.isArray(delivery && delivery.lines) ? delivery.lines : []) add(byLine.get(line.lineId), toNumber(line.stockDeducted));
    }
    return held;
  }
  for (const item of inv.items) add(item, lineStockTaken(item));
  return held;
}

/* ---------- Rolling an invoice back (Delete, and removing every product while editing) ----------
   The invoice is removed as if the sale never happened:
     - STOCK: everything the invoice still holds out of stock (stockHeld) goes back to the right product, by its id, in the product's
       own stock unit; several lines of one product add up; a product that no longer exists is reported, never re-created.
     - MONEY: everything collected and not yet handed back (payments less earlier refunds) is recorded as REFUNDED, in the rollback log
       (see "The rollback log" in validation.js): the amount to hand back in cash, the payments it came from and the invoice's figures.
       Nothing moves money; the record is what lets the shop reconcile the cash.
     - BOOKS: the invoice, its payments, delivery log and edit history go, and so do the ledger records that carried debt INTO it (that
       balance is collectible on the older invoice again). The invoice counter is never moved back: a deleted number is not reused.
   All of it is ONE change to a data draft, saved by commit() in ONE database transaction: all or nothing. It is idempotent: the
   invoice is the record of what to reverse and it disappears in the same transaction, so a second delete (double click, second
   window, a retry after a failed save) finds nothing and changes nothing. The only invoice refused is one whose unpaid balance was
   carried forward to a newer invoice (deleting it would make that debt vanish from the invoice that asks for it). */

// The plan for rolling `invoiceId` back, WITHOUT changing anything.
//   options: { reason: "delete" | "edit", confirmedRefund? } (confirmedRefund = the refund the person saw in the question: refused when it changed since)
// Returns { gone: true } (no such invoice: already deleted, nothing to reverse), { error }, or
//   { stockChanges: Map(productId -> new stock), stock: [{ productId, name, unit, qty }], notRestored: [name], refund, entry }.
function planInvoiceRollback(d, invoiceId, options = {}) {
  const inv = d.invoices.find((i) => i.id === invoiceId);
  if (!inv) return { gone: true };
  const number = inv.invoiceNumber;
  const transfers = d.debtTransfers || [];
  if (Validation.transferredOut(inv, transfers) > 0) {
    return { error: t(options.reason === "edit" ? "edit.cancelCarried" : "invoice.cannotDeleteCarried", { number, numbers: carriedToNumbers(inv, transfers) }) };
  }
  // Goods of this invoice that came back with a Bon de retour are already accounted for there: cancel that return first,
  // otherwise the same goods would go back to stock and the same money to the customer twice.
  const linked = Returns.postedFor(d.returns, invoiceId);
  if (linked.length) return { error: t("ret.err.invoiceHasReturns", { number, returns: linked.map((r) => r.returnNumber).join(", ") }) };
  // The delivery fee is never handed back: it belongs to the delivery person, not to the shop (see Validation.refundableOf).
  const deliveryFee = Validation.deliveryFeeOf(inv);
  const refund = Validation.refundableOf(inv);
  if (options.confirmedRefund !== undefined && Math.abs(options.confirmedRefund - refund) > 0.005) return { error: t("rollback.changed", { number }) };

  const stockChanges = new Map();
  const stock = [];
  const notRestored = [];
  for (const [productId, held] of stockHeld(inv)) {
    const product = findProduct(productId, d);
    if (!product) { notRestored.push(held.name); continue; }
    // A quantity counted in another unit than the product is counted in now can not be added to its stock.
    if (held.unit && Calc.isUnit(product.stockUnit) && held.unit !== product.stockUnit) return { error: t("rollback.stockUnitChanged", { number, name: product.name }) };
    stockChanges.set(productId, Calc.cleanNumber(product.stock + held.qty));
    stock.push({ productId, name: product.name, unit: product.stockUnit || null, qty: held.qty });
  }
  // The books must stay consistent without this invoice (what the database checks again inside the transaction).
  const rest = d.invoices.filter((i) => i.id !== invoiceId);
  const ledger = Validation.ledgerProblems(rest, transfers.filter((tr) => tr.targetInvoiceId !== invoiceId));
  if (ledger.length) return { error: ledger[0] };

  const customer = inv.customer || {};
  const entry = {
    id: uid(), at: new Date().toISOString(), reason: options.reason === "edit" ? "edit" : "delete",
    invoiceId: inv.id, invoiceNumber: number, invoiceDate: inv.date,
    customer: { name: customer.name || "", phone: customer.phone || "" },
    currency: inv.currency || (d.settings || state.settings).currency,
    status: Validation.paymentDetail(inv, transfers).cls,
    total: toNumber(inv.total), paid: Validation.paidTotal(inv), alreadyRefunded: Validation.refundedTotal(inv), refund,
    ...(deliveryFee > 0 ? { deliveryFee } : {}),
    payments: (Array.isArray(inv.payments) ? inv.payments : []).map((p) => ({ ...p })),
    items: inv.items.map((item) => ({ name: invoiceItemLabel(item), qty: item.qty, unit: isCustomItem(item) ? item.unit : item.sellingUnit || null, ...(isCustomItem(item) ? { custom: true } : {}) })),
    stock,
    ...(notRestored.length ? { notRestored } : {}),
    ...(Validation.isCancelled(inv) ? { wasCancelled: true } : {}),
  };
  // Return credit that had paid this invoice goes back to the customer's credit (never out as cash).
  let returns = null;
  const creditBack = Math.min(Validation.creditedTotal(inv), Math.max(0, round2(Validation.netPaid(inv) - deliveryFee - refund)));
  if ((inv.credits || []).length) {
    returns = structuredClone(d.returns || []);
    if (creditBack > 0) {
      Returns.releaseCredit({ returns }, structuredClone(inv), creditBack, "invoice-deleted", entry.at);
      entry.creditRestored = creditBack;
    }
    for (const ret of returns) for (const settlement of ret.settlements) if (settlement.invoiceId === invoiceId) settlement.invoiceDeleted = true;
  }
  return { stockChanges, stock, notRestored, refund, deliveryFee, entry, returns, creditBack };
}

// Writes a plan on the data draft `d`: the invoice and the debt records that carried debt into it are removed, the stock goes back and
// the rollback is logged. Nothing here can fail half way: the plan was checked, and commit() saves the draft whole or not at all.
function writeRollback(d, plan) {
  const id = plan.entry.invoiceId;
  d.invoices = d.invoices.filter((i) => i.id !== id);
  d.debtTransfers = (d.debtTransfers || []).filter((tr) => tr.targetInvoiceId !== id);
  for (const [productId, stock] of plan.stockChanges) findProduct(productId, d).stock = stock;
  d.settings.rollbackLog = [...Validation.rollbackLogOf(d.settings), plan.entry];
  if (plan.returns) d.returns = plan.returns;
  return { deleted: true, refund: plan.refund, stock: plan.stock, notRestored: plan.notRestored, entry: plan.entry };
}

// Rolls an invoice back on the data draft `d` (for commit). { deleted, refund, ... }, { skip, gone } when it is already gone, or { error }.
function applyInvoiceRollback(d, invoiceId, options) {
  const plan = planInvoiceRollback(d, invoiceId, options);
  if (plan.gone) return { skip: true, gone: true };
  if (plan.error) return { error: plan.error };
  return writeRollback(d, plan);
}

/* ---------- Correcting what an invoice recorded: payments, refunds and goods handed over ----------
   The administrator can correct any saved invoice. Payments and refunds are edited in the list shown under the totals, the goods
   handed over on each line ("Delivered"). Both are only a draft until Save changes, and are saved with the rest of the edit. */

const EPS_QTY = () => Validation.DELIVERY_EPSILON;

// A saved time as the value of an <input type="datetime-local"> (local time, to the minute).
function toLocalInput(iso) {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  const pad = (n) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

const moneyRow = (kind, record, index) => ({
  rowId: uid(), origIndex: index, amount: String(record.amount), at: toLocalInput(record.timestamp),
  ...(kind === "payments" ? { receivedBy: record.receivedBy || "" } : {}),
});

function addEditMoney(kind) {
  if (!state.invoiceEdit) return null;
  const row = { rowId: uid(), origIndex: null, amount: "", at: toLocalInput(new Date().toISOString()), ...(kind === "payments" ? { receivedBy: "" } : {}) };
  state.sale[kind] = [...(state.sale[kind] || []), row];
  return row;
}

function setEditMoney(kind, rowId, field, value) {
  const row = (state.sale[kind] || []).find((r) => r.rowId === rowId);
  if (row && ["amount", "at", "receivedBy"].includes(field)) row[field] = String(value);
}

function removeEditMoney(kind, rowId) {
  state.sale[kind] = (state.sale[kind] || []).filter((r) => r.rowId !== rowId);
}

// The payments or refunds of the edit as they will be saved. A row left as it was is the very same record (seconds and all), so
// nothing is duplicated or rewritten by saving. { list } or { error }.
function planMoney(kind, saved, rows) {
  if (!Array.isArray(rows)) return { list: saved };
  const list = [];
  const used = new Set();
  for (const row of rows) {
    const orig = row.origIndex != null ? saved[row.origIndex] : null;
    if (row.origIndex != null) {
      if (!orig || used.has(row.origIndex)) return { error: t("edit.changedElsewhere") };
      used.add(row.origIndex);
    }
    const amount = round2(Number(row.amount));
    if (clean(row.amount) === "" || !Number.isFinite(amount) || amount <= 0) return { error: t("edit.payAmount") };
    let timestamp = orig ? orig.timestamp : null;
    if (!orig || row.at !== toLocalInput(orig.timestamp)) {
      const date = new Date(row.at);
      if (!row.at || Number.isNaN(date.getTime())) return { error: t("edit.payDate") };
      timestamp = date.toISOString();
    }
    const record = orig ? { ...orig } : kind === "refunds" ? { id: uid(), reason: "refund" } : {};
    if (!orig || amount !== round2(orig.amount)) record.amount = amount;
    record.timestamp = timestamp;
    if (kind === "payments" && clean(row.receivedBy) !== clean(orig && orig.receivedBy)) {
      if (clean(row.receivedBy)) record.receivedBy = clean(row.receivedBy).slice(0, 80); else delete record.receivedBy;
    }
    list.push(record);
  }
  return { list };
}

// What each line of a saved invoice took out of stock for the goods handed over, in the stock unit it was saved with.
function lineStockLogged(inv, item) {
  if (isCustomItem(item)) return 0;
  if (!Validation.isTracked(inv)) return lineStockTaken(item);
  let total = 0;
  for (const delivery of inv.deliveries) for (const line of delivery.lines || []) if (line.lineId === item.lineId) total += toNumber(line.stockDeducted);
  return Calc.cleanNumber(total);
}

// Stock (in the product's stock unit) for `qty` (in the unit sold) of a line. The rate the line already used is kept; only a line
// that handed nothing over yet is converted from its own saved size and coverage.
function lineStockFor(orig, product, qty, before) {
  if (!(qty > 0)) return 0;
  if (before && before.qty > 0 && before.stock >= 0) return qty === before.qty ? before.stock : Calc.cleanNumber((before.stock * qty) / before.qty);
  if (Calc.isUnit(orig.stockUnit)) return Returns.stockTaken({ ...orig, qty, stockDeducted: undefined });
  const taken = product ? Calc.stockDeduction(product, qty, orig.sellingUnit) : { error: true };
  return taken.error ? qty : taken.value;
}

// The delivery log that says what the corrected lines have handed over. Saved entries stay as they are as far as they are still
// true: less delivered is taken off the latest entries first, more delivered is one new entry dated now, and the entries of a
// line that is gone lose that line. `rows`: [{ item (with lineId), delivered, stock, isNew }].
function correctedDeliveries(inv, rows, now) {
  const wanted = new Map(rows.map((r) => [r.item.lineId, r]));
  const extra = [];
  let log;
  if (Validation.isTracked(inv)) {
    log = structuredClone(inv.deliveries);
  } else {
    // The invoice had no log: everything on it had left with the sale.
    const sale = [];
    for (const r of rows) {
      if (r.isNew) continue;
      const qty = Math.min(r.delivered, r.soldBefore);
      if (qty > 0) sale.push({ lineId: r.item.lineId, qty, stockDeducted: r.delivered === qty ? r.stock : Calc.cleanNumber((r.stock * qty) / r.delivered) });
    }
    log = sale.length ? [{ id: uid(), type: "sale", date: inv.date, lines: sale }] : [];
  }
  const sum = (lineId, key) => Calc.cleanNumber(log.reduce((s, d) => s + d.lines.reduce((a, l) => a + (l.lineId === lineId ? toNumber(l[key]) : 0), 0), 0));
  for (const entry of log) entry.lines = entry.lines.filter((l) => wanted.has(l.lineId));
  for (const [lineId, row] of wanted) {
    let over = Calc.cleanNumber(sum(lineId, "qty") - row.delivered);
    for (let i = log.length - 1; i >= 0 && over > EPS_QTY(); i--) {
      for (const line of log[i].lines) {
        if (line.lineId !== lineId || !(over > 0)) continue;
        const take = Math.min(over, line.qty);
        line.stockDeducted = Calc.cleanNumber(line.stockDeducted - (line.stockDeducted * take) / line.qty);
        line.qty = Calc.cleanNumber(line.qty - take);
        over = Calc.cleanNumber(over - take);
      }
      log[i].lines = log[i].lines.filter((l) => l.qty > EPS_QTY());
    }
    const short = Calc.cleanNumber(row.delivered - sum(lineId, "qty"));
    if (short > EPS_QTY()) extra.push({ lineId, qty: short, stockDeducted: Math.max(0, Calc.cleanNumber(row.stock - sum(lineId, "stockDeducted"))) });
    // The stock of a line in the log adds up to exactly what the line holds now (no rounding left behind).
    const off = Calc.cleanNumber(row.stock - sum(lineId, "stockDeducted") - extra.filter((l) => l.lineId === lineId).reduce((a, l) => a + l.stockDeducted, 0));
    if (Math.abs(off) > 1e-9) {
      const last = extra.find((l) => l.lineId === lineId) || [...log].reverse().flatMap((d) => d.lines).find((l) => l.lineId === lineId);
      if (last) last.stockDeducted = Math.max(0, Calc.cleanNumber(last.stockDeducted + off));
    }
  }
  log = log.filter((d) => d.lines.length);
  if (extra.length) log.push({ id: uid(), type: "collection", date: now, lines: extra });
  return log;
}

// An invoice whose unpaid balance was carried to newer invoices and is now smaller than what was carried (made cheaper, or a
// payment added): the newest carried amounts are lowered to what is still owed, on the ledger and on the invoice that took them.
// Works on the data copy `world`; `touched` collects the changed invoice ids.
function reconcileCarried(world, invoiceId, touched, at, depth = 0) {
  const find = (id) => world.invoices.findIndex((i) => i.id === id);
  const source = world.invoices[find(invoiceId)];
  if (!source || depth > world.invoices.length) return;
  let over = round2(Validation.netPaid(source) + Validation.transferredOut(source, world.debtTransfers) - Validation.amountDue(source));
  if (!(over > 0.005)) return;
  const moves = world.debtTransfers.filter((tr) => tr.sourceInvoiceId === invoiceId)
    .sort((a, b) => invoiceSequence(b.targetInvoiceNumber) - invoiceSequence(a.targetInvoiceNumber));
  for (const move of moves) {
    if (!(over > 0.005)) break;
    const take = Math.min(over, move.amount);
    over = round2(over - take);
    const left = round2(move.amount - take);
    const index = find(move.targetInvoiceId);
    const target = structuredClone(world.invoices[index]);
    target.carriedForward = Validation.carriedLines(target)
      .map((l) => (l.transferId === move.id ? { ...l, amount: left } : l))
      .filter((l) => l.amount > 0);
    if (!target.carriedForward.length) delete target.carriedForward;
    if (left > 0) move.amount = left;
    else world.debtTransfers = world.debtTransfers.filter((tr) => tr.id !== move.id);
    const excess = Math.min(Validation.creditedTotal(target), round2(Validation.netPaid(target) - Validation.amountDue(target)));
    if (excess > 0) Returns.releaseCredit(world, target, excess, "invoice-edit", at);
    world.invoices[index] = target;
    touched.add(target.id);
    reconcileCarried(world, target.id, touched, at, depth + 1);
  }
}

// Plans the corrected invoice WITHOUT changing anything.
//   edit: { sale, base?, baseItems?, confirmedRefund? }
//     sale = a Sell page sale (customer, secondCustomer, items, discountType/Value, payments, refunds). A line that is a saved
//            line of the invoice carries origIndex (its position on the saved invoice); a line added now has none. A line with
//            `partial` has handed over `deliverNow`, any other line everything.
//     base / baseItems = what the person started from: when the invoice changed meanwhile (another window), the edit is refused.
//     confirmedRefund = the refund the person confirmed when cancelling: cancelling refuses when payments changed since.
// Returns { skip: true } (nothing to change) or { invoice, stockChanges: Map(productId -> new stock), refundDue, others: [invoices
// that change with it], transfers, returns, returnChanges, rollbackLog }, or - with every line removed - the rollback plan
// { deleted: true, stockChanges, stock, notRestored, refund, entry }, or { error }. A problem found after the corrected invoice
// could be worked out still carries it as `invoice` (the live preview uses it).
function planInvoiceEdit(d, invoiceId, edit) {
  const inv = d.invoices.find((i) => i.id === invoiceId);
  if (!inv) return { error: t("edit.gone") };
  if (edit.base && !Validation.sameValue(edit.base, inv)) return { error: t("edit.changedElsewhere") };
  if (edit.baseItems && !Validation.sameValue(edit.baseItems, inv.items)) return { error: t("edit.changedElsewhere") };
  const sale = edit.sale;
  const lines = Array.isArray(sale.items) ? sale.items : [];
  // Every product removed = the whole sale is reversed: the invoice is deleted (see "Rolling an invoice back"). An invoice with no
  // line is never kept as a valid invoice with a zero total.
  if (!lines.length) {
    const plan = planInvoiceRollback(d, invoiceId, { reason: "edit", confirmedRefund: edit.confirmedRefund });
    return plan.error ? plan : { ...plan, deleted: true };
  }
  const wasTracked = Validation.isTracked(inv);
  const cancelled = Validation.isCancelled(inv);
  const saved = Validation.deliveryDetail(inv).lines;   // per saved line: what had been handed over
  const logged = inv.items.map((item) => lineStockLogged(inv, item));
  const used = new Set();
  const restore = new Map();   // productId -> stock the invoice holds now, to give back
  const take = new Map();      // productId -> stock the corrected lines need
  const bump = (map, id, n) => map.set(id, Calc.cleanNumber((map.get(id) || 0) + n));
  let linesChanged = lines.length !== inv.items.length;
  let deliveryChanged = false;
  const items = [];
  const origOf = [];           // per line: the saved line it keeps, or null for a line made now
  const rows = [];             // per stock line: what it hands over and the stock that takes
  const remade = [];           // [saved line, the line that replaces it] (sold in another unit now)

  // What a line has handed over: everything, unless it says otherwise.
  const handedOver = (line, qty, unit, name) => {
    if (!line.partial) return { value: qty };
    const now = Number(line.deliverNow);
    if (!Number.isFinite(now) || now < 0 || now > qty + EPS_QTY() || (Calc.isWholeUnit(unit) && !Number.isInteger(now))) return { error: t("sale.deliverLine", { name }) };
    return { value: Calc.cleanNumber(Math.min(now, qty)) };
  };

  for (const line of lines) {
    const orig = line.origIndex != null ? inv.items[line.origIndex] : null;
    if (line.origIndex != null && !orig) return { error: t("edit.changedElsewhere") };
    if (isCustomItem(line) || isCustomItem(orig)) {
      // ----- a custom line: kept as a custom line (its name, note, quantity, unit and price may change); the stock is never involved -----
      if (!isCustomItem(line) || (orig && !isCustomItem(orig))) return { error: t("edit.changedElsewhere") };
      const read = Validation.readCustomItemInput({ name: line.name, note: line.note, qty: line.qty, unit: line.unit, unitPrice: line.unitPrice });
      if (read.error) return { error: t("edit.lineError", { name: clean(line.name) || t("sell.customBadge"), error: read.error }) };
      if (orig) {
        if (used.has(line.origIndex)) return { error: t("edit.changedElsewhere") };
        used.add(line.origIndex);
        const item = { ...orig, ...read.item };
        if (read.item.note === undefined) delete item.note;
        if (!Validation.sameValue(item, orig)) linesChanged = true;
        if (line.origIndex !== items.length) linesChanged = true;   // moved or an earlier line removed
        items.push(item);
        origOf.push(orig);
      } else {
        items.push(read.item);
        origOf.push(null);
        linesChanged = true;
      }
      continue;
    }
    if (orig && line.sellingUnit === orig.sellingUnit) {
      // ----- a kept line: every saved detail stays unless this edit changes it -----
      if (used.has(line.origIndex)) return { error: t("edit.changedElsewhere") };
      used.add(line.origIndex);
      const name = invoiceItemLabel(orig);
      const product = findProduct(orig.productId, d);
      const sold = soldLine(line, product);
      const unitPrice = sold.unitPrice;
      const total = sold.lineTotal != null ? sold.lineTotal : Calc.calculateLineTotal(line.qty, unitPrice);
      if (!Number.isFinite(unitPrice) || unitPrice < 0 || !Number.isFinite(total)) return { error: t("edit.linePrice", { name }) };
      const qtyChanged = line.qty !== orig.qty;
      const priceChanged = Math.abs(unitPrice - orig.unitPrice) >= 0.005;
      const item = { ...orig };
      if (qtyChanged) {
        const checked = Calc.validateQuantity(line.qty, orig.sellingUnit);
        if (checked.error) return { error: t("edit.lineError", { name, error: checked.error }) };
        item.qty = Calc.cleanNumber(checked.value);
        // The area the boxes contain follows the corrected quantity (from the coverage saved on the line, not the product's current one).
        if (item.suppliedArea != null) {
          const perUnit = Calc.getUnitFactor(item, item.sellingUnit, item.priceUnit);
          if (perUnit.error) delete item.suppliedArea; else item.suppliedArea = Calc.cleanNumber(item.qty * perUnit.value);
        }
      }
      if (priceChanged) {
        item.unitPrice = unitPrice;
        // The price saved per price unit follows the corrected price (2,016 per box = 1,400 per m²).
        if (orig.chargedPrice != null && sold.chargedPrice != null) item.chargedPrice = Calc.roundMoney(sold.chargedPrice);
        // Back at the price the line was calculated at it is a normal price again; any other price is typed by hand.
        item.priceOverridden = Boolean(line.priceOverridden);
        if (item.priceOverridden) item.priceSource = "custom";
        else if (item.priceSource === "custom") delete item.priceSource;
      }
      if (qtyChanged || priceChanged) { item.total = total; linesChanged = true; }
      if (line.origIndex !== items.length) linesChanged = true;   // moved or an earlier line removed
      // Stock: the invoice's own record of what it took, against what the goods handed over now take.
      const handed = handedOver(line, item.qty, orig.sellingUnit, name);
      if (handed.error) return { error: handed.error };
      const before = { qty: saved[line.origIndex].delivered, stock: logged[line.origIndex] };
      const moved = cancelled || handed.value !== before.qty;
      if (moved && product && Calc.isUnit(orig.stockUnit) && Calc.isUnit(product.stockUnit) && orig.stockUnit !== product.stockUnit) return { error: t("edit.stockUnitChanged", { name }) };
      const stock = lineStockFor(orig, product, handed.value, before);
      if (handed.value !== before.qty) deliveryChanged = true;
      if (product) bump(take, product.id, stock);
      rows.push({ item, delivered: handed.value, stock, isNew: false, soldBefore: orig.qty, changed: moved || qtyChanged });
      items.push(item);
      origOf.push(orig);
    } else {
      // ----- a line made now (or a saved line sold in another unit now): made like a sale line, from the product as it is today -----
      const product = findProduct(line.productId, d);
      if (!product) return { error: t("sale.productMissing") };
      const unit = line.sellingUnit;
      const name = productLabel(product);
      if (!SALE_LINE_UNITS.includes(unit)) return { error: t("sale.chooseUnit") };
      if (unit === "m2" && Calc.suppliesInBoxes(product)) return { error: t("sale.areaInBoxes", { name: product.name }) };
      const checked = Calc.validateQuantity(line.qty, unit);
      if (checked.error) return { error: t("edit.lineError", { name, error: checked.error }) };
      const qty = Calc.cleanNumber(checked.value);
      const handed = handedOver(line, qty, unit, name);
      if (handed.error) return { error: handed.error };
      const whole = Calc.stockDeduction(product, qty, unit);
      const taken = handed.value > 0 ? Calc.stockDeduction(product, handed.value, unit) : { value: 0 };
      if (whole.error || taken.error) return { error: whole.error || taken.error };
      const sold = soldLine({ ...line, fromInvoice: false }, product);
      if (!Number.isFinite(sold.unitPrice) || sold.unitPrice < 0 || !Number.isFinite(sold.lineTotal != null ? sold.lineTotal : Calc.calculateLineTotal(sold.qty, sold.unitPrice))) return { error: t("edit.linePrice", { name }) };
      const item = invoiceLineData({ ...sold, qty }, product, taken.value);
      items.push(item);
      origOf.push(null);
      if (orig) remade.push([orig, item]);
      bump(take, product.id, taken.value);
      rows.push({ item, delivered: handed.value, stock: taken.value, isNew: true, soldBefore: 0, changed: true });
      linesChanged = true;
    }
  }
  // What the saved invoice holds is given back (a cancelled sale already gave everything back and holds nothing).
  inv.items.forEach((orig, index) => {
    if (isCustomItem(orig)) return;   // a custom line never took any stock
    const product = findProduct(orig.productId, d);
    if (!product) return;
    if (!cancelled) bump(restore, product.id, logged[index]);
  });
  const changedUnit = inv.items.find((orig, index) => !used.has(index) && !isCustomItem(orig) && logged[index] > 0 && !cancelled &&
    Calc.isUnit(orig.stockUnit) && (findProduct(orig.productId, d) || {}).stockUnit && orig.stockUnit !== findProduct(orig.productId, d).stockUnit);
  if (changedUnit) return { error: t("edit.stockUnitChanged", { name: invoiceItemLabel(changedUnit) }) };

  // ----- the goods handed over -----
  const now = new Date().toISOString();
  const tracked = wasTracked || rows.some((r) => r.item.qty - r.delivered > EPS_QTY());
  let deliveries = null;
  if (tracked) {
    for (const r of rows) if (!r.item.lineId) r.item.lineId = uid();
    deliveries = correctedDeliveries(inv, rows, now);
    // items[].stockDeducted of an invoice with a log is what the sale itself took out.
    for (const r of rows) {
      if (!r.changed && wasTracked) continue;
      r.item.stockDeducted = Calc.cleanNumber(deliveries.filter((e) => e.type === "sale").reduce((s, e) => s + e.lines.filter((l) => l.lineId === r.item.lineId).reduce((a, l) => a + l.stockDeducted, 0), 0));
    }
    if (!wasTracked || !Validation.sameValue(deliveries, inv.deliveries)) deliveryChanged = true;
  } else {
    for (const r of rows) if (r.changed) r.item.stockDeducted = r.stock;
  }

  // What changed on each line, kept for the history (a line that stayed the same is not listed).
  const lineLog = [];
  items.forEach((item, n) => {
    const orig = origOf[n];
    if (orig) {
      const row = rows.find((r) => r.item === item);
      const before = saved[inv.items.indexOf(orig)].delivered;
      const delivered = row && row.delivered !== before ? { deliveredBefore: before, deliveredAfter: row.delivered } : {};
      if (item.qty === orig.qty && item.unitPrice === orig.unitPrice && delivered.deliveredAfter === undefined && !(isCustomItem(item) && (item.name !== orig.name || item.unit !== orig.unit))) return;
      lineLog.push({ name: invoiceItemLabel(orig), unit: isCustomItem(orig) ? orig.unit : orig.sellingUnit, qtyBefore: orig.qty, qtyAfter: item.qty,
        ...(item.unitPrice !== orig.unitPrice ? { priceBefore: orig.unitPrice, priceAfter: item.unitPrice } : {}), ...delivered });
    } else {
      lineLog.push({ name: invoiceItemLabel(item), unit: isCustomItem(item) ? item.unit : item.sellingUnit, qtyBefore: 0, qtyAfter: item.qty, priceAfter: item.unitPrice });
    }
  });
  inv.items.forEach((orig, index) => {
    if (!used.has(index)) lineLog.push({ name: invoiceItemLabel(orig), unit: isCustomItem(orig) ? orig.unit : orig.sellingUnit, qtyBefore: orig.qty, qtyAfter: 0, priceBefore: orig.unitPrice });
  });

  // ----- the discount -----
  const adjust = {
    discountType: sale.discountType === "percent" ? "percent" : "amount", discountValue: clean(sale.discountValue),
  };
  if (adjust.discountValue !== "") {
    const v = Number(adjust.discountValue);
    if (!Number.isFinite(v) || v < 0) return { error: t("sale.discountNegative") };
    if (adjust.discountType === "percent" && v > 100) return { error: t("sale.discountPercent") };
  }
  const feeProblem = deliveryFeeProblem(sale.delivery);
  if (feeProblem) return { error: feeProblem };
  const deliveryInfo = Validation.cleanDeliveryInfo(sale.delivery);
  const before = invoiceAdjustInputs(inv);
  // Nothing typed (or 0) is the same whichever type is selected; otherwise the type and the number must both match.
  const sameAdjust = (type, value, beforeType, beforeValue) => (toNumber(value) === 0 && toNumber(beforeValue) === 0) || (type === beforeType && toNumber(value) === toNumber(beforeValue));
  const adjustChanged = !sameAdjust(adjust.discountType, adjust.discountValue, before.discountType, before.discountValue);

  // ----- the payments and refunds -----
  const savedPayments = Array.isArray(inv.payments) ? inv.payments : [];
  const savedRefunds = Validation.refundsOf(inv);
  const payments = planMoney("payments", savedPayments, sale.payments);
  const refunds = planMoney("refunds", savedRefunds, sale.refunds);
  if (payments.error || refunds.error) return { error: payments.error || refunds.error };
  const moneyChanged = !Validation.sameValue(payments.list, savedPayments) || !Validation.sameValue(refunds.list, savedRefunds);

  const updated = { ...inv, customer: editedCustomer(inv, sale), items };
  if (deliveries) updated.deliveries = deliveries;
  if (moneyChanged) {
    updated.payments = payments.list;
    if (refunds.list.length) updated.refunds = refunds.list; else delete updated.refunds;
  }
  // A cancelled sale that is corrected is a sale again: its goods leave stock and the cancellation moves into the history.
  if (cancelled) delete updated.cancellation;
  // The client's new details, also on the invoices linked to this one through carried debt (the ones reported into it, and the ones it was
  // reported into): only when "update all" was chosen, only the details that changed (and the emptied ones the person asked to empty too),
  // and saved in the same transaction (applyInvoiceEdit). `keepHere` and no decision leave the linked invoices exactly as they are.
  const { changes, cleared } = Debt.clientChanges(inv.customer, sale.customer);
  const nameOnly = changes.length === 1 && changes[0].field === "name" && !cleared.length;
  const linkedIds = () => Debt.linkedInvoiceIds([invoiceId], d.invoices, d.debtTransfers).filter((id) => id !== invoiceId);
  let renamed = [];
  if (sale.renameReported && (changes.length || cleared.length)) {
    const oldName = (inv.customer && inv.customer.name) || "";
    if (updated.customer.name !== oldName && (!updated.customer.name || updated.customer.name === WALK_IN)) return { error: t("debt.renameNoName", { from: oldName }) };
    renamed = Debt.syncedInvoices(linkedIds(), d.invoices, syncPatch({ changes, cleared }, sale));
  }
  const second = secondCustomerName(sale);
  if (second) updated.secondCustomer = { name: second }; else delete updated.secondCustomer;
  // The delivery information as typed now: it replaces the saved one, and an invoice whose boxes are all empty has none.
  if (deliveryInfo) updated.deliveryInfo = deliveryInfo; else delete updated.deliveryInfo;

  if (linesChanged || adjustChanged) {
    const totals = calculateTotals({ items, ...adjust });
    if (!Number.isFinite(totals.total)) return { error: t("sale.totalInvalid") };
    // An invoice saved when tax still existed loses its tax line here: once its products or discount are corrected, the total is
    // subtotal - discount again (the edit history keeps the old and the new total, and the edit banner says so beforehand).
    Object.assign(updated, totals, {
      discountPercent: adjust.discountType === "percent" ? toNumber(adjust.discountValue) : null,
      taxPercent: null,
    });
  }

  // Nothing at all changed: there is nothing to save.
  if (Validation.sameValue(updated, inv)) return { skip: true, invoice: inv };
  updated.updatedAt = now;
  const stockChanges = new Map();
  const stockLog = [];
  const result = { invoice: updated, stockChanges, refundDue: 0, renamed, others: [], returnChanges: [] };
  // ----- the stock: given back and taken, per product, as one net change -----
  for (const productId of new Set([...restore.keys(), ...take.keys()])) {
    const product = findProduct(productId, d);
    const available = Calc.cleanNumber(product.stock + (restore.get(productId) || 0));
    const needed = take.get(productId) || 0;
    const next = Math.max(0, Calc.cleanNumber(available - needed));
    if (needed > (restore.get(productId) || 0) && !Calc.hasEnoughStock(available, needed)) {
      return { ...result, error: t("edit.noStock", { name: product.name, needed: stockText(product, needed), available: stockText(product, available) }) };
    }
    if (next !== product.stock) {
      stockChanges.set(productId, next);
      stockLog.push({ productId, name: product.name, unit: product.stockUnit || null, change: Calc.cleanNumber(next - product.stock) });
    }
  }
  // ----- the money: money held for the invoice (payments less refunds already handed back) above the new amount due is a
  //       refund or credit owed to the customer: it is worked out and shown, never turned into a payment record. -----
  // Return credit above what the invoice now asks for goes back to the customer's credit first; only cash can be refunded.
  const excess = Math.min(Validation.creditedTotal(updated), round2(Validation.netPaid(updated) - Validation.amountDue(updated)));
  const posted = Returns.postedFor(d.returns, invoiceId);
  const carriedOut = Validation.transferredOut(inv, d.debtTransfers || []) > 0;
  const replaced = new Map(renamed.map((r) => [r.id, r]));
  let world = null;
  if (excess > 0 || posted.length || carriedOut) {
    // Returns, carried debt or return credit hang on this invoice: they are corrected on a copy of the data first.
    world = {
      products: structuredClone(d.products), invoices: d.invoices.map((i) => (i.id === invoiceId ? updated : replaced.get(i.id) || i)),
      debtTransfers: structuredClone(d.debtTransfers || []), returns: structuredClone(d.returns || []),
      settings: structuredClone(d.settings || state.settings), counter: d.counter,
    };
    for (const [productId, stock] of stockChanges) findProduct(productId, world).stock = stock;
    const touched = new Set();
    if (excess > 0) {
      updated.credits = structuredClone(updated.credits);
      result.creditReleased = Returns.releaseCredit(world, updated, excess, "invoice-edit", now);
    }
    if (carriedOut) reconcileCarried(world, invoiceId, touched, now);
    if (posted.length && !cancelled) {
      // Which key a returned line has now (a corrected price or unit changes it).
      const keys = new Map();
      items.forEach((item, n) => { if (origOf[n]) keys.set(Returns.lineKey(origOf[n]), Returns.lineKey(item)); });
      for (const [orig, item] of remade) keys.set(Returns.lineKey(orig), Returns.lineKey(item));
      const synced = Returns.syncInvoice(world, inv, updated, keys, now);
      if (synced.error) return { ...result, error: synced.error };
      result.returnChanges = synced.changes;
    }
    result.invoice = world.invoices.find((i) => i.id === invoiceId);
    const unchanged = new Set(d.invoices);
    result.others = world.invoices.filter((i) => i.id !== invoiceId && !unchanged.has(i));
    result.transfers = world.debtTransfers;
    result.returns = world.returns;
    result.rollbackLog = world.settings.rollbackLog;
    stockChanges.clear();
    for (const p of world.products) if (p.stock !== findProduct(p.id, d).stock) stockChanges.set(p.id, p.stock);
  } else {
    result.others = renamed;
  }
  const next = result.invoice;
  result.refundDue = Validation.refundDue(next);
  // ----- the history: this edit's entry, added to the earlier ones -----
  next.edits = [...(Array.isArray(inv.edits) ? inv.edits : []), {
    at: now, totalBefore: inv.total, totalAfter: next.total, paid: Validation.paidTotal(inv),
    ...(Validation.deliveryFeeOf(inv) !== Validation.deliveryFeeOf(next) ? { deliveryFeeBefore: Validation.deliveryFeeOf(inv), deliveryFeeAfter: Validation.deliveryFeeOf(next) } : {}),
    ...(result.refundDue > 0 ? { refundDue: result.refundDue } : {}),
    ...(lineLog.length ? { lines: lineLog } : {}),
    ...(stockLog.length ? { stock: stockLog } : {}),
    ...(moneyChanged ? { paymentsBefore: structuredClone(savedPayments), ...(savedRefunds.length ? { refundsBefore: structuredClone(savedRefunds) } : {}) } : {}),
    ...(deliveryChanged && wasTracked ? { deliveriesBefore: structuredClone(inv.deliveries) } : {}),
    ...(cancelled ? { cancellationRemoved: structuredClone(inv.cancellation) } : {}),
    ...(result.returnChanges.length ? { returns: result.returnChanges } : {}),
  }];
  // ----- what the database would refuse anyway, said plainly first -----
  const why = Validation.invoiceProblem(next);
  if (why) return { ...result, error: t("edit.invalid", { number: inv.invoiceNumber, problem: why }) };
  const changed = new Map([[invoiceId, next], ...result.others.map((r) => [r.id, r])]);
  const invoices = d.invoices.map((i) => changed.get(i.id) || i);
  const ledger = Validation.ledgerProblems(invoices, result.transfers || d.debtTransfers || []);
  if (ledger.length) {
    // The details were changed on an invoice that is linked to others through carried debt and the others were not updated: say what to do.
    const linked = changes.length && !sale.renameReported ? linkedIds() : [];
    if (linked.length) {
      const numbers = invoiceNumbersOf(linked, d.invoices).join(", ");
      const message = sale.keepHere ? t("debt.syncBlocked", { numbers })
        : nameOnly ? t("debt.renameNeeded", { from: (inv.customer && inv.customer.name) || "", to: next.customer.name, numbers })
        : t("debt.syncNeeded", { changes: syncChangesText(changes), numbers });
      return { ...result, error: message };
    }
    return { ...result, error: ledger[0] };
  }
  const returns = result.returns || d.returns || [];
  if (returns.length) {
    const broken = Returns.problems(invoices, returns);
    if (broken.length) return { ...result, error: broken[0] };
  }
  return result;
}

// Saves a planned edit on the data draft `d`. All or nothing: any problem returns { error } and the draft is thrown away.
// With every product removed the invoice is rolled back instead (result { deleted: true, refund, entry, ... }).
// `correction` tells the database this write is the administrator correcting recorded history (see database.js, commitInTx).
function applyInvoiceEdit(d, invoiceId, edit) {
  const plan = planInvoiceEdit(d, invoiceId, edit);
  if (plan.error) return { error: plan.error };
  if (plan.skip) return { skip: true, invoice: plan.invoice };
  if (plan.deleted) return writeRollback(d, plan);
  // The corrected invoice, and every other invoice the correction reaches (renamed, carried debt, return credit).
  for (const copy of [plan.invoice, ...plan.others]) d.invoices[d.invoices.findIndex((i) => i.id === copy.id)] = copy;
  for (const [productId, stock] of plan.stockChanges) findProduct(productId, d).stock = stock;
  if (plan.transfers) d.debtTransfers = plan.transfers;
  if (plan.returns) d.returns = plan.returns;
  if (plan.rollbackLog) d.settings.rollbackLog = plan.rollbackLog;
  return { invoice: plan.invoice, correction: true, returnChanges: plan.returnChanges };
}

// Records money handed back to the customer for an invoice that holds more than it asks for (made cheaper after it was paid).
// It is a refund record of its own: the payments are never changed. Never more than is due back, so a refund can't be paid twice.
async function recordRefund(id, rawAmount) {
  const inv = state.invoices.find((i) => i.id === id);
  if (!inv) return { error: t("pay.notFound") };
  const due = paymentInfo(inv).refundDue;
  if (due <= 0) return { error: Validation.isCancelled(inv) ? t("refund.alreadyRefunded") : t("refund.nothingDue") };
  const amount = Number(rawAmount);
  if (rawAmount === "" || !Number.isFinite(amount) || amount <= 0) return { error: t("refund.enterAmount") };
  if (round2(amount) > due) return { error: t("refund.tooMuch", { max: money(due, inv.currency) }) };
  return commit((d) => {
    const target = d.invoices.find((i) => i.id === id);
    if (!target) return { error: t("pay.notFound") };
    if (round2(amount) > Validation.refundDue(target)) return { error: t("refund.tooMuch", { max: money(Validation.refundDue(target), target.currency) }) };
    target.refunds = [...Validation.refundsOf(target), { id: uid(), amount: round2(amount), timestamp: new Date().toISOString(), reason: "refund" }];
    return { invoice: target };
  });
}

/* ---------- The Sell page while an invoice is edited ----------
   state.invoiceEdit = { id, returnTo, baseItems, tracked, stash, initial } marks the mode. state.sale IS the invoice being
   edited; the sale the person was preparing (and the preview they were looking at) wait in `stash` and come back afterwards.
   Nothing is saved, and no stock moves, until Save changes (or Cancel sale and refund, after a confirmation). */

// Opens the Sell page on a saved invoice. { error } when it can not be edited now.
function startEditInvoice(id) {
  state.previewReturn = null;
  const inv = state.invoices.find((i) => i.id === id);
  if (!inv) return { error: t("edit.gone") };
  if (!canWrite()) { const error = blockedMessage(); notify(error, "error"); return { error }; }
  if (state.invoiceEdit) {
    if (state.invoiceEdit.id === id) { showView("sell", { keepPreview: true }); return {}; }
    if (editDirty() && !confirm(t("edit.leaveConfirm"))) return { stayed: true };
    endEdit();
  }
  const sale = saleFromInvoice(inv);
  state.invoiceEdit = {
    id, returnTo: state.view === "invoices" ? "invoices" : "sell",
    base: structuredClone(inv),
    stash: { sale: state.sale, previewInvoice: state.previewInvoice, debtUi: state.debtUi },
    initial: "",
  };
  state.sale = sale;
  state.debtUi = { armed: false, dismissedKey: null, suggestions: [], suggestIndex: -1 };
  state.selectedId = null;
  $("search").value = "";
  loadSaleIntoForm(sale);
  state.invoiceEdit.initial = editSignature();
  showError("saleError", "");
  showError("addError", "");
  showView("sell", { keepPreview: true });
  return {};
}

// Closes the edit without saving: the sale the person was preparing comes back. (The caller shows the next screen.)
function endEdit() {
  const edit = state.invoiceEdit;
  if (!edit) return;
  state.invoiceEdit = null;
  state.sale = edit.stash.sale;
  // The invoice that was on show before the edit, as it is now (null when it no longer exists, for example after this edit deleted it).
  const shown = edit.stash.previewInvoice;
  state.previewInvoice = shown ? state.invoices.find((i) => i.id === shown.id) || null : null;
  state.debtUi = edit.stash.debtUi;
  loadSaleIntoForm(state.sale);
}

// The plan for what is typed now (for the live preview, the summary and Save).
function editPlan() {
  const edit = state.invoiceEdit;
  return planInvoiceEdit(state, edit.id, { sale: state.sale, base: edit.base });
}

// The corrected invoice as it would be saved (the preview): not saved, never stored.
function editPreviewInvoice() {
  const edit = state.invoiceEdit;
  const plan = editPlan();
  return plan.invoice || state.invoices.find((i) => i.id === edit.id) || null;
}

// The stock this edit would give back or take, one summary row per product (nothing while the edit has a problem).
function editStockRows(plan, row) {
  if (plan.error || !plan.stockChanges) return "";
  let html = "";
  for (const [productId, next] of plan.stockChanges) {
    const product = findProduct(productId);
    if (!product) continue;
    const change = Calc.cleanNumber(next - product.stock);
    if (change === 0) continue;
    html += row(t(change > 0 ? "edit.stockBack" : "edit.stockTaken"), `${productLabel(product)}: ${stockText(product, Math.abs(change))}`);
  }
  return html;
}

// Shows or hides what only an edited invoice has (the banner, Save / Cancel, the paid rows) and hides what only a new sale has.
function renderEditChrome() {
  const edit = state.invoiceEdit;
  const on = Boolean(edit);
  const inv = on ? state.invoices.find((i) => i.id === edit.id) : null;
  $("editBanner").hidden = !on;
  if (on && inv) {
    $("editHeading").textContent = t("edit.heading", { number: inv.invoiceNumber });
    const noteLines = [];
    if (Validation.isCancelled(inv)) noteLines.push(t("edit.reinstateNote"));
    if (toNumber(inv.tax) > 0) noteLines.push(t("edit.legacyTaxNote", { tax: money(toNumber(inv.tax), inv.currency) }));
    $("editNotes").hidden = noteLines.length === 0;
    $("editNotes").textContent = noteLines.join(" ");
  }
  for (const id of ["clearSale", "completeSale", "payInputRow", "saleReceiverRow", "salePayHint"]) $(id).hidden = on;
  for (const id of ["editCancel", "editSave", "editSavePrint", "editMoney"]) $(id).hidden = !on;
  if (on) renderEditMoney();
}

// The payments and refunds of the invoice being corrected. The list is rebuilt only when rows are added or removed (or the
// language changes), so the box being typed in is never replaced.
let editMoneyShape = "";
function renderEditMoney() {
  const lists = [["payments", state.sale.payments || []], ["refunds", state.sale.refunds || []]];
  const shape = JSON.stringify([I18n.language(), currencyUnit(), state.invoiceEdit.id, lists.map(([, rows]) => rows.map((r) => r.rowId))]);
  if (shape === editMoneyShape) return;
  editMoneyShape = shape;
  const field = (kind, row, name, type, label, extra = "") => `<input type="${type}" data-money="${kind}" data-row="${esc(row.rowId)}" data-money-field="${name}" value="${esc(row[name])}" aria-label="${esc(label)}" placeholder="${esc(label)}"${extra}>`;
  $("editMoney").innerHTML = lists.map(([kind, rows]) => (kind === "refunds" && !rows.length ? "" :
    `<h3>${esc(t(kind === "payments" ? "edit.payments" : "edit.refunds"))}</h3>` + rows.map((row) => `<div class="edit-money-row">` +
      field(kind, row, "amount", "number", t("edit.amount"), ' min="0" step="any"') +
      field(kind, row, "at", "datetime-local", t("edit.date")) +
      (kind === "payments" ? field(kind, row, "receivedBy", "text", t("pay.receivedBy"), ' maxlength="80"') : "") +
      `<button type="button" class="btn small danger" data-money-remove="${kind}" data-row="${esc(row.rowId)}">${esc(t("common.remove"))}</button></div>`).join(""))).join("") +
    `<button type="button" class="btn small" data-money-add="payments">${esc(t("edit.addPayment"))}</button>`;
}

// One saved return the correction changes, in words.
function returnChangeText(change) {
  return change.after == null
    ? t("edit.returnRemoved", { number: change.number, before: money(change.before) })
    : t("edit.returnRevised", { number: change.number, before: money(change.before), after: money(change.after) });
}

// The summary of the sale on screen while an invoice is edited: the corrected totals, what is already paid, what remains, the
// refund due, the status after the edit and the stock this would move. Also decides whether Save is possible.
function renderEditTotals() {
  const edit = state.invoiceEdit;
  const saved = state.invoices.find((i) => i.id === edit.id);
  if (!saved) return;
  const plan = editPlan();
  const shown = plan.invoice || saved;
  const pay = paymentInfo(shown);
  const cur = shown.currency;
  const row = (label, value, cls) => `<div${cls ? ` class="${cls}"` : ""}><span>${esc(label)}</span><span>${esc(value)}</span></div>`;
  $("tSubtotal").textContent = money(toNumber(shown.subtotal), cur);
  $("tDiscount").textContent = money(toNumber(shown.discount), cur);
  // Only an invoice saved while tax still existed has a tax amount to show; it keeps adding up until its figures are corrected.
  $("tTaxRow").hidden = toNumber(shown.tax) <= 0;
  $("tTax").textContent = money(toNumber(shown.tax), cur);
  const fee = Validation.deliveryFeeOf(shown);
  $("tDeliveryRow").hidden = fee <= 0;
  $("tDelivery").textContent = money(fee, cur);
  $("tTotalLabel").textContent = I18n.t(pay.carried > 0 ? "sell.totalPurchase" : plan.deleted ? "edit.originalTotal" : "edit.newDue");
  $("tTotalRow").classList.toggle("grand", pay.carried <= 0);
  $("tTotal").textContent = money(round2(toNumber(shown.total) + fee), cur);   // the final total: products + delivery fee
  $("tCarriedRow").hidden = pay.carried <= 0;
  $("tCarried").textContent = money(pay.carried, cur);
  $("tDueRow").hidden = pay.carried <= 0;
  $("tDue").textContent = money(pay.due, cur);
  $("tRemainingLabel").textContent = t("edit.remainingAfter");
  $("tRemaining").textContent = money(pay.remaining, cur);
  // Paid MORE than the new amount due: the customer is owed the difference. It is shown, and only recorded when handed back.
  $("tEditRows").innerHTML =
    (plan.deleted ? row(t("edit.cancelNotice"), "", "edit-warn") : "") +
    row(t("edit.paid"), money(pay.paid, cur)) +
    (pay.credited > 0 ? row(t("ret.creditApplied"), money(pay.credited, cur)) : "") +
    (pay.refunded > 0 && !plan.deleted ? row(t("inv.refunded"), money(pay.refunded, cur)) : "") +
    (plan.deleted ? row(t("edit.refundNow"), money(plan.refund, cur), "due edit-warn") : pay.refundDue > 0 ? row(t("edit.refundDue"), money(pay.refundDue, cur), "due edit-warn") : "") +
    (plan.deleted ? "" : row(t("edit.statusAfter"), pay.status)) +
    (plan.returnChanges || []).map((change) => `<div class="edit-warn"><span>${esc(returnChangeText(change))}</span></div>`).join("") +
    editStockRows(plan, row);
  const bad = Boolean(plan.error);
  showError("saleError", plan.error || "");
  $("editSave").disabled = bad;
  $("editSavePrint").disabled = bad || Boolean(plan.deleted);
  $("editSave").textContent = t(plan.deleted ? "edit.cancelSaleBtn" : "edit.save");
  $("editSave").classList.toggle("danger", Boolean(plan.deleted));
}

// Where the person goes when the edit ends: back to the saved invoice (after a save), or to where they came from.
function leaveEdit(id, saved) {
  const edit = state.invoiceEdit;
  const returnTo = edit ? edit.returnTo : "invoices";
  endEdit();
  if (saved) viewInvoice(id);
  else if (returnTo === "invoices") showView("invoices");
  else showView("sell", { keepPreview: true });
}

function cancelInvoiceEdit() {
  const edit = state.invoiceEdit;
  if (!edit) return { ignored: true };
  if (editDirty() && !confirm(t("edit.leaveConfirm"))) return { stayed: true };
  leaveEdit(edit.id, false);
  return { cancelled: true };
}

// Save changes: ONE transaction for the invoice and the stock (see applyInvoiceEdit). On any problem nothing is changed and
// the screen stays open with what was typed. With every product removed it DELETES the invoice (the rollback), after a confirmation
// that says what comes back to stock and what is refunded; declining it changes nothing.
function saveInvoiceEdit(options = {}) {
  return guard(async () => {
    const edit = state.invoiceEdit;
    if (!edit) return;
    const plan = editPlan();
    if (plan.error) {
      showError("saleError", plan.error);
      notify(plan.error, "error");
      return;
    }
    const input = { sale: structuredClone(state.sale), base: edit.base };
    if (plan.deleted) {
      const inv = state.invoices.find((i) => i.id === edit.id);
      const question = t("edit.cancelConfirm", {
        number: inv.invoiceNumber, total: money(round2(toNumber(inv.total) + Validation.deliveryFeeOf(inv)), inv.currency),
        paid: money(Validation.netPaid(inv), inv.currency), refund: money(plan.refund, inv.currency),
        stock: plan.stock.length ? rollbackStockList(plan) : t("rollback.noStockShort"),
      }) + (plan.deliveryFee > 0 ? "\n" + t("rollback.feeNote", { fee: money(plan.deliveryFee, inv.currency) }) : "");
      if (!confirm(question)) return;   // nothing was changed
      input.confirmedRefund = plan.refund;
    } else if (plan.returnChanges && plan.returnChanges.length) {
      // Saved returns change with this correction: say which and how before anything is written.
      if (!confirm([t("edit.returnsChange"), ...plan.returnChanges.map(returnChangeText)].join("\n"))) return;
    }
    const r = await commit((d) => applyInvoiceEdit(d, edit.id, input));
    if (r.error) {
      showError("saleError", r.error);
      notify(r.error, "error");
      return;
    }
    if (r.deleted) {
      // The invoice is gone: back to where the edit came from (not to its preview), with the lists, totals and stock drawn again.
      leaveEdit(edit.id, false);
      onDebtDataChanged();
      notify(rollbackMessage(r));
      return;
    }
    const number = (state.invoices.find((i) => i.id === edit.id) || {}).invoiceNumber || "";
    leaveEdit(edit.id, true);
    if (r.skip) notify(t("edit.nothingChanged", { number }));
    onDebtDataChanged();
    // Save and print: the invoice is already saved above, and the print is of that saved invoice (never of the screen's typed values).
    if (options.print) {
      const saved = state.invoices.find((i) => i.id === edit.id);
      if (saved) choosePrintDocument((docs) => {
        try {
          printDocuments(saved, docs);
        } catch (e) {
          notify(t("edit.printFailed", { number }), "error");
        }
      }, { invoice: saved });
    }
  });
}


// The recipient of each saved payment, editable. Left alone while one of its fields is being typed in.
function renderReceiverEdits() {
  const box = $("receiverEdits"), inv = state.invoiceEdit ? null : state.previewInvoice;
  if (!box?.contains) return;
  if (state.invoiceEdit) { box.hidden = true; return; }
  if (box.contains(document.activeElement)) return;
  const list = (inv && inv.payments) || [];
  box.hidden = !list.length;
  box.innerHTML = list.map((p, i) => `<label class="receiver-edit"><span>${esc(formatDateTime(p.timestamp))} · ${esc(money(p.amount, inv.currency))}</span><input type="text" maxlength="80" data-pay="${i}" placeholder="${esc(t("pay.receivedBy"))}" value="${esc(p.receivedBy || "")}"></label>`).join("");
}

function viewInvoice(id) {
  const inv = state.invoices.find((i) => i.id === id);
  if (!inv) return;
  state.previewInvoice = inv; state.previewReturn = null;
  state.newReceiver = ""; state.receiverDraft = null;
  $("payAmount").value = "";
  $("payReceiver").value = "";
  showError("payError", "");
  $("collectNote").value = "";
  showError("collectError", "");
  showView("sell", { keepPreview: true });
}

// Only a saved, open invoice with goods still to hand over has a Bon de retrait.
const hasCollection = (inv) => Boolean(inv && state.invoices.some((i) => i.id === inv.id) && !Validation.isCancelled(inv) && Validation.deliveryDetail(inv).toCollect.length);

// Puts the collection document in the page as the thing to be printed.
function showCollectionPage(inv) {
  $("collectionPrint").innerHTML = collectionHtml(inv);
  document.body.dataset.printing = "collection";
}

// Prints the collection document of an invoice: only what is still to collect, with no prices and no amounts.
function printCollection(invoiceId, title) {
  const inv = state.invoices.find((i) => i.id === invoiceId);
  if (!inv || !Validation.deliveryDetail(inv).toCollect.length) return;
  const original = document.title;
  showCollectionPage(inv);
  document.title = title || Validation.collectionNumber(inv);
  window.addEventListener("afterprint", () => {
    document.title = original;
    delete document.body.dataset.printing;
  }, { once: true });
  window.print();
}

/* ---------- Which documents to print ----------
   Asked before every print (and Save) of an invoice, old or new, with the delivery note ticked every time. Any of the delivery
   note, the invoice and the Bon de retrait can be ticked; each one is printed (or saved) as a document of its own. The answer
   is only kept while that print runs: nothing about it is stored, so the saved invoice never changes.
   A print that bypasses the question (the browser's own menu) produces the delivery note. */
let printAsk = null;    // set while the question is open: a second request is ignored
let printNext = null;   // set between two documents, while the person is asked to print the next one

const DOC_BOXES = [["delivery", "printDocDelivery"], ["invoice", "printDocInvoice"], ["collection", "printDocCollection"]];
const DOC_LABEL = { delivery: "printDoc.delivery", invoice: "printDoc.invoice", collection: "printDoc.collection" };
const tickedDocs = () => DOC_BOXES.filter(([, id]) => $(id).checked && !$(id).disabled).map(([doc]) => doc);
const syncPrintConfirm = () => { $("printDocConfirm").disabled = !tickedDocs().length; };

// `invoice` is the one being printed (by default the one on screen): it decides whether there is anything to collect.
function choosePrintDocument(run, { saving = false, invoice } = {}) {
  const dialog = $("printDocDialog");
  if (typeof dialog.showModal !== "function") { run(["delivery"]); return; }   // no <dialog>: print the default
  if (printAsk || printNext) return;
  const inv = invoice || previewedInvoice();
  const collect = hasCollection(inv);
  $("printDocDelivery").checked = true;
  $("printDocInvoice").checked = false;
  $("printDocCollection").checked = false;
  $("printDocCollection").disabled = !collect;
  // Why the Bon de retrait can't be ticked, in words.
  const saved = Boolean(inv && state.invoices.some((i) => i.id === inv.id));
  $("printDocCollectionNote").textContent = collect ? "" : t(saved ? "printDoc.nothingToCollect" : "printDoc.saveFirst");
  syncPrintConfirm();
  // Saving to a file also asks for its format; PDF is selected every time.
  $("exportFormat").hidden = !saving;
  $("formatPdf").checked = true;
  $("formatPng").checked = false;
  $("printDocTitle").textContent = t(saving ? "export.title" : "printDoc.title");
  $("printDocConfirm").textContent = t(saving ? "export.save" : "printDoc.print");
  printAsk = { run };
  dialog.showModal();
  $("printDocDelivery").focus();
}

function answerPrintDocument(confirmed) {
  const ask = printAsk;
  if (!ask) return;
  const docs = tickedDocs();
  if (confirmed && !docs.length) return;   // nothing ticked: the question stays
  const format = $("formatPng").checked ? "png" : "pdf";
  printAsk = null;
  $("printDocDialog").close();
  try {
    if (confirmed) ask.run(docs, format);
  } finally {
    resumeBackup();
  }
}

// Prints the ticked documents one after the other, each as its own print job (so "print to PDF" makes one file each). Between
// two of them the person presses one button: a page that prints again by itself can be silently ignored by the browser.
// Returns nothing; a print dialog that can not open throws, as printInvoice does.
function printDocuments(invoice, docs) {
  const id = invoice ? invoice.id : (previewedInvoice() || {}).id;
  const current = () => state.invoices.find((i) => i.id === id);
  const several = docs.length > 1 && typeof $("printNextDialog").showModal === "function";
  const step = (index) => {
    const doc = docs[index];
    const after = () => { setTimeout(() => askNextPrint(docs, index + 1, () => step(index + 1)), 0); };
    const follows = several && index + 1 < docs.length;
    if (follows) window.addEventListener("afterprint", after, { once: true });
    try {
      if (doc === "collection") printCollection(id, docFileName(current(), doc));
      else printInvoice(invoice ? current() : undefined, doc);
    } catch (e) {
      if (follows && typeof window.removeEventListener === "function") window.removeEventListener("afterprint", after);
      throw e;
    }
  };
  if (several || docs.length === 1) step(0);
  else docs.forEach((_, index) => step(index));
}

function askNextPrint(docs, index, run) {
  printNext = { run };
  $("printNextTitle").textContent = t("printNext.title", { n: index + 1, total: docs.length });
  $("printNextName").textContent = t(DOC_LABEL[docs[index]]);
  $("printNextDialog").showModal();
  $("printNextPrint").focus();
}

function answerNextPrint(confirmed) {
  const next = printNext;
  if (!next) return;
  printNext = null;
  $("printNextDialog").close();
  try {
    if (confirmed) next.run();
  } catch (e) {
    notify(t("printNext.failed"), "error");
  } finally {
    resumeBackup();
  }
}

// Ctrl+P / Cmd+P on the Sell page (where the invoice is on screen) asks the same question as the Print button.
function onPrintShortcut(e) {
  const isP = /^p$/i.test(e.key) || (e.code === "KeyP" && !/^[a-z]$/i.test(e.key));   // the second: non-Latin keyboards
  if (!isP || !(e.ctrlKey || e.metaKey) || e.altKey || e.shiftKey) return;
  // An invoice opened from the Invoices list (the eye) is the one Ctrl+P is about.
  // (The view a double click on the Sell preview opens belongs to the Sell page and is handled below.)
  const viewed = state.view === "invoices" && PreviewZoomOpen() && state.invoices.find((i) => i.id === viewedInvoiceId);
  if (viewed) {
    e.preventDefault();
    if (printAsk || document.querySelector("dialog[open]")) return;
    PreviewZoom.close();
    choosePrintDocument((docs) => printDocuments(viewed, docs), { invoice: viewed });
    return;
  }
  if (state.view !== "sell" || state.invoiceEdit) return;
  e.preventDefault();
  if (printAsk || document.querySelector("dialog[open]")) return;
  if (ReturnsUI.showing()) { ReturnsUI.print(); return; }
  choosePrintDocument((docs) => printDocuments(undefined, docs));
}

// Prints at once, as the given document. The screens call choosePrintDocument, which ends here.
function printInvoice(invoice, docType = "delivery") {
  if (invoice) {
    ReturnsUI.leave();   // an invoice asked for by name is printed, not a return
    state.previewInvoice = invoice; state.previewReturn = null;
    renderInvoice();
  }
  // The document title becomes the suggested file name when saving as PDF.
  const original = document.title;
  document.title = docFileName(state.previewInvoice || draftInvoice(), docType);
  state.printDoc = docType;
  const restore = () => { document.title = original; state.printDoc = null; };
  window.addEventListener("afterprint", restore, { once: true });
  try {
    window.print();
  } catch (e) {
    // The print dialog could not open (blocked by the browser): put the title back and let the caller say so.
    if (typeof window.removeEventListener === "function") window.removeEventListener("afterprint", restore);
    restore();
    throw e;
  }
}

/* ==========================================================================
   RENDERING
   ========================================================================== */

/* ==========================================================================
   STORE LOGO
   ========================================================================== */

function renderLogoSetting() {
  const logo = state.settings.logo;
  $("logoPreview").innerHTML = logo ? `<img src="${esc(logo)}" alt="${esc(t("logo.alt"))}">` : `<span class="muted small">${esc(t("logo.none"))}</span>`;
  $("removeLogo").disabled = !logo;
}

async function saveLogo(dataUrl) {
  const r = await commit((d) => { d.settings.logo = dataUrl; });
  if (r.error) {
    showError("logoError", r.error);
    notify(r.error, "error");
    return;
  }
  renderLogoSetting();
  renderInvoice();
}

// Reads a PNG, shrinks it to fit LOGO_MAX_W x LOGO_MAX_H (never enlarges, keeps transparency) and saves it.
function chooseLogo(file) {
  showError("logoError", "");
  if (!file) return;
  if (file.type !== "image/png" && !/\.png$/i.test(file.name)) { showError("logoError", t("logo.pickPng")); return; }
  const reader = new FileReader();
  reader.onerror = () => showError("logoError", t("storage.fileUnreadable"));
  reader.onload = () => {
    const img = new Image();
    img.onerror = () => showError("logoError", t("logo.badPng"));
    img.onload = () => {
      const scale = Math.min(1, LOGO_MAX_W / img.naturalWidth, LOGO_MAX_H / img.naturalHeight);
      const canvas = document.createElement("canvas");
      canvas.width = Math.max(1, Math.round(img.naturalWidth * scale));
      canvas.height = Math.max(1, Math.round(img.naturalHeight * scale));
      canvas.getContext("2d").drawImage(img, 0, 0, canvas.width, canvas.height);
      saveLogo(canvas.toDataURL("image/png"));
    };
    img.src = reader.result;
  };
  reader.readAsDataURL(file);
}

/* ---- Logo size: the width and height (cm) of the logo box, saved separately for A4 and for A5 ----
   The two fields in Settings show the size of the paper size chosen under "Invoice paper size"; choosing the other paper size shows its
   size instead. What is saved is   settings.logoSize = { A4: { width, height }, A5: { width, height } }   (see Validation.logoSizeOf).
   The invoice (live preview and print) takes the size from two css variables, so both always show the same size, in real centimetres. */

// Tells the stylesheet the logo size of the paper size in use.
function applyLogoSize() {
  const size = Validation.logoSizeOf(state.settings, state.settings.paper);
  setLogoBoxCss(size);
}

function setLogoBoxCss(size) {
  const style = document.documentElement.style;
  style.setProperty("--logo-w", size.width + "cm");
  style.setProperty("--logo-h", size.height + "cm");
}

// Shows the saved size of the paper size in use in the two fields. A field that is being typed in is left alone (unless `force`).
function renderLogoSizeSetting(force) {
  const paper = state.settings.paper;
  const size = Validation.logoSizeOf(state.settings, paper);
  $("logoSizeTitle").textContent = t("settings.logoSizeTitle", { paper });
  for (const [id, value] of [["logoWidth", size.width], ["logoHeight", size.height]]) {
    if (!force && document.activeElement === $(id)) continue;
    $(id).value = String(value);
  }
}

// What the two fields hold now: { width, height }, or null when either is empty, not a number or outside the limits.
function readLogoSizeFields() {
  const width = Validation.parseLogoLength($("logoWidth").value);
  const height = Validation.parseLogoLength($("logoHeight").value);
  return width === null || height === null ? null : { width, height };
}

// Saves the size of ONE paper size (the other one is carried over untouched) with the other settings.
async function saveLogoSize(paper, size) {
  const r = await commit((d) => {
    const sizes = Validation.cleanLogoSizes(d.settings.logoSize);
    if (sizes[paper].width === size.width && sizes[paper].height === size.height) return { skip: true };
    d.settings.logoSize = { ...sizes, [paper]: { width: size.width, height: size.height } };
  });
  if (r.error) {
    showError("logoError", r.error);
    notify(r.error, "error");
    applyLogoSize();
    renderLogoSizeSetting(true);
    return;
  }
  applyLogoSize();
  renderInvoice();   // the preview (and so the page layout of the print) uses the new size at once
}

// A size typed but not saved yet (it is saved a moment after the last key, or at once when the field is left).
let logoSizePending = null;
let logoSizeTimer = null;
function flushLogoSize() {
  if (logoSizeTimer) { clearTimeout(logoSizeTimer); logoSizeTimer = null; }
  const pending = logoSizePending;
  logoSizePending = null;
  return pending ? saveLogoSize(pending.paper, pending.size) : Promise.resolve();
}

// Typing: a usable size is shown at once and saved shortly after; while the text is not (yet) a usable size nothing happens.
function onLogoSizeInput() {
  showError("logoError", "");
  const size = readLogoSizeFields();
  if (!size) return;
  logoSizePending = { paper: state.settings.paper, size };
  setLogoBoxCss(size);
  if (logoSizeTimer) clearTimeout(logoSizeTimer);
  logoSizeTimer = setTimeout(() => { logoSizeTimer = null; flushLogoSize(); }, 300);
}

// A field was left (or Enter / the arrows were used): a usable size is saved now; anything else is refused and the saved size comes back.
function onLogoSizeChange() {
  const size = readLogoSizeFields();
  if (!size) {
    logoSizePending = null;
    if (logoSizeTimer) { clearTimeout(logoSizeTimer); logoSizeTimer = null; }
    showError("logoError", t("logo.sizeInvalid", { min: Validation.LOGO_SIZE_MIN, max: Validation.LOGO_SIZE_MAX }));
    applyLogoSize();
    renderLogoSizeSetting(true);
    return Promise.resolve();
  }
  showError("logoError", "");
  logoSizePending = { paper: state.settings.paper, size };
  return flushLogoSize();
}

const lowLimit = (p) => (p.lowStockThreshold != null ? p.lowStockThreshold : LOW_STOCK);

function stockBadge(stock, limit = LOW_STOCK) {
  if (stock <= 0) return ` <span class="badge out">${esc(t("stock.out"))}</span>`;
  if (stock <= limit) return ` <span class="badge low">${esc(t("stock.low"))}</span>`;
  return "";
}

function renderResults() {
  const box = $("results");
  const query = $("search").value;

  if (state.products.length === 0) {
    state.results = [];
    box.innerHTML =
      `<div class="empty"><p><strong>${esc(t("results.none"))}</strong></p>` +
      `<p class="muted">${esc(t("results.addFirst"))}</p>` +
      `<div class="actions"><button type="button" class="btn primary" data-action="goto-add">${esc(t("stock.addProductBtn"))}</button>` +
      `<button type="button" class="btn" data-action="demo">${esc(t("settings.loadDemo"))}</button></div></div>`;
    return;
  }

  state.results = findMatches(query);
  if (!query.trim()) { box.innerHTML = ""; return; }   // nothing typed: no list
  if (state.results.length === 0) {
    box.innerHTML = `<div class="empty"><p class="muted">${esc(t("results.noMatch", { query }))}</p></div>`;
    return;
  }

  // A short query such as "e" matches most of a big catalogue: only the first matches are drawn, the rest as the list is
  // scrolled to its end (loadMoreResults). The selected product is always among the rows drawn, so the arrow keys can reach any.
  const windowed = typeof IntersectionObserver === "function";
  if (resultsWindow.query !== query) { resultsWindow.query = query; resultsWindow.shown = RESULTS_FIRST; }
  const selectedAt = state.results.findIndex((p) => p.id === state.selectedId);
  resultsWindow.shown = windowed ? Math.min(state.results.length, Math.max(resultsWindow.shown, selectedAt + 1)) : state.results.length;
  box.innerHTML = state.results.slice(0, resultsWindow.shown).map(resultRowHtml).join("");

  const selected = box.querySelector('[aria-selected="true"]');
  if (selected) selected.scrollIntoView({ block: "nearest" });
}

const RESULTS_FIRST = 40;
const RESULTS_MORE = 40;
const resultsWindow = { query: null, shown: RESULTS_FIRST };

// One row of the product picker.
function resultRowHtml(shelf) {
  const p = stockShown(shelf);   // while an invoice is edited, what it already holds is available again
  const meta = [productDetails(p), p.sku, p.category].filter(Boolean).join(", ");
  const stock = esc(p.stock <= 0 ? t("stock.out") : p.stock <= lowLimit(p) ? t("stock.lowN", { n: stockLabel(p) }) : t("stock.n", { n: stockLabel(p) }));
  return `<div class="result" role="option" data-id="${esc(p.id)}" aria-selected="${p.id === state.selectedId}">` +
    `<div><div>${esc(productLabel(p))}</div>${meta ? `<div class="meta">${esc(meta)}</div>` : ""}</div>` +
    `<div class="price">${esc(priceLabel(p))}</div>` +
    `<div class="stock${p.stock <= 0 ? " out" : p.stock <= lowLimit(p) ? " low" : ""}">${stock}</div></div>`;
}

// The picker was scrolled near its end: draw the next matches.
function loadMoreResults() {
  if (resultsWindow.shown >= state.results.length) return;
  const box = $("results");
  if (box.scrollHeight - box.scrollTop - box.clientHeight > 120) return;
  const next = Math.min(state.results.length, resultsWindow.shown + RESULTS_MORE);
  box.insertAdjacentHTML("beforeend", state.results.slice(resultsWindow.shown, next).map(resultRowHtml).join(""));
  resultsWindow.shown = next;
}

function renderSelected() {
  const p = stockShown(findProduct(state.selectedId));
  $("selectedInfo").innerHTML = p
    ? `<strong>${esc(productLabel(p))}</strong>` +
      (productDetails(p) ? `<span>${esc(productDetails(p))}</span>` : "") +
      (p.stock > 0 ? `<span>${esc(t("stock.n", { n: stockLabel(p) }))}</span>` : `<span class="out">${esc(t("stock.out"))}</span>`) +
      (p.stock > 0 && p.stock <= lowLimit(p) ? `<span class="low">${esc(t("stock.low"))}</span>` : "") +
      `<span>${esc(t("selected.price", { price: priceLabel(p) }))}</span>` +
      boxPriceNote(p) +
      purchaseInfo(p)
    : `<span class="none">${esc(t("selected.none"))}</span>`;
  syncAddUnit(p);
}

// What the product was last bought for, read from the supplier purchase records (nothing is typed here and nothing is
// saved): "Purchase price: 450 DA / m²" and the supplier of that purchase, in the unit it was bought in. Informational
// only: it never reaches the selling price, the sale line, the stock or the invoice, and it never stops a sale.
function purchaseInfo(p) {
  const last = Purchases.latestPurchasePrice(state, p.id);
  if (!last) return `<span class="purchase-info none">${esc(t("selected.noPurchase"))}</span>`;
  return `<span class="purchase-info">${esc(t("selected.purchase", { price: money(last.unitPrice), unit: unitLabel(last.unit, 1) }))}` +
    (last.supplierName ? ` · ${esc(t("selected.supplier", { name: last.supplierName }))}` : "") + `</span>`;
}

// Can this product be added to a sale in this unit? ("" when yes, otherwise the reason.)
function unitProblem(product, unit) {
  return Calc.checkSellable(product, unit).error || "";
}

// The unit list on the Sell page: units this product can't be sold in are greyed out (with the reason),
// and a newly selected product starts on the unit its price is per (boxes for a per-m² price).
function syncAddUnit(p) {
  const select = $("addUnit");
  const options = Array.from(select.options || []);
  for (const opt of options) {
    const problem = p ? unitProblem(p, opt.value) : "";
    opt.disabled = Boolean(problem);
    opt.title = problem;
  }
  if (p && (state.addUnitFor !== p.id || options.some((o) => o.value === select.value && o.disabled))) {
    const wanted = Calc.defaultSellingUnit(p);
    const pick = options.find((o) => o.value === wanted && !o.disabled) || options.find((o) => !o.disabled);
    if (pick) select.value = pick.value;
  }
  state.addUnitFor = p ? p.id : null;
}

// "Box: 1,152 DA" for a tile priced per m², so the cashier sees what one box costs.
function boxPriceNote(p) {
  // Not needed when the box has a price of its own (it is in the price list already) or the main price is per box.
  const main = Calc.getSellingPrices(p)[0];
  if (!main || main.unit === "box" || Calc.getExplicitPrice(p, "box") !== null || !p.coveragePerBox) return "";
  const box = Calc.getUnitPrice(p, "box");
  return box.error ? "" : `<span>${esc(t("selected.box", { price: money(box.value) }))}</span>`;
}

function unitOptions(selected, product) {
  return SALE_LINE_UNITS.map((u) => {
    const problem = product && u !== selected ? lineUnitProblem(product, u) : "";
    return `<option value="${u}"${u === selected ? " selected" : ""}${problem ? ` disabled title="${esc(problem)}"` : ""}>${esc(unitLabel(u))}</option>`;
  }).join("");
}

// "DA/m²", "DA/piece", "DA/box": what the unit price typed on a sale line is for: the unit the product is priced in,
// which is not always the unit it is sold in.
function linePriceUnit(item) {
  if (isCustomItem(item)) return t("sell.priceUnit", { currency: displayCurrency(), unit: item.unit || "" });   // the unit as typed
  const unit = unitLabel(item.priceUnit || item.sellingUnit, 1).toLowerCase();
  return t("sell.priceUnit", { currency: displayCurrency(), unit });
}

// Shows the product's own price and unit from Stock under the price input: "Product price: 1,150 DA / m²".
// A price typed for this sale says so and shows the saved one. Old products without a price unit show nothing.
function priceNote(item) {
  if (isCustomItem(item)) return "";   // there is no catalogue price to compare with
  const p = findProduct(item.productId);
  const priced = p ? Calc.getUnitPrice(p, item.sellingUnit) : null;
  if (!priced || priced.error) return "";
  // A line of the invoice being edited keeps its saved price: say so when today's catalogue price is different.
  if (item.fromInvoice && !item.priceOverridden) {
    const same = priced.priceUnit === item.priceUnit && round2(priced.basePrice) === round2(item.unitPrice);
    return same || priced.legacy ? "" : t("edit.savedPriceNote", { price: money(priced.basePrice), priceUnit: unitLabel(priced.priceUnit) });
  }
  if (item.priceOverridden) return t("sell.customPrice", { price: `${numberFormat.format(displayAmount(item.listPrice))} ${linePriceUnit(item)}` });
  if (priced.legacy) return "";
  return t("sell.priceNote", { price: money(priced.basePrice), priceUnit: unitLabel(priced.priceUnit) });
}

// Under the quantity: what the line is billed for when that is counted in another unit than the one sold, and how the
// two relate: "Billed: 9 m² · 1 Box = 1.22 m²". Nothing when the price is for the unit sold.
function qtyNote(item) {
  if (isCustomItem(item)) return "";   // a custom line is billed for what it says: no conversion
  const unit = item.priceUnit || item.sellingUnit;
  if (!Calc.isUnit(unit) || unit === item.sellingUnit || item.priceQty == null) return "";
  const p = item.fromInvoice ? item.orig : findProduct(item.productId);   // a saved line converts with what it was sold with
  const factor = p ? Calc.getUnitFactor(p, item.sellingUnit, unit) : null;
  if (!factor || factor.error) return "";
  return t("sell.billedNote", {
    qty: numberFormat.format(item.priceQty),
    unit: unitLabel(unit, item.priceQty),
    sellUnit: unitLabel(item.sellingUnit, 1),
    factor: numberFormat.format(factor.value),
    factorUnit: unitLabel(unit, factor.value),
  });
}

// What an invoice line shows in its Price column, from the line's own saved details (never from the
// product's current data): the product's price and the unit it is priced per, plus the quantity sold
// expressed in that unit when it differs ("2 Boxes" -> "2.88 m²"). { price, unit, qtyInPriceUnit }
// A line whose price was typed by hand, or an old line without a price unit, shows the price that was
// really charged, per unit sold.
function invoiceLinePrice(item) {
  const charged = { price: item.unitPrice, unit: item.unitPriceUnit || item.sellingUnit || null, qtyInPriceUnit: null };
  // A line that saved the price it was charged per price unit shows exactly that: 1,400 per m², with the m² the boxes contain,
  // never a price per box worked out from them.
  if (item.chargedPrice != null && Number.isFinite(Number(item.chargedPrice)) && Calc.isUnit(item.priceUnit) && item.priceUnit !== item.sellingUnit) {
    // The quantity in the price unit follows the quantity sold, from the coverage saved on the line itself (never the product's
    // current one), so the two can't disagree. suppliedArea, saved with the sale, is only the fallback.
    const converted = Calc.convertQuantity(item.qty, item.sellingUnit, item.priceUnit, item);
    const saved = item.suppliedArea != null && Number.isFinite(Number(item.suppliedArea)) ? Number(item.suppliedArea) : null;
    return { price: Number(item.chargedPrice), unit: item.priceUnit, qtyInPriceUnit: converted.error ? saved : converted.value };
  }
  if (item.priceOverridden || !Calc.isUnit(item.priceUnit)) return charged;
  const base = Number(item.productPrice);
  if (item.productPrice == null || !Number.isFinite(base) || base < 0) return charged;
  // The product's price is only shown when it really is the price charged: worked out again from this
  // line's own saved details, it must give the saved unit price. Otherwise the charged price is shown.
  const perSoldUnit = !item.sellingUnit || item.sellingUnit === item.priceUnit
    ? { value: 1 }
    : Calc.convertQuantity(1, item.sellingUnit, item.priceUnit, item);
  if (perSoldUnit.error || Math.abs(Calc.roundMoney(base * perSoldUnit.value) - toNumber(item.unitPrice)) > 0.005) return charged;
  if (!item.sellingUnit || item.sellingUnit === item.priceUnit) return { price: base, unit: item.priceUnit, qtyInPriceUnit: null };
  const converted = Calc.convertQuantity(item.qty, item.sellingUnit, item.priceUnit, item);
  if (converted.error) return charged;
  return { price: base, unit: item.priceUnit, qtyInPriceUnit: converted.value };
}

// "5 Boxes to collect later" under a partial line.
function collectLaterText(item) {
  return t("sell.collectLater", { n: qtyText(Calc.cleanNumber(Math.max(0, item.qty - deliverNowQty(item))), item.sellingUnit) });
}

// One row of the current sale for a custom item. It has the same cells and hooks as a product row (quantity, price, line total, remove)
// so the live refresh treats it alike, but it shows no stock, no unit list and no "deliver later" box: it is not in the inventory.
function customSaleRowHtml(item, label) {
  const name = item.name;
  return `<tr data-id="${esc(item.lineId)}" data-type="custom">` +
    `<td class="sale-product"${label("col.product")}><div class="sale-name">${esc(name)}</div>` +
    (item.note ? `<div class="muted small custom-note">${esc(item.note)}</div>` : "") +
    `<div class="muted small custom-tag">${esc(t("sell.customNoStock"))}</div>` +
    `<div class="custom-row-actions"><button type="button" class="btn small" data-action="edit-custom" aria-label="${esc(t("sell.customEditAria", { name }))}">${esc(t("common.edit"))}</button></div>` +
    `<div class="error small" data-row-error></div></td>` +
    `<td class="num sale-qty"${label("col.qty")}><div class="qty-cell"><input class="qty-input" type="number" min="0" step="any" value="${item.qty}" data-field="qty" aria-label="${esc(t("sell.qtyAria", { name }))}">` +
    `<input class="unit-input" type="text" list="customUnitList" maxlength="${Validation.CUSTOM_UNIT_MAX}" value="${esc(item.unit)}" data-field="cunit" autocomplete="off" aria-label="${esc(t("sell.unitAria", { name }))}"></div>` +
    `<div class="muted small qty-note" data-qty-note></div></td>` +
    `<td class="num sale-price"${label("col.unitPrice")}><div class="price-cell"><input class="price-input" type="number" min="0" step="any" value="${item.unitPrice}" data-field="price" aria-label="${esc(t("sell.priceAria", { name, unit: linePriceUnit(item) }))}">` +
    `<span class="price-unit" data-price-unit>${esc(linePriceUnit(item))}</span></div>` +
    `<div class="muted small price-note" data-price-note></div></td>` +
    `<td class="num sale-total"${label("col.total")} data-line-total>${esc(money(Calc.calculateLineAmount(item)))}</td>` +
    `<td class="num sale-remove"><button type="button" class="btn small danger" data-action="remove" aria-label="${esc(t("sell.removeAria", { name }))}">${esc(t("common.remove"))}</button></td>` +
    `</tr>`;
}

function renderSale() {
  // In the app a new stock line starts as not delivered; stock leaves when goods are marked delivered.
  // A line added while a saved invoice is corrected starts the same way; the saved lines keep what they delivered.
  if (document.body?.dataset?.newSales === "hold")
    for (const i of state.sale.items) if (i.partial === undefined && !i.orig && !isCustomItem(i)) Object.assign(i, { partial: true, deliverNow: 0, deliverTouched: true });
  return keepFocus(renderSaleNow);
}

function renderSaleNow() {
  const body = $("saleBody");
  if (state.sale.items.some(isCustomItem)) renderCustomUnitList();   // the units offered while a custom line's unit is typed
  if (state.sale.items.length === 0) {
    body.innerHTML = `<tr class="empty-row"><td colspan="5">${esc(t("sell.empty"))}</td></tr>`;
  } else {
    // Each cell carries its column title (data-label) so a narrow screen can show the row as a stack (see .sale-table).
    const label = (key) => ` data-label="${esc(t(key))}"`;
    body.innerHTML = state.sale.items.map((item) => {
      if (isCustomItem(item)) return customSaleRowHtml(item, label);
      const p = findProduct(item.productId);
      // A line of the invoice being edited keeps the name it was saved with (as the invoice prints it).
      const name = item.orig ? invoiceItemLabel(item.orig) : p ? productLabel(p) : t("sell.deletedProduct");
      const whole = Calc.isWholeUnit(item.sellingUnit);
      const editing = Boolean(state.invoiceEdit);
      // "Deliver only part now": the customer takes some of the line now and collects the rest later (see deliverNowQty).
      const partialToggle = editing ? "" : `<label class="check partial-toggle"><input type="checkbox" data-field="partial"${item.partial ? " checked" : ""} aria-label="${esc(t("sell.partialAria", { name }))}"><span>${esc(t("sell.partialLabel"))}</span></label>`;
      // While a saved invoice is corrected every stock line shows what was delivered, and it can be changed.
      const delivered = deliverNowQty(item);
      const deliverCell = item.partial || editing
        ? `<div class="deliver-cell"><label class="muted small">${esc(t(editing ? "edit.delivered" : "sell.deliverNow"))}</label><input class="qty-input" type="number" min="0" step="${whole ? 1 : "any"}" value="${delivered}" data-field="deliver" aria-label="${esc(t(editing ? "edit.deliveredAria" : "sell.deliverAria", { name }))}"><span class="muted small">${esc(unitLabel(item.sellingUnit, delivered))}</span></div>` +
          `<div class="small collect-later" data-collect-later>${esc(collectLaterText(item))}</div>`
        : "";
      return `<tr data-id="${esc(item.lineId)}">` +
        `<td class="sale-product"${label("col.product")}><div class="sale-name">${esc(name)}</div><div class="muted small">${esc(t("sell.available", { n: p ? stockLabel(stockShown(p)) : 0 }))}</div>${partialToggle}<div class="error small" data-row-error></div></td>` +
        `<td class="num sale-qty"${label("col.qty")}><div class="qty-cell"><input class="qty-input" type="number" min="${whole ? 1 : 0}" step="${whole ? 1 : "any"}" value="${item.qty}" data-field="qty" aria-label="${esc(t("sell.qtyAria", { name }))}">` +
        `<select class="unit-select" data-field="unit" aria-label="${esc(t("sell.unitAria", { name }))}">${unitOptions(item.sellingUnit, p)}</select></div><div class="muted small qty-note" data-qty-note>${esc(qtyNote(item))}</div>${deliverCell}</td>` +
        `<td class="num sale-price"${label("col.unitPrice")}><div class="price-cell"><input class="price-input" type="number" min="0" step="any" value="${item.unitPrice}" data-field="price" aria-label="${esc(t("sell.priceAria", { name, unit: linePriceUnit(item) }))}">` +
        `<span class="price-unit" data-price-unit>${esc(linePriceUnit(item))}</span></div>` +
        `<div class="muted small price-note" data-price-note>${esc(priceNote(item))}</div></td>` +
        `<td class="num sale-total"${label("col.total")} data-line-total>${esc(money(Calc.calculateLineAmount(item)))}</td>` +
        `<td class="num sale-remove"><button type="button" class="btn small danger" data-action="remove" aria-label="${esc(t("sell.removeAria", { name }))}">${esc(t("common.remove"))}</button></td>` +
        `</tr>`;
    }).join("");
  }
  renderSaleDebts();
  renderTotals();
}

function renderTotals() {
  renderEditChrome();
  $("tEditRows").innerHTML = "";
  $("tRemainingLabel").textContent = t("sell.remaining");
  if (state.invoiceEdit) $("saleCreditRow").hidden = true;
  if (state.invoiceEdit) { renderEditTotals(); return; }
  $("editSave").classList.toggle("danger", false);
  const totals = calculateTotals(state.sale);
  const carried = saleCarried(state.sale);
  const fee = saleDeliveryFee(state.sale);
  const due = round2(totals.total + fee + carried);
  $("tSubtotal").textContent = money(totals.subtotal);
  $("tDiscount").textContent = money(totals.discount);
  $("tTaxRow").hidden = true;
  $("tDeliveryRow").hidden = fee <= 0;
  $("tDelivery").textContent = money(fee);
  // With debt carried forward the Total is the products only, followed by the carried debt and the total due.
  $("tTotalLabel").textContent = I18n.t(carried > 0 ? "sell.totalPurchase" : "sell.total");
  $("tTotalRow").classList.toggle("grand", carried <= 0);
  $("tTotal").textContent = money(round2(totals.total + fee));   // the final total: products + delivery fee
  $("tCarriedRow").hidden = carried <= 0;
  $("tCarried").textContent = money(carried);
  $("tDueRow").hidden = carried <= 0;
  $("tDue").textContent = money(due);
  const credit = saleCredit(state.sale);
  $("saleCreditRow").hidden = !(credit.available > 0);
  $("saleCreditLabel").textContent = t("ret.useCredit", { amount: money(credit.available) });
  $("tRemaining").textContent = money(Math.max(0, round2(due - credit.use - salePaid(state.sale, round2(due - credit.use)))));
  $("amountPaid").placeholder = "0";
}

// Updates totals, line totals and the preview without rebuilding the inputs (keeps focus).
function refreshLive() {
  if (!state.invoiceEdit) state.previewInvoice = state.previewReturn = null;
  $("saleBody").querySelectorAll("tr[data-id]").forEach((row) => {
    const item = findSaleItem(row.dataset.id);
    if (!item) return;
    row.querySelector("[data-line-total]").textContent = money(Calc.calculateLineAmount(item));
    row.querySelector("[data-price-note]").textContent = priceNote(item);
    row.querySelector("[data-qty-note]").textContent = qtyNote(item);
    row.querySelector("[data-price-unit]").textContent = linePriceUnit(item);
    const later = row.querySelector("[data-collect-later]");
    if (later) later.textContent = collectLaterText(item);
    const deliver = row.querySelector("input[data-field='deliver']");
    if (deliver && document.activeElement !== deliver) deliver.value = deliverNowQty(item);   // follows the quantity and the stock
  });
  renderTotals();
  schedulePreview();
}

// The preview of the invoice being prepared is the costliest part of a keystroke on the Sell page: the printed pages are laid out
// and measured. It is drawn right after the browser has shown the typed character (and once, if several keys came in the
// meantime), never before it. Anything that draws the preview itself (renderInvoice) also settles a drawing that was waiting.
// Without requestAnimationFrame (the test stand-in) it is drawn at once, as it always was.
let previewFrame = 0;
let previewTask = 0;
function schedulePreview() {
  if (typeof requestAnimationFrame !== "function") { renderInvoice(); return; }
  if (previewFrame || previewTask) return;
  previewFrame = requestAnimationFrame(() => {
    previewFrame = 0;
    previewTask = setTimeout(() => { previewTask = 0; renderInvoice(); }, 0);
  });
}
function cancelScheduledPreview() {
  if (previewFrame) { cancelAnimationFrame(previewFrame); previewFrame = 0; }
  if (previewTask) { clearTimeout(previewTask); previewTask = 0; }
}

// The invoice as separate pieces of markup. The preview on screen puts them together (invoiceHtml); the printed pages
// are laid out from the same pieces (buildPrintPages), so what is printed is what the preview shows.
function invoiceParts(inv, docType) {
  // Amounts are shown in the chosen unit (dinars or centimes): `cur` is the label of that unit, `amt` formats a stored amount
  // (dinars) as the number to show, `cash` as a number with its label. Quantities are never converted (`num`).
  const cur = displayCurrency(inv.currency || state.settings.currency);
  const biz = inv.business || Validation.businessSnapshot(state.settings);
  const cust = inv.customer || { name: WALK_IN, phone: "", address: "" };
  const num = (n) => numberFormat.format(toNumber(n));
  const amt = (n) => numberFormat.format(displayAmount(n));
  const cash = (n) => plainMoney(displayAmount(n), cur);
  const pct = (p) => (p ? ` (${numberFormat.format(p)}%)` : "");

  // Goods sold in several deliveries: each line shows what was handed over and what is still to collect. The quantity,
  // price and total of the line are always those of the sale.
  const delivery = Validation.deliveryDetail(inv);
  const rows = inv.items.length
    ? inv.items.map((i) => {
        // A custom line prints what it says: the name (and note), the quantity with its unit as typed, the unit price and the total.
        if (isCustomItem(i)) {
          const total = i.total != null ? i.total : Calc.calculateLineTotal(i.qty, i.unitPrice);
          return `<tr><td>${esc(invoiceItemLabel(i))}${invoiceItemTypeHtml(i)}</td><td class="num">${num(i.qty)}${i.unit ? ` ${esc(i.unit)}` : ""}</td><td class="num">${amt(i.unitPrice)}${i.unit ? ` <span class="inv-unit">/ ${esc(i.unit)}</span>` : ""}</td><td class="num">${amt(total)}</td></tr>`;
        }
        const shown = invoiceLinePrice(i);
        const inPriceUnit = shown.qtyInPriceUnit == null ? "" : `<div class="inv-sub">${num(shown.qtyInPriceUnit)} ${esc(unitLabel(shown.unit, shown.qtyInPriceUnit))}</div>`;
        return `<tr><td>${esc(invoiceItemLabel(i))}${invoiceItemSubHtml(i)}</td><td class="num">${num(i.qty)}${i.sellingUnit ? ` ${esc(unitLabel(i.sellingUnit, i.qty))}` : ""}${inPriceUnit}</td><td class="num">${amt(shown.price)}${shown.unit ? ` <span class="inv-unit">/ ${esc(unitLabel(shown.unit))}</span>` : ""}</td><td class="num">${amt(i.total != null ? i.total : Calc.calculateLineTotal(i.qty, i.unitPrice))}</td></tr>`;
      })
    : [`<tr><td colspan="4" class="none">${esc(t("inv.noItems"))}</td></tr>`];   // one row per product: a row is never split between two printed pages

  const pay = paymentInfo(inv);
  const cancelled = Validation.isCancelled(inv);
  const hasItems = inv.items.length > 0;
  // Optional delivery information: a section of its own and a line in the summary; the fee is part of the final total.
  // Nothing is shown (no section, no line) when the invoice has none. `inv.total` stays the products only.
  const deliveryInfo = Validation.deliveryInfoOf(inv);
  const deliveryFee = deliveryInfo ? deliveryInfo.fee : 0;
  const purchaseTotal = round2(toNumber(inv.total) + deliveryFee);
  const deliveryBlock = deliveryInfo
    ? `<section class="inv-delivery"><h3>${esc(t("inv.deliveryHeading"))}</h3><div class="inv-delivery-lines">${
        deliveryInfo.person ? `<div><span class="label">${esc(t("inv.deliveryPerson"))}</span> ${esc(deliveryInfo.person)}</div>` : ""
      }${
        deliveryInfo.phone ? `<div><span class="label">${esc(t("inv.deliveryPhone"))}</span> ${esc(ltr(deliveryInfo.phone))}</div>` : ""
      }${
        deliveryFee > 0 ? `<div><span class="label">${esc(t("inv.deliveryFee"))}</span> ${esc(cash(deliveryFee))}</div>` : ""
      }</div></section>`
    : "";
  const deliveryRow = deliveryFee > 0 ? `<tr><td>${esc(t("inv.deliveryFee"))}</td><td>${esc(cash(deliveryFee))}</td></tr>` : "";
  // Debt carried onto this invoice from older ones: separate lines under the products, never mixed into them.
  const carried = Validation.carriedLines(inv);
  const carriedBlock = carried.length
    ? `<section class="inv-carried"><h3>${esc(t("inv.carriedHeading"))}</h3><table class="inv-table inv-carried-table"><tbody>${
        carried.map((l) => `<tr><td>${esc(t("inv.carriedLine", { number: l.sourceInvoiceNumber, date: formatDate(l.sourceDate) }))}</td><td class="num">${amt(l.amount)}</td></tr>`).join("")
      }</tbody></table></section>`
    : "";
  const totalRows = carried.length
    ? `<tr class="purchase"><td>${esc(t("inv.totalPurchase"))}</td><td>${esc(cash(purchaseTotal))}</td></tr>
      <tr><td>${esc(t("inv.carriedTotal"))}</td><td>${esc(cash(pay.carried))}</td></tr>
      <tr class="grand"><td>${esc(t("inv.totalDue"))}</td><td>${esc(cash(pay.due))}</td></tr>`
    : `<tr class="grand"><td>${esc(t(cancelled ? "inv.cancelledTotal" : "inv.grandTotal"))}</td><td>${esc(cash(purchaseTotal))}</td></tr>`;
  // On an older invoice whose balance moved to a newer one, the original total is untouched and the move is shown as its own line.
  const movedRow = pay.transferredOut > 0
    ? `<tr class="moved"><td>${esc(t("inv.transferredOut", { numbers: carriedToNumbers(inv) }))}</td><td>${esc(cash(pay.transferredOut))}</td></tr>`
    : "";
  // Paid more than the invoice now asks for (after a return): the amount owed back to the customer, on its own line.
  const refundRow = pay.refundDue > 0
    ? `<tr class="due refund"><td>${esc(t("inv.refundDue"))}</td><td>${esc(cash(pay.refundDue))}</td></tr>`
    : "";
  const paidRows = hasItems
    ? `<tr><td>${esc(t("inv.totalPaid"))}</td><td>${esc(cash(pay.paid))}</td></tr>${pay.credited > 0 ? `<tr class="credited"><td>${esc(t("ret.creditApplied"))}</td><td>${esc(cash(pay.credited))}</td></tr>` : ""}${pay.refunded > 0 ? `<tr class="refunded"><td>${esc(t("inv.refunded"))}</td><td>${esc(cash(pay.refunded))}</td></tr>` : ""}${movedRow}<tr class="due"><td>${esc(t("inv.remaining"))}</td><td>${esc(cash(pay.remaining))}</td></tr>${refundRow}`
    : "";
  // The payment status belongs to the totals: together they are the financial summary, one block that is never split
  // between two printed pages (the status must never be left alone at the top of the next one).
  // The delivery status is ONE more word beside it (DELIVERED / PARTIALLY DELIVERED / NOT DELIVERED), worked out from the quantities
  // handed over (never from the payment). The per-product detail stays in the delivery log and under the quantity of each line.
  const showDelivery = hasItems && (delivery.tracked || !cancelled);
  const statusHtml = hasItems
    ? `<div class="inv-statuses"><div class="inv-status"><span class="${pay.cls}">${esc(t("inv.status"))} ${esc(pay.status)}</span></div>${
        showDelivery ? `<div class="inv-status inv-delivery-status"><span class="dlv-${delivery.status}">${esc(t("inv.deliveryStatus"))} ${esc(t("inv.deliveryState." + delivery.status))}</span></div>` : ""
      }</div>`
    : "";
  const summary = `<div class="inv-summary">
      <table class="inv-totals">
        <tr><td>${esc(t("inv.subtotal"))}</td><td>${esc(cash(toNumber(inv.subtotal)))}</td></tr>
        <tr><td>${esc(t("inv.discount"))}${pct(inv.discountPercent)}</td><td>${esc(cash(toNumber(inv.discount)))}</td></tr>
        ${toNumber(inv.tax) > 0 ? `<tr><td>${esc(t("inv.tax"))}${pct(inv.taxPercent)}</td><td>${esc(cash(toNumber(inv.tax)))}</td></tr>` : ""}
        ${deliveryRow}
        ${totalRows}
        ${paidRows}
      </table>
      ${statusHtml}
    </div>`;
  // Payment history and refunds are sections that may run over several pages, one entry per line.
  const payments = hasItems
    ? {
        cls: "inv-payments", lead: "", title: t("inv.history"),
        entries: pay.payments.length
          ? pay.payments.map((p, i) => {
              const d = state.receiverDraft, by = d && d.id === inv.id && d.index === i ? d.name : p.receivedBy;
              return `<div class="inv-pay"><span class="when">${esc(formatDateTime(p.timestamp))}</span><span>${esc(t("inv.paidLine", { amount: cash(p.amount) }))}${by ? " — " + esc(by) : ""}</span></div>`;
            })
          : [`<div class="inv-pay"><span class="when">${esc(t("inv.noPayments"))}</span></div>`],
      }
    : null;
  // Return credit used on this invoice, each with the Bon de retour it came from: it settles the balance, no cash moved.
  if (payments && Validation.creditsOf(inv).length) {
    const lines = Validation.creditsOf(inv).flatMap((c) => {
      const line = (at, key, amount) => `<div class="inv-pay"><span class="when">${esc(formatDateTime(at))}</span><span>${esc(t(key, { amount: cash(amount), number: c.returnNumber }))}</span></div>`;
      return [line(c.timestamp, c.returnNumber ? "ret.creditLine" : "ret.creditLineDraft", c.amount)].concat((c.reversals || []).map((r) => line(r.at, "ret.creditBackLine", r.amount)));
    });
    payments.entries = (pay.payments.length ? payments.entries : []).concat(lines);
  }
  // A name being typed for a payment that is not recorded yet: on screen only, never printed.
  if (payments && state.newReceiver && state.previewInvoice?.id === inv.id) {
    const typed = toNumber($("payAmount").value);
    payments.entries = payments.entries.concat(`<div class="inv-pay no-print"><span class="when">${esc(t("pay.notSaved"))}</span><span>${typed > 0 ? esc(cash(typed)) : ""} — ${esc(state.newReceiver)}</span></div>`);
  }
  // Money handed back is shown apart from the payments, which are never changed: each refund with its date and why.
  const refundList = Validation.refundsOf(inv);
  const refunds = refundList.length
    ? {
        cls: "inv-payments inv-refunds", lead: "", title: t("inv.refundHistory"),
        entries: refundList.map((r) => `<div class="inv-pay"><span class="when">${esc(formatDateTime(r.timestamp))}</span><span>${esc(t("inv.refundLine", { amount: cash(r.amount) }))} (${esc(t("inv.refundReason." + r.reason))})</span></div>`),
      }
    : null;
  // Goods of this invoice that came back with a Bon de retour, as recorded events. The invoice's own figures do not change.
  const returned = Returns.postedFor(state.returns, inv.id);
  const returnsSection = returned.length
    ? {
        cls: "inv-payments inv-returns", lead: "", title: t("ret.history"),
        entries: returned.flatMap((r) => r.items.filter((i) => i.invoiceId === inv.id).map((i) =>
          `<div class="inv-pay"><span class="when">${esc(formatDateTime(r.date))}</span><span>${esc(r.returnNumber)} — ${esc([i.name, i.tileSize].filter(Boolean).join(" "))} × ${num(i.qty)} ${esc(Calc.isUnit(i.unit) ? unitLabel(i.unit, i.qty) : i.unit)} (${esc(cash(i.value))})</span></div>`)),
      }
    : null;
  // A cancelled sale says so at the top: when it was cancelled and what was refunded; the products below are what was sold.
  const cancelBanner = cancelled
    ? `<div class="inv-cancelled"><strong>${esc(t("inv.cancelledBanner"))}</strong> ${esc(t("inv.cancelledOn", { date: formatDateTime(inv.cancellation.at), refund: cash(toNumber(inv.cancellation.refund)) }))}</div>`
    : "";
  return {
    head: invoiceHeadHtml(biz, state.settings.logo, docType),
    meta: invoiceMetaHtml(inv, cust),
    thead: `<thead><tr><th>${esc(t("inv.product"))}</th><th class="num">${esc(t("inv.qty"))}</th><th class="num">${esc(t("inv.price", { currency: cur }))}</th><th class="num">${esc(t("inv.lineTotal", { currency: cur }))}</th></tr></thead>`,
    cancelBanner,
    rows,
    carried: carriedBlock,
    deliveryInfo: deliveryBlock,
    summary,
    payments,
    refunds,
    returns: returnsSection,
    thanks: `<p class="inv-thanks">${esc(t("inv.thanks"))}</p>`,
  };
}

// The product table holding the given rows; the heading row is part of every piece, so a table that continues on the next page repeats it.
function invoiceTableHtml(parts, rows) {
  return `<table class="inv-table inv-items">
      ${parts.thead}
      <tbody>${rows.join("")}</tbody>
    </table>`;
}

// A flowing section (payment history, refunds) holding the given entries. A piece that continues on a
// later page says so in its title.
function invoiceSectionHtml(section, entries, continued) {
  const title = continued ? t("inv.continuedHeading", { title: section.title }) : section.title;
  return `<section class="${section.cls}"><h3>${esc(title)}</h3>${entries.join("")}</section>`;
}

function invoiceHtml(inv) {
  const p = invoiceParts(inv);
  return `${p.head}
    ${p.meta}
    ${p.cancelBanner}
    ${invoiceTableHtml(p, p.rows)}
    ${p.carried}
    ${p.deliveryInfo}
    ${p.summary}
    ${p.payments ? invoiceSectionHtml(p.payments, p.payments.entries, false) : ""}
    ${p.refunds ? invoiceSectionHtml(p.refunds, p.refunds.entries, false) : ""}
    ${p.returns ? invoiceSectionHtml(p.returns, p.returns.entries, false) : ""}
    ${p.thanks}`;
}

/* ---------- Printing the invoice over several pages (the layout rules are in invoice-print.js) ---------- */

// The small header at the top of every printed page after the first: whose invoice this is.
function continuationHeadHtml(inv, docType = "delivery") {
  const biz = inv.business || Validation.businessSnapshot(state.settings);
  const cust = inv.customer || { name: WALK_IN, phone: "", address: "" };
  const second = secondCustomerName(inv);
  const customer = customerLabel(cust.name) + (second ? " / " + second : "");
  return `<div class="inv-cont-head">
      <div class="inv-cont-left"><div class="inv-cont-biz">${esc(biz.name)}</div><div class="inv-cont-sub"><span class="label">${esc(t("inv.customer"))}</span> ${esc(customer)}</div></div>
      <div class="inv-cont-right"><div class="inv-cont-title">${esc(t(docType === "invoice" ? "inv.continued" : "inv.deliveryContinued"))}</div><div class="inv-cont-sub"><span class="label">${esc(t("inv.number"))}</span> ${esc(inv.invoiceNumber)} &nbsp; <span class="label">${esc(t("inv.date"))}</span> ${esc(formatDate(inv.date))}</div></div>
    </div>`;
}

// The invoice as the list of items invoice-print.js lays out: what stays whole, and what may continue on the next page.
function printItems(inv, docType) {
  const p = invoiceParts(inv, docType);
  const items = [
    { kind: "block", html: p.head + p.meta + p.cancelBanner },
    { kind: "flow", lead: "", entries: p.rows, build: (rows) => invoiceTableHtml(p, rows) },
  ];
  if (p.carried) items.push({ kind: "block", html: p.carried });
  if (p.deliveryInfo) items.push({ kind: "block", html: p.deliveryInfo });
  items.push({ kind: "block", html: p.summary });
  for (const section of [p.payments, p.refunds, p.returns]) {
    if (section) items.push({ kind: "flow", lead: section.lead, entries: section.entries, build: (entries, continued) => invoiceSectionHtml(section, entries, continued) });
  }
  // The thank-you is NOT an item: it is printed in the footer of the last page (invoiceFooterHtml), in space every page keeps free,
  // so it can never be pushed onto a page of its own.
  return items;
}

// What is shown in the preview now: the corrected invoice while one is being edited, else the saved or the draft invoice.
function previewedInvoice() {
  return state.invoiceEdit ? editPreviewInvoice() : state.previewInvoice || draftInvoice();
}

function clearPrintPages() {
  $("invoicePages").textContent = "";
  delete document.documentElement.dataset.invoicePages;
}

// The bottom line of a page: the invoice number on the left, the seller's name in the middle, the page number on the right.
// All three are always present (the middle one is empty without a seller), so the grid in css/style.css keeps the name in
// the middle of the sheet, not merely in the space left between the other two. The preview and the print use this same function.
// The last page also carries the thank-you, centred just above this line.
function invoiceFooterHtml(inv, page, total) {
  const seller = sellerNameOf(inv);
  const thanks = page === total ? `<div class="inv-foot-thanks">${esc(t("inv.thanks"))}</div>` : "";
  return `<div class="inv-page-bottom">${thanks}<div class="inv-page-foot"><span class="foot-number">${esc(inv.invoiceNumber)}</span>` +
    `<span class="foot-seller" dir="auto"${seller ? ` title="${esc(seller)}"` : ""}>${esc(seller)}</span>` +
    `<span class="foot-page">${esc(t("inv.pageOf", { page, total }))}</span></div></div>`;
}

// Runs just before the browser prints (the Print button, Ctrl+P, the browser menu). Anything that goes wrong leaves the
// browser's own pagination of the preview, which is how invoices were printed before.
function buildPrintPages() {
  if (document.body.dataset.printing || typeof InvoicePrint === "undefined") return;   // a purchase or collection document is printed instead
  try {
    if (ReturnsUI.showing() && !state.invoiceEdit) {
      const pieces = ReturnsUI.printPieces();
      if (!pieces) { clearPrintPages(); return; }
      InvoicePrint.paginate($("invoicePages"), pieces.items, pieces.options);
      document.documentElement.dataset.invoicePages = "1";
      return;
    }
    const inv = previewedInvoice();
    if (!inv) { clearPrintPages(); return; }
    const host = $("invoicePages");
    const chosen = state.printDoc;
    const docType = chosen || "delivery";
    InvoicePrint.paginate(host, printItems(inv, docType), {
      continuation: continuationHeadHtml(inv, docType),
      footer: (page, total) => invoiceFooterHtml(inv, page, total),
    });
    document.documentElement.dataset.invoicePages = "1";
    // A logo that is still loading has no height yet, so the pages were measured too short: lay them out again once it is there.
    host.querySelectorAll("img").forEach((img) => { if (!img.complete) img.addEventListener("load", () => { if (state.printDoc === chosen) buildPrintPages(); }, { once: true }); });
  } catch (e) {
    clearPrintPages();
  }
}

/* ---------- The live preview: the printed pages, scaled down ----------
   The preview does not have a layout of its own. It is laid out by the same code as the print (printItems + InvoicePrint.paginate),
   with the same page size, margins, type sizes and footer, then each page is scaled down with a CSS transform to fit the
   panel. The transform changes only how the page is drawn on screen: the pages built for printing are never scaled, and in
   print the preview is not used at all. */

const PREVIEW_MAX_SCALE = 0.85;   // on a wide panel (small screens put the preview under the form) the sheet stays a "small sheet of paper"

// The invoice as preview sheets: the printed pages (same pieces, same page layout, same footer), one sheet each. The preview
// of the Sell page and the view opened from the Invoices list are both made here, so they can not differ.
function previewSheets(inv, pieces) {
  const host = $("invoicePages");
  InvoicePrint.paginate(host, pieces ? pieces.items : printItems(inv), pieces ? pieces.options : {
    continuation: continuationHeadHtml(inv),
    footer: (page, total) => invoiceFooterHtml(inv, page, total),
  });
  // The pages are moved (not copied), so a logo that is already loaded stays loaded.
  const sheets = document.createDocumentFragment();
  for (const page of Array.from(host.children)) {
    const sheet = document.createElement("div");
    sheet.className = "inv-sheet";
    sheet.appendChild(page);
    sheets.appendChild(sheet);
  }
  host.textContent = "";
  return sheets;
}

const PreviewZoomOpen = () => typeof PreviewZoom !== "undefined" && PreviewZoom.isOpen();
let viewedInvoiceId = null;   // the invoice opened from the list

// The eye of the Invoices list: the saved invoice, enlarged, over the list. Read-only: it works on a drawing of the invoice and
// changes nothing, neither the data nor what the Sell page holds.
function openInvoiceViewer(id) {
  return guard(async () => {
    if (!state.invoices.some((i) => i.id === id)) return;
    await imagesReady();
    const inv = state.invoices.find((i) => i.id === id);
    if (!inv || PreviewZoomOpen()) return;
    const source = document.createElement("div");
    source.className = "invoice inv-sheets invoice-sheets";
    source.appendChild(previewSheets(inv));
    viewedInvoiceId = id;
    PreviewZoom.open(source, { title: inv.invoiceNumber });
  });
}

// Draws the invoice as pages in the preview. false when it could not (the caller then shows the plain invoice).
function renderPreviewSheets(inv, pieces) {
  if (typeof InvoicePrint === "undefined" || !inv) return false;
  try {
    const view = $("invoice");
    // The preview is not on screen outside the Sell page; it is drawn again when the person comes back to it.
    if (state.view !== "sell" && view.querySelector(".inv-page")) return true;
    const sheets = previewSheets(inv, pieces);
    view.classList.toggle("inv-sheets", true);
    view.classList.toggle("invoice-sheets", true);
    view.textContent = "";
    view.appendChild(sheets);
    fitPreviewSheets();
    // A logo that is still loading had no height yet when the pages were measured: lay them out again once it is there.
    view.querySelectorAll("img").forEach((img) => { if (!img.complete) img.addEventListener("load", renderInvoice, { once: true }); });
    return true;
  } catch (e) {
    try { $("invoicePages").textContent = ""; } catch { /* nothing to clean */ }
    return false;
  }
}

// Sets how far the pages are scaled down: the panel's width over the width of the sheet (a transform does not change the width
// the sheet is laid out with, so that is read from the page itself). Runs after each drawing and whenever the panel changes size.
function fitPreviewSheets() {
  const view = $("invoice");
  const first = view.querySelector ? view.querySelector(".inv-page") : null;
  if (!first || typeof getComputedStyle !== "function") return;
  const natural = parseFloat(getComputedStyle(first).width);
  const room = view.clientWidth;
  if (!(natural > 0) || !(room > 0)) return;   // the panel is hidden: it is fitted when it shows again
  const value = Math.min(PREVIEW_MAX_SCALE, room / natural).toFixed(4);
  if (view.style.getPropertyValue("--sheet-scale") !== value) view.style.setProperty("--sheet-scale", value);
}

// The collection document: what is still to collect on an invoice, and nothing else. It is NOT an invoice: it has no
// prices and no amounts, it says which invoice the goods were already sold on, and it is numbered after that invoice
// (INV-000030 -> COL-000030). Payment is recorded on the invoice only, so these goods can not be charged a second time.
function collectionHtml(inv) {
  const biz = inv.business || Validation.businessSnapshot(state.settings);
  const cust = inv.customer || { name: WALK_IN, phone: "", address: "" };
  const line = (text) => (text ? `<div>${esc(text)}</div>` : "");
  const logo = state.settings.logo ? `<img class="inv-logo" src="${esc(state.settings.logo)}" alt="${esc(t("logo.alt"))}">` : "";
  const detail = Validation.deliveryDetail(inv);
  const rows = detail.toCollect.length
    ? detail.toCollect.map((l) => `<tr><td>${esc(invoiceItemLabel(l.item))}${invoiceItemTypeHtml(l.item)}<div class="inv-sub">${esc(t("collect.docSold", { sold: qtyText(l.qty, l.item.sellingUnit), delivered: qtyText(l.delivered, l.item.sellingUnit) }))}</div></td><td class="num collect-qty">${esc(qtyText(l.remaining, l.item.sellingUnit))}</td></tr>`).join("")
    : `<tr><td colspan="2" class="none">${esc(t("collect.docNothing"))}</td></tr>`;
  const done = (inv.deliveries || []).map((d, n) => {
    const what = d.type === "sale" ? t("inv.deliverySale") : Validation.receiptNumber(inv, inv.deliveries.slice(0, n + 1).filter((x) => x.type === "collection").length);
    const things = d.lines.map((l) => {
      const item = inv.items.find((i) => i.lineId === l.lineId);
      return t("inv.deliveryLine", { quantity: qtyText(l.qty, item && item.sellingUnit), name: item ? invoiceItemLabel(item) : "" });
    }).join(", ");
    return `<div class="inv-pay"><span class="when">${esc(formatDateTime(d.date))}</span><span>${esc(what)}: ${esc(things)}</span></div>`;
  }).join("");
  return `<header class="inv-head">
      <div>${logo}<div class="inv-biz-name">${esc(biz.name)}</div>${line(biz.address)}${businessPhonesHtml(biz)}${line(biz.email)}</div>
      <div class="inv-title collect-title">${esc(t("collect.docTitle"))}</div>
    </header>
    <div class="collect-banner">${esc(t("collect.docNotice", { invoice: inv.invoiceNumber }))}</div>
    <div class="inv-meta">
      ${customerBlockHtml(inv, cust)}
      <div class="right">
        <div><span class="label">${esc(t("collect.docNumber"))}</span> ${esc(Validation.collectionNumber(inv))}</div>
        <div><span class="label">${esc(t("collect.docInvoice"))}</span> ${esc(inv.invoiceNumber)} (${esc(formatDate(inv.date))})</div>
        <div><span class="label">${esc(t("collect.docIssued"))}</span> ${esc(formatDateTime(new Date().toISOString()))}</div>
      </div>
    </div>
    <table class="inv-table">
      <thead><tr><th>${esc(t("inv.product"))}</th><th class="num">${esc(t("collect.docQty"))}</th></tr></thead>
      <tbody>${rows}</tbody>
    </table>
    ${done ? `<section class="inv-payments"><h3>${esc(t("inv.deliveryHistory"))}</h3>${done}</section>` : ""}
    <div class="collect-sign"><div>${esc(t("collect.docReceived"))}</div><div>${esc(t("collect.docDate"))}</div></div>
    <p class="inv-thanks">${esc(t("collect.docFooter", { invoice: inv.invoiceNumber }))}</p>`;
}

// Payment box above a saved invoice: totals plus the "Add Payment" control.
function renderPayBox() {
  const inv = state.invoiceEdit ? null : state.previewInvoice;
  $("payBox").hidden = !inv;
  if (!inv) return;
  const cur = inv.currency || state.settings.currency;
  const info = paymentInfo(inv);
  const full = info.remaining <= 0;
  const holder = state.returns.some((r) => Returns.available(r) > 0) ? Returns.directory(state.invoices, state.returns, state.debtTransfers).find((g) => g.invoices.some((i) => i.id === inv.id)) : null;
  const usable = holder ? Math.min(holder.credit, info.remaining) : 0;
  $("payCreditRow").hidden = !(usable > 0);
  $("payCreditBtn").textContent = usable > 0 ? t("ret.payWithCredit", { amount: money(usable, cur) }) : "";
  $("payCredited").textContent = info.credited > 0 ? money(info.credited, cur) : "";
  $("payCreditedRow").hidden = !(info.credited > 0);
  $("payNumber").textContent = inv.invoiceNumber;
  $("payTotal").textContent = money(info.due, cur);
  $("payPaid").textContent = money(info.paid, cur);
  $("payRemaining").textContent = money(info.remaining, cur);
  $("payRefundRow").hidden = !(info.refundDue > 0);
  $("payRefund").textContent = info.refundDue > 0 ? money(info.refundDue, cur) : "";
  // Money already handed back, and a cancelled sale; a refund still due can be recorded here once it is handed over.
  $("payRefundedRow").hidden = !(info.refunded > 0);
  $("payRefunded").textContent = info.refunded > 0 ? money(info.refunded, cur) : "";
  const cancelled = info.cls === "cancelled";
  $("payCancelRow").hidden = !cancelled;
  $("payCancelRow").textContent = cancelled ? t("inv.cancelledBanner") + " " + t("inv.cancelledOn", { date: formatDateTime(inv.cancellation.at), refund: money(toNumber(inv.cancellation.refund), cur) }) : "";
  $("refundForm").hidden = !(info.refundDue > 0);
  $("refundAmount").placeholder = info.refundDue > 0 ? t("pay.max", { n: numberFormat.format(displayAmount(info.refundDue)) }) : "";
  // How the payments on this invoice are shared with the debt it carries (oldest debt first), and where its own balance went.
  const breakdown = Validation.carriedBreakdown(inv);
  $("payCarriedRow").hidden = !(info.carried > 0);
  $("payCarried").textContent = info.carried > 0 ? `${money(info.carried, cur)} (${t("pay.carriedSettled", { paid: money(breakdown.carriedPaid, cur), total: money(info.carried, cur) })})` : "";
  $("payTransferredRow").hidden = !(info.transferredOut > 0);
  $("payTransferred").textContent = info.transferredOut > 0 ? `${money(info.transferredOut, cur)} (${carriedToNumbers(inv)})` : "";
  $("payAmount").disabled = full;
  $("payBtn").disabled = full;
  $("payAmount").placeholder = full
    ? t(info.cls === "transferred" ? "pay.carriedTo" : cancelled ? "pay.cancelled" : "pay.fullyPaid", { numbers: carriedToNumbers(inv) })
    : t("pay.max", { n: numberFormat.format(displayAmount(info.remaining)) });
}

// Box above a saved invoice that was sold in several deliveries: payment and delivery status side by side (never mixed),
// what is left to collect per line, and where the warehouse records a collection.
let deliveryBoxInvoiceId = null;
function renderDeliveryBox() {
  const inv = state.invoiceEdit ? null : state.previewInvoice;
  const detail = inv ? Validation.deliveryDetail(inv) : null;
  const box = $("deliveryBox");
  box.hidden = !(detail && detail.tracked);
  if (box.hidden) return;
  const pay = paymentInfo(inv);
  $("delNumber").textContent = inv.invoiceNumber;
  $("delPayment").textContent = pay.status + (pay.remaining > 0 ? ` (${t("deliv.stillToPay", { amount: money(pay.remaining, inv.currency) })})` : "");
  $("delStatus").textContent = t("inv.delivery." + detail.status);
  // Quantities already typed into the boxes are kept through a redraw, as long as they still refer to the same invoice and the
  // same quantity left to collect (after a recorded collection they do not, and the boxes start empty).
  const typed = new Map();
  if (deliveryBoxInvoiceId === inv.id) {
    $("delBody").querySelectorAll("[data-collect-qty]").forEach((i) => {
      if (i.value !== "") typed.set(i.dataset.line, { value: i.value, remaining: i.dataset.remaining });
    });
  }
  deliveryBoxInvoiceId = inv.id;
  $("delBody").innerHTML = detail.lines.filter((l) => !isCustomItem(l.item)).map((l) => {   // custom lines are never collected later
    const unit = l.item.sellingUnit;
    const name = invoiceItemLabel(l.item);
    const whole = Calc.isWholeUnit(unit);
    const info = `<div class="collect-info"><div>${esc(name)}</div>${invoiceItemTypeHtml(l.item)}<div class="muted small">${esc(t("deliv.soldLine", { sold: qtyText(l.qty, unit), delivered: qtyText(l.delivered, unit), remaining: qtyText(l.remaining, unit) }))}</div></div>`;
    if (l.remaining <= 0) return `<div class="collect-row done">${info}<div class="collect-input muted small">${esc(t("deliv.done"))}</div></div>`;
    return `<div class="collect-row" data-line="${esc(l.lineId)}">${info}<div class="collect-input"><input type="number" min="0" max="${l.remaining}" step="${whole ? 1 : "any"}" data-collect-qty data-line="${esc(l.lineId)}" data-remaining="${l.remaining}" aria-label="${esc(t("deliv.qtyAria", { name }))}"><span class="muted small">${esc(unitLabel(unit, l.remaining))}</span></div></div>`;
  }).join("");
  $("delBody").querySelectorAll("[data-collect-qty]").forEach((i) => {
    const before = typed.get(i.dataset.line);
    if (before && before.remaining === i.dataset.remaining) i.value = before.value;
  });
  const open = detail.toCollect.length > 0;
  $("collectNote").disabled = !open;
  $("collectAll").disabled = !open;
  $("collectBtn").disabled = !open;
  $("collectPrint").disabled = !open;
}

function renderInvoice() {
  renderReceiverEdits();
  cancelScheduledPreview();
  if (ReturnsUI.active()) { ReturnsUI.preview(); return; }
  if (state.previewReturn && !state.invoiceEdit) { ReturnsUI.showSaved(); return; }
  $("returnBox").hidden = true;
  // While an invoice is being corrected the preview shows the corrected invoice (not saved yet) and nothing can be printed from it.
  const editing = Boolean(state.invoiceEdit);
  const saved = state.previewInvoice;
  const shown = previewedInvoice();
  // The preview shows the printed pages themselves (same pieces, same page layout, same footer), scaled down like a small
  // sheet of paper. If that can not be done the plain invoice is shown as it always was.
  if (!renderPreviewSheets(shown)) {
    $("invoice").classList.toggle("inv-sheets", false);
    $("invoice").classList.toggle("invoice-sheets", false);
    $("invoice").innerHTML = invoiceHtml(shown);
  }
  clearPrintPages();   // the printed pages are laid out again just before printing (buildPrintPages), so none can be out of date
  $("previewStatus").textContent = t(editing ? "edit.previewStatus" : saved ? "preview.saved" : "preview.live");
  $("previewStatus").classList.toggle("preview-unsaved", editing);   // an unsaved preview never looks like the saved invoice
  $("invoice").classList.toggle("invoice-unsaved", editing);
  $("backToSale").hidden = Boolean(editing) || !saved;
  $("editInvoiceBtn").hidden = Boolean(editing) || !saved;
  $("printBtn").hidden = Boolean(editing);
  $("pdfBtn").hidden = Boolean(editing);
  renderPayBox();
  renderDeliveryBox();
}

/* ---------- Long tables ----------
   The Stock and Invoices tables used to be built in full on every keystroke of their search box (thousands of rows, hundreds of
   milliseconds). A long table now draws its first rows at once and the next ones as the person scrolls toward the end: an invisible
   one-pixel marker under the table asks for more shortly before it comes into view. Nothing else changes: the same rows in the same
   order with the same row numbers, and search, sort and the counts look at the whole list. A short table (and any browser without
   IntersectionObserver, such as the test stand-in) is drawn whole, as it always was. */
const TABLE_FIRST_ROWS = 60;
const TABLE_MORE_ROWS = 60;
const tableWindows = new WeakMap();   // <tbody> -> { key, shown, observer, marker }

// body: the <tbody>; list: everything that matches; rowHtml(item, index): one row; key: what the list was filtered and sorted by
// (the window starts again when it changes, and keeps its size when only the data changed, so the scroll position stays);
// needIndex: a row that has to be among those drawn (-1 for none).
function drawRows(body, list, rowHtml, key, needIndex) {
  if (typeof IntersectionObserver !== "function") { body.innerHTML = list.map(rowHtml).join(""); return; }
  let w = tableWindows.get(body);
  if (!w) { w = { key: null, shown: TABLE_FIRST_ROWS, observer: null, marker: null }; tableWindows.set(body, w); }
  if (w.observer) { w.observer.disconnect(); w.observer = null; }
  if (w.key !== key) { w.key = key; w.shown = TABLE_FIRST_ROWS; }
  w.shown = Math.min(list.length, Math.max(w.shown, needIndex + 1));
  body.innerHTML = list.slice(0, w.shown).map(rowHtml).join("");
  if (w.shown >= list.length) return;

  if (!w.marker) {
    const marker = document.createElement("div");
    marker.setAttribute("aria-hidden", "true");
    marker.style.height = "1px";
    const wrap = body.closest(".table-wrap") || body.closest("table");
    wrap.insertAdjacentElement("afterend", marker);
    w.marker = marker;
  }
  const more = new IntersectionObserver((entries) => {
    if (!entries.some((e) => e.isIntersecting)) return;
    const next = Math.min(list.length, w.shown + TABLE_MORE_ROWS);
    let html = "";
    for (let i = w.shown; i < next; i++) html += rowHtml(list[i], i);
    body.insertAdjacentHTML("beforeend", html);
    w.shown = next;
    if (next >= list.length) { more.disconnect(); if (w.observer === more) w.observer = null; return; }
    more.unobserve(w.marker);   // the marker may still be near the screen (a tall window): look again
    more.observe(w.marker);
  }, { rootMargin: "800px 0px" });
  w.observer = more;
  more.observe(w.marker);
}

function renderStock() {
  return keepFocus(renderStockNow);
}

// One row of the Stock table: row number, product, tile size, manufacturer, price(s), quantity, Edit / Delete.
function stockRowHtml(p, number) {
  const none = '<span class="muted">-</span>';
  const size = tileSizeLabel(p);
  const stock = stockParts(p);
  return `<tr data-id="${esc(p.id)}"${p.id === state.stockFocusId ? ' class="is-focus"' : ""}>` +
    `<td class="col-index muted">${number}</td>` +
    `<td class="stock-name">${esc(p.name)}</td>` +
    `<td class="stock-size">${size ? esc(size) : none}</td>` +
    `<td class="stock-maker">${p.manufacturer ? esc(p.manufacturer) : none}</td>` +
    `<td class="num stock-price">${priceLines(p).map((line) => `<div>${esc(line)}</div>`).join("")}</td>` +
    `<td class="num stock-qty"><div>${esc(stock.main)}${stockBadge(p.stock, lowLimit(p))}</div>${stock.sub ? `<div class="muted small">(${esc(stock.sub)})</div>` : ""}</td>` +
    `<td class="num"><div class="row-actions">` +
    `<button type="button" class="btn small" data-action="edit" title="${esc(t("stock.editAria", { name: p.name }))}" aria-label="${esc(t("stock.editAria", { name: p.name }))}">${esc(t("common.edit"))}</button>` +
    `<button type="button" class="btn small danger" data-action="delete" title="${esc(t("stock.deleteAria", { name: p.name }))}" aria-label="${esc(t("stock.deleteAria", { name: p.name }))}">${esc(t("common.delete"))}</button>` +
    `</div></td></tr>`;
}

function renderStockNow() {
  renderProductSuggestions();   // the stock list changed: the suggestions follow it
  const hasProducts = state.products.length > 0;
  // Search first, then sort what was found; the row numbers are the position in this displayed list.
  const list = sortProducts(filterProducts($("stockFilter").value), state.stockSort);
  const empty = $("stockEmpty");

  $("stockToolbar").hidden = !hasProducts;
  $("stockSort").value = state.stockSort;
  $("stockTable").hidden = list.length === 0;
  empty.hidden = list.length > 0;

  if (!hasProducts) {
    empty.innerHTML =
      `<p><strong>${esc(t("results.none"))}</strong></p><p class="muted">${esc(t("results.addFirst"))}</p>` +
      `<div class="actions"><button type="button" class="btn primary" data-action="goto-add">${esc(t("stock.addProductBtn"))}</button>` +
      `<button type="button" class="btn" data-action="demo">${esc(t("settings.loadDemo"))}</button></div>`;
  } else if (list.length === 0) {
    empty.innerHTML = `<p class="muted">${esc(t("results.noMatch", { query: $("stockFilter").value }))}</p>`;
  }

  // A product opened with "Open in Stock" is always among the rows drawn (see drawRows).
  const focusAt = state.stockFocusId ? list.findIndex((p) => p.id === state.stockFocusId) : -1;
  drawRows($("stockBody"), list, (p, index) => stockRowHtml(p, index + 1), `${$("stockFilter").value}\u0000${state.stockSort}`, focusAt);

  renderCategoryList();
}

// Category suggestions for the product forms (Stock and Purchases). Drawn whenever the screen is, whichever page is open; the list is
// only replaced when the categories changed, so a long product list costs one comparison.
let categoryListKey = null;
function renderCategoryList() {
  const categories = [...new Set(state.products.map((p) => p.category).filter(Boolean))];
  const key = categories.join("\u0000");
  if (key === categoryListKey) return;
  categoryListKey = key;
  $("categoryList").innerHTML = categories.map((c) => `<option value="${esc(c)}"></option>`).join("");
}

// What the history screen shows: the search box, the two filters and the sort, which all work together.
// Payment and delivery are independent filters. "Delivered" = every item handed over (an invoice that does not track deliveries
// handed everything over at the sale); "Not delivered" = something is still to collect (partly delivered included).
const invoiceView = { type: "all", pay: "all", delivery: "all", sortKey: null, sortDir: 1 };

const PAYMENT_RANK = { unpaid: 0, partial: 1, paid: 2, transferred: 3, cancelled: 4 };

function invoiceMatchesView(inv, view) {
  if (view.pay !== "all" && paymentInfo(inv).cls !== view.pay) return false;
  if (view.delivery !== "all") {
    const delivered = Validation.deliveryDetail(inv).status === "complete";
    if (delivered !== (view.delivery === "delivered")) return false;
  }
  return true;
}

// The sort column: "number" (the number in INV-000012, so 9 comes before 10), "date" (by time), "customer" (A-Z, case-insensitive),
// "total", "paid" or "remaining" (amounts, as numbers) or "status" (unpaid, partially paid, paid). Ties keep the newest invoice first.
function invoiceSortValue(inv, key) {
  if (key === "number") return Validation.invoiceSequence(inv.invoiceNumber);
  if (key === "date") return Date.parse(inv.date) || 0;
  if (key === "customer") return customerLabel(inv.customer && inv.customer.name).toLowerCase();
  if (key === "total") return paymentInfo(inv).due;
  if (key === "paid") return paymentInfo(inv).paid;
  if (key === "remaining") return paymentInfo(inv).remaining;
  if (key === "status") return PAYMENT_RANK[paymentInfo(inv).cls] ?? 9;
  return 0;
}

function sortInvoices(list, key, dir) {
  if (!key) return list;
  return [...list].sort((a, b) => {
    const x = invoiceSortValue(a, key);
    const y = invoiceSortValue(b, key);
    const r = typeof x === "string" ? x.localeCompare(y) : x - y;
    return r * dir || Validation.invoiceSequence(b.invoiceNumber) - Validation.invoiceSequence(a.invoiceNumber);
  });
}

function searchInvoices(query, view = invoiceView) {
  const terms = String(query || "").toLowerCase().split(/\s+/).filter(Boolean);
  const found = [...state.invoices].reverse().filter((inv) => {
    const c = inv.customer || {};
    const phone = String(c.phone || "");
    // The stored walk-in name and its translation are both searchable.
    // Both customer names are searched; each one matches on its own, whichever field holds it.
    const haystack = (inv.invoiceNumber + " " + (c.name || WALK_IN) + " " + customerLabel(c.name) + " " + secondCustomerName(inv) + " " + phone + " " + phone.replace(/\s+/g, "")).toLowerCase();
    return terms.every((t) => haystack.includes(t)) && invoiceMatchesView(inv, view);
  });
  return sortInvoices(found, view.sortKey, view.sortDir);
}

function setInvoiceSort(key) {
  if (invoiceView.sortKey === key) invoiceView.sortDir = -invoiceView.sortDir;
  else { invoiceView.sortKey = key; invoiceView.sortDir = 1; }
  renderInvoices();
}

function clearInvoiceFilters() {
  invoiceView.pay = "all";
  invoiceView.delivery = "all";
  invoiceView.type = "all";
  $("invoiceTypeFilter").value = "all";
  invoiceView.sortKey = null;
  invoiceView.sortDir = 1;
  $("invoiceFilter").value = "";
  $("invoicePayFilter").value = "all";
  $("invoiceDeliveryFilter").value = "all";
  renderInvoices();
}

function renderInvoices() {
  return keepFocus(renderInvoicesNow);
}

function renderInvoicesNow() {
  const documents = state.invoices.length + state.returns.length;
  const hasInvoices = documents > 0;
  const query = $("invoiceFilter").value;
  const list = DocumentsUI.search(query);
  DocumentsUI.renderHistory(query);
  $("invoiceTypeFilter").hidden = !state.returns.length;
  const narrowed = Boolean(query.trim()) || invoiceView.pay !== "all" || invoiceView.delivery !== "all" || invoiceView.type !== "all" || invoiceView.sortKey !== null;
  $("invoiceFilter").hidden = !hasInvoices;
  $("invoiceFilters").hidden = !hasInvoices;
  $("invoiceClear").hidden = !narrowed;
  $("invoiceSearchClear").hidden = !query;
  $("invoiceCount").textContent = hasInvoices ? t(state.returns.length ? "ret.documentCount" : "invoices.count", { shown: list.length, total: documents }) : "";
  document.querySelectorAll("[data-sort-th]").forEach((th) => {
    const on = th.dataset.sortTh === invoiceView.sortKey;
    if (on) th.setAttribute("aria-sort", invoiceView.sortDir > 0 ? "ascending" : "descending");
    else th.removeAttribute("aria-sort");
    th.querySelector(".sort-mark").textContent = on ? (invoiceView.sortDir > 0 ? "▲" : "▼") : "";
  });
  $("invoiceTable").hidden = list.length === 0;
  $("invoiceEmpty").hidden = list.length > 0;
  $("invoiceEmpty").innerHTML = hasInvoices
    ? `<p class="muted">${esc(query.trim() ? t("invoices.noMatch", { query }) : t("invoices.noMatchFilters"))}</p>` +
      `<div class="actions"><button type="button" class="btn" data-action="clear-filters">${esc(t("invoices.clearFilters"))}</button></div>`
    : `<p><strong>${esc(t("invoices.none"))}</strong></p><p class="muted">${esc(t("invoices.noneHint"))}</p>`;
  const listKey = [query, invoiceView.pay, invoiceView.delivery, invoiceView.type, invoiceView.sortKey, invoiceView.sortDir].join("\u0000");
  drawRows($("invoiceBody"), list, (inv) => {
    if (DocumentsUI.isReturn(inv)) return DocumentsUI.returnRowHtml(inv);
    const pay = paymentInfo(inv);
    const label = t({ paid: "badge.paid", partial: "badge.partial", unpaid: "badge.unpaid", transferred: "badge.transferred", cancelled: "badge.cancelled" }[pay.cls]);
    const cancelled = pay.cls === "cancelled";
    // Total is what the invoice asks for (this purchase + debt carried onto it). The notes say where the figure comes from.
    const notes = [];
    if (cancelled) notes.push(`${t("inv.cancelledTotal")}: ${money(toNumber(inv.total), inv.currency)}`);
    if (pay.carried > 0) notes.push(t("invoices.inclCarried", { amount: money(pay.carried, inv.currency) }));
    if (pay.transferredOut > 0) notes.push(t("invoices.carriedTo", { amount: money(pay.transferredOut, inv.currency), numbers: carriedToNumbers(inv) }));
    if (pay.refundDue > 0) notes.push(t("invoices.refundDue", { amount: money(pay.refundDue, inv.currency) }));
    if (pay.credited > 0) notes.push(`${t("ret.creditApplied")}: ${money(pay.credited, inv.currency)}`);
    if (pay.refunded > 0) notes.push(t(cancelled ? "invoices.refundedCancelled" : "invoices.refunded", { amount: money(pay.refunded, inv.currency), date: cancelled ? formatDate(inv.cancellation.at) : "" }));
    // Delivery is its own status, shown under the payment status.
    const delivery = Validation.deliveryDetail(inv);
    const deliveryBadge = delivery.tracked || (inv.items.length && !cancelled)
      ? `<div class="status-line"><span class="badge ${{ complete: "dl-received", partial: "dl-partial", pending: "dl-pending" }[delivery.status]}">${esc(t("badge.delivery." + delivery.status))}</span></div>`
      : "";
    // Each button names its invoice for screen readers ("Delete INV-000012"), as the Stock buttons name their product.
    const action = (key, label, extra = {}) => {
      const aria = t("invoices.actionAria", { action: label, number: inv.invoiceNumber });
      return `<button type="button" class="btn small${extra.cls ? " " + extra.cls : ""}" data-action="${key}"${extra.attrs || ""} aria-label="${esc(aria)}">${esc(label)}</button>`;
    };
    return `<tr data-id="${esc(inv.id)}"${cancelled ? ' class="invoice-cancelled"' : ""}>` +
      `<td class="invoice-no" title="${esc(inv.invoiceNumber)}">${esc(inv.invoiceNumber)}</td>` +
      `<td class="invoice-date">${esc(formatDate(inv.date))}</td>` +
      `<td class="invoice-customer">${esc(customerLabel(inv.customer && inv.customer.name))}${secondCustomerName(inv) ? `<div class="muted small">${esc(secondCustomerName(inv))}</div>` : ""}</td>` +
      `<td class="num invoice-total">${esc(money(pay.due, inv.currency))}${notes.length ? `<div class="muted small">${notes.map(esc).join("<br>")}</div>` : ""}</td>` +
      `<td class="num">${esc(money(pay.paid, inv.currency))}</td>` +
      `<td class="num">${esc(money(pay.remaining, inv.currency))}</td>` +
      `<td class="invoice-status"><span class="badge ${pay.cls}">${esc(label)}</span>${deliveryBadge}</td>` +
      `<td class="num invoice-actions"><div class="row-actions">` +
      action("view", t("invoices.view")) +
      // Always available: a settled invoice still has payments to read, a receiver to correct or a refund to record.
      action("pay", t(pay.remaining > 0 ? "invoices.addPayment" : "invoices.payments")) +
      (delivery.toCollect.length ? action("collect", t("invoices.collect")) : "") +
      action("print", t("invoices.print")) +
      action("edit", t("invoices.edit")) +
      action("delete", t("common.delete"), { cls: "danger" }) +
      `</div></td></tr>`;
  }, listKey, -1);
}

function applyCurrency() {
  document.querySelectorAll("[data-currency]").forEach((el) => { el.textContent = displayCurrency(); });
}

/* ---------- The business phone numbers (Settings -> Business details) ----------
   A list of text boxes with an "Add phone number" button. What is typed lives in state.phoneRows until Save Settings, which
   saves the whole list in the settings (and the first number as the older single `phone`, see validation.js). */

let phoneSerial = 0;

// The rows for the numbers a business has now (a business saved before the list existed has its one number); always at least one row.
function phoneRowsFrom(settings) {
  const list = Validation.businessPhones(settings);
  return (list.length ? list : [""]).map((value) => ({ rowId: ++phoneSerial, value }));
}

function renderPhoneRows() {
  const rows = state.phoneRows;
  $("sPhones").innerHTML = rows.map((row, i) =>
    `<div class="phone-row" data-row="${row.rowId}">` +
    `<input type="text" inputmode="tel" class="phone-input" value="${esc(row.value)}" maxlength="${Validation.MAX_PHONE_LENGTH}" aria-label="${esc(t("settings.phoneN", { n: i + 1 }))}" autocomplete="off">` +
    `<button type="button" class="btn small" data-action="remove-phone" aria-label="${esc(t("settings.removePhoneN", { n: i + 1 }))}"${rows.length < 2 ? " disabled" : ""}>${esc(t("common.remove"))}</button>` +
    `</div>`
  ).join("");
  $("addPhone").disabled = rows.length >= Validation.MAX_BUSINESS_PHONES;
}

function addPhoneRow() {
  if (state.phoneRows.length >= Validation.MAX_BUSINESS_PHONES) return null;
  const row = { rowId: ++phoneSerial, value: "" };
  state.phoneRows.push(row);
  return row;
}

// At least one row always stays (an empty one means no phone number).
function removePhoneRow(rowId) {
  if (state.phoneRows.length < 2) return false;
  state.phoneRows = state.phoneRows.filter((r) => String(r.rowId) !== String(rowId));
  return true;
}

function setPhoneRow(rowId, value) {
  const row = state.phoneRows.find((r) => String(r.rowId) === String(rowId));
  if (row) row.value = String(value == null ? "" : value);
}

/* ---------- The staff contacts (Settings -> Business details) ----------
   People with a name and any number of phone numbers, printed under the business name on invoices. What is typed lives in
   state.staffRows until Save Settings. A person always keeps at least one number box; there can be no people at all. */

let staffSerial = 0;
const newStaffPhone = (value) => ({ rowId: ++staffSerial, value: String(value == null ? "" : value) });

function staffRowsFrom(settings) {
  return Validation.businessStaff(settings).map((c) => ({
    rowId: ++staffSerial, name: c.name, phones: (c.phones.length ? c.phones : [""]).map(newStaffPhone),
  }));
}

const findStaff = (rowId) => state.staffRows.find((r) => String(r.rowId) === String(rowId));

function renderStaffRows() {
  const rows = state.staffRows;
  $("sStaff").innerHTML = rows.map((person, i) =>
    `<div class="staff-card" data-staff="${person.rowId}">` +
      `<div class="staff-head">` +
        `<input type="text" class="staff-name" value="${esc(person.name)}" maxlength="${Validation.MAX_STAFF_NAME_LENGTH}" placeholder="${esc(t("settings.staffName"))}" aria-label="${esc(t("settings.staffNameN", { n: i + 1 }))}" autocomplete="off">` +
        `<button type="button" class="btn small" data-action="remove-staff" aria-label="${esc(t("settings.removeStaffN", { n: i + 1 }))}">${esc(t("settings.removeStaff"))}</button>` +
      `</div>` +
      person.phones.map((ph, j) =>
        `<div class="phone-row" data-phone="${ph.rowId}">` +
        `<input type="text" inputmode="tel" class="phone-input staff-phone" value="${esc(ph.value)}" maxlength="${Validation.MAX_PHONE_LENGTH}" aria-label="${esc(t("settings.staffPhoneN", { person: i + 1, n: j + 1 }))}" autocomplete="off">` +
        `<button type="button" class="btn small" data-action="remove-staff-phone" aria-label="${esc(t("settings.removeStaffPhoneN", { person: i + 1, n: j + 1 }))}"${person.phones.length < 2 ? " disabled" : ""}>${esc(t("common.remove"))}</button>` +
        `</div>`
      ).join("") +
      `<button type="button" class="btn small" data-action="add-staff-phone"${person.phones.length >= Validation.MAX_BUSINESS_PHONES ? " disabled" : ""}>${esc(t("settings.addStaffPhone"))}</button>` +
    `</div>`
  ).join("");
  $("addStaff").disabled = rows.length >= Validation.MAX_STAFF;
}

function addStaffRow() {
  if (state.staffRows.length >= Validation.MAX_STAFF) return null;
  const row = { rowId: ++staffSerial, name: "", phones: [newStaffPhone("")] };
  state.staffRows.push(row);
  return row;
}

function removeStaffRow(rowId) {
  const before = state.staffRows.length;
  state.staffRows = state.staffRows.filter((r) => String(r.rowId) !== String(rowId));
  return state.staffRows.length < before;
}

function setStaffName(rowId, value) {
  const person = findStaff(rowId);
  if (person) person.name = String(value == null ? "" : value);
}

function addStaffPhone(rowId) {
  const person = findStaff(rowId);
  if (!person || person.phones.length >= Validation.MAX_BUSINESS_PHONES) return null;
  const phone = newStaffPhone("");
  person.phones.push(phone);
  return phone;
}

// A person keeps at least one number box (an empty one means no number).
function removeStaffPhone(rowId, phoneId) {
  const person = findStaff(rowId);
  if (!person || person.phones.length < 2) return false;
  person.phones = person.phones.filter((p) => String(p.rowId) !== String(phoneId));
  return true;
}

function setStaffPhone(rowId, phoneId, value) {
  const person = findStaff(rowId);
  const phone = person && person.phones.find((p) => String(p.rowId) === String(phoneId));
  if (phone) phone.value = String(value == null ? "" : value);
}

// What is typed, as the list that is saved: blank boxes, repeated numbers and people with neither name nor number left out.
const typedStaff = () => Validation.cleanStaff(state.staffRows.map((p) => ({ name: p.name, phones: p.phones.map((x) => x.value) })));

/* ---------- The product types (Settings -> Product types) ----------
   The list the Product type field of the product form offers. Unlike the business details above it has no Save button: Add and
   Remove save at once (like the language and the paper size) and every product form shows the new list straight away.
   Only settings.productTypes is written. No product, invoice or stock level is touched, so a type taken out of the list stays on
   the products that already carry it (and on the invoices already made). */

// The list as the screen shows it, each type in the language shown now.
function renderProductTypes() {
  const list = Validation.productTypesOf(state.settings);
  $("productTypeList").innerHTML = list.map((value) => {
    const label = Validation.productTypeLabel(value);
    return `<li class="type-row" data-type="${esc(value)}">` +
      `<span class="type-name">${esc(label)}</span>` +
      `<button type="button" class="btn small" data-action="remove-type" aria-label="${esc(t("settings.removeProductTypeN", { type: label }))}">${esc(t("common.remove"))}</button>` +
      `</li>`;
  }).join("");
  $("productTypesEmpty").hidden = list.length > 0;
}

// The Settings panels that fold and unfold (Business details, Product types). Each one is a <name>Panel with a <name>Toggle button
// (its title bar). Folded is the starting point, and again each time Settings is opened (see showView). Nothing is saved: it is only
// how the panel looks, so what is typed, the list, Add, Remove and Save are not touched by it.
const FOLDING_PANELS = ["businessPanel", "productTypesPanel"];

function setSettingsPanelOpen(panelId, open) {
  $(panelId).classList.toggle("is-open", Boolean(open));
  $(panelId.replace(/Panel$/, "Toggle")).setAttribute("aria-expanded", open ? "true" : "false");
}

function toggleSettingsPanel(panelId) {
  setSettingsPanelOpen(panelId, !$(panelId).classList.contains("is-open"));
}

// The sentence for a refused type ({ error } from Validation.addProductType).
function productTypeProblemText(problem) {
  if (problem.error === "empty") return t("settings.productTypeEmpty");
  if (problem.error === "tooLong") return t("settings.productTypeTooLong", { max: Validation.MAX_PRODUCT_TYPE_LENGTH });
  if (problem.error === "tooMany") return t("settings.productTypeTooMany", { max: Validation.MAX_PRODUCT_TYPES });
  return t("settings.productTypeDuplicate", { type: Validation.productTypeLabel(problem.value) });
}

// Adds typed text to the list. Resolves { value } when it was added, or { error: the sentence to show } when it was not
// (empty, too long, already there under another capital letter, accent or spacing, ...). Nothing is saved on an error.
async function addProductTypeToSettings(text) {
  const first = Validation.addProductType(Validation.productTypesOf(state.settings), text);
  if (first.error) return { error: productTypeProblemText(first) };
  const r = await commit((d) => {
    // Checked again against the data about to be saved (a change made in another window may have come first).
    const again = Validation.addProductType(Validation.productTypesOf(d.settings), text);
    if (again.error) return { error: productTypeProblemText(again) };
    d.settings = { ...d.settings, productTypes: again.list };
    return { value: again.value };
  });
  if (r.error) return { error: r.error };
  renderAll();
  return { value: r.value };
}

// Takes a type out of the list after asking. The question says how many products use it; they keep it either way.
// Resolves { removed }, { cancelled } or { error }.
async function removeProductTypeFromSettings(value) {
  if (!Validation.productTypesOf(state.settings).includes(value)) return { cancelled: true };
  const label = Validation.productTypeLabel(value);
  const used = Validation.countProductsOfType(state.products, value);
  const question = used ? tn("settings.productTypeRemoveUsed", used, { type: label }) : t("settings.productTypeRemoveConfirm", { type: label });
  if (!confirm(question)) return { cancelled: true };
  const r = await commit((d) => {
    d.settings = { ...d.settings, productTypes: Validation.removeProductType(Validation.productTypesOf(d.settings), value) };
  });
  if (r.error) return { error: r.error };
  renderAll();
  return { removed: value };
}

// The Add button (and Enter in the box).
function submitProductType() {
  return guard(async () => {
    const input = $("productTypeInput");
    const r = await addProductTypeToSettings(input.value);
    showError("productTypeError", r.error || "");
    if (!r.error) input.value = "";
    input.focus();
  });
}

function clickRemoveProductType(value) {
  return guard(async () => {
    const r = await removeProductTypeFromSettings(value);
    showError("productTypeError", r.error || "");
    if (r.removed !== undefined) $("productTypeInput").focus();   // the button that was pressed is gone
  });
}

// Save Settings: the business details, with every phone number typed (blank rows and repeats of the same number left out).
function saveBusinessSettings() {
  return guard(async () => {
    const phones = Validation.cleanPhoneList(state.phoneRows.map((r) => r.value)).slice(0, Validation.MAX_BUSINESS_PHONES);
    const r = await commit((d) => {
      d.settings = {
        ...d.settings,
        businessName: $("sName").value.trim(),
        address: $("sAddress").value.trim(),
        phone: phones[0] || "",
        phones,
        staff: typedStaff(),
        email: $("sEmail").value.trim(),
        currency: $("sCurrency").value.trim() || CURRENCY,
      };
    });
    if (r.error) { notify(r.error, "error"); return; }
    fillSettingsForm({ force: true });
    renderAll();
  });
}

// Business details typed in the Settings form and not saved yet. While it is true no redraw, change made in another window
// or language change may overwrite what was typed; Save Settings (force) is what puts the saved values back.
let settingsTouched = false;
function fillSettingsForm(options) {
  const keepTyping = settingsTouched && !(options && options.force);
  if (!keepTyping) {
    settingsTouched = false;
    const s = state.settings;
    $("sName").value = s.businessName;
    $("sAddress").value = s.address;
    state.phoneRows = phoneRowsFrom(s);
    state.staffRows = staffRowsFrom(s);
    $("sEmail").value = s.email;
    $("sCurrency").value = s.currency;
  }
  renderPhoneRows();   // from what is typed (state.phoneRows), in the current language
  renderStaffRows();
  renderLogoSetting();
  renderLogoSizeSetting();
  renderLanguageSetting();
}

// The picker lists every registered language by its own name.
function renderLanguageSetting() {
  $("sLanguage").innerHTML = I18n.languages().map((l) => `<option value="${esc(l.code)}">${esc(l.name)}</option>`).join("");
  $("sLanguage").value = state.settings.language;
}

// Static text is marked in index.html with data-i18n (text), data-i18n-placeholder, data-i18n-title and
// data-i18n-aria-label. It is rewritten only when the language changes.
let appliedLanguage = null;
function applyLanguage() {
  const language = I18n.language();
  if (language === appliedLanguage) return;
  appliedLanguage = language;
  document.documentElement.lang = language;
  document.documentElement.dir = I18n.dir();   // "rtl" for Arabic, "ltr" for English and French (css/rtl.css only applies to rtl)
  document.querySelectorAll("[data-i18n]").forEach((el) => { el.textContent = t(el.dataset.i18n); });
  document.querySelectorAll("[data-i18n-placeholder]").forEach((el) => { el.placeholder = t(el.dataset.i18nPlaceholder); });
  document.querySelectorAll("[data-i18n-title]").forEach((el) => { el.title = t(el.dataset.i18nTitle); });
  document.querySelectorAll("[data-i18n-aria-label]").forEach((el) => { el.setAttribute("aria-label", t(el.dataset.i18nAriaLabel)); });
}

// Saves the chosen language with the other settings. If it can't be saved the picker goes back to the saved one.
function saveLanguage(code) {
  return guard(async () => {
    if (!I18n.has(code) || code === state.settings.language) { renderLanguageSetting(); return; }
    const r = await commit((d) => { d.settings.language = code; });
    if (r.error) {
      notify(r.error, "error");
      renderLanguageSetting();
      return;
    }
    // commit() has switched the language; redraw everything in it.
    renderAll();
    renderStorage();
    fillSettingsForm();
  });
}

function applyPaperSize() {
  const paper = state.settings.paper;
  $("paperStyle").textContent = `@page { size: ${paper}; }`;
  document.documentElement.dataset.paper = paper.toLowerCase();
  $("paper" + paper).checked = true;
  applyLogoSize();   // each paper size has its own logo size
  renderLogoSizeSetting();
}

async function savePaper(paper) {
  await flushLogoSize();   // a logo size typed for the paper size being left is saved for that one first
  const r = await commit((d) => { d.settings.paper = paper; });
  if (r.error) notify(r.error, "error");
  applyPaperSize();
  renderInvoice();   // the logo box of the other paper size
}

// Shows the saved Currency display choice in Settings and tells the stylesheet (long centime amounts must wrap, never overlap).
function applyCurrencyUnit() {
  const unit = currencyUnit();
  document.documentElement.dataset.currencyUnit = unit;
  $(unit === "centimes" ? "currencyUnitCentimes" : "currencyUnitDinars").checked = true;
}

// Saves the chosen unit with the other settings and redraws the invoice at once (no reload). Only the setting changes:
// no invoice, payment, stock level or counter is touched. If it can't be saved the choice goes back to the saved one.
async function saveCurrencyUnit(unit) {
  if (!Validation.CURRENCY_UNITS.includes(unit)) { applyCurrencyUnit(); return; }
  const r = await commit((d) => { d.settings.currencyUnit = unit; });
  if (!r.error) { applyCurrencyUnit(); renderAll(); }
  if (r.error) notify(r.error, "error");
  applyCurrencyUnit();
  renderInvoice();
}

function updateBannerHeight() {
  const banner = $("storageBanner");
  document.documentElement.style.setProperty("--banner-h", banner.hidden ? "0px" : banner.offsetHeight + "px");
}

function storageSize() {
  if (storage.usage == null) return "";
  const mb = Math.round((storage.usage / (1024 * 1024)) * 10) / 10;
  return t("storage.sizeUsed", { mb: numberFormat.format(mb) });
}

function quotaText() {
  const keep = storage.persisted === true
    ? t("storage.persisted")
    : storage.persisted === false
      ? t("storage.notProtected")
      : "";
  return [storageSize(), keep].filter(Boolean).join(" ") || t("storage.notReported");
}

// The small reminder in the top bar. It never opens a dialog and never blocks a sale.
function renderReminder() {
  const hasData = storage.mode === "ready" && (state.products.length > 0 || state.invoices.length > 0 || state.suppliers.length > 0 || state.purchases.length > 0);
  const button = $("backupReminder");
  const auto = autoBackup.getStatus();
  // An automatic backup file that is not being kept up to date is worth a warning at the top: it opens Settings.
  if (storage.mode === "ready" && auto.attention) {
    button.hidden = false;
    button.dataset.mode = "auto";
    button.textContent = t("auto.reminderText");
    button.title = t("auto.reminderTitle");
    button.className = "backup-reminder no-print overdue";
    button.disabled = false;
    return;
  }
  const reminder = Validation.backupReminder(storage.backup, hasData, new Date());
  // While the automatic backup file is verified to be current, the "export a backup" reminder is not needed.
  button.hidden = !reminder.text || auto.state === "current";
  button.dataset.mode = "";
  button.title = t("backup.reminderTitle");
  button.textContent = reminder.text ? t("reminder.action", { text: reminder.text }) : "";
  button.className = "backup-reminder no-print " + reminder.level;
  button.disabled = busy;
}

const AUTO_STATUS_TEXT = {
  current: "auto.status.current",
  pending: "auto.status.pending",
  writing: "auto.status.writing",
  error: "auto.status.error",
  "needs-permission": "auto.status.needsPermission",
  "file-newer": "auto.status.fileNewer",
  "not-connected": "auto.status.notConnected",
  unsupported: "auto.status.unsupported",
};

// The "Automatic backup file" section of Settings. "Backup current" is only ever shown for a file that was written
// (or found to hold the latest revision) and read back; a write that has merely started never counts.
function renderAutoBackup() {
  const s = autoBackup.getStatus();
  const locked = busy || storage.mode !== "ready";
  const connection = s.state === "unsupported" ? "auto.connection.unsupported"
    : !s.connected ? "auto.connection.notConnected"
    : s.state === "needs-permission" ? "auto.connection.needsPermission"
    : "auto.connection.connected";
  $("autoNote").textContent = desktopApp ? t("auto.desktopNote", { folder: desktopApp.backupFolder || "-" })
    : s.state === "unsupported" ? t("auto.unsupportedNote")
    : s.state === "not-connected" ? t("auto.notConnectedNote", { name: AutoBackup.FILE_NAME }) + " " + t("auto.intro")
    : t("auto.intro");
  $("autoConnection").textContent = t(connection);
  $("autoFile").textContent = s.fileName || "-";
  $("autoStatus").textContent = t(AUTO_STATUS_TEXT[s.state]);
  $("autoStatus").className = "state-" + s.state;
  $("autoLast").textContent = s.lastSuccessAt ? formatDateTime(s.lastSuccessAt) : t("storage.never");
  $("autoDbRevision").textContent = s.latestRevision === null ? t("auto.unknown") : String(s.latestRevision);
  $("autoBackedRevision").textContent = s.lastRevision === null ? t("auto.none") : String(s.lastRevision);
  $("autoError").textContent = s.error || t("auto.none");
  $("autoChoose").hidden = !desktopApp && s.state === "unsupported";
  $("autoChoose").textContent = t(desktopApp ? "auto.openFolder" : s.connected ? "auto.chooseOther" : "auto.choose");
  $("autoChoose").disabled = desktopApp ? busy : locked;
  $("autoReplace").hidden = !(desktopApp && s.state === "file-newer");
  $("autoReplace").disabled = busy;
  $("autoGrant").hidden = s.state !== "needs-permission";
  $("autoGrant").disabled = busy;
  $("autoRetry").hidden = !(s.connected && (s.state === "error" || s.state === "pending"));
  $("autoRetry").disabled = busy;
}

// What happened to the data older versions kept in this browser, and what can still be done about it.
function renderLegacy() {
  const record = storage.migration;
  const failed = storage.migrationFailed;
  const kept = !!record && record.legacyRetained;
  const lines = [];
  if (failed) {
    lines.push(t("legacy.failed"));
  } else if (record && record.status === "migrated") {
    lines.push(t("legacy.migrated", { counts: describeData(record.counts), date: formatDateTime(record.at) }));
    if (record.rejectedCount) lines.push(tn("legacy.rejected", record.rejectedCount));
    lines.push(t(kept ? "legacy.kept" : "legacy.removed"));
  } else if (record && record.status === "conflict") {
    lines.push(t("legacy.conflict", { older: describeData(record.legacyCounts), current: describeData(record.counts) }));
  } else if (record && record.status === "skipped") {
    lines.push(t("legacy.skipped"));
  }
  if (record && record.legacyDataFile) {
    lines.push(t("legacy.dataFile", { file: record.legacyDataFile }));
  }
  $("legacyBox").hidden = lines.length === 0;
  $("legacyText").textContent = lines.join(" ");

  const hasCopy = failed || (kept && ["migrated", "conflict", "skipped"].includes(record.status));
  const removable = !failed && kept && ((record.status === "migrated" && !!storage.backup.lastBackupAt) || (record.status === "conflict" && !!record.legacyCopyDownloadedAt));
  $("legacyDownload").hidden = !hasCopy;
  $("legacyDownload").disabled = busy;
  $("legacyRemove").hidden = failed || !kept || !["migrated", "conflict"].includes(record.status);
  $("legacyRemove").disabled = busy || !removable;
  $("legacySkip").hidden = !(failed && storage.migrationUnreadable);
  $("legacySkip").disabled = busy;
}

function renderStorage() {
  const m = storage.mode;
  const ready = m === "ready";
  let text = "";
  let action = "";
  let label = "";
  if (m === "unavailable" || m === "failed") {
    text = storage.reason;
    action = "retry";
    label = t("storage.retry");
  } else if (m === "outdated") {
    // A lost connection is reopened in this page (nothing on screen is lost). Reload is offered only when the database
    // now belongs to a newer version than this page's code (see initStorage).
    text = storage.reason;
    action = storage.reloadNeeded ? "reload" : "retry";
    label = t(storage.reloadNeeded ? "storage.reload" : "storage.retry");
  } else if (m === "connecting") {
    text = storage.reason;   // empty unless another window is blocking an update
  }
  const banner = $("storageBanner");
  banner.hidden = !text;
  banner.classList.toggle("blocked", m !== "connecting");
  $("bannerText").textContent = text;
  $("bannerAction").hidden = !action;
  $("bannerAction").textContent = label;
  $("bannerAction").dataset.action = action;
  updateBannerHeight();

  const stateText = t("storage.state." + m);
  const lastBackup = storage.backup.lastBackupAt;
  $("dataFile").textContent = t("storage.database");
  $("dataState").textContent = stateText;
  $("dataState").className = "state-" + m;
  $("dataSummary").textContent = ready ? describeData(state) : "-";
  $("dataSaved").textContent = ready && state.lastSaved ? formatDateTime(state.lastSaved) : ready ? t("storage.nothingSavedYet") : "-";
  $("dataBackup").textContent = lastBackup
    ? formatDateTime(lastBackup) + (storage.backup.lastBackupFile ? ` (${storage.backup.lastBackupFile})` : "")
    : t("storage.never");
  $("dataQuota").textContent = quotaText();
  $("dataNote").textContent = t("storage.note");

  const locked = busy || !ready;
  $("exportBackup").disabled = locked;
  $("importBackup").disabled = locked;
  $("backupDays").disabled = locked;
  $("backupDaysSave").disabled = locked;
  $("persistBtn").hidden = storage.persisted !== false || Boolean(desktopApp);   // the desktop application's storage is not a browser's to evict
  $("persistBtn").disabled = busy;
  renderReminder();
  renderAutoBackup();
  renderLegacy();
}

// Called after the in-memory data was replaced from the file, a backup or another window.
function refreshAfterLoad() {
  // The invoice being corrected was deleted in another window: the edit has nothing left to change.
  if (state.invoiceEdit && !state.invoices.some((i) => i.id === state.invoiceEdit.id)) {
    endEdit();
    showView("invoices");
    notify(t("edit.gone"), "error");
  }
  if (state.editingId && !findProduct(state.editingId)) closeProductForm({ force: true });
  if (state.selectedId && !findProduct(state.selectedId)) state.selectedId = null;
  const notes = syncSaleWithProducts();
  showError("saleError", "");
  fillSettingsForm();
  renderAll();
  renderStorage();
  if (notes.length) notify(notes.join(" "), "error");
  onDebtDataChanged();
}

/* Drawing the screen again rebuilds whole tables and lists. An input or button that had the keyboard focus is replaced by
   a new one, so the focus (and the caret in a text field) is put back on its successor. Nothing else is touched. */
function describeFocus() {
  const el = document.activeElement;
  if (!el || el === document.body || !el.tagName || typeof el.getAttribute !== "function") return null;
  let caret = {};
  try {
    if (typeof el.selectionStart === "number") caret = { start: el.selectionStart, end: el.selectionEnd };
  } catch { /* inputs that have no caret (number, checkbox) */ }
  if (el.id) return { id: el.id, ...caret };
  const attrs = [];
  for (const a of el.attributes) {
    if (a.name.startsWith("data-") || a.name === "name" || a.name === "type") attrs.push([a.name, a.value]);
  }
  const rowKey = ["data-id", "data-line", "data-row"].find((n) => el.closest && el.closest(`[${n}]`));
  const row = rowKey ? el.closest(`[${rowKey}]`) : null;
  const scope = el.parentElement && el.parentElement.closest ? el.parentElement.closest("[id]") : null;
  return { tag: el.tagName.toLowerCase(), attrs, rowKey, rowValue: row ? row.getAttribute(rowKey) : null, scopeId: scope ? scope.id : null, ...caret };
}

function findFocusTarget(d) {
  if (d.id) return document.getElementById(d.id);
  const scope = d.scopeId ? document.getElementById(d.scopeId) : document;
  if (!scope || !scope.querySelectorAll) return null;
  const quote = (v) => String(v).replace(/["\\]/g, "\\$&");
  const selector = d.tag + d.attrs.map(([n, v]) => `[${n}="${quote(v)}"]`).join("");
  const matches = [...scope.querySelectorAll(selector)].filter((n) => {
    if (!d.rowKey) return true;
    const r = n.closest(`[${d.rowKey}]`);
    return Boolean(r) && r.getAttribute(d.rowKey) === d.rowValue;
  });
  return matches.length ? matches[0] : null;
}

function restoreFocus(d) {
  if (!d) return;
  const now = document.activeElement;
  // Focus that was moved somewhere else on purpose is left alone: only focus that was lost is put back.
  if (now && now !== document.body && now.isConnected !== false) return;
  const el = findFocusTarget(d);
  if (!el || typeof el.focus !== "function") return;
  try { el.focus({ preventScroll: true }); } catch { return; }
  if (typeof d.start === "number" && typeof el.setSelectionRange === "function") {
    try { el.setSelectionRange(d.start, d.end); } catch { /* no caret on this kind of input */ }
  }
}

// Runs a drawing function and puts the keyboard focus back on the successor of the element that had it.
function keepFocus(render) {
  const focus = describeFocus();
  try {
    return render();
  } finally {
    restoreFocus(focus);
  }
}

function renderAll() {
  try {
    keepFocus(renderEverything);
  } finally {
    resumeBackup();   // the screen changed: a backup file that was waiting for you to finish may be due now
  }
}

function renderEverything() {
  applyLanguage();
  renderProductFormMode();
  stockForm.renderRows();
  stockForm.refreshTypes();   // the Product type list follows Settings -> Product types (and the language) at once
  renderProductTypes();
  applyPaperSize();
  applyCurrencyUnit();
  applyCurrency();
  renderResults();
  renderSelected();
  renderSellerName();   // before the preview, which prints the name
  renderSale();
  // The two long tables are drawn while their page is open (like Purchases, Workers and the Dashboard, which already did this);
  // opening a page draws the screen again (showView), so a page is never shown out of date.
  if (state.view === "stock") renderStock(); else renderCategoryList();
  if (state.view === "invoices") renderInvoices();
  renderInvoice();
  PurchasesUI.render();
  WorkersUI.render();
  Dashboard.render();
  renderDebtUi();
  ReturnsUI.render();
}

/* ==========================================================================
   OUTSTANDING CUSTOMER DEBT (Sell page)
   Recognizes a returning customer, shows what they still owe, and lets the person carry it onto the sale.
   Everything here is a draft on the screen: nothing is written until the sale is completed (see applySale).
   ========================================================================== */

const BELL_ICON = '<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="M18 8a6 6 0 0 0-12 0c0 7-3 9-3 9h18s-3-2-3-9"/><path d="M13.7 21a2 2 0 0 1-3.4 0"/></svg>';

let debtNoticeCache = "";
let debtDialogReturnFocus = null;

// The customers with what they owe, over every invoice: worked out once per version of the data (every change replaces the invoice
// and transfer lists, see adopt), not on every keystroke of the customer fields.
let debtDirectoryCache = { invoices: null, transfers: null, value: null };
function debtDirectory() {
  const c = debtDirectoryCache;
  if (c.invoices !== state.invoices || c.transfers !== state.debtTransfers) {
    c.value = Debt.directory(state.invoices, state.debtTransfers);
    c.invoices = state.invoices;
    c.transfers = state.debtTransfers;
  }
  return c.value;
}

// How much of an older invoice is already on the sale being prepared.
function draftAmountFor(invoiceId) {
  const entry = (state.sale.debts || []).find((d) => d.sourceInvoiceId === invoiceId);
  return entry ? round2(toNumber(entry.amount)) : 0;
}

// What the notice has to show for the customer on the sale right now (null until the customer is confirmed/selected,
// so nothing appears while the name is still being typed).
//   { kind: "confirmed", key, group, owed }  or  { kind: "choose", key, candidates: [{ group, owed }] }
function debtView() {
  if (!state.debtUi.armed || state.invoiceEdit) return null;
  const resolved = Debt.resolve(state.sale.customer, debtDirectory(), state.sale.identity);
  if (resolved.status === "confirmed") {
    const owed = Debt.outstanding(resolved.group, state.debtTransfers);
    return owed.count ? { kind: "confirmed", key: resolved.group.keys[0], group: resolved.group, owed } : null;
  }
  if (resolved.status === "choose") {
    const candidates = resolved.candidates
      .map((group) => ({ group, owed: Debt.outstanding(group, state.debtTransfers) }))
      .filter((c) => c.owed.count);
    return candidates.length ? { kind: "choose", key: "choose:" + candidates.map((c) => c.group.keys[0]).join("|"), candidates } : null;
  }
  return null;
}

const debtDismissed = (view) => !!view && state.debtUi.dismissedKey === view.key;

function debtInvoiceCard(row) {
  const inv = row.invoice;
  const cur = inv.currency;
  const inSale = draftAmountFor(inv.id);
  const transferred = row.transferred > 0 ? `<div><dt>${esc(t("debt.row.transferred"))}</dt><dd>${esc(money(row.transferred, cur))}</dd></div>` : "";
  return `<li class="debt-invoice">` +
    `<div class="debt-invoice-head"><span class="debt-invoice-title">${esc(t("debt.invoiceHeading", { number: inv.invoiceNumber, date: formatDate(inv.date) }))}</span>` +
    `<button type="button" class="btn small" data-debt-view="${esc(inv.id)}" aria-label="${esc(t("debt.viewAria", { number: inv.invoiceNumber }))}">${esc(t("debt.viewInvoice"))}</button></div>` +
    `<dl class="debt-figures">` +
    `<div><dt>${esc(t("debt.row.total"))}</dt><dd>${esc(money(row.due, cur))}</dd></div>` +
    `<div><dt>${esc(t("debt.row.paid"))}</dt><dd>${esc(money(row.paid, cur))}</dd></div>` +
    transferred +
    `<div class="debt-outstanding"><dt>${esc(t("debt.row.outstanding"))}</dt><dd>${esc(money(row.available, cur))}</dd></div>` +
    `</dl>` +
    (inSale > 0 ? `<p class="debt-insale small">${esc(t("debt.inSale", { amount: money(inSale, cur) }))}</p>` : "") +
    `</li>`;
}

function debtNoticeHtml(view) {
  if (!view) return "";
  const head = (title, subtitle) => `<div class="debt-head"><span class="debt-icon">${BELL_ICON}</span><div><h3 id="debtNoticeTitle">${esc(title)}</h3><p class="muted small">${esc(subtitle)}</p></div></div>`;
  const later = `<button type="button" class="btn" data-debt-action="later">${esc(t("debt.later"))}</button>`;

  if (view.kind === "choose") {
    const items = view.candidates.map(({ group, owed }) => {
      const label = group.name + (group.phone ? " · " + group.phone : " · " + t("debt.noPhone"));
      return `<li class="debt-candidate"><div><strong>${esc(label)}</strong><div class="muted small">${esc(tn("debt.unpaidCount", owed.count))} · ${esc(t("debt.chooseOwed", { amount: money(owed.total) }))}</div></div>` +
        `<button type="button" class="btn small primary" data-debt-pick="${esc(group.keys[0])}" aria-label="${esc(t("debt.chooseAria", { name: group.name }))}">${esc(t("debt.chooseBtn"))}</button></li>`;
    }).join("");
    return head(t("debt.chooseTitle"), t("debt.chooseText")) + `<ul class="debt-candidates">${items}</ul><div class="debt-actions">${later}</div>`;
  }

  const { group, owed } = view;
  const available = owed.rows.filter((row) => draftAmountFor(row.invoice.id) <= 0);
  const addBtn = available.length ? `<button type="button" class="btn primary" data-debt-action="add">${esc(t("debt.add"))}</button>` : "";
  return head(t("debt.title"), t("debt.subtitle")) +
    `<p class="debt-customer"><strong>${esc(t("debt.customer", { name: group.name }))}</strong> · ${esc(tn("debt.unpaidCount", owed.count))}</p>` +
    `<ul class="debt-list">${owed.rows.map(debtInvoiceCard).join("")}</ul>` +
    `<p class="debt-total"><span>${esc(t("debt.totalOutstanding"))}</span><strong>${esc(money(owed.total))}</strong></p>` +
    `<div class="debt-actions">${addBtn}${later}</div>`;
}

function renderDebtUi() {
  const view = debtView();
  const hidden = !view || debtDismissed(view);
  const notice = $("debtNotice");
  const html = hidden ? "" : debtNoticeHtml(view);
  notice.hidden = hidden;
  // Only touch the card when it changed, so a screen reader does not re-read it and focus is not lost.
  if (html !== debtNoticeCache) { notice.innerHTML = html; debtNoticeCache = html; }

  // After "Remind Me Later" a small reminder stays beside the customer fields.
  const reminder = $("debtReminder");
  const reminded = !!view && view.kind === "confirmed" && debtDismissed(view);
  reminder.hidden = !reminded;
  $("debtReminderText").textContent = reminded ? t("debt.reminder", { amount: money(view.owed.total) }) : "";
  renderSuggestions();
}

function renderSuggestions() {
  const list = $("custSuggest");
  const input = $("custName");
  const items = state.debtUi.suggestions;
  const open = items.length > 0;
  list.hidden = !open;
  list.innerHTML = items.map((group, i) =>
    `<li role="option" id="custSuggest-${i}" data-debt-pick="${esc(group.keys[0])}" aria-selected="${i === state.debtUi.suggestIndex}"${i === state.debtUi.suggestIndex ? ' class="active"' : ""}>` +
    `<span>${esc(group.name)}${group.phone ? " · " + esc(group.phone) : ""}</span>` +
    (group.debt > 0 ? `<span class="owes">${esc(t("debt.suggestOwes", { amount: money(group.debt) }))}</span>` : "") + `</li>`).join("");
  input.setAttribute("aria-expanded", String(open));
  if (open && state.debtUi.suggestIndex >= 0) input.setAttribute("aria-activedescendant", "custSuggest-" + state.debtUi.suggestIndex);
  else input.removeAttribute("aria-activedescendant");
}

// The carried-forward lines of the sale on screen (with a button to take one out again).
function renderSaleDebts() {
  renderRenameReported();   // the box under the customer fields follows the same data (and also serves an invoice being edited)
  const box = $("saleDebts");
  const lines = draftCarriedLines(state.sale);
  box.hidden = lines.length === 0;
  if (!lines.length) { box.innerHTML = ""; return; }
  box.innerHTML = `<h3>${esc(t("debt.draftTitle"))}</h3><ul>` + lines.map((l) =>
    `<li><div><strong>${esc(t("debt.draftLine", { number: l.sourceInvoiceNumber }))}</strong><div class="muted small">${esc(formatDate(l.sourceDate))}</div></div>` +
    `<span class="debt-amount">${esc(money(l.amount))}</span>` +
    `<button type="button" class="btn small danger" data-debt-remove="${esc(l.sourceInvoiceId)}" aria-label="${esc(t("debt.removeAria", { number: l.sourceInvoiceNumber }))}">${esc(t("common.remove"))}</button></li>`).join("") +
    `</ul><p class="muted small">${esc(t("debt.draftNote"))}</p>`;
}

// The customer fields were typed in: nothing is looked up until the person settles on a customer.
function onCustomerTyped(field) {
  const ui = state.debtUi;
  if (state.invoiceEdit) { ui.suggestions = []; ui.suggestIndex = -1; renderSuggestions(); return; }   // an edited invoice has its customer already
  ui.armed = false;
  ui.dismissedKey = null;
  ui.suggestIndex = -1;
  ui.suggestions = field === "name" ? Debt.suggest(state.sale.customer.name, debtDirectory()) : [];
  dropDebtsIfCustomerChanged();
  renderDebtUi();
}

// Debt on the sale belongs to ONE customer: when the name or phone no longer identifies them, it comes off.
function dropDebtsIfCustomerChanged() {
  if (!state.sale.debts.length) return;
  const ctx = debtContext();
  const theirs = ctx.group && state.sale.debts.every((d) => ctx.group.invoices.some((i) => i.id === d.sourceInvoiceId));
  if (theirs) return;
  state.sale.debts = [];
  rememberReportedCustomer(state.sale, null);
  notify(t("debt.customerChanged"), "error");
}

// The person finished with the customer fields (left them, pressed Enter): now their debt may be looked up.
function onCustomerSettled() {
  const ui = state.debtUi;
  if (state.invoiceEdit) return;
  ui.armed = true;
  ui.suggestions = [];
  ui.suggestIndex = -1;
  const notice = $("debtNotice");
  const wasShown = !notice.hidden;
  const before = debtNoticeCache;
  renderDebtUi();
  // Bring the card into view when it has just appeared or changed. When it was already showing, the page stays where it is: this
  // runs when the name box loses focus, which is also what happens the moment a button of the card is pressed (mousedown), and
  // scrolling then would move that button out from under the pointer, so the click would be lost.
  if (!notice.hidden && (!wasShown || debtNoticeCache !== before)) scrollDebtNoticeIntoView();
}

function scrollDebtNoticeIntoView() {
  const notice = $("debtNotice");
  if (!notice.hidden && typeof notice.scrollIntoView === "function") notice.scrollIntoView({ block: "nearest" });
}

// The person chose a customer from the suggestions or from the "is this the customer?" list.
function pickCustomer(key) {
  const group = debtDirectory().find((g) => g.keys.includes(key));
  if (!group) return;
  const c = state.sale.customer;
  c.name = group.name;
  c.phone = group.phone || "";
  if (!String(c.address).trim()) c.address = group.address || "";
  $("custName").value = c.name;
  $("custPhone").value = c.phone;
  $("custAddress").value = c.address;
  state.sale.identity = Debt.identityOf(group, c);
  Object.assign(state.debtUi, { armed: true, dismissedKey: null, suggestions: [], suggestIndex: -1 });
  dropDebtsIfCustomerChanged();
  refreshLive();
  renderSaleDebts();
  renderDebtUi();
  scrollDebtNoticeIntoView();
}

function dismissDebtNotice() {
  const view = debtView();
  if (!view) return;
  state.debtUi.dismissedKey = view.key;
  renderDebtUi();
  const field = $("custName");
  if (field && field.focus) field.focus();
}

function showDebtNoticeAgain() {
  state.debtUi.dismissedKey = null;
  renderDebtUi();
  const first = $("debtNotice").querySelector && $("debtNotice").querySelector("button");
  if (first && first.focus) first.focus();
}

// Adds [{ sourceInvoiceId, amount }] to the sale (all or nothing). { ok } or { error }.
function addDebtToSale(picks) {
  const result = Debt.addToDraft(state.sale.debts, picks, debtContext());
  if (result.error) return { error: result.error };
  state.sale.debts = result.draft;
  rememberReportedCustomer(state.sale, debtContext().group);
  const numbers = picks.map((p) => (state.invoices.find((i) => i.id === p.sourceInvoiceId) || {}).invoiceNumber).filter(Boolean).join(", ");
  showError("saleError", paidError());
  refreshLive();
  renderSaleDebts();
  renderDebtUi();
  return { ok: true };
}

function removeDebtFromSale(invoiceId) {
  const source = state.invoices.find((i) => i.id === invoiceId);
  state.sale.debts = Debt.removeFromDraft(state.sale.debts, invoiceId);
  rememberReportedCustomer(state.sale, null);
  showError("saleError", paidError());
  refreshLive();
  renderSaleDebts();
  renderDebtUi();
}

// Called when saved data changed under the sale on screen (a payment, a deletion, a restored backup, another window):
// the draft amounts are checked against the new balances and lowered or removed when they no longer fit.
function onDebtDataChanged() {
  if (state.sale.debts.length) {
    const { draft, notes } = Debt.syncDraft(state.sale.debts, debtContext());
    if (notes.length) {
      state.sale.debts = draft;
      rememberReportedCustomer(state.sale, null);
      notify(notes.join(" "), "error");
    }
  }
  renderSaleDebts();
  renderTotals();
  renderInvoice();
  renderDebtUi();
}

/* ---------- Confirmation dialog ---------- */

function debtDialogRowsData() {
  const view = debtView() || {};
  const owed = view.kind === "confirmed" ? view.owed : Debt.outstanding({ invoices: [] }, state.debtTransfers);
  return owed.rows.filter((row) => draftAmountFor(row.invoice.id) <= 0);
}

function openDebtDialog() {
  const rows = debtDialogRowsData();
  if (!rows.length) return false;
  debtDialogReturnFocus = typeof document.activeElement !== "undefined" ? document.activeElement : null;
  $("debtDialogRows").innerHTML = rows.map((row) => {
    const inv = row.invoice;
    const n = esc(inv.invoiceNumber);
    return `<div class="debt-dialog-row" data-id="${esc(inv.id)}" data-available="${row.available}">` +
      `<label class="debt-dialog-pick"><input type="checkbox" data-debt-include${rows.length === 1 ? " checked" : ""} aria-label="${esc(t("debt.dialogPick", { number: inv.invoiceNumber }))}"> <strong>${esc(t("debt.dialogInvoice"))}: ${n}</strong></label>` +
      `<div class="debt-dialog-figs"><span>${esc(t("debt.dialogDate"))}</span><span>${esc(formatDate(inv.date))}</span>` +
      `<span>${esc(t("debt.dialogRemaining"))}</span><span>${esc(money(row.available, inv.currency))}</span></div>` +
      `<label class="debt-dialog-amount"><span>${esc(t("debt.dialogAmount"))}</span>` +
      `<input type="number" inputmode="decimal" min="0.01" step="0.01" max="${row.available}" value="${row.available}" data-debt-amount aria-label="${esc(t("debt.dialogAmountAria", { number: inv.invoiceNumber }))}"${rows.length === 1 ? "" : " disabled"}></label>` +
      `</div>`;
  }).join("");
  showError("debtDialogError", "");
  updateDebtDialogTotals();
  const dialog = $("debtDialog");
  if (typeof dialog.showModal === "function") dialog.showModal(); else dialog.setAttribute("open", "");
  const first = $("debtDialogRows").querySelector && $("debtDialogRows").querySelector("input");
  if (first && first.focus) first.focus();
  return true;
}

function closeDebtDialog() {
  const dialog = $("debtDialog");
  if (typeof dialog.close === "function") dialog.close(); else dialog.removeAttribute("open");
  if (debtDialogReturnFocus && typeof debtDialogReturnFocus.focus === "function") debtDialogReturnFocus.focus();
  debtDialogReturnFocus = null;
  resumeBackup();
}

// What the person ticked in the dialog: [{ sourceInvoiceId, amount }] (the amount as typed, checked later).
function collectDebtPicks() {
  const picks = [];
  for (const row of $("debtDialogRows").querySelectorAll(".debt-dialog-row")) {
    if (!row.querySelector("[data-debt-include]").checked) continue;
    picks.push({ sourceInvoiceId: row.dataset.id, amount: row.querySelector("[data-debt-amount]").value.trim() });
  }
  return picks;
}

function updateDebtDialogTotals() {
  const adding = round2(collectDebtPicks().reduce((sum, p) => { const n = Number(p.amount); return sum + (Number.isFinite(n) && n > 0 ? n : 0); }, 0));
  const current = saleDue(state.sale);
  $("debtDialogAdding").textContent = money(adding);
  $("debtDialogCurrent").textContent = money(current);
  $("debtDialogNew").textContent = money(round2(current + adding));
}

function confirmDebtDialog() {
  const picks = collectDebtPicks();
  if (!picks.length) { showError("debtDialogError", t("debt.dialogNone")); return; }
  const result = addDebtToSale(picks);
  if (result.error) { showError("debtDialogError", result.error); return; }
  closeDebtDialog();
}

/* ---------- The custom item dialog ----------
   "+ Custom Item" opens one dialog to add (or edit) a line that is not a Stock product. Nothing is saved from here: the line joins the
   sale on screen (see addCustomToSale) and is saved with the invoice like any other line. */

let customDialogReturnFocus = null;
let customDialogLine = null;   // the lineId being edited, or null when a new custom item is added

// The units offered while typing (the unit itself is free text: anything can be typed).
function renderCustomUnitList() {
  const units = [t("unit.box"), t("unit.m2"), t("unit.piece"), t("custom.unitBag"), t("unit.kg"), t("unit.m"), t("custom.unitLiter")];
  $("customUnitList").innerHTML = units.map((u) => `<option value="${esc(u)}"></option>`).join("");
}

// The total shown in the dialog: quantity x unit price, worked out the way the line will be (nothing when it can not be yet).
function updateCustomTotal() {
  const qtyText = $("customQty").value.trim();
  const priceText = $("customPrice").value.trim();
  const qty = Number(qtyText);
  const price = Number(priceText);
  const ready = qtyText !== "" && priceText !== "" && Number.isFinite(qty) && qty > 0 && Number.isFinite(price) && price >= 0;
  $("customTotal").textContent = money(ready ? Calc.calculateLineTotal(Calc.cleanNumber(qty), Calc.roundMoney(price)) : 0);
}

function openCustomDialog(lineId) {
  const line = lineId ? findSaleItem(lineId) : null;
  if (lineId && !(line && isCustomItem(line))) return false;
  customDialogLine = line ? line.lineId : null;
  customDialogReturnFocus = typeof document.activeElement !== "undefined" ? document.activeElement : null;
  $("customDialogTitle").textContent = t(line ? "custom.titleEdit" : "custom.title");
  $("customConfirm").textContent = t(line ? "custom.save" : "custom.add");
  $("customName").value = line ? line.name : "";
  $("customNote").value = line && line.note ? line.note : "";
  $("customQty").value = line ? String(line.qty) : "1";
  $("customUnit").value = line ? line.unit : "";
  $("customPrice").value = line ? String(line.unitPrice) : "";
  $("customCurrency").textContent = displayCurrency();
  renderCustomUnitList();
  showError("customError", "");
  updateCustomTotal();
  const dialog = $("customDialog");
  if (typeof dialog.showModal === "function") dialog.showModal(); else dialog.setAttribute("open", "");
  if ($("customName").focus) $("customName").focus();
  return true;
}

function closeCustomDialog() {
  const dialog = $("customDialog");
  if (typeof dialog.close === "function") dialog.close(); else dialog.removeAttribute("open");
  if (customDialogReturnFocus && typeof customDialogReturnFocus.focus === "function") customDialogReturnFocus.focus();
  customDialogReturnFocus = null;
  customDialogLine = null;
  resumeBackup();
}

// Adds (or saves) the custom item typed in the dialog. The dialog stays open, with the problem written in it, when something is wrong.
function submitCustomDialog() {
  const raw = { name: $("customName").value, note: $("customNote").value, qty: $("customQty").value, unit: $("customUnit").value, unitPrice: $("customPrice").value };
  const result = customDialogLine ? updateCustomLine(customDialogLine, raw) : addCustomToSale(raw);
  if (result.error) {
    showError("customError", result.error);
    const field = { name: "customName", qty: "customQty", unit: "customUnit", price: "customPrice", note: "customNote" }[result.field];
    if (field && $(field).focus) $(field).focus();
    return result;
  }
  showError("customError", "");
  closeCustomDialog();
  showError("addError", "");
  showError("saleError", "");
  state.previewInvoice = state.previewReturn = null;
  renderSale();
  renderInvoice();
  return result;
}

/* ==========================================================================
   NAVIGATION
   ========================================================================== */

// The open page is remembered for this browser tab only (sessionStorage), so if the page is ever reloaded
// (a browser refresh, a development server reloading on a file change) it comes back on the same page
// instead of Sell. This is screen position only; no business data is kept there.
const VIEW_KEY = "invoisy-view";
function rememberView(name) {
  try { sessionStorage.setItem(VIEW_KEY, name); } catch { /* storage blocked: the page just opens on Sell */ }
}
function rememberedView() {
  try {
    const name = sessionStorage.getItem(VIEW_KEY);
    if (name && document.querySelector('.nav-btn[data-view="' + name + '"]')) return name;
  } catch { /* storage blocked */ }
  return "dashboard";
}

/* ---------- When something outside Invoisy reloads the page ----------
   The page can be reloaded by a tool that is not part of Invoisy: typically a development server with live reload
   (such as the VS Code "Live Server" extension) that reloads every open page when ANY file in its folder changes,
   and the automatic backup writes invoisy-data.json after each save. If that file is inside the watched folder,
   each save is followed, a moment later, by a reload (and the page used to come back as if nothing had happened).
   Invoisy cannot stop such a tool, so it makes sure a reload never costs the person anything:
     - the "Sale completed" dialog is remembered for this tab (the invoice itself is already committed) and is
       opened again after the reload, so Print Invoice can still be pressed;
     - closing or reloading the page with typed work that is not saved yet asks first (see hasUnsavedWork);
     - a reload right after a save is explained once, with what to change.
   Screen position only, in sessionStorage: no business data is kept there. */
const SALE_DONE_KEY = "invoisy-sale-done";
const LAST_COMMIT_KEY = "invoisy-last-commit";
const RELOAD_AFTER_SAVE_MS = 8000;

function sessionGet(key) {
  try { return sessionStorage.getItem(key); } catch { return null; }
}
function sessionSet(key, value) {
  try {
    if (value === null) sessionStorage.removeItem(key); else sessionStorage.setItem(key, value);
  } catch { /* storage blocked: nothing is remembered, everything else works as before */ }
}

// The sale whose dialog is open ({ id, number }), or null once it was answered.
function rememberSaleDone(done) {
  sessionSet(SALE_DONE_KEY, done ? JSON.stringify({ id: done.id, number: done.number }) : null);
}
function rememberedSaleDone() {
  try {
    const done = JSON.parse(sessionGet(SALE_DONE_KEY) || "null");
    return done && done.id !== undefined && done.id !== null ? { id: done.id, number: done.number } : null;
  } catch { return null; }
}

// After a (re)load: if the page went away while the "Sale completed" dialog was waiting for an answer, ask again.
// Only a saved invoice is offered; one that no longer exists is forgotten quietly.
function restoreSaleDone() {
  const pending = rememberedSaleDone();
  if (!pending || state.saleDone) return false;
  const invoice = state.invoices.find((i) => i.id === pending.id);
  if (!invoice) { rememberSaleDone(null); return false; }
  state.previewInvoice = invoice; state.previewReturn = null;
  renderInvoice();
  openSaleDoneDialog(invoice);
  return true;
}

function markCommit() {
  sessionSet(LAST_COMMIT_KEY, String(Date.now()));
}

// True when this page load is a reload that came right after Invoisy saved something. Said once, then forgotten.
function reloadedRightAfterSave() {
  const last = Number(sessionGet(LAST_COMMIT_KEY));
  sessionSet(LAST_COMMIT_KEY, null);
  if (!last || !(Date.now() - last >= 0) || Date.now() - last > RELOAD_AFTER_SAVE_MS) return false;
  try {
    const entry = performance.getEntriesByType("navigation")[0];
    return Boolean(entry) && entry.type === "reload";
  } catch { return false; }
}

// Typed work that exists only on the screen: an invoice being corrected, a sale in preparation, a product being typed.
let productFormTouched = false;
function hasUnsavedWork() {
  const sale = state.sale;
  const customer = (sale && sale.customer) || {};
  const saleStarted = Boolean(sale) && (sale.items.length > 0 || Boolean(customer.name || customer.phone || customer.address));
  return editDirty() || saleStarted || productFormTouched;
}

/* The automatic backup file waits while you are in the middle of something.
   Writing it makes a tool that watches the folder (a live-reload server) reload the page, and a reload at the wrong
   moment is what interrupts the print-choice dialog or a sale being typed. So the file is not written while a dialog is
   waiting for an answer or while there is work on screen that is not saved yet. Nothing is at risk meanwhile: every
   change is already in the database, the file is only a copy. It is written shortly after the moment is over (see
   resumeBackup), and at the next start at the latest. */
function backupShouldWait() {
  const debtDialog = $("debtDialog");
  const customDialog = $("customDialog");
  return Boolean(state.saleDone) || Boolean(printAsk) || Boolean(printNext) || Boolean(debtDialog && debtDialog.open) || Boolean(customDialog && customDialog.open) || hasUnsavedWork() || settingsTouched;
}

function resumeBackup() {
  try { autoBackup.resume(); } catch { /* the backup never disturbs the screen */ }
}

function showView(name, options) {
  // Leaving an invoice that is being edited with typed changes asks first; leaving with none just closes the edit.
  if (state.invoiceEdit && name !== "sell") {
    if (editDirty() && !confirm(t("edit.leaveConfirm"))) return false;
    endEdit();
  }
  const keepPreview = options && options.keepPreview;
  const previous = state.view;
  state.view = name;
  if (previous === "stock" && name !== "stock") state.stockFocusId = null;   // the mark from "Open in Stock" is gone once Stock is left

  document.querySelectorAll(".view").forEach((v) => { v.hidden = v.id !== "view-" + name; });
  document.querySelectorAll(".nav-btn").forEach((b) => {
    if (b.dataset.view === name) b.setAttribute("aria-current", "page");
    else b.removeAttribute("aria-current");
  });
  $("app").dataset.view = name;
  rememberView(name);

  let notes = [];
  if (keepPreview) ReturnsUI.leave();   // a saved invoice is being opened: it is shown by the Sale side of this page
  if (name === "sell") {
    notes = syncSaleWithProducts();
    if (!keepPreview && previous !== "sell") state.previewInvoice = state.previewReturn = null;
  }
  if (name === "settings" && previous !== "settings") FOLDING_PANELS.forEach((id) => setSettingsPanelOpen(id, false));   // folded each time Settings is opened
  if (name === "settings") fillSettingsForm();

  renderAll();
  if (notes.length) notify(notes.join(" "), "error");
  return true;
}

// "Open in Stock" on a Dashboard card: the Stock page, narrowed to that product (name and size), with its row marked.
function openProductInStock(id) {
  const product = state.products.find((p) => p.id === id);
  if (!product) return;
  if (!showView("stock")) return;
  state.stockFocusId = id;
  $("stockFilter").value = [product.name, product.tileSize].filter(Boolean).join(" ");
  renderStock();
  const rows = $("stockBody").children;
  const row = rows ? Array.from(rows).find((r) => r.dataset && r.dataset.id === id) : null;
  if (row && row.scrollIntoView) row.scrollIntoView({ block: "center" });
}

// "View invoices" on a Dashboard customer: the Invoices page, searched for that customer.
function showInvoicesFor(text) {
  if (!showView("invoices")) return;
  $("invoiceFilter").value = String(text || "");
  renderInvoices();
}

function goToAddProduct() {
  if (showView("stock")) openProductForm();
}

/* ==========================================================================
   EVENTS
   ========================================================================== */

function selectProduct(id) {
  state.selectedId = id;
  renderResults();
  renderSelected();
}

function bindEvents() {
  // The Stock form's fields are drawn by the shared product form (product-form.js); it handles its own price rows.
  const productFields = $("productFields");
  productFields.innerHTML = stockForm.html();
  for (const type of ["input", "change", "click"]) productFields.addEventListener(type, (e) => stockForm.handle(e));
  productFields.addEventListener("input", (e) => { if (e.target && (e.target.id === "pName" || e.target.id === "pTileSize")) renderProductSuggestions(); });
  productFields.addEventListener("click", (e) => {
    const btn = e.target && e.target.closest && e.target.closest("[data-similar]");
    const item = btn && btn.closest("[data-id]");
    if (item) useSuggestion(item.dataset.id, btn.dataset.similar);
  });

  // Navigation and shared buttons
  document.querySelectorAll(".nav-btn").forEach((b) => b.addEventListener("click", () => {
    if (b.dataset.view === state.view) { PurchasesUI.home(b.dataset.view); if (b.dataset.view === "workers") WorkersUI.home(); }   // the menu button of the open page returns to its list
    showView(b.dataset.view);
  }));
  $("brand").addEventListener("click", () => showView("dashboard"));
  document.addEventListener("click", (e) => {
    const action = e.target.closest("[data-action='goto-add'], [data-action='demo']");
    if (!action) return;
    if (action.dataset.action === "goto-add") goToAddProduct();
    else loadDemoData();
  });

  PurchasesUI.bind();
  WorkersUI.bind();
  Dashboard.bind();

  // Product picker
  const search = $("search");
  search.addEventListener("input", () => {
    state.results = findMatches(search.value);
    state.selectedId = state.results.length ? state.results[0].id : null;
    renderResults();
    renderSelected();
  });
  search.addEventListener("keydown", (e) => {
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      if (!state.results.length) return;
      const index = state.results.findIndex((p) => p.id === state.selectedId);
      const next = e.key === "ArrowDown" ? Math.min(index + 1, state.results.length - 1) : Math.max(index - 1, 0);
      selectProduct(state.results[next].id);
    } else if (e.key === "Enter") {
      e.preventDefault();
      if (!state.selectedId && state.results.length) selectProduct(state.results[0].id);
      if (state.selectedId) { $("addQty").focus(); $("addQty").select(); }
    }
  });
  $("results").addEventListener("scroll", loadMoreResults, { passive: true });
  $("results").addEventListener("click", (e) => {
    const row = e.target.closest(".result");
    if (!row) return;
    selectProduct(row.dataset.id);
    $("addQty").focus();
    $("addQty").select();
  });
  $("addForm").addEventListener("submit", (e) => {
    e.preventDefault();
    const result = addToSale(state.selectedId, $("addQty").value.trim(), $("addUnit").value);
    if (result.error) {
      showError("addError", result.error + (result.lowStock ? " " + t("sell.partialHint") : ""));
      $("addQty").focus();
      return;
    }
    showError("addError", "");
    showError("saleError", "");
    // An area was turned into whole boxes: say what was added (what was asked, the boxes, and the m² they cover).
    if (result.converted) {
      const c = result.converted;
      notify(I18n.tn("sale.areaToBoxes", c.boxes, { requested: numberFormat.format(c.requested), exact: numberFormat.format(c.exact), area: numberFormat.format(c.area) }));
    }
    state.selectedId = null;
    state.previewInvoice = state.previewReturn = null;
    search.value = "";
    $("addQty").value = 1;
    renderResults();
    renderSelected();
    renderSale();
    renderInvoice();
    search.focus();
  });
  $("addQty").addEventListener("input", () => showError("addError", ""));

  // Current sale rows
  const saleBody = $("saleBody");
  saleBody.addEventListener("input", (e) => {
    const input = e.target.closest("input[data-field]");
    if (!input) return;
    const row = input.closest("tr");
    const id = row.dataset.id;
    const field = input.dataset.field;
    if (field === "partial") return;   // the checkbox is handled on "change"
    const wasPartial = Boolean(findSaleItem(id) && findSaleItem(id).partial);
    const result = field === "qty" ? updateSaleQuantity(id, input.value.trim())
      : field === "deliver" ? updateSaleDeliverNow(id, input.value.trim())
      : field === "cunit" ? updateCustomUnit(id, input.value)   // the unit of a custom line is free text
      : updateSalePrice(id, input.value.trim());
    if (result.clamped) input.value = field === "deliver" ? deliverNowQty(findSaleItem(id)) : findSaleItem(id).qty;
    // A quantity brought back to the stock: tell the person they can sell it all and let the customer collect the rest later.
    const hint = result.clamped && field === "qty" && !wasPartial ? " " + t("sell.partialHint") : "";
    row.querySelector("[data-row-error]").textContent = result.error ? result.error + hint : "";
    showError("saleError", "");
    refreshLive();
  });
  saleBody.addEventListener("change", (e) => {
    const toggle = e.target.closest("input[data-field='partial']");
    if (toggle) {
      const result = setSalePartial(toggle.closest("tr").dataset.id, toggle.checked);
      if (result.error) notify(result.error, "error");
      showError("saleError", "");
      state.previewInvoice = state.previewReturn = null;
      renderSale();
      renderInvoice();
      return;
    }
    const unitSelect = e.target.closest("select[data-field='unit']");
    if (unitSelect) {
      const rowId = unitSelect.closest("tr").dataset.id;
      const result = updateSaleUnit(rowId, unitSelect.value);
      if (result.revert) {
        unitSelect.value = findSaleItem(rowId).sellingUnit;
        unitSelect.closest("tr").querySelector("[data-row-error]").textContent = result.error;
        return;
      }
      if (result.merged) {
        state.previewInvoice = state.previewReturn = null;
        renderSale();
        renderInvoice();
        return;
      }
      const row = unitSelect.closest("tr");
      const line = findSaleItem(rowId);
      const whole = Calc.isWholeUnit(line.sellingUnit);
      row.querySelector("[data-row-error]").textContent = result.error || "";
      row.querySelector(".price-input").value = line.unitPrice;   // show the price calculated for the new unit
      if (result.priceReset) notify(t("sell.priceReset", { unit: unitLabel(line.priceUnit || line.sellingUnit, 1).toLowerCase() }));
      row.querySelector(".qty-input").min = whole ? 1 : 0;
      row.querySelector(".qty-input").step = whole ? 1 : "any";
      state.previewInvoice = state.previewReturn = null;
      refreshLive();
      return;
    }
    // On leaving a field, show the value that is actually in the sale.
    const input = e.target.closest("input[data-field]");
    if (!input) return;
    const row = input.closest("tr");
    const item = findSaleItem(row.dataset.id);
    if (!item) return;
    input.value = input.dataset.field === "qty" ? item.qty : input.dataset.field === "deliver" ? deliverNowQty(item) : input.dataset.field === "cunit" ? item.unit : item.unitPrice;
    row.querySelector("[data-row-error]").textContent = "";
  });
  saleBody.addEventListener("click", (e) => {
    const editCustom = e.target.closest("[data-action='edit-custom']");
    if (editCustom) { openCustomDialog(editCustom.closest("tr").dataset.id); return; }
    const btn = e.target.closest("[data-action='remove']");
    if (!btn) return;
    removeFromSale(btn.closest("tr").dataset.id);
    showError("saleError", "");
    state.previewInvoice = state.previewReturn = null;
    renderSale();
    renderInvoice();
  });

  // Payments and refunds of the invoice being corrected
  $("editMoney").addEventListener("input", (e) => {
    const { money: kind, row, moneyField } = e.target.dataset;
    if (!kind || !state.invoiceEdit) return;
    setEditMoney(kind, row, moneyField, e.target.value);
    refreshLive();
  });
  $("editMoney").addEventListener("click", (e) => {
    const add = e.target.closest("[data-money-add]");
    const remove = e.target.closest("[data-money-remove]");
    if (!state.invoiceEdit || (!add && !remove)) return;
    if (add) addEditMoney(add.dataset.moneyAdd); else removeEditMoney(remove.dataset.moneyRemove, remove.dataset.row);
    refreshLive();
  });

  // Customer, discount
  const customerFields = { custName: "name", custPhone: "phone", custAddress: "address" };
  for (const [id, key] of Object.entries(customerFields)) {
    $(id).addEventListener("input", () => {
      state.sale.customer[key] = $(id).value;
      if (key !== "address") onCustomerTyped(key);       // a changed name or phone may change who the customer is
      refreshLive();
      if (key !== "address") renderSaleDebts();
    });
  }
  // The optional second customer name is plain data entry: it never identifies a debt, so it needs none of the above.
  $("custName2").addEventListener("input", () => {
    state.sale.secondCustomer.name = $("custName2").value;
    refreshLive();
  });
  // The seller name: typing changes nothing but the Save button; Save (or Enter) keeps the name and the preview follows.
  $("sellerName").addEventListener("input", onSellerInput);
  $("sellerForm").addEventListener("submit", (e) => { e.preventDefault(); submitSellerName(); });
  // The debt of a returning customer is looked up when the person settles on them (leaves the field, Enter, or picks
  // a suggestion), never while they are still typing.
  for (const id of ["custName", "custPhone"]) {
    $(id).addEventListener("change", onCustomerSettled);
  }
  $("custName").addEventListener("keydown", (e) => {
    const ui = state.debtUi;
    const count = ui.suggestions.length;
    if (e.key === "ArrowDown" && count) {
      e.preventDefault();
      ui.suggestIndex = (ui.suggestIndex + 1) % count;
      renderSuggestions();
    } else if (e.key === "ArrowUp" && count) {
      e.preventDefault();
      ui.suggestIndex = (ui.suggestIndex - 1 + count) % count;
      renderSuggestions();
    } else if (e.key === "Enter") {
      if (count && ui.suggestIndex >= 0) { e.preventDefault(); pickCustomer(ui.suggestions[ui.suggestIndex].keys[0]); }
      else onCustomerSettled();
    } else if (e.key === "Escape" && count) {
      e.preventDefault();
      ui.suggestions = [];
      ui.suggestIndex = -1;
      renderSuggestions();
    }
  });
  $("custName").addEventListener("blur", () => {
    if (!state.debtUi.suggestions.length) return;
    state.debtUi.suggestions = [];
    state.debtUi.suggestIndex = -1;
    renderSuggestions();
  });
  $("custPhone").addEventListener("keydown", (e) => { if (e.key === "Enter") onCustomerSettled(); });
  // mousedown (not click) so the name field keeps focus and its blur does not close the list before the choice is made
  $("custSuggest").addEventListener("mousedown", (e) => {
    const item = e.target.closest("[data-debt-pick]");
    if (!item) return;
    e.preventDefault();
    pickCustomer(item.dataset.debtPick);
  });
  $("debtNotice").addEventListener("click", (e) => {
    const view = e.target.closest("[data-debt-view]");
    if (view) {
      viewInvoice(view.dataset.debtView);
      const preview = document.querySelector(".preview-panel");
      if (preview && typeof preview.scrollIntoView === "function") preview.scrollIntoView({ block: "start" });
      return;
    }
    const pick = e.target.closest("[data-debt-pick]");
    if (pick) { pickCustomer(pick.dataset.debtPick); return; }
    const action = e.target.closest("[data-debt-action]");
    if (!action) return;
    if (action.dataset.debtAction === "add") openDebtDialog();
    else if (action.dataset.debtAction === "later") dismissDebtNotice();
  });
  $("debtNotice").addEventListener("keydown", (e) => { if (e.key === "Escape") dismissDebtNotice(); });
  $("debtReminderShow").addEventListener("click", showDebtNoticeAgain);
  $("saleDebts").addEventListener("click", (e) => {
    const btn = e.target.closest("[data-debt-remove]");
    if (btn) removeDebtFromSale(btn.dataset.debtRemove);
  });
  // Double-click (or double-tap) on the invoice preview opens it full screen, to zoom in and look closely (preview-zoom.js).
  if (typeof PreviewZoom !== "undefined") PreviewZoom.attach($("invoice"));
  $("renameReported").addEventListener("change", (e) => {
    const box = e.target;
    if (!box) return;
    if (box.id === "renameReportedBox") setRenameReported(box.checked);
    else if (box.id === "renameKeepBox") setKeepHere(box.checked);
    else if (box.dataset && box.dataset.syncClear) setSyncClear(box.dataset.syncClear, box.checked);
  });
  // Custom items: the button on the Sell page and its dialog (an item that is not in Stock, added to this invoice only).
  $("addCustomItem").addEventListener("click", () => openCustomDialog());
  $("customForm").addEventListener("submit", (e) => { e.preventDefault(); submitCustomDialog(); });
  $("customCancel").addEventListener("click", closeCustomDialog);
  $("customDialog").addEventListener("cancel", (e) => { e.preventDefault(); closeCustomDialog(); });
  for (const id of ["customName", "customUnit", "customNote"]) $(id).addEventListener("input", () => showError("customError", ""));
  for (const id of ["customQty", "customPrice"]) $(id).addEventListener("input", () => { showError("customError", ""); updateCustomTotal(); });
  $("debtForm").addEventListener("submit", (e) => { e.preventDefault(); confirmDebtDialog(); });
  $("debtDialogCancel").addEventListener("click", closeDebtDialog);
  $("debtDialog").addEventListener("cancel", (e) => { e.preventDefault(); closeDebtDialog(); });
  $("debtDialogRows").addEventListener("change", (e) => {
    const row = e.target.closest(".debt-dialog-row");
    if (row && e.target.matches("[data-debt-include]")) row.querySelector("[data-debt-amount]").disabled = !e.target.checked;
    showError("debtDialogError", "");
    updateDebtDialogTotals();
  });
  $("debtDialogRows").addEventListener("input", () => { showError("debtDialogError", ""); updateDebtDialogTotals(); });
  const adjustFields = { discountValue: "discountValue", discountType: "discountType" };
  for (const [id, key] of Object.entries(adjustFields)) {
    $(id).addEventListener("input", () => {
      state.sale[key] = $(id).value;
      showError("saleError", adjustmentError() || paidError());
      refreshLive();
    });
  }

  // Delivery information: plain data entry. Typing updates the totals and the preview; nothing is saved until the sale (or the edit) is.
  const deliveryFields = { deliveryPerson: "person", deliveryPhone: "phone", deliveryFee: "fee" };
  for (const [id, key] of Object.entries(deliveryFields)) {
    $(id).addEventListener("input", () => {
      state.sale.delivery[key] = $(id).value;
      showError("saleError", adjustmentError() || paidError());
      refreshLive();
    });
  }

  $("useCredit").addEventListener("input", () => { state.sale.useCredit = $("useCredit").value; refreshLive(); });
  $("useCreditAll").addEventListener("click", () => {
    const credit = saleCredit({ ...state.sale, useCredit: "" });
    state.sale.useCredit = String(Math.min(credit.available, saleDue(state.sale)));
    $("useCredit").value = state.sale.useCredit;
    refreshLive();
  });
  $("payCreditBtn").addEventListener("click", () => guard(async () => {
    const inv = state.previewInvoice;
    if (!inv) return;
    const r = await payWithCredit(inv.id);
    if (r.error) { showError("payError", r.error); return; }
    showError("payError", "");
    state.previewInvoice = r.invoice;
    renderAll();
    notify(t("ret.creditUsed", { number: inv.invoiceNumber }));
  }));
  ReturnsUI.bind();
  DocumentsUI.bind();
  $("saleReceiver").addEventListener("input", () => { state.sale.receivedBy = $("saleReceiver").value; refreshLive(); });
  for (const id of ["payReceiver", "payAmount"]) $(id).addEventListener("input", () => { state.newReceiver = $("payReceiver").value; if (state.previewInvoice) renderInvoice(); });
  const edits = $("receiverEdits");
  edits?.addEventListener("input", (e) => { state.receiverDraft = { id: state.previewInvoice.id, index: Number(e.target.dataset.pay), name: e.target.value }; renderInvoice(); });
  edits?.addEventListener("change", (e) => guard(async () => {
    const id = state.previewInvoice.id, index = Number(e.target.dataset.pay), name = e.target.value.trim();
    const r = await commit((d) => { const p = d.invoices.find((x) => x.id === id).payments[index]; if (name) p.receivedBy = name; else delete p.receivedBy; return {}; });
    state.receiverDraft = null;
    if (r.error) notify(r.error, "error");
    state.previewInvoice = state.invoices.find((x) => x.id === id);
    renderInvoice();
  }));
  $("amountPaid").addEventListener("input", () => {
    state.sale.paidValue = $("amountPaid").value;
    showError("saleError", paidError());
    refreshLive();
  });

  $("clearSale").addEventListener("click", clearSale);
  $("completeSale").addEventListener("click", completeSale);
  // The question after a sale. Esc means Later. Holding Enter down must not press a button again, and a second activation is
  // ignored anyway (saleDoneAction clears what is pending first).
  for (const [id, action] of [["saleDonePrint", "print"], ["saleDoneNew", "new"], ["saleDoneLater", "later"]]) {
    $(id).addEventListener("click", () => saleDoneAction(action));
    $(id).addEventListener("keydown", (e) => { if (e.key === "Enter" && e.repeat) e.preventDefault(); });
  }
  $("saleDoneDialog").addEventListener("cancel", (e) => { e.preventDefault(); saleDoneAction("later"); });

  // Stock: the header button opens / closes the product form above the table
  $("stockAddToggle").addEventListener("click", () => {
    if (state.productFormOpen) closeProductForm();
    else openProductForm();
  });

  // Stock: product form
  const productForm = $("productForm");
  productForm.addEventListener("submit", (e) => {
    e.preventDefault();
    guard(async () => {
      clearProductErrors();
      const result = readProductForm();
      if (result.error) {
        showError("productError", result.error);
        $(result.field).setAttribute("aria-invalid", "true");
        $(result.field).focus();
        return;
      }
      if (state.editingId) await updateProduct(state.editingId, result.values);
      else await addProduct(result.values);
    });
  });
  // guard() ignores a second click while the first is still being saved, so a double click cannot add two products.
  $("productSaveAsNew").addEventListener("click", () => guard(addProductAsNew));
  $("productCancel").addEventListener("click", () => {
    if (closeProductForm()) $("stockAddToggle").focus();
  });
  // Anything typed or chosen in the Stock form counts as unsaved until the product is saved or the form is cleared.
  productForm.addEventListener("input", () => { productFormTouched = true; });
  productForm.addEventListener("change", () => { productFormTouched = true; });

  // Stock: search, sort and the table
  $("stockFilter").addEventListener("input", () => { state.stockFocusId = null; renderStock(); });
  $("stockSort").addEventListener("change", () => {
    state.stockSort = STOCK_SORTS.includes($("stockSort").value) ? $("stockSort").value : "name-asc";
    renderStock();
  });
  $("stockBody").addEventListener("click", (e) => {
    const btn = e.target.closest("button[data-action]");
    if (!btn) return;
    const id = btn.closest("tr").dataset.id;
    if (btn.dataset.action === "edit") startEditProduct(id);
    else if (btn.dataset.action === "delete") deleteProduct(id);
  });

  // Invoices
  $("invoiceBody").addEventListener("click", (e) => {
    const btn = e.target.closest("button[data-action]");
    if (!btn) return;
    const id = btn.closest("tr").dataset.id;
    if (DocumentsUI.rowAction(btn.dataset.action, id)) return;
    if (btn.dataset.action === "view") openInvoiceViewer(id);
    else if (btn.dataset.action === "pay") { viewInvoice(id); if (!$("payAmount").disabled) $("payAmount").focus(); }
    else if (btn.dataset.action === "collect") {
      viewInvoice(id);
      const first = document.querySelector("[data-collect-qty]");
      if (first) first.focus();
    }
    else if (btn.dataset.action === "print") {
      const inv = state.invoices.find((i) => i.id === id);
      choosePrintDocument((docs) => printDocuments(inv, docs), { invoice: inv });
    }
    else if (btn.dataset.action === "edit") startEditInvoice(id);
    else if (btn.dataset.action === "delete") deleteInvoice(id);
  });

  $("invoiceFilter").addEventListener("input", renderInvoices);
  // The cross inside the search box empties only the search (the filters and the sorting stay) and puts the cursor back in it.
  $("invoiceSearchClear").addEventListener("click", () => {
    $("invoiceFilter").value = "";
    renderInvoices();
    $("invoiceFilter").focus();
  });
  $("invoiceEmpty").addEventListener("click", (e) => {
    if (e.target.closest("button[data-action=\"clear-filters\"]")) clearInvoiceFilters();
  });
  // The question before deleting: Delete deletes, Cancel / Close / Esc leaves everything as it was.
  $("invoiceDeleteConfirm").addEventListener("click", () => answerInvoiceDelete(true));
  $("invoiceDeleteCancel").addEventListener("click", () => answerInvoiceDelete(false));
  $("invoiceDeleteDialog").addEventListener("cancel", (e) => { e.preventDefault(); answerInvoiceDelete(false); });
  $("invoicePayFilter").addEventListener("change", () => { invoiceView.pay = $("invoicePayFilter").value; renderInvoices(); });
  $("invoiceDeliveryFilter").addEventListener("change", () => { invoiceView.delivery = $("invoiceDeliveryFilter").value; renderInvoices(); });
  $("invoiceClear").addEventListener("click", clearInvoiceFilters);
  document.querySelectorAll("[data-sort]").forEach((btn) => btn.addEventListener("click", () => setInvoiceSort(btn.dataset.sort)));

  // Add a payment to the invoice shown in the preview
  $("payForm").addEventListener("submit", (e) => {
    e.preventDefault();
    guard(async () => {
      if (!state.previewInvoice) return;
      const result = await addPayment(state.previewInvoice.id, $("payAmount").value.trim(), $("payReceiver").value);
      if (result.error) {
        showError("payError", result.error);
        $("payAmount").focus();
        return;
      }
      showError("payError", "");
      $("payAmount").value = "";
      $("payReceiver").value = "";
      state.newReceiver = "";
      renderInvoices();
      renderInvoice();
    });
  });
  $("payAmount").addEventListener("input", () => showError("payError", ""));

  // Record goods collected later on the invoice shown in the preview (delivery only: the invoice and its payments are untouched)
  $("collectForm").addEventListener("submit", (e) => {
    e.preventDefault();
    guard(async () => {
      if (!state.previewInvoice) return;
      const entries = [...document.querySelectorAll("[data-collect-qty]")].map((input) => ({ lineId: input.dataset.line, qty: input.value }));
      const result = await recordCollection(state.previewInvoice.id, entries, $("collectNote").value);
      if (result.error) {
        showError("collectError", result.error);
        return;
      }
      showError("collectError", "");
      $("collectNote").value = "";
      const receipts = Validation.collectionReceipts(result.invoice);
      renderStock();
      renderResults();
      renderSelected();
      renderInvoices();
      renderInvoice();
    });
  });
  $("collectForm").addEventListener("input", () => showError("collectError", ""));
  $("collectAll").addEventListener("click", () => {
    document.querySelectorAll("[data-collect-qty]").forEach((input) => { input.value = input.dataset.remaining; });
    showError("collectError", "");
  });
  $("collectPrint").addEventListener("click", () => { if (state.previewInvoice) printCollection(state.previewInvoice.id); });

  // Edit a saved invoice: it is edited on the Sell page itself (everything above works on it); these are its buttons.
  $("editInvoiceBtn").addEventListener("click", () => { if (state.previewInvoice) startEditInvoice(state.previewInvoice.id); });
  $("editSave").addEventListener("click", () => saveInvoiceEdit());
  $("editSavePrint").addEventListener("click", () => saveInvoiceEdit({ print: true }));
  $("editCancel").addEventListener("click", cancelInvoiceEdit);
  // Desktop: before the window closes, the page asks about unsaved typed work and writes any backup that is still waiting
  // (a change made a moment ago), so closing Invoisy never loses the last copy.
  if (desktopApp) {
    desktopApp.onBeforeClose(async () => {
      if (hasUnsavedWork() && !confirm(t("desktop.leaveConfirm"))) return false;
      try { await autoBackup.flushNow(); } catch { /* the database is safe; the backup is retried at the next start */ }
      return true;
    });
  }
  // Closing or reloading the page with typed work that is not saved yet asks first (see hasUnsavedWork).
  window.addEventListener("beforeunload", (e) => {
    if (!hasUnsavedWork()) return;
    e.preventDefault();
    e.returnValue = "";
  });

  // Record a refund handed back for the invoice shown in the preview (the payments are untouched)
  $("refundForm").addEventListener("submit", (e) => {
    e.preventDefault();
    guard(async () => {
      const inv = state.previewInvoice;
      if (!inv) return;
      const amount = $("refundAmount").value.trim();
      if (amount !== "" && Number.isFinite(Number(amount)) && Number(amount) > 0 && !confirm(t("refund.confirm", { amount: money(round2(Number(amount)), inv.currency), number: inv.invoiceNumber }))) return;
      const result = await recordRefund(inv.id, amount);
      if (result.error) { showError("refundError", result.error); return; }
      showError("refundError", "");
      $("refundAmount").value = "";
      renderInvoices();
      renderInvoice();
      notify(t("refund.recorded"));
    });
  });
  $("refundAmount").addEventListener("input", () => showError("refundError", ""));

  // Preview
  $("printBtn").addEventListener("click", () => choosePrintDocument((docs) => printDocuments(undefined, docs)));
  $("pdfBtn").addEventListener("click", () => choosePrintDocument(exportInvoice, { saving: true }));
  $("printDocForm").addEventListener("submit", (e) => { e.preventDefault(); answerPrintDocument(true); });
  $("printDocCancel").addEventListener("click", () => answerPrintDocument(false));
  $("printDocForm").addEventListener("change", syncPrintConfirm);
  $("printNextPrint").addEventListener("click", () => answerNextPrint(true));
  $("printNextStop").addEventListener("click", () => answerNextPrint(false));
  $("printNextDialog").addEventListener("cancel", (e) => { e.preventDefault(); answerNextPrint(false); });
  $("printDocDialog").addEventListener("cancel", (e) => { e.preventDefault(); answerPrintDocument(false); });
  document.addEventListener("keydown", onPrintShortcut);
  // The sheets are scaled to the width of the panel: scale them again when the window (or the layout) changes size.
  if (typeof ResizeObserver !== "undefined") new ResizeObserver(fitPreviewSheets).observe($("invoice"));
  // The printed pages are laid out whenever the browser is about to print: the Print button, Ctrl+P or the browser menu.
  window.addEventListener("beforeprint", buildPrintPages);
  $("backToSale").addEventListener("click", () => {
    state.previewInvoice = state.previewReturn = null;
    renderInvoice();
  });

  // Settings
  $("settingsForm").addEventListener("submit", (e) => {
    e.preventDefault();
    saveBusinessSettings();
  });
  $("settingsForm").addEventListener("input", () => { settingsTouched = true; });
  $("sPhones").addEventListener("input", (e) => {
    const row = e.target.closest(".phone-row");
    if (row) setPhoneRow(row.dataset.row, e.target.value);
  });
  $("sPhones").addEventListener("click", (e) => {
    const btn = e.target.closest("[data-action='remove-phone']");
    if (btn && removePhoneRow(btn.closest(".phone-row").dataset.row)) renderPhoneRows();
  });
  $("addPhone").addEventListener("click", () => {
    const row = addPhoneRow();
    if (!row) return;
    renderPhoneRows();
    const box = $("sPhones").querySelector(`[data-row="${row.rowId}"] input`);
    if (box) box.focus();
  });
  // Staff contacts: typing only updates state.staffRows (no redraw, so the cursor stays); the buttons redraw the list.
  $("sStaff").addEventListener("input", (e) => {
    const card = e.target.closest("[data-staff]");
    if (!card) return;
    if (e.target.classList.contains("staff-name")) { setStaffName(card.dataset.staff, e.target.value); return; }
    const row = e.target.closest("[data-phone]");
    if (row) setStaffPhone(card.dataset.staff, row.dataset.phone, e.target.value);
  });
  $("sStaff").addEventListener("click", (e) => {
    const btn = e.target.closest("[data-action]");
    const card = btn && btn.closest("[data-staff]");
    if (!card) return;
    const id = card.dataset.staff;
    let focusSelector = null;
    if (btn.dataset.action === "remove-staff") {
      if (!removeStaffRow(id)) return;
    } else if (btn.dataset.action === "add-staff-phone") {
      const phone = addStaffPhone(id);
      if (!phone) return;
      focusSelector = `[data-staff="${id}"] [data-phone="${phone.rowId}"] input`;
    } else if (btn.dataset.action === "remove-staff-phone") {
      if (!removeStaffPhone(id, btn.closest("[data-phone]").dataset.phone)) return;
    } else {
      return;
    }
    settingsTouched = true;
    renderStaffRows();
    const box = focusSelector && $("sStaff").querySelector(focusSelector);
    if (box) box.focus();
  });
  $("addStaff").addEventListener("click", () => {
    const row = addStaffRow();
    if (!row) return;
    settingsTouched = true;
    renderStaffRows();
    const box = $("sStaff").querySelector(`[data-staff="${row.rowId}"] .staff-name`);
    if (box) box.focus();
  });

  // Product types: Add and Remove save at once (see renderProductTypes).
  $("productTypeForm").addEventListener("submit", (e) => {
    e.preventDefault();
    submitProductType();
  });
  $("productTypeInput").addEventListener("input", () => showError("productTypeError", ""));
  $("productTypeList").addEventListener("click", (e) => {
    const btn = e.target.closest("[data-action='remove-type']");
    const row = btn && btn.closest("[data-type]");
    if (row) clickRemoveProductType(row.dataset.type);
  });
  // The whole title bar of Business details and of Product types folds / unfolds its panel.
  FOLDING_PANELS.forEach((id) => $(id.replace(/Panel$/, "Toggle")).addEventListener("click", () => toggleSettingsPanel(id)));

  // Language
  $("sLanguage").addEventListener("change", () => saveLanguage($("sLanguage").value));

  // Data storage
  $("exportBackup").addEventListener("click", exportBackup);
  $("backupReminder").addEventListener("click", () => {
    if ($("backupReminder").dataset.mode === "auto") showView("settings");
    else exportBackup();
  });
  $("autoChoose").addEventListener("click", () => {
    if (!desktopApp) { connectBackupFile(); return; }
    desktopApp.openBackupFolder().catch((e) => reportDataProblem(t("desktop.openFailed", { error: errorText(e) })));
  });
  $("autoReplace").addEventListener("click", replaceNewerBackup);
  $("autoGrant").addEventListener("click", grantBackupPermission);
  $("autoRetry").addEventListener("click", retryBackupFile);
  // Coming back to this window is a good moment to try a backup that is waiting (a drive plugged back in, say).
  window.addEventListener("focus", () => { autoBackup.nudge().catch(() => {}); });
  $("importBackup").addEventListener("click", chooseBackupToImport);
  $("importFile").addEventListener("change", (e) => { importBackup(e.target.files[0]); e.target.value = ""; });
  $("backupForm").addEventListener("submit", (e) => { e.preventDefault(); saveBackupInterval(); });
  $("persistBtn").addEventListener("click", askBrowserToKeepData);
  $("legacyDownload").addEventListener("click", downloadLegacyCopy);
  $("legacyRemove").addEventListener("click", removeLegacyCopy);
  $("legacySkip").addEventListener("click", skipLegacyMigration);
  $("bannerAction").addEventListener("click", () => {
    const action = $("bannerAction").dataset.action;
    if (action === "retry") startStorage();
    else if (action === "reload") window.location.reload();   // see initStorage: only for a database made by a newer version
  });
  window.addEventListener("resize", updateBannerHeight);
  $("loadDemo").addEventListener("click", loadDemoData);
  $("chooseLogo").addEventListener("click", () => $("logoFile").click());
  $("logoFile").addEventListener("change", (e) => { chooseLogo(e.target.files[0]); e.target.value = ""; });
  $("removeLogo").addEventListener("click", () => saveLogo(""));
  for (const id of ["logoWidth", "logoHeight"]) {
    $(id).addEventListener("input", onLogoSizeInput);
    $(id).addEventListener("change", onLogoSizeChange);
  }
  document.querySelectorAll('input[name="paper"]').forEach((r) => r.addEventListener("change", () => savePaper(r.value)));
  document.querySelectorAll('input[name="currencyUnit"]').forEach((r) => r.addEventListener("change", () => saveCurrencyUnit(r.value)));
}

/* ---------- Start ---------- */

// The Suppliers and Purchases screens (purchases-ui.js) work on this page's data and save through the same commit().
PurchasesUI.init({
  state, db, commit, guard, $, t, tn, esc, money, numberFormat, notify, formatDateTime, productLabel, priceLabel, stockText, formatTileSize, ltr,
  downloadText: downloadAndReport, showView, openProductInStock,
  openAttachmentFile: desktopApp ? (record, download) => (download ? desktopApp.saveAttachment(record) : desktopApp.openAttachment(record)) : null,
});

// The Workers screens (workers-ui.js) work on this page's data and save through the same commit(). Amounts are shown in the chosen
// currency unit (dinars or centimes), like the amounts on invoices.
WorkersUI.init({
  state, commit, guard, $, t, tn, esc, money, invoiceMoney, numberFormat, notify, ltr, formatDateTime, showView,
  now: () => new Date(),
});

// The Dashboard (dashboard.js) draws figures calculated by analytics.js from this page's data. It never saves anything.
Dashboard.init({
  state, $, t, tn, esc, money, numberFormat, formatTileSize, ltr, formatDateTime, showView, openProductInStock, viewInvoice, showInvoicesFor,
  productName: (name) => (name === DELETED_PRODUCT ? t("sell.deletedProduct") : name),
  isWalkIn: (name) => Validation.isWalkInName(name),
  locale: () => I18n.locale(),
  now: () => new Date(),
  lowStock: LOW_STOCK,
});

if (globalThis.__INVOISY_TEST_EXPORTS__) {
  Object.assign(globalThis.__INVOISY_TEST_EXPORTS__, {
    normalizeProduct,
    normalizeTileSize,
    ReturnsUI,
    DocumentsUI,
    deleteReturn,
    Returns,
    saleCredit,
    payWithCredit,
    formatTileSize,
    isTileSize,
    addToSale,
    lineUnitProblem,
    updateSaleQuantity,
    updateSaleUnit,
    updateSalePrice,
    validateSale,
    syncSaleWithProducts,
    getSale: () => state.sale,
    getState: () => state,
    getStorage: () => storage,
    renderAll,
    showView,
    openProductInStock,
    draftFromState,
    productProblem,
    productLabel,
    findMatches,
    normalizeSearchText,
    searchTerms,
    renderResults,
    priceLabel,
    buildInvoiceData,
    calculateTotals,
    renderTotals,
    applySale,
    invoiceHtml,
    getProducts: () => state.products,
    getInvoices: () => state.invoices,
    paymentInfo,
    addPayment,
    stockLabel,
    stockParts,
    stockText,
    priceLines,
    tileSizeLabel,
    tileArea,
    filterProducts,
    sortProducts,
    stockRowHtml,
    renderStock,
    openProductForm,
    closeProductForm,
    getStockView: () => ({ open: state.productFormOpen, editingId: state.editingId, sort: state.stockSort }),
    setStockSort: (key) => { state.stockSort = key; },
    unitProblem,
    priceNote,
    linePriceUnit,
    qtyNote,
    invoiceLinePrice,
    renderSale,
    invoiceItemLabel,
    invoiceItemTypeHtml,
    productTypeLabel,
    readProductForm,
    stockForm,
    ProductForm,
    setPriceRows: (entries) => stockForm.setRows(entries),
    addPriceRow: () => stockForm.addRow(),
    removePriceRow: (rowId) => stockForm.removeRow(rowId),
    setPriceRowUnit: (rowId, unit) => stockForm.setRowUnit(rowId, unit),
    renderPriceRows: () => stockForm.renderRows(),
    nextPriceUnit: () => stockForm.nextUnit(),
    startEditProduct,
    syncCoverageMark: () => stockForm.syncCoverageMark(),
    buildData,
    applyData,
    commit,
    db,
    autoBackup,
    renderAutoBackup,
    connectBackupFile,
    startStorage,
    loadFromDatabase,
    addProduct,
    updateProduct,
    deleteProduct,
    addStock,
    completeSale,
    deleteInvoice, answerInvoiceDelete, planInvoiceRollback, applyInvoiceRollback, stockHeld,
    exportBackup,
    importBackup,
    DEFAULT_SETTINGS,
    DEMO_PRODUCTS,
    localizedDemo,
    money,
    customerLabel,
    describeData,
    PurchasesUI,
    WorkersUI,
    Workers,
    Dashboard,
    Purchases,
    normalizeSettings: Validation.normalizeSettings,
    settingsProblem: Validation.settingsProblem,
    Validation,
    Debt,
    debtView, debtNoticeHtml, renderDebtUi, renderSaleDebts, renderRenameReported, setRenameReported, setKeepHere, setSyncClear, reportedNameChange, reportedClientChange, renameOption, syncOption, renderSuggestions, onCustomerTyped, onCustomerSettled, pickCustomer,
    dismissDebtNotice, showDebtNoticeAgain, addDebtToSale, removeDebtFromSale, onDebtDataChanged, debtContext,
    openDebtDialog, closeDebtDialog, confirmDebtDialog, collectDebtPicks, updateDebtDialogTotals, debtDialogRowsData,
    saleDue, saleCarried, draftCarriedLines, carriedToNumbers,
    setSalePartial, updateSaleDeliverNow, deliverNowQty, maxDeliverableNow, deliveryErrors,
    isCustomItem, addCustomToSale, updateCustomLine, updateCustomUnit, customInvoiceLine, customQtyText, openCustomDialog, closeCustomDialog, submitCustomDialog, updateCustomTotal,
    applyCollection, recordCollection, collectionHtml, renderDeliveryBox, qtyText,
    viewInvoice, clearSale, draftInvoice, refreshAfterLoad, renderInvoices, renderInvoice, refreshLive,
    getDebtUi: () => state.debtUi,
    selectProduct, renderSelected, purchaseInfo,
    productSuggestions, renderProductSuggestions, addEditMoney, setEditMoney, removeEditMoney, useSuggestion, searchInvoices, setInvoiceSort, clearInvoiceFilters, invoiceView, planInvoiceEdit, applyInvoiceEdit, lineStockTaken, startEditInvoice, editDirty, editPlan, editPreviewInvoice, saleFromInvoice, endEdit,
    saveInvoiceEdit, cancelInvoiceEdit, recordRefund, stockAvail, renderTotals, removeFromSale, getInvoiceEdit: () => state.invoiceEdit,
    addPhoneRow, removePhoneRow, setPhoneRow, saveBusinessSettings, fillSettingsForm, businessPhonesHtml,
    saleDoneAction, openSaleDoneDialog, getSaleDone: () => state.saleDone, printInvoice, printDocuments, answerNextPrint, choosePrintDocument, answerPrintDocument, onPrintShortcut, buildPrintPages,
    restoreSaleDone, rememberedSaleDone, reloadedRightAfterSave, markCommit, hasUnsavedWork,
    backupShouldWait, resumeBackup, notify, saveLanguage, savePaper, saveCurrencyUnit, applyCurrencyUnit, currencyUnit, displayAmount, displayCurrency, invoiceMoney,
    applyLogoSize, renderLogoSizeSetting, readLogoSizeFields, saveLogoSize, flushLogoSize, onLogoSizeInput, onLogoSizeChange, saveLogo,
    markSettingsTouched: () => { settingsTouched = true; },
    touchProductForm: () => { productFormTouched = true; },
    addProductAsNew, guard, t,
    chooseBackupToImport, offerRestoreFromBackups, replaceNewerBackup, saveInvoicePdfs, exportInvoice, openInvoiceViewer,
    invoiceParts, invoiceHtml, printItems, continuationHeadHtml,
    businessPhonesHtml, fillSettingsForm, saveBusinessSettings, addPhoneRow, removePhoneRow, setPhoneRow, renderPhoneRows,
    getPhoneRows: () => state.phoneRows,
    sellerNameOf, invoiceFooterHtml, renderSellerName, saveSellerName, onSellerInput, submitSellerName, updateSellerButton,
    invoiceHeadHtml, renderStaffRows, addStaffRow, removeStaffRow, setStaffName, addStaffPhone, removeStaffPhone, setStaffPhone,
    getStaffRows: () => state.staffRows,
    renderProductTypes, setSettingsPanelOpen, toggleSettingsPanel, addProductTypeToSettings, removeProductTypeFromSettings, submitProductType, clickRemoveProductType, productTypeLabel,
  });
} else {
  bindEvents();
  resetProductForm();
  showView(rememberedView());
  renderStorage();
  startStorage();
}

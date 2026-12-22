// One saved invoice, two documents: the delivery note (default) and the invoice differ ONLY in their title, the choice is
// asked before every print, and it is never saved.
const test = require("node:test");
const assert = require("node:assert/strict");
const { loadApp } = require("./helpers/app.js");

const plain = (value) => JSON.parse(JSON.stringify(value));

// A started app with one saved sale and a stand-in for the question dialog. `prints` records what each print laid out.
async function boot({ language = "fr", dialog = true } = {}) {
  const prints = [];
  const listeners = {};
  const print = { fail: false };
  let pages = [];
  const app = loadApp({
    globals: {
      InvoicePrint: {
        paginate(host, items, options) {
          const html = options.continuation + items.map((i) => i.html || i.build(i.entries, false)).join("");
          pages = [html];
          host.children = [html];
          host.appendChild = (page) => pages.push(page);
          Object.defineProperty(host, "textContent", { configurable: true, get: () => "", set() { pages = []; } });
          host.querySelectorAll = () => [];
          return 1;
        },
      },
      window: {
        addEventListener: (type, fn) => { listeners[type] = fn; },
        removeEventListener() {},
        print() {
          if (print.fail) throw new Error("blocked");
          app.api.buildPrintPages();       // what the browser's beforeprint does
          prints.push(pages.slice());
          if (listeners.afterprint) listeners.afterprint();
        },
      },
    },
  });
  await app.start();
  const box = app.field("printDocDialog");
  if (dialog) {
    box.showModal = () => { box.open = true; };
    box.close = () => { box.open = false; };
  }
  await app.api.commit((d) => {
    d.settings.language = language;
    d.products.push(app.api.normalizeProduct({ id: "p1", name: "Sable", sellingPrice: 500, priceUnit: "piece", stock: 50 }));
  });
  app.api.addToSale("p1", "3", "piece");
  app.api.getSale().paidValue = "500";
  await app.api.completeSale();
  app.api.saleDoneAction("later");
  return { app, api: app.api, prints, print, box, invoice: () => app.api.getInvoices()[0] };
}

function choose(ctx, docType, confirmed = true) {
  for (const [id, value] of [["printDocDelivery", "delivery"], ["printDocInvoice", "invoice"], ["printDocBoth", "both"]]) ctx.app.field(id).checked = value === docType;
  ctx.api.answerPrintDocument(confirmed);
}

const ask = (ctx) => ctx.api.choosePrintDocument((docType) => ctx.api.printInvoice(ctx.invoice(), docType));
const titles = (html) => html.match(/class="inv-title-(delivery|invoice)">[^<]*</g);
const withoutTitle = (html) => html.replace(/class="inv-title-(delivery|invoice)">[^<]*</, "class=T<")
  .replace(/class="inv-cont-title">[^<]*</, "class=C<");

test("each choice prints its title; both = delivery note then invoice; everything else is identical", async () => {
  const ctx = await boot();
  const saved = plain(ctx.invoice());
  for (const docType of ["delivery", "invoice", "both"]) { ask(ctx); choose(ctx, docType); }
  const [delivery, invoice, both] = ctx.prints;
  assert.equal(delivery.length, 1);
  assert.match(delivery[0], />BON DE LIVRAISON</);
  assert.match(delivery[0], /BON DE LIVRAISON — SUITE/);
  assert.match(invoice[0], /class="inv-title-invoice">FACTURE</);
  assert.match(invoice[0], /FACTURE — SUITE/);
  assert.equal(both.length, 2);
  assert.equal(both[0], delivery[0]);
  assert.equal(both[1], invoice[0]);
  assert.equal(withoutTitle(delivery[0]), withoutTitle(invoice[0]));
  assert.deepEqual(plain(ctx.invoice()), saved, "printing never changes the saved invoice");
});

test("the delivery note is selected every time, whatever was printed before; cancel prints nothing", async () => {
  const ctx = await boot();
  ask(ctx); choose(ctx, "both");
  ask(ctx);
  assert.equal(ctx.app.field("printDocDelivery").checked, true);
  assert.equal(ctx.app.field("printDocInvoice").checked, false);
  assert.equal(ctx.app.field("printDocBoth").checked, false);
  ctx.api.answerPrintDocument(false);
  assert.equal(ctx.prints.length, 1);
  assert.equal(ctx.box.open, false);
});

test("a print that skips the question (browser menu) and the preview are the delivery note, also after printing an invoice", async () => {
  const ctx = await boot();
  ask(ctx); choose(ctx, "invoice");
  ctx.api.printInvoice(ctx.invoice());
  assert.deepEqual(titles(ctx.prints[1][0]), ['class="inv-title-delivery">BON DE LIVRAISON<']);
  assert.deepEqual(titles(ctx.api.invoiceHtml(ctx.invoice())), ['class="inv-title-delivery">BON DE LIVRAISON<']);
});

test("Ctrl+P on the Sell page asks the question instead of printing straight away", async () => {
  const ctx = await boot();
  ctx.api.viewInvoice(ctx.invoice().id);
  let prevented = false;
  ctx.api.onPrintShortcut({ key: "p", code: "KeyP", ctrlKey: true, preventDefault: () => { prevented = true; } });
  assert.equal(prevented, true);
  assert.equal(ctx.box.open, true);
  assert.equal(ctx.prints.length, 0);
});

test("without <dialog> support the delivery note is printed directly", async () => {
  const ctx = await boot({ dialog: false });
  ask(ctx);
  assert.equal(ctx.prints.length, 1);
  assert.match(ctx.prints[0][0], />BON DE LIVRAISON</);
});

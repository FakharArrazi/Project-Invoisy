// One saved invoice, three documents that can be ticked in any combination: the delivery note (ticked by default), the invoice
// and the Bon de retrait. Each ticked document is a print job of its own, the choice is asked before every print and it is
// never saved.
const test = require("node:test");
const assert = require("node:assert/strict");
const { loadApp } = require("./helpers/app.js");

const plain = (value) => JSON.parse(JSON.stringify(value));
const BOXES = { delivery: "printDocDelivery", invoice: "printDocInvoice", collection: "printDocCollection" };

// A started app with one saved sale (nothing delivered yet, unless `collect` is false) and stand-ins for the two dialogs.
// `jobs` records every print job: its file name and what was on the page.
async function boot({ language = "fr", dialog = true, collect = true } = {}) {
  const jobs = [];
  let listeners = [];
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
        addEventListener: (type, fn) => { listeners.push({ type, fn }); },
        removeEventListener(type, fn) { listeners = listeners.filter((l) => l.fn !== fn); },
        print() {
          if (print.fail) throw new Error("blocked");
          app.api.buildPrintPages();       // what the browser's beforeprint does
          const slip = app.page.body.dataset.printing === "collection";
          jobs.push({ name: app.page.title, html: slip ? app.field("collectionPrint").innerHTML : pages.join("") });
          const after = listeners.filter((l) => l.type === "afterprint");
          listeners = listeners.filter((l) => l.type !== "afterprint");   // all of them are { once: true }
          after.forEach((l) => l.fn());
        },
      },
    },
  });
  await app.start();
  if (collect) app.page.body.dataset.newSales = "hold";
  const boxes = ["printDocDialog", "printNextDialog"].map((id) => app.field(id));
  if (dialog) for (const box of boxes) { box.showModal = () => { box.open = true; }; box.close = () => { box.open = false; }; }
  await app.api.commit((d) => {
    d.settings.language = language;
    d.products.push(app.api.normalizeProduct({ id: "p1", name: "Sable", sellingPrice: 500, priceUnit: "piece", stock: 50 }));
  });
  app.api.addToSale("p1", "3", "piece");
  if (collect) app.api.renderSale();
  app.api.getSale().paidValue = "500";
  await app.api.completeSale();
  app.api.saleDoneAction("later");
  return { app, api: app.api, jobs, print, box: boxes[0], next: boxes[1], invoice: () => app.api.getInvoices()[0] };
}

const ask = (ctx) => ctx.api.choosePrintDocument((docs) => ctx.api.printDocuments(ctx.invoice(), docs), { invoice: ctx.invoice() });
function choose(ctx, docs, confirmed = true) {
  for (const [doc, id] of Object.entries(BOXES)) ctx.app.field(id).checked = docs.includes(doc);
  ctx.api.answerPrintDocument(confirmed);
}
// Presses "Print" on every "next document" question, checking it names what comes.
function printRest(ctx) {
  const asked = [];
  for (;;) {
    ctx.app.flushTimers();
    if (!ctx.next.open) return asked;
    asked.push(ctx.app.field("printNextName").textContent);
    ctx.api.answerNextPrint(true);
  }
}
const titles = (html) => html.match(/class="inv-title-(delivery|invoice)">[^<]*</g);
const withoutTitle = (html) => html.replace(/class="inv-title-(delivery|invoice)">[^<]*</, "class=T<")
  .replace(/class="inv-cont-title">[^<]*</, "class=C<");

test("each document prints its own title; delivery note and invoice differ only in it", async () => {
  const ctx = await boot();
  const saved = plain(ctx.invoice());
  for (const doc of ["delivery", "invoice"]) { ask(ctx); choose(ctx, [doc]); }
  const [delivery, invoice] = ctx.jobs;
  assert.match(delivery.html, />BON DE LIVRAISON</);
  assert.match(delivery.html, /BON DE LIVRAISON — SUITE/);
  assert.match(invoice.html, /class="inv-title-invoice">FACTURE</);
  assert.equal(withoutTitle(delivery.html), withoutTitle(invoice.html));
  assert.equal(delivery.name, "INV-000001-bon-de-livraison");
  assert.equal(invoice.name, "INV-000001-facture");
  assert.deepEqual(plain(ctx.invoice()), saved, "printing never changes the saved invoice");
});

test("any combination: every ticked document is a separate print job, in order, with its own file name", async () => {
  const names = { delivery: "INV-000001-bon-de-livraison", invoice: "INV-000001-facture", collection: "INV-000001-bon-de-retrait" };
  const labels = { invoice: "Facture", collection: "Bon de retrait" };
  for (const docs of [["delivery"], ["invoice"], ["collection"], ["delivery", "invoice"], ["delivery", "collection"], ["invoice", "collection"], ["delivery", "invoice", "collection"]]) {
    const ctx = await boot();
    ask(ctx); choose(ctx, docs);
    assert.equal(ctx.jobs.length, 1, "the first at once, the others only when asked for");
    const asked = printRest(ctx);
    assert.deepEqual(plain(ctx.jobs.map((j) => j.name)), docs.map((d) => names[d]), docs.join("+"));
    assert.deepEqual(plain(asked), docs.slice(1).map((d) => labels[d]));
    assert.equal(ctx.app.page.body.dataset.printing, undefined, "the page is back to normal");
  }
});

test("the Bon de retrait is the collection document as before: what is left to collect, no prices", async () => {
  const ctx = await boot();
  ask(ctx); choose(ctx, ["collection"]);
  assert.match(ctx.jobs[0].html, /BON DE RETRAIT/);
  assert.match(ctx.jobs[0].html, /Sable/);
  assert.match(ctx.jobs[0].html, /class="num collect-qty">3 /);
  assert.doesNotMatch(ctx.jobs[0].html, /500|1[\s ]?500/);
});

test("Stop ends the run: the remaining documents are not printed", async () => {
  const ctx = await boot();
  ask(ctx); choose(ctx, ["delivery", "invoice", "collection"]);
  ctx.app.flushTimers();
  assert.equal(ctx.next.open, true);
  ctx.api.answerNextPrint(false);
  ctx.app.flushTimers();
  assert.equal(ctx.jobs.length, 1);
  assert.equal(ctx.next.open, false);
});

test("the delivery note alone is ticked every time, whatever was printed before; cancel prints nothing", async () => {
  const ctx = await boot();
  ask(ctx); choose(ctx, ["invoice", "collection"]);
  printRest(ctx);
  ask(ctx);
  assert.equal(ctx.app.field("printDocDelivery").checked, true);
  assert.equal(ctx.app.field("printDocInvoice").checked, false);
  assert.equal(ctx.app.field("printDocCollection").checked, false);
  ctx.api.answerPrintDocument(false);
  assert.equal(ctx.jobs.length, 2);
  assert.equal(ctx.box.open, false);
});

test("with nothing ticked nothing prints and the question stays", async () => {
  const ctx = await boot();
  ask(ctx); choose(ctx, []);
  assert.equal(ctx.box.open, true);
  assert.equal(ctx.jobs.length, 0);
});

test("the Bon de retrait can't be ticked when nothing is left to collect, or before the sale is saved, and says why", async () => {
  const done = await boot({ collect: false });   // handed over with the sale
  ask(done);
  assert.equal(done.app.field("printDocCollection").disabled, true);
  assert.equal(done.app.field("printDocCollectionNote").textContent, "Plus rien à retirer");
  choose(done, ["delivery", "collection"]);
  printRest(done);
  assert.equal(done.jobs.length, 1);

  const draft = await boot();
  draft.api.getState().previewInvoice = null;   // back on the sale being prepared
  draft.api.addToSale("p1", "1", "piece");
  draft.api.choosePrintDocument(() => {});
  assert.equal(draft.app.field("printDocCollection").disabled, true);
  assert.equal(draft.app.field("printDocCollectionNote").textContent, "Terminez d’abord la vente");
});

test("a print that skips the question (browser menu) and the preview are the delivery note, also after printing an invoice", async () => {
  const ctx = await boot();
  ask(ctx); choose(ctx, ["invoice"]);
  ctx.api.printInvoice(ctx.invoice());
  assert.deepEqual(titles(ctx.jobs[1].html), ['class="inv-title-delivery">BON DE LIVRAISON<']);
  assert.deepEqual(titles(ctx.api.invoiceHtml(ctx.invoice())), ['class="inv-title-delivery">BON DE LIVRAISON<']);
});

test("Ctrl+P on the Sell page asks the question instead of printing straight away", async () => {
  const ctx = await boot();
  ctx.api.viewInvoice(ctx.invoice().id);
  let prevented = false;
  ctx.api.onPrintShortcut({ key: "p", code: "KeyP", ctrlKey: true, preventDefault: () => { prevented = true; } });
  assert.equal(prevented, true);
  assert.equal(ctx.box.open, true);
  assert.equal(ctx.jobs.length, 0);
});

test("without <dialog> support the delivery note is printed directly", async () => {
  const ctx = await boot({ dialog: false });
  ask(ctx);
  assert.equal(ctx.jobs.length, 1);
  assert.match(ctx.jobs[0].html, />BON DE LIVRAISON</);
});

"use strict";

// Printing and PDF in the real desktop application: "Save as PDF" writes the invoice as the print layout shows it.

const { test, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { tempDir, remove, launch, closeAll, addProduct, stubDialogs, goTo, until } = require("./helpers");

afterEach(closeAll);

test("Save as PDF writes the invoice being shown to the file chosen in the Windows Save dialog, laid out as printed, and Print stays available", async () => {
  const userData = tempDir("pdf");
  const out = tempDir("pdf-out");
  try {
    const run = await launch(userData);
    await addProduct(run.page, "Everton Grey", 20);
    await run.page.evaluate(() => {
      const p = state.products.find((x) => x.name === "Everton Grey");
      addToSale(p.id, "4", "box");
      state.sale.customer.name = "Samira Hamdi";
      state.sale.paidValue = "3000";
      renderAll();
    });
    await goTo(run.page, "sell");
    assert.equal(await run.page.isVisible("#printBtn"), true);
    assert.equal(await run.page.isVisible("#pdfBtn"), true, "the PDF button is there in the desktop application");
    const target = path.join(out, "invoice.pdf");
    await stubDialogs(run.app, { save: target });
    await run.page.click("#pdfBtn");
    await run.page.click("#printDocConfirm");   // which document: the delivery note is preselected
    await until(() => fs.existsSync(target) && fs.statSync(target).size > 1000, 20000, "the PDF file");
    const bytes = fs.readFileSync(target);
    assert.equal(bytes.subarray(0, 5).toString(), "%PDF-");
    const info = spawnSync("pdfinfo", [target], { encoding: "utf8" });
    if (!info.error) {
      assert.match(info.stdout, /Pages:\s+1/);
      assert.match(info.stdout, /Page size:\s+(595|594|210)/, "A4");
      const text = spawnSync("pdftotext", ["-layout", target, "-"], { encoding: "utf8" }).stdout;
      assert.match(text, /DELIVERY[\s\S]*?NOTE/);   // the longer title sits on two lines under the logo
      assert.match(text, /Everton Grey/);
      assert.match(text, /Samira Hamdi/);
      assert.match(text, /INV-\d{6}/);
    }
    assert.equal(await run.page.title(), "Invoisy", "the window title is back to normal afterwards");
    // cancelling the dialog writes nothing and says nothing
    await stubDialogs(run.app, { save: null });
    fs.rmSync(target);
    await run.page.click("#pdfBtn");
    await run.page.click("#printDocConfirm");   // which document: the delivery note is preselected
    await new Promise((r) => setTimeout(r, 800));
    assert.equal(fs.existsSync(target), false);
  } finally { await closeAll(); remove(userData); remove(out); }
});

test("Save as PNG in the desktop application: one page is one image, several are a ZIP, through the Save dialog and under the page's security policy", async () => {
  const userData = tempDir("png");
  const out = tempDir("png-out");
  try {
    const run = await launch(userData);
    const problems = [];
    run.page.on("console", (m) => { if (m.type() === "error") problems.push(m.text()); });
    const prepare = (lines) => run.page.evaluate((count) => {
      for (let i = 1; i <= count; i++) addCustomToSale({ name: "وليد Tile " + i, qty: "2", unit: "piece", unitPrice: "100" });
      renderAll();
    }, lines);
    const save = async (file) => {
      await stubDialogs(run.app, { save: path.join(out, file) });
      await run.page.click("#pdfBtn");
      await run.page.check("#formatPng");
      await run.page.click("#printDocConfirm");
      await until(() => fs.existsSync(path.join(out, file)) && fs.statSync(path.join(out, file)).size > 1000, 30000, file);
      return fs.readFileSync(path.join(out, file));
    };
    await goTo(run.page, "sell");
    await prepare(2);
    const png = await save("one.png");
    assert.equal(png.subarray(1, 4).toString(), "PNG");
    assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [2381, 3368], "one whole A4 page");
    await prepare(100);
    const zip = await save("many.zip");
    assert.equal(zip.readUInt32LE(0), 0x04034b50);
    assert.match(zip.toString("latin1"), /-page-1\.png[\s\S]*-page-3\.png/);
    assert.deepEqual(problems, []);
  } finally { await closeAll(); remove(userData); remove(out); }
});

test("Save as PDF with the three documents ticked: three Save dialogs, three separate PDF files, the Bon de retrait among them", async () => {
  const userData = tempDir("three");
  const out = tempDir("three-out");
  try {
    const run = await launch(userData);
    await addProduct(run.page, "Everton Grey", 20);
    await run.page.evaluate(async () => {
      document.body.dataset.newSales = "hold";   // nothing handed over yet
      addToSale(state.products[0].id, "4", "box");
      renderSale();
      state.sale.customer.name = "Samira Hamdi";
      await completeSale();
      saleDoneAction("later");
      viewInvoice(state.invoices[0].id);
    });
    // Every Save dialog accepts the name it suggests.
    await run.app.evaluate(({ dialog }, folder) => {
      dialog.showSaveDialog = async (_win, options) => ({ canceled: false, filePath: folder + "/" + options.defaultPath.split(/[\\/]/).pop() });
    }, out);
    await run.page.click("#pdfBtn");
    await run.page.check("#printDocInvoice");
    await run.page.check("#printDocCollection");
    await run.page.click("#printDocConfirm");
    const names = ["bon-de-livraison", "facture", "bon-de-retrait"].map((n) => `INV-000001-${n}.pdf`);
    await until(() => names.every((n) => fs.existsSync(path.join(out, n))), 30000, "the three PDF files");
    assert.deepEqual(fs.readdirSync(out).sort(), [...names].sort());
    const text = (n) => spawnSync("pdftotext", ["-layout", path.join(out, n), "-"], { encoding: "utf8" });
    if (!text(names[0]).error) {
      assert.match(text(names[0]).stdout, /DELIVERY[\s\S]*?NOTE/);
      assert.match(text(names[1]).stdout, /INVOICE/);
      const slip = text(names[2]).stdout;
      assert.match(slip, /COLLECTION DOCUMENT|COL-000001/);
      assert.match(slip, /Everton Grey/);
      assert.doesNotMatch(slip, /8[,\s]?000/, "no amounts on the slip");
    }
    await until(async () => (await run.page.title()) === "Invoisy" && !(await run.page.evaluate(() => document.body.dataset.printing)), 10000, "the page back to normal");
  } finally { await closeAll(); remove(userData); remove(out); }
});

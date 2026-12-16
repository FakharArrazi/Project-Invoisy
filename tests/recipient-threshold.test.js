const test = require("node:test"), assert = require("node:assert/strict");
const { V } = require("./helpers/modules");
test("receivedBy and lowStockThreshold survive loading saved data", () => {
  const inv = V.normalizeInvoice({ invoiceNumber: "INV-000001", date: "2026-01-05T10:00:00Z", items: [], total: 10,
    payments: [{ amount: 5, timestamp: "2026-01-05T10:00:00Z", receivedBy: "Ahmed" }, { amount: 1, timestamp: "2026-01-06T10:00:00Z" }] });
  assert.equal(inv.payments[0].receivedBy, "Ahmed");
  assert.equal(inv.payments[1].receivedBy, undefined);
  assert.equal(V.normalizeProduct({ id: "p", name: "a", stock: 1, lowStockThreshold: 50 }).lowStockThreshold, 50);
  assert.equal(V.normalizeProduct({ id: "p", name: "a", stock: 1 }).lowStockThreshold, undefined);
});

test("typed dates are DD/MM/YYYY and typed centimes convert once", () => {
  const A = require("../java script/inputs.js");
  assert.equal(A.toISO("05/12/2026"), "2026-12-05");
  assert.equal(A.toISO("29/02/2028"), "2028-02-29");
  for (const bad of ["31/02/2026", "29/02/2026", "12/31/2026", "2026-12-05", ""]) assert.equal(A.toISO(bad), "");
  assert.equal(A.toDMY("2026-01-05"), "05/01/2026");
  assert.equal(A.scale(A.scale("19.99", 100), 0.01), "19.99");
  assert.equal(A.scale("200", 0.01), "2");
});

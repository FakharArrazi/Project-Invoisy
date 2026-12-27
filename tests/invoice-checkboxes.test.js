"use strict";

// The empty tick box before each quantity on the printed documents: drawn by the style sheet on the product tables only.
// (Where it lands on paper is measured in a real browser; these tests keep the hooks it depends on.)

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const read = (...p) => fs.readFileSync(path.join(__dirname, "..", ...p), "utf8");
const css = read("css", "invoice-compact.css");

test("the invoice / delivery note and the return note mark their product tables", () => {
  assert.match(read("java script", "script.js"), /<table class="inv-table inv-items">\s*\$\{parts\.thead\}/);
  assert.match(read("java script", "returns-ui.js"), /<table class="inv-table inv-items">\$\{thead\}/);
});

test("one empty box per product row, in the quantity cell, on those tables only", () => {
  const rule = css.match(/\.inv-sheets \.inv-table\.inv-items td\.num:nth-child\(2\)::before \{([^}]*)\}/);
  assert.ok(rule, "the box rule exists");
  assert.match(rule[1], /content: "";/, "nothing is written inside it");
  assert.match(rule[1], /width: 3mm; height: 3mm;/);
  assert.match(rule[1], /border: 1px solid #333;/, "a border, so it prints without background graphics");
  assert.equal(css.match(/::before/g).length, 1);
});

test("the box only exists as styling: no input, nothing to save", () => {
  for (const file of ["script.js", "returns-ui.js"]) assert.doesNotMatch(read("java script", file), /inv-check|type="checkbox"[^>]*inv-/);
});

test("the return note's long quantity heading is taken out of the column's width", () => {
  assert.match(read("java script", "returns-ui.js"), /<span class="inv-qty-head">/);
  assert.match(css, /\.inv-sheets \.inv-qty-head \{ display: flex; justify-content: flex-end; width: 0;/);
});

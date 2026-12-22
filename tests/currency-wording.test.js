// The money units read "DA" and "CT" wherever they are shown; the full words must not come back.
// ("centimes" as a stored settings value, an id or a css selector is code, not text, and stays.)
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const root = path.join(__dirname, "..");
const read = (file) => fs.readFileSync(path.join(root, file), "utf8");
const FULL = /dinar|centime|دينار|دنانير|سنتيم(?!ت)/i;   // سنتيمتر is a centimetre, a length

test("no translated text spells out the money units", () => {
  for (const lang of ["en", "fr", "ar"]) {
    const lines = read(`java script/lang/${lang}.js`).split("\n");
    // the text after the key: keys such as "settings.currencyDinars" are identifiers, not text
    const bad = lines.filter((line) => FULL.test(line.replace(/^\s*"[^"]*":/, "")));
    assert.deepEqual(bad, [], lang);
  }
});

test("no text in index.html spells out the money units", () => {
  const visible = read("index.html").replace(/<!--[\s\S]*?-->/g, "")
    .replace(/\s(?:id|value|name|data-i18n)="[^"]*"/g, "");
  assert.doesNotMatch(visible, FULL);
});

test("the labels written by code are CT", () => {
  assert.match(read("java script/validation.js"), /CENTIMES_LABEL = "CT";/);
  assert.match(read("java script/inputs.js"), /hint\.textContent = "CT";/);
});

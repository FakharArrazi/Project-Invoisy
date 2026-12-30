"use strict";

// The file formats of java script/invoice-export.js (drawing the pages needs a real browser: tests/e2e/preview_export_check.py).

const test = require("node:test");
const assert = require("node:assert/strict");
const zlib = require("node:zlib");
const Export = require("../java script/invoice-export.js");

const text = (bytes) => Buffer.from(bytes).toString("latin1");

test("file names: the invoice number and the page; characters a file name can't hold are replaced", () => {
  assert.equal(Export.pageName("INV-000077", 2), "INV-000077-page-2.png");
  assert.equal(Export.safeName('A/B:C*?"<>|'), "A-B-C-");
  assert.equal(Export.safeName(""), "invoice");
});

test("PDF: one page per image, on the chosen paper, with a cross-reference table that points at every object", () => {
  const image = () => ({ width: 2, height: 1, data: new Uint8Array(zlib.deflateSync(Buffer.from([255, 0, 0, 0, 0, 255]))) });
  for (const [paper, box] of [["a4", "595.28 841.89"], ["a5", "419.53 595.28"]]) {
    const pdf = text(Export.pdf([image(), image(), image()], paper));
    assert.ok(pdf.startsWith("%PDF-1.4"));
    assert.equal(pdf.match(/\/Type \/Page /g).length, 3);
    assert.match(pdf, /\/Count 3 /);
    assert.equal(pdf.split(`/MediaBox [0 0 ${box}]`).length - 1, 3);
    const start = Number(pdf.match(/startxref\n(\d+)\n%%EOF\n$/)[1]);
    assert.ok(pdf.slice(start).startsWith("xref\n0 12\n"));
    const offsets = [...pdf.slice(start).matchAll(/^(\d{10}) 00000 n $/gm)].map((m) => Number(m[1]));
    offsets.forEach((offset, i) => assert.ok(pdf.slice(offset).startsWith(`${i + 1} 0 obj\n`), "object " + (i + 1)));
  }
});

test("ZIP: stored entries with their checksums and names, listed in the central directory", () => {
  const files = [{ name: "INV-1-page-1.png", data: new Uint8Array([1, 2, 3]) }, { name: "INV-1-page-2.png", data: new Uint8Array(70000).fill(7) }];
  const zip = Buffer.from(Export.zip(files, new Date(2026, 11, 30, 10, 30)));
  assert.equal(Export.crc32(new TextEncoder().encode("123456789")), 0xcbf43926);
  const end = zip.length - 22;
  assert.equal(zip.readUInt32LE(end), 0x06054b50);
  assert.equal(zip.readUInt16LE(end + 10), 2);
  let at = zip.readUInt32LE(end + 16);
  for (const file of files) {
    assert.equal(zip.readUInt32LE(at), 0x02014b50);
    const local = zip.readUInt32LE(at + 42);
    const nameLength = zip.readUInt16LE(at + 28);
    assert.equal(zip.subarray(at + 46, at + 46 + nameLength).toString(), file.name);
    assert.equal(zip.readUInt32LE(local), 0x04034b50);
    assert.equal(zip.readUInt32LE(local + 14), Export.crc32(file.data));
    const data = zip.subarray(local + 30 + nameLength, local + 30 + nameLength + file.data.length);
    assert.ok(data.equals(Buffer.from(file.data)));
    at += 46 + nameLength;
  }
});

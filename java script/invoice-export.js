"use strict";

/* ==========================================================================
   Invoice export - turns the printed invoice pages into files: PNG images, a ZIP of them, or a PDF.

   Plain script (no modules, so index.html still works when opened directly). Loaded before script.js. No dependency.

   The pages are the very ones invoice-print.js lays out for printing. A page is drawn by the browser itself (the page's markup,
   with its computed styles, inside an SVG <foreignObject>), so Arabic shaping, fonts and tables are exactly as on screen; it is
   not re-implemented in JavaScript. Computed styles are copied element by element because a page opened from a folder
   (file://) is not allowed to read its own style sheets.

   In the desktop application PDF is not made here: Electron prints the page to a vector PDF (see saveInvoicePdf in script.js).
   ========================================================================== */

(function () {
  const PAPER = { a4: { w: 210, h: 297 }, a5: { w: 148, h: 210 } };   // millimetres
  const SCALE = 3;                       // 3 x 96 = 288 dots per inch: sharp small print
  const PX_PER_MM = 96 / 25.4;
  const PT_PER_MM = 72 / 25.4;

  const paperOf = (name) => PAPER[name] || PAPER.a4;

  /* ---------- File names ---------- */

  const safeName = (name) => String(name || "invoice").replace(/[\\/:*?"<>|\u0000-\u001f]+/g, "-").trim() || "invoice";
  const pageName = (number, page) => `${safeName(number)}-page-${page}.png`;

  /* ---------- Drawing one page ---------- */

  const styleText = (computed) => {
    let text = "";
    for (const property of computed) {
      if (property.startsWith("--")) continue;
      text += `${property}:${computed.getPropertyValue(property)};`;
    }
    return text;
  };

  // The text of a computed `content` value ('"INVOICE"'), or null when the pseudo-element is not drawn.
  function pseudoText(content) {
    if (!content || content === "none" || content === "normal") return null;
    const quoted = content.match(/^"((?:[^"\\]|\\.)*)"/);
    return quoted ? quoted[1].replace(/\\(.)/g, "$1") : "";
  }

  // A copy of `root` that carries every computed style on each element, so it looks the same with no style sheet around it.
  // What a style sheet draws by itself (::before / ::after, such as the tick box before each quantity) becomes a real element.
  function withStyles(root) {
    const copy = root.cloneNode(true);
    const from = [root, ...root.querySelectorAll("*")];
    const to = [copy, ...copy.querySelectorAll("*")];
    from.forEach((element, i) => {
      to[i].setAttribute("style", styleText(getComputedStyle(element)));
      for (const pseudo of ["::before", "::after"]) {
        const computed = getComputedStyle(element, pseudo);
        const text = pseudoText(computed.content);
        if (text === null) continue;
        const stand = element.ownerDocument.createElement("span");
        stand.setAttribute("style", styleText(computed));
        stand.textContent = text;
        if (pseudo === "::before") to[i].insertBefore(stand, to[i].firstChild);
        else to[i].appendChild(stand);
      }
    });
    return copy;
  }

  // The page `element` (laid out in the document, at its real size) as a canvas of one whole sheet of `paper`.
  async function drawPage(element, paper, scale = SCALE) {
    const size = paperOf(paper);
    const width = size.w * PX_PER_MM;
    const height = size.h * PX_PER_MM;
    const copy = withStyles(element);
    for (const [property, value] of [["margin", "0"], ["transform", "none"], ["box-shadow", "none"], ["outline", "0"]]) copy.style.setProperty(property, value);
    // Characters XML can not carry (a stray control character in a typed name) would make the whole page unreadable.
    const markup = new XMLSerializer().serializeToString(copy).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/g, "");
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width * scale}" height="${height * scale}" viewBox="0 0 ${width} ${height}">` +
      `<foreignObject x="0" y="0" width="${width}" height="${height}">${markup}</foreignObject></svg>`;
    const image = new Image();
    image.src = "data:image/svg+xml;charset=utf-8," + encodeURIComponent(svg);   // a data: URL keeps the canvas readable (a blob: one would not)
    await image.decode();
    const canvas = document.createElement("canvas");
    canvas.width = Math.round(width * scale);
    canvas.height = Math.round(height * scale);
    const context = canvas.getContext("2d");
    context.fillStyle = "#fff";
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.drawImage(image, 0, 0, canvas.width, canvas.height);
    return canvas;
  }

  const toPng = (canvas) => new Promise((resolve, reject) => canvas.toBlob(async (blob) => {
    if (!blob) reject(new Error("The page could not be turned into an image."));
    else resolve(new Uint8Array(await blob.arrayBuffer()));
  }, "image/png"));

  const deflate = async (bytes) => new Uint8Array(await new Response(new Blob([bytes]).stream().pipeThrough(new CompressionStream("deflate"))).arrayBuffer());

  // The canvas as what a PDF image holds: its red, green and blue bytes, compressed without loss.
  async function toPdfImage(canvas) {
    const rgba = canvas.getContext("2d").getImageData(0, 0, canvas.width, canvas.height).data;
    const rgb = new Uint8Array(canvas.width * canvas.height * 3);
    for (let i = 0, j = 0; i < rgba.length; i += 4, j += 3) { rgb[j] = rgba[i]; rgb[j + 1] = rgba[i + 1]; rgb[j + 2] = rgba[i + 2]; }
    return { width: canvas.width, height: canvas.height, data: await deflate(rgb) };
  }

  /* ---------- File formats ---------- */

  const encoder = new TextEncoder();
  function join(parts) {
    const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
    let at = 0;
    for (const part of parts) { out.set(part, at); at += part.length; }
    return out;
  }

  // A PDF with one image per sheet. `images`: [{ width, height, data (deflated RGB) }].
  function pdf(images, paper) {
    const size = paperOf(paper);
    const w = (size.w * PT_PER_MM).toFixed(2);
    const h = (size.h * PT_PER_MM).toFixed(2);
    const parts = [];
    const offsets = [];
    let length = 0;
    const put = (chunk) => { const bytes = typeof chunk === "string" ? encoder.encode(chunk) : chunk; parts.push(bytes); length += bytes.length; };
    const object = (id, body, stream) => {
      offsets[id] = length;
      put(`${id} 0 obj\n${body}\n`);
      if (stream) { put("stream\n"); put(stream); put("\nendstream\n"); }
      put("endobj\n");
    };
    put("%PDF-1.4\n%\u00e2\u00e3\u00cf\u00d3\n");
    object(1, "<< /Type /Catalog /Pages 2 0 R >>");
    object(2, `<< /Type /Pages /Count ${images.length} /Kids [${images.map((_, i) => `${3 + i * 3} 0 R`).join(" ")}] >>`);
    images.forEach((image, i) => {
      const page = 3 + i * 3;
      const draw = encoder.encode(`q ${w} 0 0 ${h} 0 0 cm /Im0 Do Q`);
      object(page, `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${w} ${h}] /Resources << /XObject << /Im0 ${page + 2} 0 R >> >> /Contents ${page + 1} 0 R >>`);
      object(page + 1, `<< /Length ${draw.length} >>`, draw);
      object(page + 2, `<< /Type /XObject /Subtype /Image /Width ${image.width} /Height ${image.height} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /FlateDecode /Length ${image.data.length} >>`, image.data);
    });
    const count = 3 + images.length * 3;
    const xref = length;
    put(`xref\n0 ${count}\n0000000000 65535 f \n`);
    for (let id = 1; id < count; id++) put(`${String(offsets[id]).padStart(10, "0")} 00000 n \n`);
    put(`trailer\n<< /Size ${count} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`);
    return join(parts);
  }

  const CRC = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  function crc32(bytes) {
    let c = 0xffffffff;
    for (let i = 0; i < bytes.length; i++) c = CRC[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  }

  // A ZIP that only stores (PNG is compressed already). `files`: [{ name, data }].
  function zip(files, when = new Date()) {
    const time = (when.getHours() << 11) | (when.getMinutes() << 5) | (when.getSeconds() >> 1);
    const date = (Math.max(0, when.getFullYear() - 1980) << 9) | ((when.getMonth() + 1) << 5) | when.getDate();
    const record = (fields) => {
      const out = new Uint8Array(fields.reduce((n, [bytes]) => n + bytes, 0));
      const view = new DataView(out.buffer);
      let at = 0;
      for (const [bytes, value] of fields) { if (bytes === 2) view.setUint16(at, value, true); else view.setUint32(at, value, true); at += bytes; }
      return out;
    };
    const body = [];
    const directory = [];
    let offset = 0;
    for (const file of files) {
      const name = encoder.encode(file.name);
      const crc = crc32(file.data);
      const n = file.data.length;
      const common = [[2, 20], [2, 0x0800], [2, 0], [2, time], [2, date], [4, crc], [4, n], [4, n], [2, name.length], [2, 0]];   // 0x0800: the name is UTF-8
      const local = [record([[4, 0x04034b50], ...common]), name, file.data];
      directory.push(record([[4, 0x02014b50], [2, 20], ...common, [2, 0], [2, 0], [2, 0], [4, 0], [4, offset]]), name);
      body.push(...local);
      offset += local.reduce((sum, part) => sum + part.length, 0);
    }
    const size = directory.reduce((sum, part) => sum + part.length, 0);
    const end = record([[4, 0x06054b50], [2, 0], [2, 0], [2, files.length], [2, files.length], [4, size], [4, offset], [2, 0]]);
    return join([...body, ...directory, end]);
  }

  /* ---------- The export ---------- */

  // The file for `documents` ([{ name, pages: page elements laid out in the document }]): { name, type, data }.
  //   PDF: one PDF per document. PNG: one image per page. A single file is handed over as it is; several are one ZIP, so they
  //   stay separate files and the browser is not asked to allow a burst of downloads.
  async function build(documents, { number, format, paper }) {
    const png = format === "png";
    const files = [];
    for (const { name, pages } of documents) {
      if (!pages.length) throw new Error("There is no page to export.");
      const made = [];
      for (const page of pages) {   // one at a time: a sheet at this size is large
        const canvas = await drawPage(page, paper);
        made.push(png ? await toPng(canvas) : await toPdfImage(canvas));
        canvas.width = canvas.height = 0;   // its memory is given back before the next one
      }
      if (png) made.forEach((data, i) => files.push({ name: pageName(name, i + 1), data }));
      else files.push({ name: safeName(name) + ".pdf", data: pdf(made, paper) });
    }
    if (!files.length) throw new Error("There is no page to export.");
    if (files.length === 1) return { ...files[0], type: png ? "image/png" : "application/pdf" };
    return { name: `${safeName(number)}-${png ? "png" : "pdf"}.zip`, type: "application/zip", data: zip(files) };
  }

  globalThis.InvoiceExport = { PAPER, SCALE, safeName, pageName, pdf, zip, crc32, drawPage, build };
  if (typeof module !== "undefined" && module.exports) module.exports = globalThis.InvoiceExport;
})();

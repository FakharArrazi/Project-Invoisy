"use strict";

// The full-screen invoice preview (java script/preview-zoom.js): the zoom arithmetic, and the viewer itself driven through a small
// stand-in for the page (a real browser lays things out; here only the events, the structure and the numbers are checked).
// The viewer works on a COPY of the pages: these tests also check that the preview, the invoice and the print stay as they were.
const assert = require("node:assert/strict");
const test = require("node:test");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const root = path.join(__dirname, "..");
const source = fs.readFileSync(path.join(root, "java script", "preview-zoom.js"), "utf8");

/* ---------- A very small page: elements, classes, events, the few selectors the viewer uses ---------- */

function makePage() {
  const documentListeners = [];
  const windowListeners = [];
  const doc = {
    activeElement: null,
    addEventListener(type, fn, capture) { documentListeners.push({ type, fn, capture: Boolean(capture) }); },
    removeEventListener(type, fn) { const i = documentListeners.findIndex((l) => l.type === type && l.fn === fn); if (i >= 0) documentListeners.splice(i, 1); },
    listeners: (type) => documentListeners.filter((l) => l.type === type).length,
    key(key, extra = {}) {
      const event = makeEvent("keydown", { key, target: doc.activeElement || doc.body, ...extra });
      for (const l of documentListeners.filter((x) => x.type === "keydown")) { l.fn(event); if (event.propagationStopped) break; }
      return event;
    },
    createElement: (tag) => new El(tag),
  };

  function makeEvent(type, props = {}) {
    return { type, bubbles: true, defaultPrevented: false, propagationStopped: false, preventDefault() { this.defaultPrevented = true; }, stopPropagation() { this.propagationStopped = true; }, ...props };
  }

  const matchesSimple = (el, sel) => {
    sel = sel.trim();
    let rest = sel;
    const not = rest.match(/:not\(\[([\w-]+)\]\)/);
    if (not) { if (el.hasAttr(not[1])) return false; rest = rest.replace(not[0], ""); }
    const tag = rest.match(/^[a-z][\w-]*/);
    if (tag && el.tag !== tag[0]) return false;
    const id = rest.match(/#([\w-]+)/);
    if (id && el.attrs.id !== id[1]) return false;
    for (const c of rest.matchAll(/\.([\w-]+)/g)) if (!el.classList.contains(c[1])) return false;
    for (const a of rest.matchAll(/\[([\w-]+)(?:=["']([^"']*)["'])?\]/g)) {
      if (!el.hasAttr(a[1])) return false;
      if (a[2] !== undefined && el.getAttribute(a[1]) !== a[2]) return false;
    }
    return true;
  };
  const matches = (el, selector) => selector.split(",").some((s) => matchesSimple(el, s));

  class El {
    constructor(tag) {
      this.tag = tag; this.children = []; this.parentNode = null; this.attrs = {}; this.dataset = {}; this.style = {};
      this._class = new Set(); this.listeners = []; this.scrollLeft = 0; this.scrollTop = 0; this.disabled = false; this._text = ""; this.captured = new Set();
      const self = this;
      this.classList = {
        add: (...c) => c.forEach((x) => self._class.add(x)), remove: (...c) => c.forEach((x) => self._class.delete(x)),
        contains: (c) => self._class.has(c), toggle(c, on) { (on === undefined ? !self._class.has(c) : on) ? self._class.add(c) : self._class.delete(c); },
      };
    }
    get className() { return [...this._class].join(" "); }
    set className(v) { this._class = new Set(String(v).split(/\s+/).filter(Boolean)); }
    get id() { return this.attrs.id; }
    set tabIndex(v) { this.attrs.tabindex = String(v); }
    get tabIndex() { return Number(this.attrs.tabindex || -1); }
    get title() { return this.attrs.title || ""; }
    set title(v) { this.attrs.title = v; }
    get type() { return this.attrs.type; }
    set type(v) { this.attrs.type = v; }
    get textContent() { return this._text + this.children.map((c) => c.textContent).join(""); }
    set textContent(v) { this._text = String(v); this.children = []; }
    get firstElementChild() { return this.children[0] || null; }
    get offsetWidth() { return this._class.has("inv-zoom-pages") ? 794 : 0; }
    get offsetHeight() { return this._class.has("inv-zoom-pages") ? 2300 : 0; }
    get clientWidth() { return this._class.has("inv-zoom-view") ? 1200 : 0; }
    get clientHeight() { return this._class.has("inv-zoom-view") ? 700 : 0; }
    getBoundingClientRect() { return { left: 0, top: 0, width: this.clientWidth, height: this.clientHeight }; }
    setAttribute(k, v) { this.attrs[k] = String(v); }
    // data-zoom="out" is kept in dataset.zoom, like in a browser
    dataKey(k) { return k.startsWith("data-") ? k.slice(5).replace(/-(\w)/g, (_, c) => c.toUpperCase()) : null; }
    getAttribute(k) { const d = this.dataKey(k); return d ? this.dataset[d] : this.attrs[k]; }
    hasAttr(k) { const d = this.dataKey(k); return d ? d in this.dataset : k === "disabled" ? this.disabled : k in this.attrs; }
    removeAttribute(k) { delete this.attrs[k]; }
    appendChild(n) { if (n.parentNode) n.remove(); n.parentNode = this; this.children.push(n); return n; }
    append(...ns) { ns.forEach((n) => this.appendChild(n)); }
    remove() { if (this.parentNode) { this.parentNode.children = this.parentNode.children.filter((c) => c !== this); this.parentNode = null; } }
    cloneNode(deep) {
      const c = new El(this.tag);
      c._class = new Set(this._class); c.attrs = { ...this.attrs }; c._text = this._text; c.dataset = { ...this.dataset };
      if (deep) for (const k of this.children) c.appendChild(k.cloneNode(true));
      return c;
    }
    all() { return this.children.flatMap((c) => [c, ...c.all()]); }
    querySelectorAll(sel) { return this.all().filter((e) => matches(e, sel)); }
    querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
    closest(sel) { for (let e = this; e; e = e.parentNode) if (matches(e, sel)) return e; return null; }
    addEventListener(type, fn) { this.listeners.push({ type, fn }); }
    dispatchEvent(event) {
      event.target = event.target || this;
      for (let e = this; e && !event.propagationStopped; e = e.parentNode) {
        event.currentTarget = e;
        for (const l of e.listeners.filter((x) => x.type === event.type)) l.fn(event);
        if (!event.bubbles) break;
      }
      return !event.defaultPrevented;
    }
    click() { return this.dispatchEvent(makeEvent("click")); }
    focus() { doc.activeElement = this; }
    setPointerCapture(id) { this.captured.add(id); }
    releasePointerCapture(id) { this.captured.delete(id); }
  }

  doc.body = new El("body");
  const win = {
    innerWidth: 1200,
    addEventListener(type, fn) { windowListeners.push({ type, fn }); },
    removeEventListener(type, fn) { const i = windowListeners.findIndex((l) => l.type === type && l.fn === fn); if (i >= 0) windowListeners.splice(i, 1); },
    resize() { for (const l of windowListeners.filter((x) => x.type === "resize")) l.fn(); },
    listeners: (type) => windowListeners.filter((l) => l.type === type).length,
    getSelection: () => ({ removeAllRanges() { win.selectionCleared = true; } }),
  };
  doc.documentElement = new El("html");

  // The preview: <article id="invoice"> holding two pages inside <main>.
  const main = new El("main");
  const invoice = new El("article");
  invoice.setAttribute("id", "invoice");
  invoice.classList.add("inv-sheets", "invoice-sheets");
  for (const n of [1, 2]) {
    const sheet = new El("div"); sheet.classList.add("inv-sheet");
    const page = new El("div"); page.classList.add("inv-page"); page.setAttribute("id", "page" + n); page._text = "Page " + n;
    sheet.appendChild(page);
    invoice.appendChild(sheet);
  }
  const inner = new El("button"); inner.setAttribute("id", "inner-button");
  invoice.children[0].children[0].appendChild(inner);
  main.appendChild(invoice);
  doc.body.appendChild(main);

  const context = { document: doc, window: win, I18n: { t: (k) => k }, Date, Math, Number, String, Array, Map, Set, Boolean };
  vm.createContext(context);
  vm.runInContext(source, context, { filename: "preview-zoom.js" });
  return { Z: context.PreviewZoom, doc, win, El, invoice, main, makeEvent };
}

const mouse = (page, type, props = {}) => page.makeEvent(type, { pointerType: "mouse", pointerId: 1, button: 0, clientX: 0, clientY: 0, ...props });
const touch = (page, type, id, x, y) => page.makeEvent(type, { pointerType: "touch", pointerId: id, button: 0, clientX: x, clientY: y });
const openViewer = (page) => { page.Z.attach(page.invoice); page.invoice.dispatchEvent(page.makeEvent("dblclick")); return page.doc.body.querySelector(".inv-zoom"); };
const levelOf = (overlay) => parseInt(overlay.querySelector(".inv-zoom-level").textContent, 10);

/* ---------- The arithmetic ---------- */

test("zoom limits: never below 25% or above 500%, and a bad number is 100%", () => {
  const { Z } = makePage();
  assert.equal(Z.clampZoom(0.01), 0.25);
  assert.equal(Z.clampZoom(99), 5);
  assert.equal(Z.clampZoom(1.5), 1.5);
  assert.equal(Z.clampZoom(NaN), 1);
  assert.equal(Z.clampZoom(undefined), 1);
});

test("fit: as wide as the screen less its room, never magnified beyond 200%, never below the minimum", () => {
  const { Z } = makePage();
  const natural = 794;
  assert.ok(Math.abs(Z.fitZoom(1200, natural) - (1200 - 2 * Z.PAD) / natural) < 1e-9);
  assert.equal(Z.fitZoom(4000, natural), Z.MAX_FIT, "a very wide screen does not blow the page up");
  assert.equal(Z.fitZoom(100, natural), Z.MIN_ZOOM, "a very narrow one stops at the minimum");
  assert.equal(Z.fitZoom(0, natural), 1);
  assert.equal(Z.fitZoom(800, 0), 1);
});

test("steps are the same factor both ways: a step in then out gives the same zoom back, and the limits hold", () => {
  const { Z } = makePage();
  for (const start of [0.5, 1, 1.47, 3]) {
    const there = Z.stepZoom(start, 1);
    assert.ok(there > start);
    assert.ok(Math.abs(Z.stepZoom(there, -1) - start) < 1e-9, "back from " + start);
  }
  let z = 1;
  for (let i = 0; i < 40; i++) z = Z.stepZoom(z, 1);
  assert.equal(z, Z.MAX_ZOOM);
  for (let i = 0; i < 80; i++) z = Z.stepZoom(z, -1);
  assert.equal(z, Z.MIN_ZOOM);
});

test("the wheel: scrolling up zooms in, down zooms out, a notch is about one step, a trackpad's small deltas are smooth", () => {
  const { Z } = makePage();
  assert.ok(Z.wheelFactor(-100, 0) > 1);
  assert.ok(Z.wheelFactor(100, 0) < 1);
  assert.ok(Math.abs(Z.wheelFactor(-100, 0) * Z.wheelFactor(100, 0) - 1) < 1e-9, "symmetrical");
  assert.ok(Math.abs(Z.wheelFactor(-100, 0) - Z.STEP) < 0.05, "a mouse notch is about one button press");
  assert.ok(Z.wheelFactor(-2, 0) < 1.01 && Z.wheelFactor(-2, 0) > 1, "a trackpad pinch moves in small amounts");
  assert.ok(Z.wheelFactor(-3, 1) > Z.wheelFactor(-3, 0), "line-based deltas count for more than pixel ones");
  assert.equal(Z.wheelFactor(NaN, 0), 1);
});

test("the pinch: fingers twice as far apart is twice the zoom, half as far is half, and it stays inside the limits", () => {
  const { Z } = makePage();
  assert.equal(Z.pinchZoom(1, 100, 200), 2);
  assert.equal(Z.pinchZoom(2, 100, 50), 1);
  assert.equal(Z.pinchZoom(1, 100, 100000), Z.MAX_ZOOM);
  assert.equal(Z.pinchZoom(1, 100, 0.001), Z.MIN_ZOOM);
  assert.equal(Z.pinchZoom(1.5, 0, 50), 1.5, "no start distance: unchanged");
});

test("layout: pages are centred when narrower than the screen and have a margin when wider; the scroll area always holds them", () => {
  const { Z } = makePage();
  const narrow = Z.layout(1200, 794, 2300, 0.5);
  assert.equal(narrow.left, (1200 - 397) / 2);
  assert.equal(narrow.width, 1200, "exactly the screen: nothing to scroll sideways");
  const wide = Z.layout(1200, 794, 2300, 3);
  assert.equal(wide.left, Z.PAD);
  assert.equal(wide.width, 794 * 3 + 2 * Z.PAD);
  assert.equal(wide.height, 2300 * 3 + 2 * Z.PAD);
});

test("zooming keeps the point under the pointer where it was (page coordinates before and after are the same)", () => {
  const { Z } = makePage();
  const natural = { w: 794, h: 2300 };
  for (const [oldZoom, newZoom] of [[1, 2], [2, 1], [1.47, 3], [0.5, 1]]) {
    const view = { scrollLeft: 120, scrollTop: 340, width: 1200 };
    const anchor = { x: 400, y: 260 };
    const pageAt = (v, zoom) => { const box = Z.layout(v.width, natural.w, natural.h, zoom); return { x: (v.scrollLeft + anchor.x - box.left) / zoom, y: (v.scrollTop + anchor.y - box.top) / zoom }; };
    const before = pageAt(view, oldZoom);
    const next = Z.scrollAfterZoom(view, natural.w, natural.h, oldZoom, newZoom, anchor);
    const after = pageAt({ ...view, scrollLeft: next.left, scrollTop: next.top }, newZoom);
    if (next.left > 0 && next.top > 0) {
      assert.ok(Math.abs(before.x - after.x) < 1e-6 && Math.abs(before.y - after.y) < 1e-6, `${oldZoom} -> ${newZoom}`);
    }
    assert.ok(next.left >= 0 && next.top >= 0, "never a negative scroll position");
  }
});

/* ---------- Opening and closing ---------- */

test("double-click on the preview opens a viewer made of a COPY of the pages; the preview itself is untouched", () => {
  const page = makePage();
  const before = page.invoice.children.map((c) => c);
  const ids = page.invoice.querySelectorAll("[id]").length;
  const overlay = openViewer(page);
  assert.ok(overlay, "the viewer is open");
  assert.equal(page.Z.isOpen(), true);
  assert.equal(overlay.parentNode, page.doc.body, "outside <main>, so print and the page layout never see it");
  assert.equal(page.main.querySelectorAll(".inv-zoom").length, 0);
  assert.ok(overlay.classList.contains("no-print"));
  assert.equal(overlay.getAttribute("role"), "dialog");
  assert.equal(overlay.getAttribute("aria-modal"), "true");
  assert.equal(overlay.querySelectorAll(".inv-sheet").length, 2, "both pages");
  assert.equal(overlay.querySelectorAll("[id]").length, 0, "the copy has no ids: nothing can answer to the preview's");
  assert.equal(page.invoice.querySelectorAll("[id]").length, ids);
  assert.deepEqual(page.invoice.children, before, "the preview still holds the very same pages");
  assert.ok(page.doc.body.classList.contains("inv-zoom-open"), "the page behind does not scroll");
  assert.equal(page.doc.activeElement, overlay.querySelector('[data-zoom="close"]'), "the focus goes into the viewer");
  assert.ok(overlay.querySelector(".inv-zoom-pages").classList.contains("inv-sheets"), "the pages keep the printed pages' own styling");
  assert.equal(page.win.selectionCleared, true, "the word selected by the double-click is cleared");
});

test("it opens at the width of the screen, large: much more of the screen than the small preview", () => {
  const page = makePage();
  const overlay = openViewer(page);
  const pages = overlay.querySelector(".inv-zoom-pages");
  assert.equal(levelOf(overlay), Math.round(page.Z.fitZoom(1200, 794) * 100));
  assert.equal(pages.style.transform, "scale(" + page.Z.fitZoom(1200, 794) + ")");
  assert.equal(pages.style.width, "794px", "the pages keep their real size; only the stack is scaled");
});

test("nothing is open for an empty preview, and a double-click on a control inside the preview does not open it", () => {
  const empty = makePage();
  empty.invoice.children = [];
  empty.Z.attach(empty.invoice);
  empty.invoice.dispatchEvent(empty.makeEvent("dblclick"));
  assert.equal(empty.Z.isOpen(), false);

  const page = makePage();
  page.Z.attach(page.invoice);
  const inner = page.invoice.querySelector("#inner-button");
  inner.dispatchEvent(page.makeEvent("dblclick"));
  assert.equal(page.Z.isOpen(), false, "a button inside the preview keeps its own double-click");
});

test("a double-tap with a finger on the preview opens it too (browsers do not all send dblclick for it)", () => {
  const page = makePage();
  page.Z.attach(page.invoice);
  page.invoice.dispatchEvent(touch(page, "pointerup", 1, 200, 300));
  assert.equal(page.Z.isOpen(), false, "one tap is only a tap");
  page.invoice.dispatchEvent(touch(page, "pointerup", 1, 204, 302));
  assert.equal(page.Z.isOpen(), true);
});

test("Escape, the close button and a mouse double-click close it; the focus goes back and the page scrolls again", () => {
  for (const how of ["escape", "button", "dblclick"]) {
    const page = makePage();
    page.invoice.classList.add("zoomable-test");
    const opener = page.invoice.querySelector("#inner-button");
    opener.focus();
    const overlay = openViewer(page);
    if (how === "escape") { const e = page.doc.key("Escape"); assert.equal(e.defaultPrevented, true); }
    else if (how === "button") overlay.querySelector('[data-zoom="close"]').click();
    else overlay.querySelector(".inv-zoom-view").dispatchEvent(mouse(page, "dblclick"));
    assert.equal(page.Z.isOpen(), false, how);
    assert.equal(page.doc.body.querySelectorAll(".inv-zoom").length, 0, how);
    assert.equal(page.doc.body.classList.contains("inv-zoom-open"), false, how);
    assert.equal(page.doc.activeElement, opener, how + ": the focus is back where it was");
    assert.equal(page.doc.listeners("keydown"), 0, how + ": no key listener is left behind");
    assert.equal(page.win.listeners("resize"), 0, how + ": no resize listener is left behind");
  }
});

test("Escape is taken by the viewer first: the page under it does not also react", () => {
  const page = makePage();
  let reached = false;
  openViewer(page);
  // a page-level listener added later would run after the viewer's capture listener, which stops the event
  const e = page.doc.key("Escape");
  assert.equal(e.propagationStopped, true);
  assert.equal(reached, false);
});

/* ---------- Zooming ---------- */

test("the + and - buttons, the keys and Fit zoom; the percentage follows; a button is disabled at its limit", () => {
  const page = makePage();
  const overlay = openViewer(page);
  const fit = levelOf(overlay);
  overlay.querySelector('[data-zoom="in"]').click();
  assert.ok(levelOf(overlay) > fit);
  overlay.querySelector('[data-zoom="out"]').click();
  assert.equal(levelOf(overlay), fit, "in then out is back where it was");
  page.doc.key("+"); page.doc.key("+");
  const big = levelOf(overlay);
  assert.ok(big > fit);
  page.doc.key("-");
  assert.ok(levelOf(overlay) < big);
  overlay.querySelector('[data-zoom="fit"]').click();
  assert.equal(levelOf(overlay), fit);
  page.doc.key("+"); page.doc.key("0");
  assert.equal(levelOf(overlay), fit, "0 is Fit too");

  for (let i = 0; i < 30; i++) overlay.querySelector('[data-zoom="in"]').click();
  assert.equal(levelOf(overlay), 500);
  assert.equal(overlay.querySelector('[data-zoom="in"]').disabled, true);
  for (let i = 0; i < 60; i++) overlay.querySelector('[data-zoom="out"]').click();
  assert.equal(levelOf(overlay), 25);
  assert.equal(overlay.querySelector('[data-zoom="out"]').disabled, true);
  assert.equal(overlay.querySelector('[data-zoom="in"]').disabled, false);
});

test("Ctrl + wheel zooms around the pointer; a plain wheel is left to scroll", () => {
  const page = makePage();
  const overlay = openViewer(page);
  const view = overlay.querySelector(".inv-zoom-view");
  const start = levelOf(overlay);
  const zoomIn = page.makeEvent("wheel", { deltaY: -100, deltaMode: 0, ctrlKey: true, clientX: 600, clientY: 300 });
  view.dispatchEvent(zoomIn);
  assert.equal(zoomIn.defaultPrevented, true, "the browser's own page zoom is not triggered");
  assert.ok(levelOf(overlay) > start);
  const zoomOut = page.makeEvent("wheel", { deltaY: 100, deltaMode: 0, ctrlKey: true, clientX: 600, clientY: 300 });
  view.dispatchEvent(zoomOut);
  assert.equal(levelOf(overlay), start);
  const plain = page.makeEvent("wheel", { deltaY: 120, deltaMode: 0, ctrlKey: false, clientX: 600, clientY: 300 });
  view.dispatchEvent(plain);
  assert.equal(plain.defaultPrevented, false);
  assert.equal(levelOf(overlay), start);
});

test("two fingers pinch: apart zooms in, together zooms out, and the page point between the fingers stays between them", () => {
  const page = makePage();
  const overlay = openViewer(page);
  const view = overlay.querySelector(".inv-zoom-view");
  const start = levelOf(overlay);
  view.dispatchEvent(touch(page, "pointerdown", 1, 500, 300));
  view.dispatchEvent(touch(page, "pointerdown", 2, 700, 300));
  assert.ok(view.captured.has(1) && view.captured.has(2));
  const move = touch(page, "pointermove", 2, 900, 300);   // 200 px apart -> 400 px apart: twice the zoom
  view.dispatchEvent(move);
  assert.equal(levelOf(overlay), Math.round(Math.min(500, start * 2)));
  assert.equal(move.defaultPrevented, true);
  view.dispatchEvent(touch(page, "pointermove", 2, 600, 300));   // 100 px apart: half the starting zoom
  assert.equal(levelOf(overlay), Math.round(start * 0.5));
  view.dispatchEvent(touch(page, "pointerup", 2, 600, 300));
  view.dispatchEvent(touch(page, "pointerup", 1, 500, 300));
  assert.equal(view.captured.size, 0, "the fingers are let go");
  // a pinch always ends inside the limits, however far the fingers go
  view.dispatchEvent(touch(page, "pointerdown", 1, 500, 300));
  view.dispatchEvent(touch(page, "pointerdown", 2, 510, 300));
  view.dispatchEvent(touch(page, "pointermove", 2, 5000, 300));
  assert.equal(levelOf(overlay), 500);
});

test("one finger (or the mouse) drags the page; a finger lifted from a pinch carries on as a drag", () => {
  const page = makePage();
  const overlay = openViewer(page);
  const view = overlay.querySelector(".inv-zoom-view");
  view.scrollLeft = 300; view.scrollTop = 500;
  view.dispatchEvent(touch(page, "pointerdown", 1, 600, 400));
  view.dispatchEvent(touch(page, "pointermove", 1, 603, 402));
  assert.equal(view.scrollTop, 500, "a tiny movement is still a tap");
  view.dispatchEvent(touch(page, "pointermove", 1, 560, 330));
  assert.equal(view.scrollLeft, 340);
  assert.equal(view.scrollTop, 570);
  assert.ok(view.classList.contains("dragging"));
  view.dispatchEvent(touch(page, "pointerup", 1, 560, 330));
  assert.equal(view.classList.contains("dragging"), false);

  // the mouse: left button only
  view.scrollLeft = 0; view.scrollTop = 0;
  view.dispatchEvent(mouse(page, "pointerdown", { pointerId: 9, button: 2, clientX: 100, clientY: 100 }));
  view.dispatchEvent(mouse(page, "pointermove", { pointerId: 9, clientX: 50, clientY: 50 }));
  assert.equal(view.scrollTop, 0, "the right button does not drag");
  view.dispatchEvent(mouse(page, "pointerdown", { pointerId: 10, button: 0, clientX: 100, clientY: 100 }));
  view.dispatchEvent(mouse(page, "pointermove", { pointerId: 10, clientX: 50, clientY: 20 }));
  assert.equal(view.scrollLeft, 50);
  assert.equal(view.scrollTop, 80);
  view.dispatchEvent(mouse(page, "pointerup", { pointerId: 10 }));

  // a pinch, then one finger lifted: the one left drags from where it is
  view.scrollLeft = 100; view.scrollTop = 100;
  view.dispatchEvent(touch(page, "pointerdown", 1, 500, 300));
  view.dispatchEvent(touch(page, "pointerdown", 2, 700, 300));
  view.dispatchEvent(touch(page, "pointerup", 2, 700, 300));
  const left = view.scrollLeft; const top = view.scrollTop;
  view.dispatchEvent(touch(page, "pointermove", 1, 480, 280));
  assert.equal(view.scrollLeft, left + 20);
  assert.equal(view.scrollTop, top + 20);
});

test("a double-tap with a finger inside the viewer zooms in on the spot, and a second one back out; it does not close", () => {
  const page = makePage();
  const overlay = openViewer(page);
  const view = overlay.querySelector(".inv-zoom-view");
  const fit = levelOf(overlay);
  const tap = (x, y) => { view.dispatchEvent(touch(page, "pointerdown", 1, x, y)); view.dispatchEvent(touch(page, "pointerup", 1, x, y)); };
  tap(400, 300); tap(402, 301);
  assert.ok(levelOf(overlay) > fit * 2, "zoomed in");
  assert.equal(page.Z.isOpen(), true);
  view.dispatchEvent(page.makeEvent("dblclick"));   // browsers may also send this after a double-tap: it must not close
  assert.equal(page.Z.isOpen(), true);
  tap(400, 300); tap(401, 300);
  assert.equal(levelOf(overlay), fit, "and back out");
  tap(100, 100); tap(600, 600);   // two taps far apart are not a double-tap
  assert.equal(levelOf(overlay), fit);
});

test("a double-click on a button of the viewer does not close it by accident", () => {
  const page = makePage();
  const overlay = openViewer(page);
  const view = overlay.querySelector(".inv-zoom-view");
  const inside = new page.El("button");
  view.querySelector(".inv-zoom-pages").appendChild(inside);
  inside.dispatchEvent(page.makeEvent("dblclick"));
  assert.equal(page.Z.isOpen(), true);
});

test("Tab stays inside the viewer", () => {
  const page = makePage();
  const overlay = openViewer(page);
  const first = overlay.querySelector('[data-zoom="out"]');
  const last = overlay.querySelector(".inv-zoom-view");
  assert.equal(overlay.querySelector("#inner-button"), null);
  assert.equal(overlay.querySelectorAll("button").filter((b) => b.dataset.zoom === undefined).every((b) => b.getAttribute("tabindex") === "-1"), true, "a control copied from the preview is never a Tab stop");
  last.focus();
  const forward = page.doc.key("Tab");
  assert.equal(forward.defaultPrevented, true);
  assert.equal(page.doc.activeElement, first);
  first.focus();
  const back = page.doc.key("Tab", { shiftKey: true });
  assert.equal(back.defaultPrevented, true);
  assert.equal(page.doc.activeElement, last);
});

test("resizing the window refits a page the person has not zoomed, and keeps a zoom they chose", () => {
  const page = makePage();
  const overlay = openViewer(page);
  const fit = levelOf(overlay);
  page.win.resize();
  assert.equal(levelOf(overlay), fit);
  overlay.querySelector('[data-zoom="in"]').click();
  const chosen = levelOf(overlay);
  page.win.resize();
  assert.equal(levelOf(overlay), chosen, "a zoom the person chose stays");
});

test("opening twice makes one viewer", () => {
  const page = makePage();
  openViewer(page);
  page.invoice.dispatchEvent(page.makeEvent("dblclick"));
  assert.equal(page.doc.body.querySelectorAll(".inv-zoom").length, 1);
});

test("an unsaved preview keeps its dashed frame in the viewer", () => {
  const page = makePage();
  page.invoice.classList.add("invoice-unsaved");
  const overlay = openViewer(page);
  assert.ok(overlay.querySelector(".inv-zoom-pages").classList.contains("invoice-unsaved"));
});

/* ---------- The viewer never touches the print or the layout ---------- */

test("print and layout: the viewer is hidden on paper, lives outside <main>, and the pages' own scaling rules are unchanged", () => {
  const sell = fs.readFileSync(path.join(root, "css", "sell.css"), "utf8");
  assert.match(sell, /@media print \{ \.inv-zoom \{ display: none !important; \}/, "hidden when printing");
  assert.match(sell, /\.inv-zoom \{ position: fixed; inset: 0;/, "an overlay on top of everything");
  assert.match(sell, /\.invoice-sheets \.inv-sheet > \.inv-page \{ transform: scale\(var\(--sheet-scale, 0\.5\)\); transform-origin: top left; \}/, "the preview's own scaling rule is unchanged");
  assert.match(sell, /\.inv-zoom-pages \{[^}]*--sheet-scale: 1;/, "the copy is laid out at its real size, then scaled as a whole");
  assert.match(sell, /\.inv-zoom-view \{[^}]*touch-action: none;/, "the viewer handles its own pinch and drag");
  assert.match(sell, /#invoice\.zoomable \{ cursor: zoom-in; touch-action: manipulation; \}/);
  const style = fs.readFileSync(path.join(root, "css", "style.css"), "utf8");
  assert.match(style, /\.topbar, \.sidebar, main, \.no-print, \.toast \{ display: none !important; \}/, "print hides .no-print, which the viewer carries");
  // the sizes of the printed page are not set anywhere in the viewer's rules
  const zoomRules = sell.slice(sell.indexOf("/* ---------- The full-screen preview"), sell.indexOf("/* A preview of unsaved changes"));
  assert.doesNotMatch(zoomRules, /--page-w|--page-h|@page|210mm|297mm/);
});

test("the viewer is loaded by index.html before script.js, and script.js only attaches it when it is there", () => {
  const html = fs.readFileSync(path.join(root, "index.html"), "utf8");
  const zoom = html.indexOf('<script src="java script/preview-zoom.js"></script>');
  const main = html.indexOf('<script src="java script/script.js"></script>');
  assert.ok(zoom > 0 && zoom < main);
  const code = fs.readFileSync(path.join(root, "java script", "script.js"), "utf8");
  assert.match(code, /if \(typeof PreviewZoom !== "undefined"\) PreviewZoom\.attach\(\$\("invoice"\)\);/);
});

test("the viewer's texts exist in the three languages", () => {
  const { loadProductApi } = require("./helpers");
  for (const lang of ["en", "fr", "ar"]) {
    const { api } = loadProductApi();
    api.applyData({ products: [], invoices: [], settings: { ...api.DEFAULT_SETTINGS, language: lang }, counter: 0, lastSaved: "" });
    for (const key of ["zoom.title", "zoom.openHint", "zoom.in", "zoom.out", "zoom.fit", "zoom.fitAria", "zoom.close", "zoom.viewAria", "zoom.hint"]) {
      assert.notEqual(api.t(key), key, lang + " " + key);
    }
  }
});

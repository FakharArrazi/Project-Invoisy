"use strict";

/* ==========================================================================
   Preview zoom - a full-screen viewer for the invoice preview.

   Plain script (no modules, so index.html still works when opened directly). Loaded before script.js.

   What it is for
     The preview on the Sell page is a small sheet of paper. Double-clicking it (or double-tapping it on a touch screen) opens
     the same pages in a large overlay where they can be zoomed in and out and moved around, to read the small print before
     printing. The viewer only LOOKS: it works on a copy of the pages that were on screen, never on the invoice, and it leaves
     the page layout, the print and the editing alone (the copy lives outside <main>, is marked no-print and is hidden in print).

   How it is used
     - double-click / double-tap on the preview opens it; double-click on the page (mouse) or the close button or Escape closes it;
     - + / - buttons, the keys + - 0, Ctrl+wheel (a trackpad pinch is also a Ctrl+wheel) and a two-finger pinch zoom;
     - dragging (mouse, finger or pen) moves the page, the scroll bars and the arrow keys too; a double-tap on a touch screen
       zooms in on the tapped spot, or back out;
     - "Fit" puts the page back to the width of the screen.

   The arithmetic (limits, fitting, keeping the point under the fingers where it was, the pinch and the wheel factors) is pure
   and is tested without a browser (tests/preview-zoom.test.js).
   ========================================================================== */

(function () {
  const MIN_ZOOM = 0.25;
  const MAX_ZOOM = 5;
  const STEP = 1.25;       // one press of + or -
  const PAD = 16;          // px of room around the pages
  const MAX_FIT = 2;       // "Fit" never magnifies beyond this on a very wide screen
  const TAP_MS = 320;      // two taps closer than this (and closer than TAP_PX) are a double-tap
  const TAP_PX = 28;
  const MOVE_PX = 6;       // a finger that moved more than this is a drag, not a tap

  /* ---------- Pure arithmetic ---------- */

  const finite = (n, fallback) => (Number.isFinite(n) ? n : fallback);
  const clampZoom = (z) => Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, finite(z, 1)));

  // The zoom at which the page is as wide as the viewport (less its room), never beyond MAX_FIT.
  function fitZoom(viewWidth, naturalWidth) {
    if (!(naturalWidth > 0) || !(viewWidth > 0)) return 1;
    return clampZoom(Math.min(MAX_FIT, (viewWidth - 2 * PAD) / naturalWidth));
  }

  // One step in or out from `zoom`: the same factor both ways, so a step in then a step out gives the same zoom back.
  function stepZoom(zoom, direction) {
    const z = clampZoom(zoom);
    return clampZoom(direction > 0 ? z * STEP : z / STEP);
  }

  // The factor of one wheel event: smooth for a trackpad (small deltas), about one step for a mouse notch (100).
  function wheelFactor(deltaY, deltaMode) {
    const pixels = finite(deltaY, 0) * (deltaMode === 1 ? 16 : deltaMode === 2 ? 400 : 1);
    return Math.exp(-pixels * 0.0022);
  }

  // The zoom of a pinch: where it started times how much the fingers moved apart (or together).
  function pinchZoom(startZoom, startDistance, distance) {
    if (!(startDistance > 0) || !(distance > 0)) return clampZoom(startZoom);
    return clampZoom(startZoom * (distance / startDistance));
  }

  // Where the pages sit in the scrollable area at this zoom: centred when narrower than the viewport, otherwise with a small
  // margin; and how big that scrollable area is.
  function layout(viewWidth, naturalWidth, naturalHeight, zoom) {
    const w = naturalWidth * zoom;
    const h = naturalHeight * zoom;
    const left = Math.max(PAD, (viewWidth - w) / 2);
    return { left, top: PAD, width: w + 2 * left, height: h + 2 * PAD, pageWidth: w, pageHeight: h };
  }

  // The scroll position that keeps the point of the page under `anchor` (viewport pixels) where it was when the zoom changes.
  // `view` is { scrollLeft, scrollTop, width }. Never negative.
  function scrollAfterZoom(view, naturalWidth, naturalHeight, oldZoom, newZoom, anchor) {
    const before = layout(view.width, naturalWidth, naturalHeight, oldZoom);
    const after = layout(view.width, naturalWidth, naturalHeight, newZoom);
    const x = (view.scrollLeft + anchor.x - before.left) / oldZoom;   // the point's place on the page, in page pixels
    const y = (view.scrollTop + anchor.y - before.top) / oldZoom;
    return {
      left: Math.max(0, x * newZoom + after.left - anchor.x),
      top: Math.max(0, y * newZoom + after.top - anchor.y),
    };
  }

  const distance = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
  const middle = (a, b) => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });

  /* ---------- The viewer ---------- */

  const t = (key) => (typeof I18n !== "undefined" ? I18n.t(key) : key);
  const INTERACTIVE = "a, button, input, select, textarea, label, summary, [contenteditable='true']";

  let viewer = null;   // the open viewer, or null

  function isOpen() { return Boolean(viewer); }

  function button(action, text, label) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "inv-zoom-btn";
    b.dataset.zoom = action;
    b.textContent = text;
    b.setAttribute("aria-label", label);
    b.title = label;
    return b;
  }

  // A copy of the pages that are on screen in `source` (the preview); null when there is nothing to look at.
  function copyPages(source) {
    if (!source || typeof source.querySelectorAll !== "function") return null;
    const sheets = Array.from(source.querySelectorAll(".inv-sheet"));
    const wrap = document.createElement("div");
    wrap.className = "inv-sheets invoice-sheets inv-zoom-pages";
    if (sheets.length) {
      for (const sheet of sheets) wrap.appendChild(sheet.cloneNode(true));
    } else if (source.firstElementChild || String(source.textContent || "").trim()) {
      const plain = source.cloneNode(true);   // the plain invoice (no pages): shown as it is
      plain.removeAttribute("id");
      plain.classList.add("inv-zoom-plain");
      wrap.appendChild(plain);
    } else {
      return null;
    }
    for (const el of wrap.querySelectorAll("[id]")) el.removeAttribute("id");   // a copy must never answer to the preview's ids
    for (const el of wrap.querySelectorAll(INTERACTIVE)) el.setAttribute("tabindex", "-1");   // the copy is for looking: Tab never lands in it
    if (source.classList && source.classList.contains("invoice-unsaved")) wrap.classList.add("invoice-unsaved");   // an unsaved preview keeps its dashed frame
    return wrap;
  }

  // options.title: what is being looked at (the invoice number).
  function open(source, options = {}) {
    if (viewer) return viewer;
    const pages = copyPages(source);
    if (!pages) return null;

    const overlay = document.createElement("div");
    overlay.className = "inv-zoom no-print";
    overlay.setAttribute("role", "dialog");
    overlay.setAttribute("aria-modal", "true");
    overlay.setAttribute("aria-label", t("zoom.title"));

    const bar = document.createElement("div");
    bar.className = "inv-zoom-bar";
    const title = document.createElement("span");
    title.className = "inv-zoom-title";
    title.textContent = options.title || t("zoom.title");
    const tools = document.createElement("div");
    tools.className = "inv-zoom-tools";
    const out = button("out", "−", t("zoom.out"));
    const level = document.createElement("output");
    level.className = "inv-zoom-level";
    level.setAttribute("aria-live", "polite");
    const zin = button("in", "+", t("zoom.in"));
    const fit = button("fit", t("zoom.fit"), t("zoom.fitAria"));
    fit.classList.add("inv-zoom-text");
    const close = button("close", "✕", t("zoom.close"));
    close.classList.add("inv-zoom-close");
    // With more than one page: previous / next, and which page is being looked at.
    const sheets = Array.from(pages.querySelectorAll(".inv-sheet"));
    let pager = null;
    if (sheets.length > 1) {
      pager = { prev: button("prev", "\u2039", t("zoom.prevPage")), label: document.createElement("output"), next: button("next", "\u203a", t("zoom.nextPage")), index: 0, moving: false };
      pager.label.className = "inv-zoom-page";
      pager.label.setAttribute("aria-live", "polite");
    }
    tools.append(out, level, zin, fit, ...(pager ? [pager.prev, pager.label, pager.next] : []), close);
    bar.append(title, tools);

    const view = document.createElement("div");
    view.className = "inv-zoom-view";
    view.tabIndex = 0;
    view.setAttribute("aria-label", t("zoom.viewAria"));
    const canvas = document.createElement("div");
    canvas.className = "inv-zoom-canvas";
    canvas.appendChild(pages);
    view.appendChild(canvas);
    const hint = document.createElement("div");
    hint.className = "inv-zoom-hint";
    hint.textContent = t("zoom.hint");

    overlay.append(bar, view, hint);

    const previous = document.activeElement;
    document.body.appendChild(overlay);
    document.body.classList.add("inv-zoom-open");

    // The size of the pages at 100%, measured once they are in the document.
    const natural = { width: pages.offsetWidth || 794, height: pages.offsetHeight || 1123 };
    const state = { zoom: 1, userZoomed: false };

    const viewWidth = () => view.clientWidth || (typeof window !== "undefined" ? window.innerWidth : 0) || natural.width;

    function apply(zoom, scroll) {
      state.zoom = clampZoom(zoom);
      const box = layout(viewWidth(), natural.width, natural.height, state.zoom);
      canvas.style.width = box.width + "px";
      canvas.style.height = box.height + "px";
      pages.style.left = box.left + "px";
      pages.style.top = box.top + "px";
      pages.style.width = natural.width + "px";
      pages.style.transform = "scale(" + state.zoom + ")";
      level.textContent = Math.round(state.zoom * 100) + "%";
      out.disabled = state.zoom <= MIN_ZOOM + 1e-9;
      zin.disabled = state.zoom >= MAX_ZOOM - 1e-9;
      if (scroll) { view.scrollLeft = scroll.left; view.scrollTop = scroll.top; }
    }

    // Zooms to `zoom` keeping the point under `anchor` (viewport pixels; the middle of the screen by default) where it is.
    function zoomTo(zoom, anchor, user = true) {
      const next = clampZoom(zoom);
      if (user) state.userZoomed = true;
      const a = anchor || { x: view.clientWidth / 2, y: view.clientHeight / 2 };
      const scroll = scrollAfterZoom({ scrollLeft: view.scrollLeft, scrollTop: view.scrollTop, width: viewWidth() }, natural.width, natural.height, state.zoom, next, a);
      apply(next, scroll);
    }

    function fitToWidth() {
      state.userZoomed = false;
      apply(fitZoom(viewWidth(), natural.width), { left: 0, top: 0 });
    }

    /* -- Pages -- */
    const topOf = (index) => (sheets[index].offsetTop - sheets[0].offsetTop) * state.zoom;
    function showPage(index) {
      if (!pager) return;
      pager.index = Math.min(sheets.length - 1, Math.max(0, index));
      pager.label.textContent = `${pager.index + 1} / ${sheets.length}`;
      pager.prev.disabled = pager.index === 0;
      pager.next.disabled = pager.index === sheets.length - 1;
    }
    function goToPage(index) {
      if (!pager) return;
      showPage(index);
      const before = view.scrollTop;
      view.scrollTop = topOf(pager.index);
      pager.moving = view.scrollTop !== before;   // the scroll this causes must not change the number just chosen
    }
    view.addEventListener("scroll", () => {
      if (!pager) return;
      if (pager.moving) { pager.moving = false; return; }
      // The page that reaches past the middle of the screen is the one being read.
      const middleLine = view.scrollTop + view.clientHeight / 2;
      let index = 0;
      sheets.forEach((_, i) => { if (topOf(i) + PAD <= middleLine) index = i; });
      showPage(index);
    });

    const anchorOf = (e) => { const r = view.getBoundingClientRect(); return { x: e.clientX - r.left, y: e.clientY - r.top }; };

    /* -- Pointers: one finger or the mouse drags the page, two fingers pinch -- */
    const pointers = new Map();   // pointerId -> { x, y } in viewport pixels
    let drag = null;              // { x, y, left, top, moved }
    let pinch = null;             // { distance, zoom, page: the page point under the fingers' middle }
    let lastTap = { at: 0, x: 0, y: 0 };
    let lastType = "mouse";

    function startPinch() {
      const [a, b] = Array.from(pointers.values());
      const mid = middle(a, b);
      const box = layout(viewWidth(), natural.width, natural.height, state.zoom);
      pinch = {
        distance: distance(a, b), zoom: state.zoom,
        page: { x: (view.scrollLeft + mid.x - box.left) / state.zoom, y: (view.scrollTop + mid.y - box.top) / state.zoom },
      };
      drag = null;
    }

    view.addEventListener("pointerdown", (e) => {
      lastType = e.pointerType || "mouse";
      if (e.pointerType === "mouse" && e.button !== 0) return;
      const at = anchorOf(e);
      // The scroll bars belong to the browser: a press on them (outside the content box) is not a drag of the page.
      if (e.target === view && (e.clientX > view.getBoundingClientRect().left + view.clientWidth || e.clientY > view.getBoundingClientRect().top + view.clientHeight)) return;
      pointers.set(e.pointerId, at);
      if (typeof view.setPointerCapture === "function") { try { view.setPointerCapture(e.pointerId); } catch { /* the pointer is already gone */ } }
      if (pointers.size === 2) startPinch();
      else if (pointers.size === 1) drag = { x: at.x, y: at.y, left: view.scrollLeft, top: view.scrollTop, moved: false };
    });

    view.addEventListener("pointermove", (e) => {
      if (!pointers.has(e.pointerId)) return;
      const at = anchorOf(e);
      pointers.set(e.pointerId, at);
      if (pinch && pointers.size >= 2) {
        const [a, b] = Array.from(pointers.values());
        const mid = middle(a, b);
        const next = pinchZoom(pinch.zoom, pinch.distance, distance(a, b));
        state.userZoomed = true;
        const box = layout(viewWidth(), natural.width, natural.height, next);
        // The page point that was between the fingers stays between them, so a pinch can also move the page.
        apply(next, { left: Math.max(0, pinch.page.x * next + box.left - mid.x), top: Math.max(0, pinch.page.y * next + box.top - mid.y) });
        e.preventDefault();
        return;
      }
      if (drag) {
        const dx = at.x - drag.x;
        const dy = at.y - drag.y;
        if (!drag.moved && Math.hypot(dx, dy) < MOVE_PX) return;
        drag.moved = true;
        view.classList.add("dragging");
        view.scrollLeft = drag.left - dx;
        view.scrollTop = drag.top - dy;
        e.preventDefault();
      }
    });

    function endPointer(e) {
      if (!pointers.has(e.pointerId)) return;
      const at = pointers.get(e.pointerId);
      pointers.delete(e.pointerId);
      if (typeof view.releasePointerCapture === "function") { try { view.releasePointerCapture(e.pointerId); } catch { /* already released */ } }
      const wasTap = drag && !drag.moved && !pinch && e.type === "pointerup";
      if (pinch && pointers.size < 2) {
        pinch = null;
        // The finger left on the glass carries on as a drag from where it is.
        const rest = Array.from(pointers.values())[0];
        drag = rest ? { x: rest.x, y: rest.y, left: view.scrollLeft, top: view.scrollTop, moved: true } : null;
      } else if (pointers.size === 0) {
        drag = null;
      }
      if (!pointers.size) view.classList.remove("dragging");
      // A double-tap with a finger zooms in on the tapped spot, or back out (a mouse double-click closes: see below).
      if (wasTap && e.pointerType === "touch") {
        const now = Date.now();
        if (now - lastTap.at < TAP_MS && Math.hypot(at.x - lastTap.x, at.y - lastTap.y) < TAP_PX) {
          lastTap = { at: 0, x: 0, y: 0 };
          const fitted = fitZoom(viewWidth(), natural.width);
          zoomTo(state.zoom > fitted * 1.3 ? fitted : Math.min(MAX_ZOOM, fitted * 2.5), at);
        } else {
          lastTap = { at: now, x: at.x, y: at.y };
        }
      }
    }
    view.addEventListener("pointerup", endPointer);
    view.addEventListener("pointercancel", endPointer);

    // Ctrl + wheel (and a trackpad pinch, which the browser reports the same way) zooms around the pointer; a plain wheel scrolls.
    view.addEventListener("wheel", (e) => {
      if (!(e.ctrlKey || e.metaKey)) return;
      e.preventDefault();
      zoomTo(state.zoom * wheelFactor(e.deltaY, e.deltaMode), anchorOf(e));
    }, { passive: false });

    // A double-click with the mouse on the page closes the viewer (a double-tap with a finger zooms instead).
    view.addEventListener("dblclick", (e) => {
      if (lastType === "touch") return;
      if (e.target && e.target.closest && e.target.closest(INTERACTIVE)) return;
      closeViewer();
    });

    tools.addEventListener("click", (e) => {
      const b = e.target.closest && e.target.closest("[data-zoom]");
      if (!b) return;
      const action = b.dataset.zoom;
      if (action === "in") zoomTo(stepZoom(state.zoom, 1));
      else if (action === "out") zoomTo(stepZoom(state.zoom, -1));
      else if (action === "fit") fitToWidth();
      else if (action === "close") closeViewer();
      else if (action === "prev") goToPage(pager.index - 1);
      else if (action === "next") goToPage(pager.index + 1);
    });

    function onKey(e) {
      if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); closeViewer(); return; }
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      if (pager && (e.key === "PageDown" || e.key === "PageUp")) { e.preventDefault(); goToPage(pager.index + (e.key === "PageDown" ? 1 : -1)); return; }
      if (e.key === "+" || e.key === "=") { e.preventDefault(); zoomTo(stepZoom(state.zoom, 1)); }
      else if (e.key === "-" || e.key === "_") { e.preventDefault(); zoomTo(stepZoom(state.zoom, -1)); }
      else if (e.key === "0") { e.preventDefault(); fitToWidth(); }
      else if (e.key === "Tab") {
        // The focus stays inside the viewer: from the last control back to the first, and the other way round.
        const items = Array.from(tools.querySelectorAll("button:not([disabled])")).concat([view]);
        if (!items.length) return;
        const first = items[0];
        const lastItem = items[items.length - 1];
        if (e.shiftKey && document.activeElement === first) { e.preventDefault(); lastItem.focus(); }
        else if (!e.shiftKey && document.activeElement === lastItem) { e.preventDefault(); first.focus(); }
      }
    }
    document.addEventListener("keydown", onKey, true);

    function onResize() {
      if (state.userZoomed) apply(state.zoom, { left: view.scrollLeft, top: view.scrollTop });
      else fitToWidth();
    }
    if (typeof window !== "undefined" && window.addEventListener) window.addEventListener("resize", onResize);

    function closeViewer() {
      if (!viewer) return;
      document.removeEventListener("keydown", onKey, true);
      if (typeof window !== "undefined" && window.removeEventListener) window.removeEventListener("resize", onResize);
      overlay.remove();
      document.body.classList.remove("inv-zoom-open");
      viewer = null;
      if (previous && typeof previous.focus === "function") { try { previous.focus({ preventScroll: true }); } catch { /* it is gone */ } }
    }

    viewer = {
      close: closeViewer,
      zoomIn: () => zoomTo(stepZoom(state.zoom, 1)),
      zoomOut: () => zoomTo(stepZoom(state.zoom, -1)),
      fit: fitToWidth,
      zoomTo,
      goToPage,
      get page() { return pager ? pager.index + 1 : 1; },
      get zoom() { return state.zoom; },
      overlay, view, pages,
    };
    fitToWidth();
    showPage(0);
    if (typeof close.focus === "function") close.focus();
    return viewer;
  }

  function closeViewer() { if (viewer) viewer.close(); }

  // Makes a double-click (or a double-tap) on `source` open the viewer on a copy of the pages it holds.
  function attach(source) {
    if (!source || typeof source.addEventListener !== "function") return;
    let last = { at: 0, x: 0, y: 0 };
    const interactive = (e) => e.target && e.target.closest && e.target.closest(INTERACTIVE);
    const openNow = () => {
      if (typeof window !== "undefined" && typeof window.getSelection === "function") { const s = window.getSelection(); if (s && s.removeAllRanges) s.removeAllRanges(); }
      open(source);
    };
    source.addEventListener("dblclick", (e) => {
      if (interactive(e)) return;
      openNow();
    });
    // A finger: two quick taps in the same place. (Browsers do not all send "dblclick" for a double-tap.)
    source.addEventListener("pointerup", (e) => {
      if (e.pointerType !== "touch" || interactive(e)) return;
      const now = Date.now();
      if (now - last.at < TAP_MS && Math.hypot(e.clientX - last.x, e.clientY - last.y) < TAP_PX) { last = { at: 0, x: 0, y: 0 }; openNow(); }
      else last = { at: now, x: e.clientX, y: e.clientY };
    });
    source.classList.add("zoomable");
    source.title = t("zoom.openHint");
  }

  globalThis.PreviewZoom = {
    MIN_ZOOM, MAX_ZOOM, STEP, PAD, MAX_FIT,
    clampZoom, fitZoom, stepZoom, wheelFactor, pinchZoom, layout, scrollAfterZoom,
    attach, open, close: closeViewer, isOpen,
  };
})();

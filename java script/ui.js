"use strict";

/* ==========================================================================
   Presentation only: nothing here reads or writes the saved data.
     - row actions are shown as icons with a tooltip (their words stay in the
       button, for screen readers, and are written out on small screens)
     - a list too wide for its box is shown as stacked cards instead of
       scrolling sideways
     - the "New Sale" button of the top bar
   Loaded after script.js. It watches what the pages draw, so the renderers
   keep their own markup.
   ========================================================================== */

(function () {
  const svg = (paths) => `<svg class="act-icon" viewBox="0 0 24 24" aria-hidden="true">${paths}</svg>`;
  const EYE = '<path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/>';
  const MONEY = '<rect x="2" y="6" width="20" height="12" rx="2"/><circle cx="12" cy="12" r="2.5"/><path d="M6 12h.01M18 12h.01"/>';
  const PEN = '<path d="M4 20h4L19 9l-4-4L4 16v4z"/><path d="M13.5 6.5l4 4"/>';
  const TRASH = '<path d="M3 6h18M8 6V4h8v2M6 6l1 14a1 1 0 0 0 1 .9h8a1 1 0 0 0 1-.9L18 6M10 11v6M14 11v6"/>';
  const PRINTER = '<path d="M7 9V3h10v6M7 18H4a1 1 0 0 1-1-1v-6a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v6a1 1 0 0 1-1 1h-3"/><path d="M7 14h10v7H7z"/>';
  const BOX = '<path d="M21 8l-9-5-9 5v8l9 5 9-5V8z"/><path d="M3 8l9 5 9-5M12 13v8"/>';
  const BAN = '<circle cx="12" cy="12" r="9"/><path d="M5.6 5.6l12.8 12.8"/>';
  const ICONS = {
    view: EYE, "view-return": EYE, "att-open": EYE, "w-period": EYE,
    pay: MONEY, "settle-return": MONEY,
    edit: PEN, "edit-custom": PEN, "sup-dep-edit": PEN, "w-tx-edit": PEN,
    delete: TRASH, remove: TRASH, "pur-delete": TRASH, "sup-pay-delete": TRASH, "w-tx-delete": TRASH,
    print: PRINTER, "print-return": PRINTER,
    collect: BOX, "sup-dep-void": BAN,
  };
  // Buttons that act on one row of a list.
  const ROW_BUTTONS = ".row-actions button, .w-actions button, td.sale-remove button, .custom-row-actions button";
  const TOOLTIPS = ".act, .icon-btn, .tool-btn, .preview-bar .back-btn";

  /* ---------- Row buttons: icon + words ---------- */

  function decorateButtons(root) {
    for (const button of root.querySelectorAll(ROW_BUTTONS)) {
      if (button.classList.contains("act") || button.classList.contains("icon-btn")) continue;
      const action = button.dataset.action || button.dataset.act;
      // "Open" of a purchase is "Edit" while it is still a draft: the icon follows the word.
      const icon = action === "pur-open" ? (button.textContent.trim() === t("common.edit") ? PEN : EYE) : ICONS[action];
      if (!icon) continue;
      const label = document.createElement("span");
      label.className = "act-label";
      label.textContent = button.textContent.trim();
      button.textContent = "";
      button.insertAdjacentHTML("beforeend", svg(icon));
      button.appendChild(label);
      button.classList.add("act");
    }
  }

  // The Suppliers table's icon buttons get the same hidden words, shown where there is no pointer to hover with.
  function nameIcons(root) {
    for (const button of root.querySelectorAll(".row-actions .icon-btn:not(.standing), .icon-actions .icon-btn:not(.standing)")) {
      if (button.querySelector(".act-label")) continue;
      const label = document.createElement("span");
      label.className = "act-label";
      label.textContent = button.dataset.label || button.getAttribute("title") || button.dataset.title || "";
      button.appendChild(label);
    }
  }

  /* ---------- Lists: table when it fits, cards when it does not ---------- */

  const OWN_LAYOUT = ".sale-table, .ret-table, .act-table, .w-formula, .doc-history .table, .doc-history table";
  const isList = (table) => !table.matches(OWN_LAYOUT) && !table.closest(".doc-history, .invoice") && Boolean(table.closest("main")) &&
    Boolean(table.tHead) && table.tHead.rows[0].cells.length > 3;

  const headerText = (th) => ((th.querySelector("[data-i18n]") || th).textContent || "").replace(/[▲▼↑↓]/g, "").trim();

  // Each cell is told its column's name (shown in the card layout) and what part of the card it is.
  function label(table) {
    const head = [...table.tHead.rows[0].cells];
    const names = head.map(headerText);
    const titleAt = head.findIndex((th) => !th.classList.contains("col-index") && headerText(th) !== "#");
    for (const body of table.tBodies) {
      for (const row of body.rows) {
        if (row.cells.length !== head.length) continue;   // "no rows", "show more" and detail rows span the card
        if (row.dataset.card === undefined) row.dataset.card = "";
        [...row.cells].forEach((cell, i) => {
          const actions = Boolean(cell.querySelector(".row-actions, .icon-actions, .w-actions")) || cell.classList.contains("w-actions") ||
            (cell.children.length > 0 && [...cell.children].every((el) => el.tagName === "BUTTON"));
          // Data attributes, not classes: the pages' own class names stay exactly as they draw them.
          const part = actions ? "actions" : head[i].classList.contains("col-index") || cell.classList.contains("col-index") ? "index"
            : i === titleAt ? "title" : cell.textContent.trim() ? "" : "blank";
          if (cell.getAttribute("data-label") !== names[i]) cell.setAttribute("data-label", names[i]);
          if (cell.dataset.part !== part) cell.dataset.part = part;
        });
      }
    }
  }

  // Measured, not guessed from the window width: the table stays a table wherever it fits its box.
  function fit(table) {
    const box = table.parentElement;
    if (!box || !box.clientWidth) return;   // not on screen: measured when it is shown
    table.classList.remove("stack");
    if (window.innerWidth <= 640 || table.scrollWidth > box.clientWidth + 1) table.classList.add("stack");
  }

  // A list is prepared only while it is on screen: a hidden page costs nothing until it is opened.
  function prepare(table) {
    if (!isList(table) || !table.offsetParent) return;
    label(table);
    fit(table);
  }

  const widths = new WeakMap();
  const boxes = typeof ResizeObserver === "function" ? new ResizeObserver((entries) => {
    for (const entry of entries) {
      const width = Math.round(entry.contentRect.width);
      if (widths.get(entry.target) === width) continue;   // shown, hidden or resized: a change of height alone is ignored
      widths.set(entry.target, width);
      if (width) entry.target.querySelectorAll(":scope > table.table").forEach(prepare);
    }
  }) : null;

  // Only what was redrawn is looked at again. The invoice preview is redrawn while a sale is typed and has nothing
  // for this script, so it is ignored altogether.
  const changed = new Set();
  let queued = false;
  function refresh() {
    queued = false;
    const roots = [...changed];
    changed.clear();
    const tables = new Set();
    for (const root of roots) {
      if (!root.isConnected) continue;
      decorateButtons(root);
      nameIcons(root);
      const around = root.closest("table.table");
      if (around) tables.add(around);
      root.querySelectorAll("table.table").forEach((table) => tables.add(table));
    }
    for (const table of tables) {
      if (boxes && isList(table)) boxes.observe(table.parentElement);
      prepare(table);
    }
  }
  function queue(root) {
    changed.add(root);
    if (queued) return;
    queued = true;
    requestAnimationFrame(refresh);
  }

  /* ---------- Tooltips ---------- */

  const tip = document.createElement("div");
  tip.className = "ui-tip no-print";
  tip.setAttribute("aria-hidden", "true");   // the button's own name already says it
  tip.hidden = true;
  let tipFor = null;

  function showTip(button) {
    if (tipFor === button) return;
    hideTip();
    const words = button.querySelector(".act-label, .tool-label");
    // Small screens write the words on the button: no tooltip needed there.
    if (words && words.offsetWidth > 2) return;
    const text = button.getAttribute("title") && button.classList.contains("icon-btn") ? button.getAttribute("title") : words && words.textContent;
    if (!text) return;
    tipFor = button;
    // The browser's own slower tooltip is set aside while ours is shown.
    if (button.hasAttribute("title")) { button.dataset.title = button.getAttribute("title"); button.removeAttribute("title"); }
    tip.textContent = text;
    tip.hidden = false;
    const at = button.getBoundingClientRect();
    const size = tip.getBoundingClientRect();
    tip.style.left = window.scrollX + Math.max(4, Math.min(window.innerWidth - size.width - 4, at.left + at.width / 2 - size.width / 2)) + "px";
    tip.style.top = window.scrollY + (at.top - size.height - 6 < 4 ? at.bottom + 6 : at.top - size.height - 6) + "px";
  }
  function hideTip() {
    if (!tipFor) return;
    if (tipFor.dataset.title !== undefined) { tipFor.setAttribute("title", tipFor.dataset.title); delete tipFor.dataset.title; }
    tipFor = null;
    tip.hidden = true;
  }

  /* ---------- New Sale, from anywhere ---------- */

  // Opens the Sell page on the sale itself. What was already on the sale stays: nothing typed is ever thrown away here.
  function goToSale() {
    if (document.querySelector("dialog[open]")) return;
    if (state.invoiceEdit && cancelInvoiceEdit().stayed) return;   // asks first when the edit has changes
    ReturnsUI.leave();
    state.previewInvoice = state.previewReturn = null;
    if (showView("sell") === false) return;
    renderAll();
    window.scrollTo(0, 0);
    document.querySelector("main").scrollTop = 0;
    if (window.matchMedia("(pointer: fine)").matches) $("search").focus();   // a phone would open its keyboard
  }

  // A dialog opens under the pointer: the second click of a double click must not press whatever is now there
  // (Print after "Complete Sale", Delete after the trash button). Only a fresh, single click counts.
  window.addEventListener("click", (e) => {
    if (e.detail < 2 || !(e.target.closest && e.target.closest("dialog button"))) return;
    e.preventDefault();
    e.stopImmediatePropagation();
  }, true);

  document.body.appendChild(tip);
  document.addEventListener("pointerover", (e) => {
    if (e.pointerType === "touch") return;
    const button = e.target.closest && e.target.closest(TOOLTIPS);
    if (button) showTip(button); else hideTip();
  });
  document.addEventListener("focusin", (e) => { if (e.target.matches(TOOLTIPS) && e.target.matches(":focus-visible")) showTip(e.target); });
  document.addEventListener("focusout", hideTip);
  document.addEventListener("click", hideTip, true);
  document.addEventListener("keydown", (e) => { if (e.key === "Escape") hideTip(); });
  window.addEventListener("scroll", hideTip, true);
  window.addEventListener("resize", () => queue($("app")));
  new MutationObserver((records) => {
    if (tipFor && !tipFor.isConnected) hideTip();
    for (const record of records) {
      const element = record.target.nodeType === 1 ? record.target : record.target.parentElement;
      if (element && !element.closest(".preview-panel")) queue(element);
    }
  }).observe($("app"), { childList: true, subtree: true });
  $("newSale").addEventListener("click", goToSale);
  queue($("app"));
})();

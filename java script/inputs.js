/* One boundary adapter for typed values. The app keeps reading and writing dinars and ISO dates through input.value;
   only what is on screen changes (centimes, DD/MM/YYYY). Nothing stored is converted. */
(function (root) {
  const toDMY = (iso) => (/^\d{4}-\d\d-\d\d$/.test(iso) ? iso.split("-").reverse().join("/") : "");
  function toISO(text) {
    const m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(String(text).trim());
    if (!m) return "";
    const [, d, mo, y] = m, check = new Date(Date.UTC(y, mo - 1, d));
    if (check.getUTCDate() !== +d || check.getUTCMonth() !== mo - 1) return "";
    return `${y}-${mo.padStart(2, "0")}-${d.padStart(2, "0")}`;
  }
  const scale = (v, f) => (f === 1 || v === "" || !Number.isFinite(Number(v)) ? v : String(Math.round(Number(v) * f * 1e6) / 1e6));
  if (typeof module !== "undefined") module.exports = { toDMY, toISO, scale };
  if (!root.MutationObserver) return;

  const MONEY = "#amountPaid,#deliveryFee,#discountValue,#refundAmount,#payAmount,#customPrice,input[data-field=price],input[id$=Cost],#sf-creditLimit," +
    "#spAmount,#dpAmount,input[id^=pl-][id$=-price],input[id^=pl-][id$=-disc],#pf-discount,#pf-tax,#pf-delivery,#pf-other,#pf-payAmount,#da-amount,#dp-amount,#dc-pamount,#wf-salary,#txAmount,input[data-debt-amount]";
  const MODE = { discountValue: "discountType", "pf-discount": "pf-discountType", "pf-tax": "pf-taxType" };   // money only as an "amount"
  const native = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value");
  const raw = (el) => native.get.call(el), put = (el, v) => native.set.call(el, v);
  const factor = (el) => (MODE[el.id] && document.getElementById(MODE[el.id])?.value !== "amount") ? 1
    : document.documentElement.dataset.currencyUnit === "centimes" ? 100 : 1;

  function money(el) {
    el._f = factor(el);
    el._max = el.max;                        // the app's limit, in dinars
    put(el, scale(raw(el), el._f));
    if (el._max) el.max = scale(el._max, el._f);
    Object.defineProperty(el, "value", { configurable: true,
      get() { return scale(raw(this), 1 / this._f); },
      set(v) { v = String(v ?? ""); if (v !== "" && raw(this) !== "" && Number(v) === Number(this.value)) return; put(this, scale(v, this._f)); } });
    const hint = document.createElement("small");
    hint.className = "unit-hint"; hint.textContent = "centimes";
    el.after(hint);
  }
  function date(el) {
    const iso = raw(el), wrap = document.createElement("span"), pick = document.createElement("input");
    el.type = "text"; el.dataset.date = "1"; el.placeholder = "DD/MM/YYYY"; el.dir = "ltr"; el.inputMode = "numeric"; el.maxLength = 10;
    put(el, toDMY(iso));
    Object.defineProperty(el, "value", { configurable: true, get() { return toISO(raw(this)); }, set(v) { put(this, toDMY(String(v ?? ""))); mark(this); } });
    pick.dataset.pick = "1"; pick.type = "date"; pick.className = "date-pick"; pick.value = iso; pick.max = el.max; pick.min = el.min; pick.tabIndex = -1; pick.disabled = el.disabled;
    for (const type of ["input", "change"]) pick.addEventListener(type, (e) => {
      e.stopPropagation();
      if (type === "input") return;
      put(el, toDMY(pick.value));
      for (const t of ["input", "change"]) el.dispatchEvent(new Event(t, { bubbles: true }));
    });
    wrap.className = "date-wrap"; el.replaceWith(wrap); wrap.append(el, pick);
  }
  function mark(el) {
    const text = raw(el), iso = toISO(text);
    const bad = text !== "" && (!iso || (el.max && iso > el.max) || (el.min && iso < el.min));
    el.classList.toggle("date-bad", Boolean(bad));
    return bad;
  }
  function scan(node) {
    const all = (sel) => [...(node.matches?.(sel) ? [node] : []), ...node.querySelectorAll(sel)];
    for (const el of all("input[type=date]")) if (!el.dataset.pick && !el.dataset.date) date(el);
    for (const el of all(MONEY)) if (!el._f) money(el);
  }
  // A half-typed or impossible date never reaches the app, and blocks saving instead of counting as "no date".
  for (const type of ["input", "change"]) document.addEventListener(type, (e) => {
    if (e.target.dataset?.date && mark(e.target)) e.stopImmediatePropagation();
    for (const [id, select] of Object.entries(MODE)) {
      const el = type === "change" && e.target.id === select && document.getElementById(id);
      if (el && el._f) { el._f = factor(el); el.dispatchEvent(new Event("input", { bubbles: true })); }
    }
  }, true);
  document.addEventListener("click", (e) => {
    const button = e.target.closest?.("button.primary, button[type=submit]");
    const bad = button?.closest("form, dialog, section, .panel")?.querySelector(".date-bad");
    if (bad) { e.preventDefault(); e.stopImmediatePropagation(); bad.focus(); }
  }, true);
  new MutationObserver((changes) => {
    for (const c of changes) {
      if (c.type === "childList") c.addedNodes.forEach((n) => n.nodeType === 1 && scan(n));
      else document.querySelectorAll(MONEY).forEach((el) => {
        if (!el._f) return;
        const dinars = el.value;
        el._f = factor(el);
        put(el, scale(dinars, el._f));
        if (el._max) el.max = scale(el._max, el._f);
      });
    }
  }).observe(document.documentElement, { subtree: true, childList: true, attributes: true, attributeFilter: ["data-currency-unit"] });
  scan(document.documentElement);
})(globalThis);

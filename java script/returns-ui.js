"use strict";

/* ==========================================================================
   Return mode of the Sell page, and the BON DE RETOUR document.

   The sale being prepared is left exactly as it is: switching to Return only
   shows other panels. Every rule and sum is in returns.js; this file draws the
   screen and saves through script.js (commit), so a return is one transaction.
   Loaded before script.js and uses its helpers (t, esc, money, state ...) at run time.
   ========================================================================== */

const ReturnsUI = (() => {
  const freshDraft = () => ({ id: uid(), customer: { name: "", phone: "", address: "" }, identity: null, lines: [], cash: "", allocations: {}, note: "" });
  let on = false;
  let draft = null;
  let viewing = null;      // id of the saved return shown in the preview (null = the draft)
  let suggestions = [];
  let shapes = {};         // what each list was last drawn from, so typing never rebuilds the box being typed in

  const active = () => on;
  const current = () => draft || (draft = freshDraft());
  const saved = () => (viewing ? state.returns.find((r) => r.id === viewing) || null : null);
  const directory = () => Returns.directory(state.invoices, state.returns, state.debtTransfers);
  const groupNow = () => Returns.confirmedGroup(state, current().customer, current().identity);
  const unitText = (unit, qty) => (Calc.isUnit(unit) ? unitLabel(unit, qty) : unit);
  const qty = (n, unit) => `${numberFormat.format(n)} ${unitText(unit, n)}`;
  const goodsName = (i) => [i.name, i.tileSize].filter(Boolean).join(" ");

  /* ---------- Switching ---------- */

  function show(value) {
    on = value;
    $("view-sell").classList.toggle("returning", on);
    $("returnPane").hidden = !on;
    $("modeSale").setAttribute("aria-pressed", String(!on));
    $("modeReturn").setAttribute("aria-pressed", String(on));
  }

  function enter() {
    if (state.invoiceEdit) { notify(t("ret.finishEdit"), "error"); return; }
    viewing = null;
    shapes = {};
    state.previewInvoice = null;
    show(true);
    renderAll();
  }

  function leave() {
    if (!on) return;
    show(false);
    clearPrintPages();
  }

  function toSale() {
    leave();
    state.previewInvoice = null;
    renderAll();
  }

  /* ---------- The draft ---------- */

  const fillCustomer = () => {
    const c = current().customer;
    $("retName").value = c.name;
    $("retPhone").value = c.phone;
    $("retAddress").value = c.address;
  };

  function clearDraft() {
    draft = freshDraft();
    viewing = null;
    shapes = {};
    fillCustomer();
    for (const id of ["retCash", "retNote", "retSearch", "retManualName", "retManualQty", "retManualPrice", "retManualUnit"]) $(id).value = "";
    showError("retError", "");
  }

  function pick(key) {
    const group = directory().find((g) => g.keys.includes(key));
    if (!group) return;
    const d = current();
    d.customer = { name: group.name, phone: group.phone, address: group.address };
    d.identity = Debt.identityOf(group, d.customer);
    suggestions = [];
    dropOthersGoods();
    customerChanged();
    fillCustomer();
  }

  // Choosing another customer from the list takes the previous one's goods off the draft. While a name is only being typed
  // nothing is removed: the draft just can't be saved while the goods and the customer don't match (see Returns.plan).
  function dropOthersGoods() {
    const d = current();
    const group = groupNow();
    const mine = new Set(group ? group.invoices.map((i) => i.id) : []);
    d.lines = d.lines.filter((l) => {
      if (l.source === "manual" || mine.has(l.invoiceId)) return true;
      const inv = state.invoices.find((i) => i.id === l.invoiceId);
      const keys = inv ? Validation.customerKeys(inv.customer) : [];
      return !keys.length || keys.some((k) => Validation.customerKeys(d.customer).includes(k));
    });
  }

  function customerChanged() {
    current().allocations = {};
    viewing = null;
    update();
  }

  function addFromInvoice(invoiceId, key) {
    const inv = state.invoices.find((i) => i.id === invoiceId);
    const goods = inv && Returns.returnable(inv, state.returns).find((g) => g.key === key);
    if (!goods || !(goods.returnableQty > 0)) return;
    const d = current();
    if (d.lines.some((l) => l.invoiceId === invoiceId && l.key === key && l.unit === goods.unit)) return;
    // A walk-in invoice found by its number has no one to fill in; a named one fills the customer.
    if (!d.customer.name.trim() && Validation.customerKeys(inv.customer).length) {
      d.customer = { name: inv.customer.name, phone: inv.customer.phone || "", address: inv.customer.address || "" };
      fillCustomer();
    }
    d.lines.push({ lineId: uid(), source: "invoice", invoiceId, key, qty: String(Math.min(1, goods.returnableQty)), unit: goods.unit, restock: true });
    viewing = null;
    update();
  }

  // A product typed by its Stock name is that product (stock can move); anything else is a free description.
  const productOption = (p) => [p.name, p.tileSize, p.sku].filter(Boolean).join(" · ");
  const manualProduct = () => state.products.find((p) => productOption(p) === $("retManualName").value) || null;

  function addManual() {
    const product = manualProduct();
    const name = $("retManualName").value.trim();
    if (!name) { showError("retError", t("custom.nameRequired")); return; }
    current().lines.push({
      lineId: uid(), source: "manual", productId: product ? product.id : "", name, qty: $("retManualQty").value || "1",
      unit: product ? $("retManualUnit").value || Calc.defaultSellingUnit(product) : $("retManualUnit").value.trim() || t("unit.piece"),
      price: $("retManualPrice").value, restock: Boolean(product),
    });
    for (const id of ["retManualName", "retManualQty", "retManualPrice", "retManualUnit"]) $(id).value = "";
    showError("retError", "");
    viewing = null;
    update();
  }

  /* ---------- Saving and cancelling ---------- */

  function save(andPrint) {
    return guard(async () => {
      const d = current();
      const plan = Returns.plan(state, d);
      if (plan.errors.length) { showError("retError", plan.errors.join("\n")); return; }
      const twin = Returns.lookalike(state, { id: d.id, items: plan.items, customer: d.customer }, new Date().toISOString());
      if (twin && !confirm(t("ret.confirmTwin", { number: twin.returnNumber }))) return;
      const extra = { currency: state.settings.currency, business: Validation.businessSnapshot(state.settings), ...(sellerNameOf(state.settings) ? { sellerName: sellerNameOf(state.settings) } : {}) };
      const r = await commit((data) => Returns.apply(data, d, { extra }));
      if (r.error) { showError("retError", r.error); notify(r.error, "error"); return; }
      clearDraft();
      viewing = r.record.id;
      renderAll();
      onDebtDataChanged();
      notify(t("ret.saved", { number: r.record.returnNumber }));
      if (andPrint) print();
    });
  }

  function cancelText(ret) {
    const invoices = ret.settlements.filter((s) => s.type === "invoice" && Validation.netAmount(s) > 0);
    const cash = Returns.settledBy(ret, "cash");
    const stock = ret.items.filter((i) => i.stockRestored > 0).map((i) => `${goodsName(i)}: ${qty(i.stockRestored, i.stockUnit)}`);
    return [
      t("ret.confirmCancel", { number: ret.returnNumber }),
      stock.length ? t("ret.cancelStock", { list: stock.join(", ") }) : "",
      invoices.length ? t("ret.cancelCredit", { list: invoices.map((s) => `${s.invoiceNumber} (${money(Validation.netAmount(s), ret.currency)})`).join(", ") }) : "",
      cash > 0 ? t("ret.cancelCash", { amount: money(cash, ret.currency) }) : "",
    ].filter(Boolean).join("\n\n");
  }

  function cancel(id) {
    return guard(async () => {
      const ret = state.returns.find((r) => r.id === id);
      if (!ret || !Returns.isPosted(ret) || !confirm(cancelText(ret))) return;
      const reason = $("retCancelReason") ? $("retCancelReason").value : "";
      const r = await commit((data) => Returns.cancel(data, id, reason));
      if (r.error) { notify(r.error, "error"); return; }
      renderAll();
      onDebtDataChanged();
      notify(t("ret.cancelled", { number: ret.returnNumber }));
    });
  }

  /* ---------- The document ---------- */

  // The saved return being looked at, or the draft as it would be saved.
  function documentData() {
    const ret = saved();
    if (ret) return ret;
    const d = current();
    const plan = Returns.plan(state, d);
    const settlements = [];
    if (plan.cash > 0) settlements.push({ type: "cash", amount: plan.cash });
    for (const a of plan.allocations) settlements.push({ type: "invoice", amount: a.amount, invoiceNumber: a.invoiceNumber });
    return {
      returnNumber: Returns.formatNumber(Math.max(state.returnCounter, Returns.highestNumber(state.returns)) + 1), date: new Date().toISOString(), status: "posted",
      customer: d.customer, items: plan.items, total: plan.total, settlements, note: d.note.trim(), sellerName: sellerNameOf(state.settings),
    };
  }

  function pieces(ret) {
    const cur = displayCurrency(ret.currency || state.settings.currency);
    const biz = ret.business || Validation.businessSnapshot(state.settings);
    const cash = (n) => plainMoney(displayAmount(n), cur);
    const amt = (n) => numberFormat.format(displayAmount(n));
    const cust = { ...ret.customer, name: ret.customer.name || WALK_IN };
    const head = invoiceHeadHtml(biz, state.settings.logo, "return");
    const meta = `<div class="inv-meta inv-meta-row">
      <div class="inv-party"><div class="label">${esc(t("inv.customer"))}</div>${customerLinesHtml(cust)}</div>
      <div class="right"><div><span class="label">${esc(t("ret.number"))}</span> ${esc(ret.returnNumber)}</div><div><span class="label">${esc(t("inv.date"))}</span> ${esc(formatDateTime(ret.date))}</div></div>
    </div>`;
    // A draft printed through the browser's own menu must never pass for a saved document.
    const banner = !ret.id ? `<div class="inv-cancelled"><strong>${esc(t("ret.previewDraft"))}</strong></div>` : ret.cancellation
      ? `<div class="inv-cancelled"><strong>${esc(t("ret.status.cancelled"))}</strong> ${esc(formatDateTime(ret.cancellation.at))}${ret.cancellation.reason ? " — " + esc(ret.cancellation.reason) : ""}</div>` : "";
    const rows = ret.items.map((i) => {
      const source = i.source === "manual" ? t("ret.manualPrice") : t("ret.fromInvoice", { number: i.invoiceNumber, date: formatDate(i.invoiceDate) });
      const discounted = Math.abs(Calc.calculateLineTotal(i.soldQty, i.originalPrice) - i.value) > 0.005;
      return `<tr><td>${esc(goodsName(i))}<div class="inv-sub">${esc(source)}</div></td><td class="num">${esc(qty(i.qty, i.unit))}</td>` +
        `<td class="num">${amt(i.originalPrice)} <span class="inv-unit">/ ${esc(unitText(i.soldUnit))}</span></td>` +
        `<td class="num">${amt(i.value)}${discounted ? `<div class="inv-sub">${esc(t("ret.afterDiscount"))}</div>` : ""}</td></tr>`;
    });
    const thead = `<thead><tr><th>${esc(t("inv.product"))}</th><th class="num">${esc(t("ret.returnedQty"))}</th><th class="num">${esc(t("ret.originalPrice", { currency: cur }))}</th><th class="num">${esc(t("inv.lineTotal", { currency: cur }))}</th></tr></thead>`;
    const table = (list) => `<table class="inv-table">${thead}<tbody>${list.join("")}</tbody></table>`;
    // What was done with the value, as it was decided (later use of the credit is in the customer's history).
    const given = ret.settlements.filter((s) => !s.at || s.at === ret.date);
    const inCash = given.filter((s) => s.type === "cash").reduce((n, s) => n + s.amount, 0);
    const onInvoices = given.filter((s) => s.type === "invoice");
    const kept = Math.max(0, Validation.round2(ret.total - given.reduce((n, s) => n + s.amount, 0)));
    const row = (label, value, cls) => `<tr${cls ? ` class="${cls}"` : ""}><td>${esc(label)}</td><td>${esc(cash(value))}</td></tr>`;
    const summary = `<div class="inv-summary"><table class="inv-totals">
      ${row(t("ret.totalValue"), ret.total, "grand")}
      ${inCash > 0 ? row(t("ret.cashRefunded"), inCash) : ""}
      ${onInvoices.map((s) => row(t("ret.appliedTo", { number: s.invoiceNumber }), s.amount)).join("")}
      ${kept > 0 ? row(t("ret.keptAsCredit"), kept) : ""}
    </table></div>`;
    const note = ret.note ? `<section class="inv-delivery"><h3>${esc(t("ret.note"))}</h3><div class="inv-delivery-lines">${esc(ret.note)}</div></section>` : "";
    const sign = `<div class="ret-signatures"><div>${esc(t("ret.signCustomer"))}</div><div>${esc(t("ret.signShop"))}</div></div>`;
    const items = [
      { kind: "block", html: head + meta + banner },
      { kind: "flow", lead: "", entries: rows.length ? rows : [`<tr><td colspan="4" class="none">${esc(t("inv.noItems"))}</td></tr>`], build: table },
      { kind: "block", html: summary + note + sign },
    ];
    const seller = sellerNameOf(ret);
    const options = {
      continuation: `<div class="inv-cont"><strong>${esc(biz.name)}</strong><span>${esc(t("ret.title"))} ${esc(ret.returnNumber)}</span></div>`,
      footer: (page, total) => `<div class="inv-page-bottom"><div class="inv-page-foot"><span class="foot-number">${esc(ret.returnNumber)}</span><span class="foot-seller" dir="auto">${esc(seller)}</span><span class="foot-page">${esc(t("inv.pageOf", { page, total }))}</span></div></div>`,
    };
    return { items, options, html: head + meta + banner + table(rows) + summary + note + sign };
  }

  const printPieces = () => (on ? pieces(documentData()) : null);

  function preview() {
    const ret = saved();
    const doc = documentData();
    const built = pieces(doc);
    if (!renderPreviewSheets(doc, built)) {
      $("invoice").classList.toggle("inv-sheets", false);
      $("invoice").classList.toggle("invoice-sheets", false);
      $("invoice").innerHTML = built.html;
    }
    clearPrintPages();
    $("previewStatus").textContent = ret ? t("ret.previewSaved", { number: ret.returnNumber }) : t("ret.previewDraft");
    $("previewStatus").classList.toggle("preview-unsaved", !ret);
    $("invoice").classList.toggle("invoice-unsaved", false);
    for (const id of ["backToSale", "editInvoiceBtn", "pdfBtn", "payBox", "deliveryBox"]) $(id).hidden = true;
    $("printBtn").hidden = !ret;   // only a saved return is printed: a draft must not pass for one
  }

  function print() {
    const ret = saved();
    if (!ret) { notify(t("ret.saveFirst"), "error"); return; }
    const original = document.title;
    document.title = ret.returnNumber;
    window.addEventListener("afterprint", () => { document.title = original; }, { once: true });
    window.print();
  }

  /* ---------- Drawing the screen ---------- */

  // Redraws `id` only when what it shows has changed, so the input being typed in is never replaced.
  function draw(id, shape, html) {
    const key = JSON.stringify(shape);
    if (shapes[id] === key) return false;
    shapes[id] = key;
    $(id).innerHTML = html();
    return true;
  }

  function renderCustomer(group) {
    const d = current();
    const box = $("retSuggest");
    box.hidden = !suggestions.length;
    box.innerHTML = suggestions.map((g) => `<li role="option"><button type="button" data-ret-pick="${esc(g.keys[0])}"><strong>${esc(g.name)}</strong> <span class="muted small">${esc(g.phone || t("ret.noPhone"))}</span></button></li>`).join("");
    let html = "";
    if (group) {
      html = esc(t("ret.customerFound", { purchases: group.invoices.length, returns: group.returns.filter(Returns.isPosted).length, owes: money(group.debt), credit: money(group.credit) }));
    } else if (d.customer.name.trim()) {
      const found = Debt.resolve(d.customer, directory(), d.identity);
      html = found.status === "choose"
        ? `${esc(t("ret.confirmCustomer"))} ` + found.candidates.map((g) => `<button type="button" class="btn small" data-ret-pick="${esc(g.keys[0])}">${esc([g.name, g.phone || t("ret.noPhone")].join(" · "))}</button>`).join(" ")
        : esc(t("ret.noHistory"));
    }
    draw("retCustomerStatus", html, () => html);
  }

  function renderHistory(group) {
    const query = normalizeSearchText($("retSearch").value);
    let invoices = group ? group.invoices : [];
    // Without an identified customer, an invoice is found by its number (walk-in sales have no name).
    if (!group && /\d/.test(query)) invoices = state.invoices.filter((i) => normalizeSearchText(i.invoiceNumber).includes(query)).slice(0, 5);
    const blocks = [];
    for (const inv of [...invoices].sort((a, b) => String(b.date).localeCompare(String(a.date)))) {
      const wholeInvoice = normalizeSearchText(inv.invoiceNumber).includes(query);
      const lines = Returns.returnable(inv, state.returns).filter((g) => !query || wholeInvoice || normalizeSearchText(goodsName(g)).includes(query));
      if (lines.length) blocks.push({ inv, lines });
      if (blocks.length >= 30) break;
    }
    const added = new Set(current().lines.map((l) => l.invoiceId + "|" + l.key));
    const shape = [query, currencyUnit(), I18n.language(), blocks.map((b) => [b.inv.id, b.lines.map((g) => [g.key, g.returnableQty, g.returnedQty, added.has(b.inv.id + "|" + g.key)])])];
    draw("retHistory", shape, () => (blocks.length
      ? blocks.map(({ inv, lines }) => `<section class="ret-invoice"><h3>${esc(inv.invoiceNumber)} <span class="muted small">${esc(formatDate(inv.date))} · ${esc(customerLabel(inv.customer && inv.customer.name))}</span></h3><ul>` + lines.map((g) =>
        `<li><div><strong>${esc(goodsName(g))}</strong><div class="muted small">${esc(t("ret.lineFacts", { price: money(g.unitPrice, inv.currency), unit: unitText(g.unit), sold: qty(g.soldQty, g.unit), back: qty(g.returnedQty, g.unit), left: qty(g.returnableQty, g.unit) }))}</div></div>` +
        `<button type="button" class="btn small" data-ret-add="${esc(inv.id)}" data-key="${esc(g.key)}"${g.returnableQty > 0 && !added.has(inv.id + "|" + g.key) ? "" : " disabled"}>${esc(t(added.has(inv.id + "|" + g.key) ? "ret.added" : g.returnableQty > 0 ? "ret.add" : "ret.nothingLeft"))}</button></li>`).join("") + "</ul></section>").join("")
      : `<p class="muted">${esc(t(group ? "ret.noMatchLine" : "ret.historyHint"))}</p>`));
  }

  function renderLines(plan) {
    const lines = current().lines;
    const shape = [I18n.language(), lines.map((l) => [l.lineId, l.unit])];
    const redrawn = draw("retBody", shape, () => (lines.length ? lines.map((l) => {
      const inv = l.source === "invoice" ? state.invoices.find((i) => i.id === l.invoiceId) : null;
      const goods = inv ? Returns.returnable(inv, state.returns).find((g) => g.key === l.key) : null;
      const product = l.source === "manual" && l.productId ? findProduct(l.productId) : null;
      const units = goods ? Returns.returnUnits(goods) : product ? Calc.UNITS.filter((u) => !Calc.stockDeduction(product, 1, u).error) : [l.unit];
      const source = goods ? t("ret.fromInvoice", { number: inv.invoiceNumber, date: formatDate(inv.date) }) + " · " + money(goods.unitPrice, inv.currency) + " / " + unitText(goods.unit) : t("ret.manualPrice") + " · " + money(Number(l.price) || 0);
      const stocked = goods ? goods.itemType === "inventory" : Boolean(product);
      return `<tr data-line="${esc(l.lineId)}"><td><strong>${esc(goods ? goodsName(goods) : l.name)}</strong><div class="muted small">${esc(source)}</div><div class="error small" data-line-error></div></td>` +
        `<td><div class="with-unit ret-qty"><input type="number" min="0" step="any" data-field="qty" value="${esc(l.qty)}" aria-label="${esc(t("ret.returnedQty"))}">` +
        `<select data-field="unit" aria-label="${esc(t("sell.unit"))}">${units.map((u) => `<option value="${esc(u)}"${u === l.unit ? " selected" : ""}>${esc(unitText(u))}</option>`).join("")}</select></div></td>` +
        `<td>${stocked ? `<select data-field="restock" aria-label="${esc(t("ret.condition"))}"><option value="1"${l.restock ? " selected" : ""}>${esc(t("ret.restock"))}</option><option value="0"${l.restock ? "" : " selected"}>${esc(t("ret.damaged"))}</option></select>` : `<span class="muted small">${esc(t("ret.noStockItem"))}</span>`}</td>` +
        `<td class="num" data-line-value></td><td><button type="button" class="btn small danger" data-ret-remove="${esc(l.lineId)}">${esc(t("common.remove"))}</button></td></tr>`;
    }).join("") : `<tr><td colspan="5" class="muted">${esc(t("ret.noLines"))}</td></tr>`));
    void redrawn;
    $("retBody").querySelectorAll("tr[data-line]").forEach((row) => {
      const r = plan.rows.find((x) => x.lineId === row.dataset.line);
      row.querySelector("[data-line-value]").textContent = r && r.item ? money(r.item.value) : "—";
      row.querySelector("[data-line-error]").textContent = r ? r.error : "";
    });
  }

  function renderSettlement(plan) {
    const d = current();
    $("retTotal").textContent = money(plan.total);
    draw("retTargets", [I18n.language(), currencyUnit(), plan.targets.map((x) => [x.invoice.id, x.remaining])], () => (plan.targets.length
      ? `<p class="ret-sub">${esc(t("ret.unpaidInvoices"))}</p>` + plan.targets.map((x) => `<div class="pay-input"><label for="retA-${esc(x.invoice.id)}">${esc(t("ret.owes", { number: x.invoice.invoiceNumber, date: formatDate(x.invoice.date), amount: money(x.remaining, x.invoice.currency) }))}</label>` +
        `<input type="number" min="0" step="any" id="retA-${esc(x.invoice.id)}" data-ret-alloc="${esc(x.invoice.id)}" value="${esc(d.allocations[x.invoice.id] || "")}" placeholder="0"></div>`).join("") +
        `<button type="button" class="btn small" data-ret-auto>${esc(t("ret.autoFill"))}</button>`
      : `<p class="muted small">${esc(t("ret.noUnpaid"))}</p>`));
    $("retCredit").textContent = money(plan.credit);
    $("retCashHint").textContent = plan.items.length ? t("ret.cashUpTo", { max: money(Math.min(plan.total, plan.cashLimit)) }) : "";
    const has = d.lines.length > 0;
    showError("retError", has ? [...new Set(plan.errors.filter((e) => !plan.rows.some((r) => r.error === e)))].join("\n") : "");
    $("retWarn").textContent = plan.warnings.join(" ");
    $("retWarn").hidden = !plan.warnings.length;
    $("retSave").disabled = $("retSavePrint").disabled = !has || plan.errors.length > 0;
    $("retNoteLabel").textContent = t(plan.items.some((i) => i.source === "manual") ? "ret.explanation" : "ret.noteOptional");
  }

  function renderAccount(group) {
    const ret = saved();
    const mine = group || (ret ? directory().find((g) => g.returns.some((r) => r.id === ret.id)) : null);
    $("retAccountPanel").hidden = !mine;
    if (!mine) return;
    const posted = mine.returns.filter(Returns.isPosted);
    const add = (list, of) => Validation.round2(list.reduce((n, x) => n + of(x), 0));
    const stats = [
      [t("ret.stat.purchased"), add(mine.invoices.filter((i) => !Validation.isCancelled(i)), (i) => i.total)],
      [t("ret.stat.returned"), add(posted, (r) => r.total)],
      [t("ret.stat.cash"), add(posted, (r) => Returns.settledBy(r, "cash"))],
      [t("ret.stat.applied"), add(mine.invoices, (i) => Validation.creditedTotal(i))],
      [t("ret.stat.credit"), mine.credit],
    ];
    const moves = Returns.movements(mine.returns);
    draw("retAccount", [I18n.language(), currencyUnit(), stats, moves.length], () =>
      `<div class="totals ret-stats">${stats.map(([label, value]) => `<div><span>${esc(label)}</span><span>${esc(money(value))}</span></div>`).join("")}</div>` +
      (moves.length ? `<ul class="ret-moves">${moves.slice().reverse().map((m) => `<li><span class="muted small">${esc(formatDateTime(m.at))}</span><span>${esc(t("ret.move." + m.type, { ref: m.ref, invoice: m.invoiceNumber || "" }))}</span><span class="num">${m.amount > 0 ? "+" : "−"}${esc(money(Math.abs(m.amount)))}</span></li>`).join("")}</ul>` : ""));
  }

  function renderList() {
    const query = normalizeSearchText($("retListSearch").value);
    const list = [...state.returns].reverse().filter((r) => !query || normalizeSearchText([r.returnNumber, r.customer.name, r.customer.phone, ...r.items.map((i) => i.invoiceNumber || "")].join(" ")).includes(query)).slice(0, 50);
    draw("retList", [I18n.language(), currencyUnit(), viewing, list.map((r) => [r.id, r.status, Returns.available(r)])], () => (list.length
      ? "<ul>" + list.map((r) => `<li class="${r.id === viewing ? "selected" : ""}"><div><strong>${esc(r.returnNumber)}</strong> ${esc(customerLabel(r.customer.name))}` +
        `<div class="muted small">${esc(formatDateTime(r.date))} · ${esc(money(r.total, r.currency))} · ${esc(t("ret.status." + r.status))}${Returns.available(r) > 0 ? " · " + esc(t("ret.creditLeft", { amount: money(Returns.available(r), r.currency) })) : ""}</div></div>` +
        `<button type="button" class="btn small" data-ret-view="${esc(r.id)}">${esc(t("ret.view"))}</button>` +
        (r.id === viewing && Returns.isPosted(r) ? `<div class="ret-cancel"><input type="text" id="retCancelReason" maxlength="200" placeholder="${esc(t("ret.cancelReason"))}" aria-label="${esc(t("ret.cancelReason"))}"><button type="button" class="btn small danger" data-ret-cancel="${esc(r.id)}">${esc(t("ret.cancel"))}</button></div>` : "") + "</li>").join("") + "</ul>"
      : `<p class="muted">${esc(t("ret.noReturns"))}</p>`));
  }

  // The Stock form shows the returns that moved the stock of the product being edited.
  function renderStockHistory() {
    const box = $("productReturnHistory");
    const moves = state.editingId ? Returns.stockMovements(state.returns, state.editingId) : [];
    box.hidden = !moves.length;
    box.innerHTML = moves.length ? `<h3>${esc(t("ret.stockHistory"))}</h3><ul>` + moves.slice(0, 20).map((m) => `<li>${esc(formatDateTime(m.at))} · ${esc(m.ref)} · ${m.qty > 0 ? "+" : "−"}${esc(qty(Math.abs(m.qty), m.unit))}</li>`).join("") + "</ul>" : "";
  }

  function renderPanels() {
    const d = current();
    const group = groupNow();
    const plan = Returns.plan(state, d);
    renderCustomer(group);
    renderHistory(group);
    renderLines(plan);
    renderSettlement(plan);
    renderAccount(group);
    renderList();
  }

  function update() {
    renderPanels();
    renderInvoice();
  }

  function render() {
    $("modeReturn").disabled = Boolean(state.invoiceEdit);
    if (!on || state.view !== "sell") return;
    const products = state.products.map(productOption);
    draw("retProducts", products, () => products.map((p) => `<option value="${esc(p)}"></option>`).join(""));
    renderPanels();
  }

  function bind() {
    $("modeSale").addEventListener("click", toSale);
    $("modeReturn").addEventListener("click", enter);
    for (const [id, field] of [["retName", "name"], ["retPhone", "phone"], ["retAddress", "address"]]) {
      $(id).addEventListener("input", () => {
        current().customer[field] = $(id).value;
        if (field === "address") { renderInvoice(); return; }
        suggestions = field === "name" ? Debt.suggest($(id).value, directory()) : [];
        customerChanged();
      });
    }
    $("returnPane").addEventListener("click", (e) => {
      const hit = (name) => e.target.closest(`[data-ret-${name}]`);
      if (hit("pick")) pick(hit("pick").dataset.retPick);
      else if (hit("add")) addFromInvoice(hit("add").dataset.retAdd, hit("add").dataset.key);
      else if (hit("remove")) { current().lines = current().lines.filter((l) => l.lineId !== hit("remove").dataset.retRemove); viewing = null; update(); }
      else if (hit("auto")) {
        const d = current();
        d.allocations = {};
        let left = Validation.round2(Returns.plan(state, d).total - (Number(d.cash) || 0));
        for (const x of Returns.plan(state, d).targets) {
          const amount = Math.min(left, x.remaining);
          if (amount > 0) { d.allocations[x.invoice.id] = String(amount); left = Validation.round2(left - amount); }
        }
        delete shapes.retTargets;
        update();
      } else if (hit("view")) { viewing = viewing === hit("view").dataset.retView ? null : hit("view").dataset.retView; update(); }
      else if (hit("cancel")) cancel(hit("cancel").dataset.retCancel);
    });
    $("retBody").addEventListener("input", (e) => {
      const row = e.target.closest("tr[data-line]");
      const line = row && current().lines.find((l) => l.lineId === row.dataset.line);
      const field = e.target.dataset.field;
      if (!line || !field) return;
      line[field] = field === "restock" ? e.target.value === "1" : e.target.value;
      viewing = null;
      update();
    });
    $("retCash").addEventListener("input", () => { current().cash = $("retCash").value; viewing = null; update(); });
    $("retTargets").addEventListener("input", (e) => {
      const id = e.target.dataset.retAlloc;
      if (!id) return;
      current().allocations[id] = e.target.value;
      viewing = null;
      update();
    });
    $("retAllCash").addEventListener("click", () => {
      const d = current();
      d.allocations = {};
      const plan = Returns.plan(state, d);
      d.cash = String(Math.min(plan.total, plan.cashLimit));
      $("retCash").value = d.cash;
      delete shapes.retTargets;
      update();
    });
    $("retNote").addEventListener("input", () => { current().note = $("retNote").value; viewing = null; update(); });
    $("retSearch").addEventListener("input", () => renderHistory(groupNow()));
    $("retListSearch").addEventListener("input", renderList);
    $("retManualName").addEventListener("input", () => {
      const product = manualProduct();
      if (product) $("retManualUnit").value = Calc.defaultSellingUnit(product);
    });
    $("retManualAdd").addEventListener("click", addManual);
    $("retClear").addEventListener("click", () => { clearDraft(); update(); });
    $("retSave").addEventListener("click", () => save(false));
    $("retSavePrint").addEventListener("click", () => save(true));
    $("printBtn").addEventListener("click", (e) => { if (on) { e.stopImmediatePropagation(); print(); } });
  }

  return { active, enter, leave, render, renderStockHistory, preview, print, printPieces, bind, save, cancel, pick, addFromInvoice, pieces, getDraft: current, clearDraft, view: (id) => { viewing = id; update(); } };
})();

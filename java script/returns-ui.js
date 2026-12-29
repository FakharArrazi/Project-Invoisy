"use strict";

/* ==========================================================================
   Return mode of the Sell page, and the BON DE RETOUR document.

   The sale being prepared is left exactly as it is: switching to Return only
   shows other panels. Every rule and sum is in returns.js; this file draws the
   screen and saves through script.js (commit), so a return is one transaction.
   Loaded before script.js and uses its helpers (t, esc, money, state ...) at run time.
   ========================================================================== */

const ReturnsUI = (() => {
  const freshDraft = () => ({ id: uid(), customer: { name: "", phone: "", address: "" }, identity: null, lines: [], cash: "", allocations: {}, note: "", method: "" });
  let on = false;
  let draft = null;
  let suggestions = [];
  let shapes = {};         // what each list was last drawn from, so typing never rebuilds the box being typed in

  const active = () => on;
  const current = () => draft || (draft = freshDraft());
  // A saved Bon de retour opened in the preview (state.previewReturn), as a saved invoice is (state.previewInvoice).
  const saved = () => (state.previewReturn ? state.returns.find((r) => r.id === state.previewReturn) || null : null);
  const showing = () => on || Boolean(saved());
  // While a saved return is corrected, the screen works on the data as if that return had not been made yet.
  const data = () => (current().editing ? Returns.without(state, current().editing) : state);
  const editedReturn = () => state.returns.find((r) => r.id === current().editing) || null;
  const planNow = () => {
    const ret = current().editing ? editedReturn() : null;
    return Returns.plan(data(), current(), ret ? { keepCash: Returns.settledBy(ret, "cash") } : {});
  };
  const directory = () => Returns.directory(data().invoices, data().returns, state.debtTransfers);
  const groupNow = () => Returns.confirmedGroup(data(), current().customer, current().identity);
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
    shapes = {};
    state.previewInvoice = state.previewReturn = null;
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
    state.previewInvoice = state.previewReturn = null;
    renderAll();
  }

  function view(id) {
    const ret = state.returns.find((r) => r.id === id);
    if (!ret) return;
    state.previewInvoice = null;
    state.previewReturn = id;
    showView("sell", { keepPreview: true });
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
    shapes = {};
    fillCustomer();
    document.querySelectorAll('input[name="retMethod"]').forEach((el) => { el.checked = false; });
    for (const id of ["retCash", "retNote", "retSearch", "retManualName", "retManualQty", "retManualPrice", "retManualUnit"]) $(id).value = "";
    showError("retError", "");
  }

  // Opens a saved return (cancelled ones included) in the return screen, to be corrected.
  function edit(id) {
    const ret = state.returns.find((r) => r.id === id);
    if (!ret) return;
    if (state.invoiceEdit) { notify(t("ret.finishEdit"), "error"); return; }
    clearDraft();
    const posted = Returns.isPosted(ret);
    const cash = posted ? Returns.settledBy(ret, "cash") : 0;
    const allocations = {};
    if (posted) {
      for (const s of ret.settlements) {
        const amount = Validation.netAmount(s);
        if (s.type === "invoice" && !s.invoiceDeleted && amount > 0) allocations[s.invoiceId] = String(Validation.round2((Number(allocations[s.invoiceId]) || 0) + amount));
      }
    }
    const rest = Returns.without(state, id);
    const lines = ret.items.map((item) => {
      const line = { lineId: item.id, source: item.source, qty: String(item.qty), unit: item.unit, restock: item.restock, value: item.valueOverridden ? String(item.value) : "" };
      if (item.source === "manual") return { ...line, productId: item.productId, name: item.name, price: String(item.originalPrice) };
      // A line whose price was corrected on the invoice earlier is found again by its product and unit.
      const inv = rest.invoices.find((i) => i.id === item.invoiceId);
      const goods = inv ? Returns.returnable(inv, rest.returns) : [];
      const match = goods.find((g) => g.key === item.key) || goods.find((g) => g.productId === item.productId && g.unit === item.soldUnit);
      return { ...line, invoiceId: item.invoiceId, key: match ? match.key : item.key };
    });
    draft = {
      id: ret.id, editing: ret.id, base: structuredClone(ret), customer: { name: ret.customer.name || "", phone: ret.customer.phone || "", address: ret.customer.address || "" },
      identity: null, lines, cash: cash > 0 ? String(cash) : "", allocations, note: ret.note || "",
      method: Object.keys(allocations).length ? "invoice" : cash > 0 ? "cash" : "credit",
    };
    const group = directory().find((g) => g.keys.some((k) => Validation.customerKeys(ret.customer).includes(k)));
    if (group) draft.identity = Debt.identityOf(group, draft.customer);
    fillCustomer();
    $("retNote").value = draft.note;
    $("retCash").value = draft.cash;
    document.querySelectorAll('input[name="retMethod"]').forEach((el) => { el.checked = el.value === draft.method; });
    state.previewInvoice = state.previewReturn = null;
    showView("sell", { keepPreview: true });
    show(true);
    renderAll();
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
    update();
  }

  function addFromInvoice(invoiceId, key) {
    const inv = data().invoices.find((i) => i.id === invoiceId);
    const goods = inv && Returns.returnable(inv, data().returns).find((g) => g.key === key);
    if (!goods || !(goods.returnableQty > 0)) return;
    const d = current();
    if (d.lines.some((l) => l.invoiceId === invoiceId && l.key === key && l.unit === goods.unit)) return;
    // A walk-in invoice found by its number has no one to fill in; a named one fills the customer.
    if (!d.customer.name.trim() && Validation.customerKeys(inv.customer).length) {
      d.customer = { name: inv.customer.name, phone: inv.customer.phone || "", address: inv.customer.address || "" };
      fillCustomer();
    }
    d.lines.push({ lineId: uid(), source: "invoice", invoiceId, key, qty: String(Math.min(1, goods.returnableQty)), unit: goods.unit, restock: true });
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
    update();
  }

  /* ---------- Saving and cancelling ---------- */

  function save(andPrint) {
    return guard(async () => {
      const d = current();
      const plan = planNow();
      if (plan.errors.length) { showError("retError", plan.errors.join("\n")); return; }
      const twin = d.editing ? null : Returns.lookalike(state, { id: d.id, items: plan.items, customer: d.customer }, new Date().toISOString());
      if (twin && !confirm(t("ret.confirmTwin", { number: twin.returnNumber }))) return;
      const extra = { currency: state.settings.currency, business: Validation.businessSnapshot(state.settings), ...(sellerNameOf(state.settings) ? { sellerName: sellerNameOf(state.settings) } : {}) };
      const r = await commit((target) => (d.editing ? Returns.revise(target, d.editing, d) : Returns.apply(target, d, { extra })));
      if (r.error) { showError("retError", r.error); notify(r.error, "error"); return; }
      clearDraft();
      view(r.record.id);   // shown like a saved invoice: its document, and what is left to settle
      onDebtDataChanged();
      notify(t("ret.saved", { number: r.record.returnNumber }));
      if (andPrint) print();
    });
  }

  // Settles what is left on the saved return being looked at: cash now, or credit on one of the customer's invoices.
  function settle(request) {
    const ret = saved();
    if (!ret) return Promise.resolve();
    return guard(async () => {
      const r = await commit((data) => Returns.settle(data, ret.id, request));
      if (r.error) { showError("returnBoxError", r.error); return; }
      shapes = {};
      renderAll();
      onDebtDataChanged();
      notify(t("ret.settled", { number: ret.returnNumber }));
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

  // The draft as it would be saved.
  function draftDocument() {
    const d = current();
    const plan = planNow();
    const edited = d.editing ? editedReturn() : null;
    const settlements = [];
    if (plan.cash > 0) settlements.push({ type: "cash", amount: plan.cash });
    for (const a of plan.allocations) settlements.push({ type: "invoice", amount: a.amount, invoiceNumber: a.invoiceNumber });
    return {
      returnNumber: edited ? edited.returnNumber : Returns.nextNumber(state), date: edited ? edited.date : new Date().toISOString(), status: "posted",
      customer: d.customer, items: plan.items, total: plan.total, settlements, note: d.note.trim(), sellerName: sellerNameOf(edited || state.settings),
      unchosen: !d.method,   // nothing is said about the settlement until it is chosen
    };
  }

  function pieces(ret) {
    const cur = displayCurrency(ret.currency || state.settings.currency);
    const biz = ret.business || Validation.businessSnapshot(state.settings);
    const cash = (n) => plainMoney(displayAmount(n), cur);
    const amt = (n) => numberFormat.format(displayAmount(n));
    const cust = { ...ret.customer, name: ret.customer.name || WALK_IN };
    const head = invoiceHeadHtml(biz, state.settings.logo, "return");
    const originals = [...new Set(ret.items.map((i) => i.invoiceNumber).filter(Boolean))].join(", ");
    const meta = `<div class="inv-meta inv-meta-row">
      <div class="inv-party"><div class="label">${esc(t("inv.customer"))}</div>${customerLinesHtml(cust)}</div>
      <div class="right"><div><span class="label">${esc(t("ret.number"))}</span> ${esc(ret.returnNumber)}</div><div><span class="label">${esc(t("inv.date"))}</span> ${esc(formatDateTime(ret.date))}</div>${
        originals ? `<div><span class="label">${esc(t("ret.originalInvoice"))}</span> ${esc(originals)}</div>` : ""}${
        ret.legacyNumber ? `<div><span class="label">${esc(t("ret.formerRef"))}</span> ${esc(ret.legacyNumber)}</div>` : ""}</div>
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
    const thead = `<thead><tr><th>${esc(t("inv.product"))}</th><th class="num"><span class="inv-qty-head">${esc(t("ret.returnedQty"))}</span></th><th class="num">${esc(t("ret.originalPrice", { currency: cur }))}</th><th class="num">${esc(t("inv.lineTotal", { currency: cur }))}</th></tr></thead>`;
    const table = (list) => `<table class="inv-table inv-items">${thead}<tbody>${list.join("")}</tbody></table>`;
    // How the value stands now: handed back in cash, applied to invoices, and what is still the customer's credit.
    const inCash = Returns.settledBy(ret, "cash");
    const onInvoices = ret.settlements.filter((s) => s.type === "invoice" && Validation.netAmount(s) > 0);
    const left = ret.unchosen ? 0 : Returns.available(ret);
    const row = (label, value, cls) => `<tr${cls ? ` class="${cls}"` : ""}><td>${esc(label)}</td><td>${esc(cash(value))}</td></tr>`;
    const summary = `<div class="inv-summary"><table class="inv-totals">
      ${row(t("ret.totalValue"), ret.total, "grand")}
      ${inCash > 0 ? row(t("ret.cashRefunded"), inCash) : ""}
      ${onInvoices.map((s) => row(t("ret.appliedTo", { number: s.invoiceNumber }), Validation.netAmount(s))).join("")}
      ${left > 0 ? row(t("ret.availableCredit"), left) : ""}
    </table>${Returns.isPosted(ret) && !ret.unchosen ? `<p class="inv-status">${esc(t("ret.settlement"))}: ${esc(t("ret.method." + Returns.methodOf(ret)))}</p>` : ""}</div>`;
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

  const printPieces = () => (on ? pieces(draftDocument()) : saved() ? pieces(saved()) : null);

  // Puts a return document in the preview panel, in place of the invoice.
  function paint(doc, status, unsaved, canPrint) {
    const built = pieces(doc);
    if (!renderPreviewSheets(doc, built)) {
      $("invoice").classList.toggle("inv-sheets", false);
      $("invoice").classList.toggle("invoice-sheets", false);
      $("invoice").innerHTML = built.html;
    }
    clearPrintPages();
    $("previewStatus").textContent = status;
    $("previewStatus").classList.toggle("preview-unsaved", unsaved);
    $("invoice").classList.toggle("invoice-unsaved", false);
    for (const id of ["editInvoiceBtn", "pdfBtn", "payBox", "deliveryBox", "receiverEdits"]) $(id).hidden = true;
    $("printBtn").hidden = !canPrint;
  }

  // Return mode: the draft. It is only printed once saved, so it can't pass for a document.
  function preview() {
    $("returnBox").hidden = true;
    $("backToSale").hidden = true;
    paint(draftDocument(), t("ret.previewDraft"), true, false);
  }

  // A saved return opened from the Invoices page (or just saved): document, settlement and what can still be done.
  function showSaved() {
    const ret = saved();
    paint(ret, t("ret.previewSaved", { number: ret.returnNumber }), false, true);
    $("backToSale").hidden = false;
    $("returnBox").hidden = false;
    renderReturnBox(ret);
  }

  const invoiceFacts = (x) => t("ret.invoiceFacts", { total: money(Validation.amountDue(x.invoice), x.invoice.currency), paid: money(Validation.netPaid(x.invoice), x.invoice.currency), remaining: money(x.remaining, x.invoice.currency) });

  function renderReturnBox(ret) {
    const options = Returns.isPosted(ret) ? Returns.settlementOptions(state, ret) : null;
    const shape = [I18n.language(), currencyUnit(), ret.id, ret.status, ret.settlements.map((s) => [s.id, Validation.netAmount(s)]), options && [options.cashLimit, options.targets.map((x) => [x.invoice.id, x.remaining])]];
    draw("returnBox", shape, () => {
      const cur = ret.currency;
      const row = (label, value, cls) => `<div${cls ? ` class="${cls}"` : ""}><span>${esc(label)}</span><span>${esc(value)}</span></div>`;
      const applied = ret.settlements.filter((s) => s.type === "invoice" && Validation.netAmount(s) > 0);
      let html = `<div class="totals">${row(t("ret.title"), ret.returnNumber)}${row(t("ret.totalValue"), money(ret.total, cur))}` +
        row(t("ret.cashRefunded"), money(Returns.settledBy(ret, "cash"), cur)) +
        row(t("ret.creditApplied"), money(Returns.settledBy(ret, "invoice"), cur)) +
        applied.map((s) => row("→ " + s.invoiceNumber + " · " + formatDate(s.at), money(Validation.netAmount(s), cur), "muted small")).join("") +
        row(t("ret.availableCredit"), money(Returns.available(ret), cur), "grand") + "</div>";
      const editButton = `<button type="button" class="btn small" data-ret-edit="${esc(ret.id)}">${esc(t("invoices.edit"))}</button>`;
      if (!options) return html + `<p class="muted">${esc(t("ret.status.cancelled"))}</p>` + editButton;
      if (options.available > 0) {
        html += `<div class="ret-settle-now"><div class="field"><label for="returnCash">${esc(t("ret.refundNow", { max: money(options.cashLimit, cur) }))}</label><div class="ret-inline"><input type="number" id="returnCash" min="0" step="any" value="${options.cashLimit > 0 ? esc(String(options.cashLimit)) : ""}"${options.cashLimit > 0 ? "" : " disabled"}>` +
          `<button type="button" class="btn" data-settle="cash"${options.cashLimit > 0 ? "" : " disabled"}>${esc(t("ret.recordRefund"))}</button></div></div>`;
        if (options.targets.length) {
          html += `<div class="field"><label for="returnInvoice">${esc(t("ret.applyToInvoice"))}</label><select id="returnInvoice">` +
            options.targets.map((x) => `<option value="${esc(x.invoice.id)}" data-remaining="${x.remaining}" data-facts="${esc(invoiceFacts(x))}">${esc(x.invoice.invoiceNumber + " · " + formatDate(x.invoice.date))}</option>`).join("") +
            `</select><p class="muted small" id="returnInvoiceFacts">${esc(invoiceFacts(options.targets[0]))}</p><div class="ret-inline"><input type="number" id="returnAmount" min="0" step="any" aria-label="${esc(t("ret.amountToApply"))}" value="${esc(String(Math.min(options.available, options.targets[0].remaining)))}">` +
            `<button type="button" class="btn" data-settle="invoice">${esc(t("ret.apply"))}</button></div></div>`;
        } else html += `<p class="muted small">${esc(t("ret.noUnpaid"))}</p>`;
        html += "</div>";
      }
      html += editButton + `<p class="error" id="returnBoxError" role="alert"></p><div class="ret-cancel"><input type="text" id="retCancelReason" maxlength="200" placeholder="${esc(t("ret.cancelReason"))}" aria-label="${esc(t("ret.cancelReason"))}">` +
        `<button type="button" class="btn small danger" data-ret-cancel="${esc(ret.id)}">${esc(t("ret.cancel"))}</button></div>`;
      return html;
    });
  }

  function print() {
    const ret = saved();
    if (!ret) { notify(t("ret.saveFirst"), "error"); return; }
    const original = document.title;
    document.title = ret.returnNumber;
    window.addEventListener("afterprint", () => { document.title = original; }, { once: true });
    window.print();
  }

  // Prints a saved return from the Invoices page, without leaving it (as printing an invoice does).
  function printSaved(id) {
    leave();
    state.previewInvoice = null;
    state.previewReturn = id;
    window.addEventListener("afterprint", () => { if (state.view !== "sell") state.previewReturn = null; }, { once: true });
    print();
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
    const returns = data().returns;
    let invoices = group ? group.invoices : [];
    // Without an identified customer, an invoice is found by its number (walk-in sales have no name).
    if (!group && /\d/.test(query)) invoices = data().invoices.filter((i) => normalizeSearchText(i.invoiceNumber).includes(query)).slice(0, 5);
    const blocks = [];
    for (const inv of [...invoices].sort((a, b) => String(b.date).localeCompare(String(a.date)))) {
      const wholeInvoice = normalizeSearchText(inv.invoiceNumber).includes(query);
      const lines = Returns.returnable(inv, returns).filter((g) => !query || wholeInvoice || normalizeSearchText(goodsName(g)).includes(query));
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
    const editing = Boolean(current().editing);
    const shape = [I18n.language(), editing, current().editing || "", lines.map((l) => [l.lineId, l.unit])];
    const redrawn = draw("retBody", shape, () => (lines.length ? lines.map((l) => {
      const inv = l.source === "invoice" ? data().invoices.find((i) => i.id === l.invoiceId) : null;
      const goods = inv ? Returns.returnable(inv, data().returns).find((g) => g.key === l.key) : null;
      const product = l.source === "manual" && l.productId ? findProduct(l.productId) : null;
      const units = goods ? Returns.returnUnits(goods) : product ? Calc.UNITS.filter((u) => !Calc.stockDeduction(product, 1, u).error) : [l.unit];
      const source = goods ? t("ret.fromInvoice", { number: inv.invoiceNumber, date: formatDate(inv.date) }) + " · " + money(goods.unitPrice, inv.currency) + " / " + unitText(goods.unit) : t("ret.manualPrice") + " · " + money(Number(l.price) || 0);
      const stocked = goods ? goods.itemType === "inventory" : Boolean(product);
      return `<tr data-line="${esc(l.lineId)}"><td><strong>${esc(goods ? goodsName(goods) : l.name)}</strong><div class="muted small">${esc(source)}</div><div class="error small" data-line-error></div></td>` +
        `<td><div class="with-unit ret-qty"><input type="number" min="0" step="any" data-field="qty" value="${esc(l.qty)}" aria-label="${esc(t("ret.returnedQty"))}">` +
        `<select data-field="unit" aria-label="${esc(t("sell.unit"))}">${units.map((u) => `<option value="${esc(u)}"${u === l.unit ? " selected" : ""}>${esc(unitText(u))}</option>`).join("")}</select></div></td>` +
        `<td>${stocked ? `<select data-field="restock" aria-label="${esc(t("ret.condition"))}"><option value="1"${l.restock ? " selected" : ""}>${esc(t("ret.restock"))}</option><option value="0"${l.restock ? "" : " selected"}>${esc(t("ret.damaged"))}</option></select>` : `<span class="muted small">${esc(t("ret.noStockItem"))}</span>`}</td>` +
        `<td class="num"><span data-line-value></span>${editing ? `<input type="number" min="0" step="any" class="ret-value" data-field="value" value="${esc(l.value == null ? "" : l.value)}" placeholder="${esc(t("ret.correctValue"))}" aria-label="${esc(t("ret.correctValue"))}">` : ""}</td><td><button type="button" class="btn small danger" data-ret-remove="${esc(l.lineId)}">${esc(t("common.remove"))}</button></td></tr>`;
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
    $("retCashBox").hidden = d.method !== "cash" && d.method !== "invoice";
    $("retCashLabel").textContent = t(d.method === "invoice" ? "ret.cashAlso" : "ret.cashNow");
    const full = Math.min(plan.total, plan.cashLimit);
    $("retCash").placeholder = d.method === "cash" ? String(full) : "0";
    $("retCashHint").textContent = !plan.items.length ? "" : d.method === "cash" ? t("ret.cashEmptyMeans", { max: money(full) }) : t("ret.cashUpTo", { max: money(full) });
    $("retTargets").hidden = d.method !== "invoice";
    draw("retTargets", [I18n.language(), currencyUnit(), plan.targets.map((x) => [x.invoice.id, x.remaining])], () => (plan.targets.length
      ? `<p class="ret-sub">${esc(t("ret.unpaidInvoices"))}</p>` + plan.targets.map((x) => `<div class="pay-input"><label for="retA-${esc(x.invoice.id)}"><strong>${esc(x.invoice.invoiceNumber)}</strong> · ${esc(formatDate(x.invoice.date))}<span class="muted small ret-facts">${esc(invoiceFacts(x))}</span></label>` +
        `<input type="number" min="0" step="any" id="retA-${esc(x.invoice.id)}" data-ret-alloc="${esc(x.invoice.id)}" value="${esc(d.allocations[x.invoice.id] || "")}" placeholder="0"></div>`).join("") +
        `<button type="button" class="btn small" data-ret-auto>${esc(t("ret.autoFill"))}</button>`
      : `<p class="muted small">${esc(t("ret.noUnpaid"))}</p>`));
    $("retCredit").textContent = d.method ? money(plan.credit) : "—";
    const has = d.lines.length > 0;
    showError("retError", has ? [...new Set(plan.errors.filter((e) => !plan.rows.some((r) => r.error === e)))].join("\n") : "");
    $("retWarn").textContent = plan.warnings.join(" ");
    $("retWarn").hidden = !plan.warnings.length;
    $("retSave").disabled = $("retSavePrint").disabled = !has || plan.errors.length > 0;
    $("retNoteLabel").textContent = t(plan.items.some((i) => i.source === "manual") ? "ret.explanation" : "ret.noteOptional");
  }

  function renderAccount(group) {
    $("retAccountPanel").hidden = !group;
    if (!group) return;
    const sums = Returns.account(group, state.debtTransfers);
    draw("retAccount", [I18n.language(), currencyUnit(), sums, group.name], () =>
      `${DocumentsUI.statsHtml(sums)}<button type="button" class="btn small" data-ret-history="${esc(group.name)}">${esc(t("ret.fullHistory"))}</button>`);
  }

  // The Stock form shows the returns that moved the stock of the product being edited.
  function renderStockHistory() {
    const box = $("productReturnHistory");
    const moves = state.editingId ? Returns.stockMovements(state.returns, state.editingId) : [];
    box.hidden = !moves.length;
    box.innerHTML = moves.length ? `<h3>${esc(t("ret.stockHistory"))}</h3><ul>` + moves.slice(0, 20).map((m) => `<li>${esc(formatDateTime(m.at))} · ${esc(m.ref)} · ${m.qty > 0 ? "+" : "−"}${esc(qty(Math.abs(m.qty), m.unit))}</li>`).join("") + "</ul>" : "";
  }

  function renderPanels() {
    if (current().editing && !editedReturn()) clearDraft();   // deleted meanwhile: there is nothing left to correct
    const d = current();
    const group = groupNow();
    const plan = planNow();
    const edited = d.editing ? editedReturn() : null;
    $("retEditHeading").hidden = !d.editing;
    $("retEditHeading").textContent = !edited ? "" : [t("ret.editing", { number: edited.returnNumber }), Returns.isPosted(edited) ? "" : t("ret.reinstateNote")].filter(Boolean).join(" ");
    $("retSave").textContent = t(d.editing ? "edit.save" : "ret.save");
    renderCustomer(group);
    renderHistory(group);
    renderLines(plan);
    renderSettlement(plan);
    renderAccount(group);
  }

  function update() {
    renderPanels();
    renderInvoice();
  }

  function render() {
    renderStockHistory();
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
      else if (hit("remove")) { current().lines = current().lines.filter((l) => l.lineId !== hit("remove").dataset.retRemove); update(); }
      else if (hit("auto")) {
        const d = current();
        d.allocations = {};
        let left = Validation.round2(planNow().total - (Number(d.cash) || 0));
        for (const x of planNow().targets) {
          const amount = Math.min(left, x.remaining);
          if (amount > 0) { d.allocations[x.invoice.id] = String(amount); left = Validation.round2(left - amount); }
        }
        delete shapes.retTargets;
        update();
      } else if (hit("history")) showInvoicesFor(hit("history").dataset.retHistory);
    });
    $("retBody").addEventListener("input", (e) => {
      const row = e.target.closest("tr[data-line]");
      const line = row && current().lines.find((l) => l.lineId === row.dataset.line);
      const field = e.target.dataset.field;
      if (!line || !field) return;
      line[field] = field === "restock" ? e.target.value === "1" : e.target.value;

      update();
    });
    $("retCash").addEventListener("input", () => { current().cash = $("retCash").value; update(); });
    $("retTargets").addEventListener("input", (e) => {
      const id = e.target.dataset.retAlloc;
      if (!id) return;
      current().allocations[id] = e.target.value;

      update();
    });
    document.querySelectorAll('input[name="retMethod"]').forEach((el) => el.addEventListener("change", () => { current().method = el.value; update(); }));
    $("returnBox").addEventListener("click", (e) => {
      const editButton = e.target.closest("[data-ret-edit]");
      if (editButton) { edit(editButton.dataset.retEdit); return; }
      const cancelButton = e.target.closest("[data-ret-cancel]");
      if (cancelButton) { cancel(cancelButton.dataset.retCancel); return; }
      const button = e.target.closest("[data-settle]");
      const ret = saved();
      if (!button || !ret) return;
      if (button.dataset.settle === "cash") {
        const amount = $("returnCash").value.trim();
        if (!(Number(amount) > 0)) { showError("returnBoxError", t("ret.err.amount")); return; }
        if (confirm(t("ret.confirmRefund", { amount: money(Number(amount), ret.currency) }))) settle({ op: uid(), cash: amount });
      } else {
        settle({ op: uid(), allocations: { [$("returnInvoice").value]: $("returnAmount").value } });
      }
    });
    $("returnBox").addEventListener("change", (e) => {
      if (e.target.id !== "returnInvoice") return;
      const option = e.target.selectedOptions[0];
      $("returnInvoiceFacts").textContent = option.dataset.facts;
      $("returnAmount").value = String(Math.min(Returns.available(saved()), Number(option.dataset.remaining)));
    });
    $("retNote").addEventListener("input", () => { current().note = $("retNote").value; update(); });
    $("retSearch").addEventListener("input", () => renderHistory(groupNow()));
    $("retManualName").addEventListener("input", () => {
      const product = manualProduct();
      if (product) $("retManualUnit").value = Calc.defaultSellingUnit(product);
    });
    $("retManualAdd").addEventListener("click", addManual);
    $("retClear").addEventListener("click", () => {
      const edited = current().editing;
      clearDraft();
      if (edited) { leave(); view(edited); return; }
      update();
    });
    $("retSave").addEventListener("click", () => save(false));
    $("retSavePrint").addEventListener("click", () => save(true));
    $("printBtn").addEventListener("click", (e) => { if (showing()) { e.stopImmediatePropagation(); print(); } });
  }

  return { active, showing, enter, leave, view, edit, printSaved, render, renderStockHistory, preview, showSaved, print, printPieces, bind, save, settle, cancel, pick, addFromInvoice, pieces, getDraft: current, clearDraft };
})();

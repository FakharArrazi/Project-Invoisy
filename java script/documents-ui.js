"use strict";

/* ==========================================================================
   The Invoices page as the home of every customer document: invoices and
   Bons de retour in one table (they share one number sequence), and, when the
   search points at one customer, their account and full transaction history.

   Returns are still their own records, so nothing that adds up sales can count
   one. All sums come from returns.js; this file only draws.
   Loaded before script.js and uses its helpers at run time.
   ========================================================================== */

const DocumentsUI = (() => {
  let chosen = null;   // the customer picked among several matches (a key of their group)

  const isReturn = (doc) => doc.returnNumber !== undefined;
  const numberOf = (doc) => (isReturn(doc) ? doc.returnNumber : doc.invoiceNumber);
  const originalsOf = (ret) => [...new Set(ret.items.map((i) => i.invoiceNumber).filter(Boolean))];

  /* ---------- The table ---------- */

  // Returns that match the search and filters. A return has no delivery and no payment status of its own; a cancelled
  // one is found under "Cancelled" like a cancelled invoice.
  function searchReturns(query, view = invoiceView) {
    if (view.type === "invoice" || view.delivery !== "all" || (view.pay !== "all" && view.pay !== "cancelled")) return [];
    const terms = String(query || "").toLowerCase().split(/\s+/).filter(Boolean);
    return (state.returns || []).filter((ret) => {
      if (view.pay === "cancelled" && Returns.isPosted(ret)) return false;
      const c = ret.customer || {};
      const phone = String(c.phone || "");
      const haystack = [ret.returnNumber, ret.legacyNumber || "", c.name || WALK_IN, customerLabel(c.name), phone, phone.replace(/\s+/g, ""), ...originalsOf(ret)].join(" ").toLowerCase();
      return terms.every((term) => haystack.includes(term));
    });
  }

  function sortValue(doc, key) {
    if (!isReturn(doc)) return invoiceSortValue(doc, key);
    if (key === "number") return Validation.invoiceSequence(doc.returnNumber);
    if (key === "date") return Date.parse(doc.date) || 0;
    if (key === "customer") return customerLabel(doc.customer.name).toLowerCase();
    if (key === "total") return doc.total;
    if (key === "paid") return Returns.settledBy(doc, "cash");
    if (key === "remaining") return Returns.available(doc);
    return 9;
  }

  // What the table lists. With no return to show, exactly what the invoice search gives.
  function search(query, view = invoiceView) {
    const invoices = view.type === "return" ? [] : searchInvoices(query, view);
    const returns = searchReturns(query, view);
    if (!returns.length) return invoices;
    const newest = (a, b) => String(b.date).localeCompare(String(a.date)) || Validation.invoiceSequence(numberOf(b)) - Validation.invoiceSequence(numberOf(a));
    const all = invoices.concat(returns);
    if (!view.sortKey) return all.sort(newest);
    return all.sort((a, b) => {
      const x = sortValue(a, view.sortKey);
      const y = sortValue(b, view.sortKey);
      const r = typeof x === "string" ? x.localeCompare(y) : x - y;
      return r * view.sortDir || newest(a, b);
    });
  }

  function returnRowHtml(ret) {
    const cur = ret.currency;
    const posted = Returns.isPosted(ret);
    const status = Returns.stateOf(ret);
    const cash = Returns.settledBy(ret, "cash");
    const left = Returns.available(ret);
    const originals = originalsOf(ret);
    const note = (text) => `<div class="muted small">${esc(text)}</div>`;
    const action = (key, label, extra = "", cls = "") => `<button type="button" class="btn small${cls}" data-action="${key}"${extra} aria-label="${esc(t("invoices.actionAria", { action: label, number: ret.returnNumber }))}">${esc(label)}</button>`;
    return `<tr data-id="${esc(ret.id)}" class="return-row${posted ? "" : " invoice-cancelled"}">` +
      `<td class="invoice-no">${esc(ret.returnNumber)}<div><span class="doc-tag return">${esc(t("ret.title"))}</span></div>${ret.legacyNumber ? note(ret.legacyNumber) : ""}</td>` +
      `<td class="invoice-date">${esc(formatDate(ret.date))}</td>` +
      `<td class="invoice-customer">${esc(customerLabel(ret.customer.name))}${originals.length ? note(t("ret.forInvoices", { numbers: originals.join(", ") })) : ""}</td>` +
      `<td class="num invoice-total">${esc(money(ret.total, cur))}${note(t("ret.totalValue"))}</td>` +
      `<td class="num">${cash > 0 ? esc(money(cash, cur)) + note(t("ret.cashRefunded")) : "—"}</td>` +
      `<td class="num">${left > 0 ? esc(money(left, cur)) + note(t("ret.availableCredit")) : "—"}</td>` +
      `<td class="invoice-status"><span class="badge ${{ open: "partial", settled: "paid", cancelled: "cancelled" }[status]}">${esc(t("ret.state." + status))}</span>${posted ? note(t("ret.method." + Returns.methodOf(ret))) : ""}</td>` +
      `<td class="num invoice-actions"><div class="row-actions">` +
      action("view-return", t("invoices.view")) +
      action("settle-return", t("ret.settleAction"), left > 0 ? "" : " disabled") +
      action("print-return", t("invoices.print")) +
      action("edit-return", t("invoices.edit")) +
      action("delete", t("common.delete"), "", " danger") +
      `</div></td></tr>`;
  }

  /* ---------- One customer's account and history ---------- */

  function statsHtml(sums) {
    const rows = [
      ["ret.stat.purchased", sums.purchases], ["ret.stat.returned", sums.returned], ["ret.stat.received", sums.received],
      ["ret.stat.cash", sums.refunded], ["ret.stat.applied", sums.applied], ["ret.stat.credit", sums.credit], ["ret.stat.debt", sums.debt],
    ];
    return `<dl class="doc-stats">${rows.map(([key, value]) => `<div class="${key.slice(9)}"><dt>${esc(t(key))}</dt><dd>${esc(money(value))}</dd></div>`).join("")}</dl>`;
  }

  // The customers a search is about: every term is in their name or phone (not merely in an invoice number).
  function matchingCustomers(query) {
    const terms = String(query || "").toLowerCase().split(/\s+/).filter(Boolean);
    if (!terms.length || !terms.some((term) => /[^\d+\-]/.test(term) || term.length >= 6)) return [];
    return Returns.directory(state.invoices, state.returns, state.debtTransfers).filter((g) => {
      const names = g.invoices.concat(g.returns).map((d) => `${(d.customer || {}).name || ""} ${(d.customer || {}).phone || ""} ${String((d.customer || {}).phone || "").replace(/\s+/g, "")}`).join(" ").toLowerCase();
      return terms.every((term) => names.includes(term));
    });
  }

  const STATUS = { paid: "badge.paid", partial: "badge.partial", unpaid: "badge.unpaid", transferred: "badge.transferred", cancelled: "badge.cancelled" };

  function historyRowHtml(e) {
    const link = (number, kind, id) => (id ? `<button type="button" class="doc-link" data-doc-${kind}="${esc(id)}">${esc(number)}</button>` : esc(number));
    const onReturn = ["return", "cash", "cashBack", "returnCancelled"].includes(e.type);
    const number = onReturn ? link(e.number, "return", e.returnId) : link(e.number, "invoice", state.invoices.some((i) => i.id === e.invoiceId) ? e.invoiceId : "");
    const other = !e.ref ? "" : ` <span class="muted small">${e.type === "carried" ? "→ " + esc(e.ref) : "← " + link(e.ref, "return", e.returnId)}</span>`;
    const status = e.type === "invoice" ? t(STATUS[e.status]) : e.type === "return" ? t("ret.state." + e.status) : "";
    return `<tr><td>${esc(formatDateTime(e.at))}</td><td>${number}${other}</td><td><span class="doc-tag ${e.type}">${esc(t("ret.event." + e.type))}</span></td>` +
      `<td class="num">${esc(money(e.amount))}</td><td>${esc(status)}</td></tr>`;
  }

  function renderHistory(query) {
    const box = $("customerHistory");
    const found = matchingCustomers(query);
    const group = found.length === 1 ? found[0] : found.find((g) => g.keys.includes(chosen)) || null;
    box.hidden = !found.length || (found.length > 8 && !group);
    if (box.hidden) { box.innerHTML = ""; return; }
    const chips = found.length > 1
      ? `<div class="doc-chips"><span class="muted small">${esc(t("ret.chooseCustomer"))}</span>${found.slice(0, 8).map((g) => `<button type="button" class="btn small${g === group ? " primary" : ""}" data-customer="${esc(g.keys[0])}">${esc([g.name, g.phone || t("ret.noPhone")].join(" · "))}</button>`).join("")}</div>`
      : "";
    box.innerHTML = chips + (group
      ? `<h2>${esc([group.name, group.phone].filter(Boolean).join(" · "))}</h2>${statsHtml(Returns.account(group, state.debtTransfers))}` +
        `<div class="table-wrap doc-history"><table class="table"><thead><tr><th>${esc(t("col.date"))}</th><th>${esc(t("ret.document"))}</th><th>${esc(t("ret.type"))}</th><th class="num">${esc(t("ret.amount"))}</th><th>${esc(t("col.status"))}</th></tr></thead>` +
        `<tbody>${Returns.history(group, state).map(historyRowHtml).join("")}</tbody></table></div>`
      : "");
  }

  function onHistoryClick(e) {
    const hit = (name) => e.target.closest(`[data-${name}]`);
    if (hit("customer")) { chosen = hit("customer").dataset.customer; renderInvoices(); }
    else if (hit("doc-return")) ReturnsUI.view(hit("doc-return").dataset.docReturn);
    else if (hit("doc-invoice")) viewInvoice(hit("doc-invoice").dataset.docInvoice);
  }

  // The buttons of a return's row. False = not one of ours.
  function rowAction(action, id) {
    if (action === "view-return") ReturnsUI.view(id);
    else if (action === "settle-return") { ReturnsUI.view(id); const field = $("returnCash"); if (field) field.focus(); }
    else if (action === "print-return") ReturnsUI.printSaved(id);
    else if (action === "edit-return") ReturnsUI.edit(id);
    else if (action === "delete" && state.returns.some((r) => r.id === id)) deleteReturn(id);
    else return false;
    return true;
  }

  function bind() {
    $("customerHistory").addEventListener("click", onHistoryClick);
    $("invoiceTypeFilter").addEventListener("change", () => { invoiceView.type = $("invoiceTypeFilter").value; renderInvoices(); });
  }

  return { search, searchReturns, returnRowHtml, renderHistory, statsHtml, matchingCustomers, rowAction, bind, isReturn };
})();

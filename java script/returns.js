"use strict";

/* ==========================================================================
   Returns - "Bon de retour", refunds and customer credit.

   Plain script, no DOM and no storage: pure functions over a data set
   ({ products, invoices, returns, debtTransfers, ... }), so the Sell page, the
   database checks, backups and tests share exactly the same arithmetic.
   Loaded after validation.js and before database.js.

   The accounting model
     - A return is its own record (store "returns"), so no sales figure can ever
       count it. The invoice it refers to keeps its lines, prices, total and
       payments exactly as sold.
     - A return is numbered from the SAME sequence as the invoices (INV-000032).
       Returns made before that carried RET-000001; unifyNumbers() gives them a
       number from the shared sequence and keeps the old one as legacyNumber.
     - The value of a return is money owed to the customer. It is used up by
       "settlements" kept on the return: cash handed back ("cash") or credit applied
       to an invoice ("invoice"). What is left is the customer's credit. No balance
       is stored anywhere: it is always  total - settlements (net of reversals).
     - Credit applied to an invoice is also written on that invoice (inv.credits[]),
       so its balance follows. It is never a payment: no cash moved.
     - The app never rewrites a saved return by itself. It is cancelled (stock and money are
       reversed with their own dated records, and it stays in the list), deleted from the
       Invoices page (removed with everything it did, leaving one entry in
       settings.rollbackLog), or CORRECTED by the administrator (revise): its old effects
       are taken off and the corrected ones applied, once, in one transaction. Correcting an
       invoice it came from corrects it too (syncInvoice).
   ========================================================================== */

(function () {
  const V = globalThis.Validation;
  const t = (key, params) => I18n.t(key, params);
  const money2 = (n) => V.round2(n);
  const clean = (n) => Calc.cleanNumber(n);
  const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
  const sum = (list, of) => money2(list.reduce((s, x) => s + num(of(x)), 0));
  const EPS = 0.005;
  const QEPS = 1e-6;
  const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 9);
  const sequence = V.invoiceSequence;
  const isLegacy = (ret) => /^RET-/.test(ret.returnNumber);
  // Highest number of the shared sequence used by a return (the old RET numbers were a sequence of their own).
  const highestNumber = (returns) => (returns || []).reduce((m, r) => (isLegacy(r) ? m : Math.max(m, sequence(r.returnNumber))), 0);
  const nextNumber = (data) => V.formatInvoiceNumber(Math.max(data.counter || 0, V.highestInvoiceNumber(data.invoices || []), highestNumber(data.returns)) + 1);
  const isPosted = (r) => Boolean(r) && r.status === "posted";
  const byDate = (a, b) => String(a.date).localeCompare(String(b.date)) || String(a.returnNumber).localeCompare(String(b.returnNumber));

  /* ---------- Settlements ---------- */

  const netOf = V.netAmount;
  const settledBy = (ret, type) => sum((ret.settlements || []).filter((s) => !type || s.type === type), netOf);
  // The customer's credit still sitting on this return.
  const available = (ret) => (isPosted(ret) ? Math.max(0, money2(ret.total - settledBy(ret))) : 0);

  /* ---------- What an invoice sold, and what can still come back ---------- */

  function stockTaken(item) {
    if (typeof item.stockDeducted === "number" && Number.isFinite(item.stockDeducted) && item.stockDeducted >= 0) return item.stockDeducted;
    if (Calc.isUnit(item.stockUnit)) {
      const c = Calc.stockDeduction(item, item.qty, item.sellingUnit);
      if (!c.error) return c.value;
    }
    return num(item.qty);
  }

  const isCustom = (item) => Boolean(item) && item.itemType === "custom";
  const unitOfLine = (item) => (isCustom(item) ? item.unit : item.sellingUnit || "piece");
  // Lines of one invoice that are the same goods at the same price are counted together. Invoice lines carry no id of
  // their own, so this (not a position) is what a return points at: it survives lines being re-ordered by an edit.
  const lineKey = (item) => [isCustom(item) ? "c" : "p", isCustom(item) ? item.name : item.productId, unitOfLine(item), clean(num(item.unitPrice))].join("|");

  const lineTotal = (item) => (item.total != null ? num(item.total) : Calc.calculateLineTotal(item.qty, item.unitPrice));

  // Each line's share of what the invoice really charged for its products (discount spread in proportion, delivery fee
  // and carried debt excluded). The shares add up to the invoice total to the cent, so returning everything gives
  // back exactly what was charged and never more.
  function lineNets(inv) {
    const totals = (inv.items || []).map(lineTotal);
    const base = totals.reduce((s, n) => s + n, 0);
    if (!(base > 0)) return totals.map(() => 0);
    const cents = Math.round(num(inv.total) * 100);
    const exact = totals.map((n) => (cents * n) / base);
    const out = exact.map((n) => Math.floor(n + 1e-7));
    let left = cents - out.reduce((s, n) => s + n, 0);
    const order = exact.map((n, i) => [n - out[i], i]).sort((a, b) => b[0] - a[0] || a[1] - b[1]);
    for (let i = 0; left > 0 && order.length; i++, left--) out[order[i % order.length][1]]++;
    return out.map((n) => n / 100);
  }

  // Map key -> the goods of one invoice, with what was actually handed over (goods not collected yet can't be returned).
  function invoiceGoods(inv) {
    const goods = new Map();
    if (!inv || V.isCancelled(inv)) return goods;
    const nets = lineNets(inv);
    const tracked = Array.isArray(inv.deliveries);
    const delivered = tracked ? V.deliveryDetail(inv).lines : null;
    inv.items.forEach((item, index) => {
      const key = lineKey(item);
      const qty = num(item.qty);
      const handed = tracked ? delivered[index].delivered : qty;
      let stock = 0;
      if (!isCustom(item)) {
        stock = tracked
          ? inv.deliveries.reduce((s, d) => s + (d.lines || []).filter((l) => l.lineId === item.lineId).reduce((a, l) => a + num(l.stockDeducted), 0), 0)
          : stockTaken(item);
      }
      const g = goods.get(key) || {
        key, invoiceId: inv.id, invoiceNumber: inv.invoiceNumber, invoiceDate: inv.date, itemType: isCustom(item) ? "custom" : "inventory",
        productId: item.productId || "", name: item.name, productType: item.productType || "", manufacturer: item.manufacturer || "",
        tileSize: item.tileSize || "", coveragePerBox: item.coveragePerBox == null ? null : item.coveragePerBox,
        unit: unitOfLine(item), unitPrice: num(item.unitPrice), stockUnit: item.stockUnit || null,
        soldQty: 0, deliveredQty: 0, net: 0, stockTaken: 0,
      };
      g.soldQty = clean(g.soldQty + qty);
      g.deliveredQty = clean(g.deliveredQty + handed);
      g.net = money2(g.net + nets[index]);
      g.stockTaken = clean(g.stockTaken + stock);
      goods.set(key, g);
    });
    return goods;
  }

  // What posted returns already brought back from one invoice: Map key -> { qty, value }.
  function returnedFrom(returns, invoiceId) {
    const out = new Map();
    for (const ret of returns || []) {
      if (!isPosted(ret)) continue;
      for (const item of ret.items) {
        if (item.invoiceId !== invoiceId) continue;
        const e = out.get(item.key) || { qty: 0, value: 0 };
        e.qty = clean(e.qty + item.soldQty);
        e.value = money2(e.value + item.value);
        out.set(item.key, e);
      }
    }
    return out;
  }

  function returnable(inv, returns) {
    const done = returnedFrom(returns, inv.id);
    return [...invoiceGoods(inv).values()].map((g) => {
      const back = done.get(g.key) || { qty: 0, value: 0 };
      return { ...g, returnedQty: back.qty, returnedValue: back.value, returnableQty: Math.max(0, clean(g.deliveredQty - back.qty)) };
    });
  }

  const postedFor = (returns, invoiceId) => (returns || []).filter((r) => isPosted(r) && r.items.some((i) => i.invoiceId === invoiceId));

  // The credit for bringing back `qty` more (in the unit sold). Worked out from the running total, so several partial
  // returns add up to exactly the line's share, without rounding drift.
  function valueFor(goods, qty) {
    if (!(goods.soldQty > 0)) return 0;
    const upTo = (q) => money2((goods.net * q) / goods.soldQty);
    const value = money2(upTo(clean(goods.returnedQty + qty)) - goods.returnedValue);
    return Math.max(0, Math.min(value, money2(upTo(goods.deliveredQty) - goods.returnedValue)));
  }

  function piecesPerBox(line) {
    if (line.unit !== "box") return null;
    const r = Calc.getPiecesPerBox(line);
    return r.error ? null : r.value;
  }

  // The units a line can be brought back in: the unit it was sold in, and single pieces out of a box.
  const returnUnits = (goods) => (goods.itemType === "inventory" && piecesPerBox(goods) > 1 ? [goods.unit, "piece"] : [goods.unit]);

  /* ---------- Who is the customer? ---------- */

  // Customers over invoices AND returns (a person can hold credit without a purchase, and an invoice can be renamed
  // after its return). A return belongs with its own customer and with the customers of the invoices it points at.
  function directory(invoices, returns, transfers) {
    const parent = new Map();
    const find = (k) => {
      if (!parent.has(k)) parent.set(k, k);
      while (parent.get(k) !== k) { parent.set(k, parent.get(parent.get(k))); k = parent.get(k); }
      return k;
    };
    const join = (keys) => keys.forEach((k) => parent.set(find(k), find(keys[0])));
    const byId = new Map((invoices || []).map((i) => [i.id, i]));
    const entries = [];
    for (const inv of invoices || []) {
      const keys = V.customerKeys(inv.customer);
      if (keys.length) { join(keys); entries.push({ keys, invoice: inv, customer: inv.customer, date: inv.date }); }
    }
    for (const ret of returns || []) {
      let keys = V.customerKeys(ret.customer);
      for (const item of ret.items) {
        const inv = byId.get(item.invoiceId);
        if (inv) keys = keys.concat(V.customerKeys(inv.customer));
      }
      const named = [ret.customer].concat(ret.items.map((i) => (byId.get(i.invoiceId) || {}).customer)).find((c) => V.customerKeys(c).length);
      if (keys.length) { join(keys); entries.push({ keys, ret, customer: named, date: ret.date }); }
    }
    const groups = new Map();
    for (const e of entries) {
      const root = find(e.keys[0]);
      if (!groups.has(root)) groups.set(root, { keys: new Set(), invoices: [], returns: [], latest: e });
      const g = groups.get(root);
      e.keys.forEach((k) => g.keys.add(k));
      if (e.invoice) g.invoices.push(e.invoice);
      if (e.ret) g.returns.push(e.ret);
      if (String(e.date) >= String(g.latest.date)) g.latest = e;
    }
    return [...groups.values()].map((g) => {
      const c = g.latest.customer || {};
      const keys = [...g.keys];
      const owed = Debt.outstanding(g, transfers || []);
      return {
        keys, ids: keys.filter((k) => k.startsWith("id:")).map((k) => k.slice(3)), invoices: g.invoices, returns: g.returns,
        name: String(c.name || "").trim(), phone: String(c.phone || "").trim(), address: String(c.address || "").trim(),
        lastDate: g.latest.date, debt: owed.total, unpaid: owed.count, credit: sum(g.returns, available),
      };
    });
  }

  // The customer typed on a sale or a return: only a sure match (picked from the list, or same name AND phone).
  function confirmedGroup(data, customer, identity) {
    const r = Debt.resolve(customer, directory(data.invoices, data.returns, data.debtTransfers), identity);
    return r.status === "confirmed" ? r.group : null;
  }

  // How much can still be handed back in cash: what is actually held for these purchases, less what returns already gave
  // back. Goods added by hand (no purchase on record) are the explained exception and count as received.
  function cashLimit(invoices, returns, extraManual) {
    const posted = returns.filter(isPosted);
    const held = sum(invoices, (i) => V.paidTotal(i) - V.refundedTotal(i));
    const manual = sum(posted, (r) => sum(r.items.filter((i) => i.source === "manual"), (i) => i.value)) + num(extraManual);
    return Math.max(0, money2(held + manual - sum(posted, (r) => settledBy(r, "cash"))));
  }

  // The invoices and returns that belong together with some goods: the customer's, plus everything against those invoices
  // (so a walk-in's earlier refund is not forgotten).
  function relatedTo(data, group, sourceIds) {
    const invoices = new Map((group ? group.invoices : []).concat(data.invoices.filter((i) => sourceIds.has(i.id))).map((i) => [i.id, i]));
    const returns = new Set((group ? group.returns : []).concat((data.returns || []).filter((r) => r.items.some((i) => sourceIds.has(i.invoiceId)))));
    return { invoices: [...invoices.values()], returns: [...returns] };
  }

  const openInvoices = (invoices, transfers) => invoices.map((invoice) => ({ invoice, remaining: remainingOf(invoice, transfers) }))
    .filter((x) => x.remaining > EPS).sort((a, b) => V.invoiceSequence(a.invoice.invoiceNumber) - V.invoiceSequence(b.invoice.invoiceNumber));

  // Everything needed to settle a SAVED return later: what is left on it, which invoices can take it, how much in cash.
  function settlementOptions(data, ret) {
    const group = directory(data.invoices, data.returns, data.debtTransfers).find((g) => g.returns.some((r) => r.id === ret.id)) || null;
    const sourceIds = new Set(ret.items.map((i) => i.invoiceId).filter(Boolean));
    const { invoices, returns } = relatedTo(data, group, sourceIds);
    const left = available(ret);
    return {
      group, available: left, targets: left > 0 ? openInvoices(invoices, data.debtTransfers) : [],
      cashLimit: Math.min(left, cashLimit(invoices, returns.includes(ret) ? returns : returns.concat(ret))),
    };
  }

  // Settles (part of) what is left on a saved return: cash handed back and/or credit on the customer's invoices.
  // `op` identifies the click, so the same request can never be recorded twice.
  function settle(d, returnId, { op, cash, allocations }, now) {
    const ret = (d.returns || []).find((r) => r.id === returnId);
    if (!ret) return { error: t("ret.err.gone") };
    if (!isPosted(ret)) return { error: t("ret.err.isCancelled") };
    if (ret.settlements.some((s) => s.id.startsWith(op + ":"))) return { skip: true, record: ret };
    const options = settlementOptions(d, ret);
    const money = typed(cash);
    if (money === null) return { error: t("ret.err.amount") };
    const list = [];
    for (const [invoiceId, raw] of Object.entries(allocations || {})) {
      const amount = typed(raw);
      if (amount === 0) continue;
      if (amount === null) return { error: t("ret.err.amount") };
      const target = options.targets.find((x) => x.invoice.id === invoiceId);
      if (!target) return { error: t("ret.err.targetGone") };
      if (amount > target.remaining + EPS) return { error: t("ret.err.overInvoice", { number: target.invoice.invoiceNumber }) };
      list.push({ invoice: target.invoice, amount });
    }
    const all = money2(money + sum(list, (a) => a.amount));
    if (!(all > 0)) return { error: t("ret.err.nothingToSettle") };
    if (all > options.available + EPS) return { error: t("ret.err.noCredit") };
    if (money > options.cashLimit + EPS) return { error: t("ret.err.cashLimit", { max: moneyText(options.cashLimit) }) };
    const at = now || new Date().toISOString();
    if (money > 0) ret.settlements.push({ id: op + ":cash", type: "cash", amount: money, at });
    for (const a of list) addCredit(ret, a.invoice, a.amount, at, op + ":" + a.invoice.id);
    return { record: ret };
  }

  // A typed amount: empty = 0, anything that is not an amount of 0 or more = null.
  function typed(raw) {
    const text = String(raw == null ? "" : raw).trim();
    const n = text === "" ? 0 : Number(text);
    return Number.isFinite(n) && n >= 0 ? money2(n) : null;
  }

  // How a return's value was used, from what is in force now: "cash", "invoice", "mixed", "credit" (nothing used yet).
  function methodOf(ret) {
    const cash = settledBy(ret, "cash") > 0;
    const invoice = settledBy(ret, "invoice") > 0;
    return cash && invoice ? "mixed" : cash ? "cash" : invoice ? "invoice" : "credit";
  }

  const stateOf = (ret) => (!isPosted(ret) ? "cancelled" : available(ret) > 0 ? "open" : "settled");

  /* ---------- One customer's account and history ---------- */

  function account(group, transfers) {
    const posted = group.returns.filter(isPosted);
    return {
      purchases: sum(group.invoices.filter((i) => !V.isCancelled(i)), (i) => V.amountDue(i) - V.carriedTotal(i)),
      returned: sum(posted, (r) => r.total),
      received: sum(group.invoices, V.paidTotal),
      refunded: money2(sum(group.invoices, V.refundedTotal) + sum(posted, (r) => settledBy(r, "cash"))),
      applied: sum(group.invoices, V.creditedTotal),
      credit: sum(group.returns, available),
      debt: sum(group.invoices, (i) => remainingOf(i, transfers)),
    };
  }

  // Every transaction with one customer, oldest first. `number` is the document it happened on, `ref` the other one.
  function history(group, data) {
    const out = [];
    const add = (at, type, number, amount, more) => out.push({ at, type, number, amount, ...more });
    for (const inv of group.invoices) {
      const of = { invoiceId: inv.id };
      add(inv.date, "invoice", inv.invoiceNumber, money2(V.amountDue(inv) - V.carriedTotal(inv)), { ...of, status: V.paymentDetail(inv, data.debtTransfers || []).cls });
      for (const p of inv.payments || []) add(p.timestamp, "payment", inv.invoiceNumber, p.amount, of);
      for (const r of inv.refunds || []) add(r.timestamp, "refund", inv.invoiceNumber, r.amount, of);
      if (V.isCancelled(inv)) add(inv.cancellation.at, "invoiceCancelled", inv.invoiceNumber, num(inv.total), of);
    }
    const mine = new Map(group.invoices.map((i) => [i.id, i]));
    for (const move of data.debtTransfers || []) {
      const from = mine.get(move.sourceInvoiceId);
      const to = mine.get(move.targetInvoiceId);
      if (from && to) add(move.createdAt, "carried", from.invoiceNumber, move.amount, { invoiceId: from.id, ref: to.invoiceNumber });
    }
    for (const entry of V.rollbackLogOf(data.settings || {})) {
      if (!V.customerKeys(entry.customer).some((k) => group.keys.includes(k))) continue;
      const wasReturn = entry.document === "return";
      add(entry.at, wasReturn ? "returnDeleted" : "deleted", entry.invoiceNumber, num(wasReturn ? entry.total : entry.refund));
    }
    for (const ret of group.returns) {
      const of = { returnId: ret.id };
      add(ret.date, "return", ret.returnNumber, ret.total, { ...of, status: stateOf(ret) });
      for (const s of ret.settlements) {
        const on = s.type === "invoice" ? { number: s.invoiceNumber, more: { ...of, invoiceId: s.invoiceId, ref: ret.returnNumber } } : { number: ret.returnNumber, more: of };
        add(s.at, s.type === "invoice" ? "credit" : "cash", on.number, s.amount, on.more);
        for (const r of s.reversals || []) add(r.at, s.type === "invoice" ? "creditBack" : "cashBack", on.number, r.amount, on.more);
      }
      if (ret.cancellation) add(ret.cancellation.at, "returnCancelled", ret.returnNumber, ret.total, of);
    }
    return out.sort((a, b) => String(a.at).localeCompare(String(b.at)));
  }

  // Gives the returns made with RET numbers a number from the shared sequence, oldest first, keeping the old number.
  // Changes `data` ({ returns, invoices }) in place; nothing else about them (no stock, no money) is touched, and running
  // it again finds nothing to do. Returns what changed and the new counter.
  function unifyNumbers(data, counter) {
    let next = Math.max(counter || 0, V.highestInvoiceNumber(data.invoices || []), highestNumber(data.returns));
    const returns = (data.returns || []).filter(isLegacy).sort((a, b) => String(a.date).localeCompare(String(b.date)) || sequence(a.returnNumber) - sequence(b.returnNumber));
    const invoices = new Set();
    for (const ret of returns) {
      ret.legacyNumber = ret.returnNumber;
      ret.returnNumber = V.formatInvoiceNumber(++next);
      for (const inv of data.invoices || []) {
        if (!V.creditsOf(inv).some((c) => c.returnId === ret.id)) continue;
        inv.credits = inv.credits.map((c) => (c.returnId === ret.id ? { ...c, returnNumber: ret.returnNumber } : c));
        invoices.add(inv);
      }
    }
    return { returns, invoices: [...invoices], counter: next };
  }

  /* ---------- Using and releasing credit (on a data draft) ---------- */

  const remainingOf = (inv, transfers) => V.paymentDetail(inv, transfers || []).remaining;

  function addCredit(ret, inv, amount, at, id = uid()) {
    ret.settlements.push({ id, type: "invoice", amount, at, invoiceId: inv.id, invoiceNumber: inv.invoiceNumber });
    inv.credits = [...(inv.credits || []), { id, returnId: ret.id, returnNumber: ret.returnNumber, amount, timestamp: at }];
  }

  // Applies existing credit to one invoice, oldest return first. `returnIds` limits it to the customer's returns.
  function applyCredit(d, invoiceId, rawAmount, returnIds, at) {
    const inv = d.invoices.find((i) => i.id === invoiceId);
    if (!inv) return { error: t("pay.notFound") };
    let left = money2(num(rawAmount));
    if (!(left > 0)) return { error: t("ret.err.amount") };
    if (left > remainingOf(inv, d.debtTransfers) + EPS) return { error: t("ret.err.overInvoice", { number: inv.invoiceNumber }) };
    const sources = d.returns.filter((r) => returnIds.includes(r.id) && available(r) > 0).sort(byDate);
    if (left > sum(sources, available) + EPS) return { error: t("ret.err.noCredit") };
    for (const ret of sources) {
      if (left <= 0) break;
      const take = Math.min(left, available(ret));
      addCredit(ret, inv, take, at || new Date().toISOString());
      left = money2(left - take);
    }
    return { invoice: inv };
  }

  // Takes one amount of applied credit back off an invoice, on both records.
  function reverse(ret, inv, settlement, amount, reason, at) {
    const entry = { at, amount, reason };
    settlement.reversals = [...(settlement.reversals || []), entry];
    if (inv) inv.credits = (inv.credits || []).map((c) => (c.id === settlement.id ? { ...c, reversals: [...(c.reversals || []), { ...entry }] } : c));
    return ret;
  }

  // Gives back `amount` of the credit applied to an invoice (newest first): used when the invoice got cheaper or is deleted.
  function releaseCredit(d, inv, amount, reason, at) {
    let left = money2(amount);
    for (const credit of [...(inv.credits || [])].reverse()) {
      if (left <= 0) break;
      const take = Math.min(left, netOf(credit));
      if (!(take > 0)) continue;
      const ret = d.returns.find((r) => r.id === credit.returnId);
      const s = ret && ret.settlements.find((x) => x.id === credit.id);
      if (!s) continue;
      reverse(ret, inv, s, take, reason, at);
      left = money2(left - take);
    }
    return money2(amount - left);
  }

  /* ---------- Making a return ---------- */

  const findProduct = (data, id) => (data.products || []).find((p) => p.id === id) || null;

  // One typed line of a return draft, checked. { item } or { error }.
  function planLine(data, line, used) {
    const qty = Number(line.qty);
    const manual = line.source === "manual";
    let goods = null;
    let product = null;
    if (!manual) {
      const inv = data.invoices.find((i) => i.id === line.invoiceId);
      goods = inv && returnable(inv, data.returns).find((g) => g.key === line.key);
      if (!goods) return { error: t("ret.err.lineGone") };
      product = goods.itemType === "inventory" ? findProduct(data, goods.productId) : null;
    } else {
      product = line.productId ? findProduct(data, line.productId) : null;
      if (line.productId && !product) return { error: t("sale.productMissing") };
    }
    const name = manual ? (product ? [product.name, product.tileSize].filter(Boolean).join(" ") : String(line.name || "").trim()) : [goods.name, goods.tileSize].filter(Boolean).join(" ");
    const fail = (key, params) => ({ error: t(key, { name, ...params }), name });
    if (manual && !name) return { error: t("custom.nameRequired") };
    const unit = String(line.unit || (goods && goods.unit) || "").trim();
    if (!unit) return fail("ret.err.unit");
    const wholeOnly = (manual ? Boolean(product) : goods.itemType === "inventory") && Calc.isWholeUnit(unit);
    if (String(line.qty).trim() === "" || !Number.isFinite(qty) || qty <= 0 || (wholeOnly && !Number.isInteger(qty))) return fail(wholeOnly ? "ret.err.qtyWhole" : "ret.err.qty");

    const base = {
      id: line.lineId || uid(), source: manual ? "manual" : "invoice", itemType: (manual ? product : goods.itemType === "inventory") ? "inventory" : "custom",
      name: manual ? (product ? product.name : name) : goods.name, qty: clean(qty), unit, restock: Boolean(line.restock),
    };
    let item;
    let stock = 0;
    if (manual) {
      const price = Number(line.price);
      if (String(line.price == null ? "" : line.price).trim() === "" || !Number.isFinite(price) || price < 0) return fail("ret.err.price");
      if (product && base.restock) {
        const taken = Calc.stockDeduction(product, qty, unit);
        if (taken.error) return { error: taken.error, name };
        stock = taken.value;
      }
      item = {
        ...base, productId: product ? product.id : "", tileSize: product ? product.tileSize : "", productType: product ? V.normalizeProductType(product.productType) : "",
        manufacturer: product ? product.manufacturer : "", coveragePerBox: product ? product.coveragePerBox : null,
        soldQty: clean(qty), soldUnit: unit, originalPrice: money2(price), value: Calc.calculateLineTotal(qty, money2(price)), priceSource: "manual",
      };
    } else {
      if (!returnUnits(goods).includes(unit)) return fail("ret.err.unit");
      const soldQty = unit === goods.unit ? clean(qty) : clean(qty / piecesPerBox(goods));
      const usedKey = goods.invoiceId + "|" + goods.key;
      const before = used.get(usedKey) || { qty: 0, value: 0 };
      if (soldQty + before.qty > goods.returnableQty + QEPS) return fail("ret.err.tooMany", { max: clean(goods.returnableQty - before.qty), unit: Calc.isUnit(goods.unit) ? Calc.unitLabel(goods.unit, goods.returnableQty) : goods.unit, number: goods.invoiceNumber });
      const running = { ...goods, returnedQty: clean(goods.returnedQty + before.qty), returnedValue: money2(goods.returnedValue + before.value) };
      const value = valueFor(running, soldQty);
      used.set(usedKey, { qty: clean(before.qty + soldQty), value: money2(before.value + value) });
      if (base.restock && product) {
        if (goods.stockUnit && Calc.isUnit(product.stockUnit) && goods.stockUnit !== product.stockUnit) return fail("ret.err.stockUnit");
        const share = (q) => (goods.deliveredQty > 0 ? clean((goods.stockTaken * q) / goods.deliveredQty) : 0);
        stock = clean(share(clean(running.returnedQty + soldQty)) - share(running.returnedQty));
      }
      item = {
        ...base, productId: goods.productId, productType: goods.productType, manufacturer: goods.manufacturer, tileSize: goods.tileSize, coveragePerBox: goods.coveragePerBox,
        invoiceId: goods.invoiceId, invoiceNumber: goods.invoiceNumber, invoiceDate: goods.invoiceDate, key: goods.key,
        soldQty, soldUnit: goods.unit, originalPrice: goods.unitPrice, value, priceSource: "invoice",
        // What the invoice charged for these goods when they came back: an edit may not go below this (see returnProblems).
        invoiceQty: goods.soldQty, invoiceNet: goods.net,
      };
    }
    // A value typed while a saved return is corrected replaces the one worked out from the invoice.
    if (line.value != null && String(line.value).trim() !== "") {
      const value = Number(line.value);
      if (!Number.isFinite(value) || value < 0) return fail("ret.err.price");
      item = { ...item, value: money2(value), valueOverridden: true };
    }

    const restock = Boolean(product) && base.restock;
    return {
      item: { ...item, restock, stockRestored: restock ? stock : 0, stockUnit: product ? product.stockUnit || null : null },
      ...(base.restock && !product && item.itemType === "inventory" ? { warning: t("ret.warn.productGone", { name }) } : {}),
    };
  }

  // Works a draft out WITHOUT changing anything: values, who is owed what, and every problem.
  //   draft = { id, customer, identity, lines, cash, allocations: { invoiceId: typed }, note }
  function plan(data, draft, options = {}) {
    const errors = [];
    const warnings = [];
    const items = [];
    const rows = [];
    const used = new Map();
    for (const line of draft.lines) {
      const r = planLine(data, line, used);
      if (r.error) errors.push(r.error);
      if (r.warning) warnings.push(r.warning);
      if (r.item) items.push(r.item);
      rows.push({ lineId: line.lineId, item: r.item || null, error: r.error || "" });
    }
    if (!draft.lines.length) errors.push(t("ret.err.noLines"));
    const total = sum(items, (i) => i.value);
    const group = confirmedGroup(data, draft.customer, draft.identity);
    const sourceIds = new Set(draft.lines.filter((l) => l.source !== "manual").map((l) => l.invoiceId));
    const sources = data.invoices.filter((i) => sourceIds.has(i.id));
    // All the goods must have been bought by the person the return is for. Walk-in invoices have no name to check,
    // so only one of them can be returned at a time (unless the person is identified as a known customer).
    const named = V.customerKeys(draft.customer);
    const mine = new Set(group ? group.invoices.map((i) => i.id) : []);
    const foreign = sources.some((i) => {
      const keys = V.customerKeys(i.customer);
      return keys.length ? !mine.has(i.id) && !keys.some((k) => named.includes(k)) : sources.length > 1;
    });
    // `sync` = the return follows a corrected invoice: what was already agreed with the customer is not asked about again.
    if (foreign && !options.sync) errors.push(t("ret.err.mixedCustomers"));
    const manual = items.filter((i) => i.source === "manual");
    if (manual.length && !String(draft.note || "").trim() && !options.sync) errors.push(t("ret.err.explain"));

    const related = relatedTo(data, group, sourceIds);
    const targets = openInvoices(related.invoices, data.debtTransfers);
    const limit = cashLimit(related.invoices, related.returns, sum(manual, (i) => i.value));
    // How the value is to be settled. The screen always asks ("" = not chosen yet); with no method at all the typed cash
    // and allocations are taken as they are.
    const method = draft.method;
    if (method === "" && items.length) errors.push(t("ret.err.method"));
    const keep = method === "" || method === "credit";
    let cash = keep ? 0 : typed(draft.cash);
    if (method === "cash" && String(draft.cash == null ? "" : draft.cash).trim() === "") cash = Math.min(total, limit);
    if (method === "cash" && items.length && cash === 0) errors.push(t("ret.err.noCash"));
    if (cash === null) errors.push(t("ret.err.amount"));
    const allocations = [];
    for (const [invoiceId, raw] of Object.entries(keep || method === "cash" ? {} : draft.allocations || {})) {
      const amount = typed(raw);
      if (amount === 0) continue;
      const target = targets.find((x) => x.invoice.id === invoiceId);
      if (amount === null) errors.push(t("ret.err.amount"));
      else if (!target) errors.push(t("ret.err.targetGone"));
      else if (amount > target.remaining + EPS) errors.push(t("ret.err.overInvoice", { number: target.invoice.invoiceNumber }));
      else allocations.push({ invoiceId, invoiceNumber: target.invoice.invoiceNumber, amount });
    }
    if (method === "invoice" && items.length && !allocations.length) errors.push(t("ret.err.chooseInvoice"));
    const applied = sum(allocations, (a) => a.amount);
    const credit = money2(total - (cash || 0) - applied);
    if (credit < -EPS) errors.push(t("ret.err.overSettled"));
    // Cash can only go back out of money that came in.
    // Cash already recorded on a return being corrected (keepCash) stays allowed; only more than before is checked.
    if (cash > Math.max(limit, num(options.keepCash)) + EPS) errors.push(t("ret.err.cashLimit", { max: moneyText(limit) }));
    const owes = sum(targets, (x) => x.remaining);
    if (cash > 0 && owes - applied > EPS) warnings.push(t("ret.warn.stillOwes", { amount: moneyText(money2(owes - applied)) }));
    if (credit > EPS && !V.customerKeys(draft.customer).length && !options.sync) errors.push(t("ret.err.creditNeedsName"));
    if (total <= 0 && items.length) errors.push(t("ret.err.zero"));
    return { items, rows, total, cash: cash || 0, allocations, applied, credit: Math.max(0, credit), cashLimit: limit, targets, group, errors, warnings };
  }

  const moneyText = (n) => (typeof globalThis.money === "function" ? globalThis.money(n) : String(n));

  // A return with the same goods for the same customer made in the last ten minutes (entered twice by mistake?).
  function lookalike(data, record, now) {
    const sign = (items) => items.map((i) => [i.invoiceId || "", i.productId || i.name, i.qty, i.unit].join("|")).sort().join(";");
    return (data.returns || []).find((r) => isPosted(r) && r.id !== record.id && sign(r.items) === sign(record.items) &&
      V.normalizeName(r.customer.name) === V.normalizeName(record.customer.name) && Math.abs(new Date(now) - new Date(r.date)) < 600000) || null;
  }

  // Saves the draft on the data copy `d` (for commit): return record, stock, credit on invoices, all together.
  function apply(d, draft, options) {
    d.returns = d.returns || [];
    // The draft carries its own id, so a retry or a second click can never make a second return.
    const existing = d.returns.find((r) => r.id === draft.id);
    if (existing) return { skip: true, record: existing };
    const p = plan(d, draft);
    if (p.errors.length) return { error: p.errors[0] };
    const at = (options && options.now) || new Date().toISOString();
    const customer = {
      name: String(draft.customer.name || "").trim(), phone: String(draft.customer.phone || "").trim(), address: String(draft.customer.address || "").trim(),
    };
    if (p.group && p.group.ids[0]) customer.id = p.group.ids[0];
    const number = nextNumber(d);
    const record = {
      id: draft.id, returnNumber: number, date: at, status: "posted", customer, items: p.items, total: p.total, settlements: [],
      note: String(draft.note || "").trim(), ...(options && options.extra ? options.extra : {}),
    };
    if (p.cash > 0) record.settlements.push({ id: uid(), type: "cash", amount: p.cash, at });
    for (const a of p.allocations) addCredit(record, d.invoices.find((i) => i.id === a.invoiceId), a.amount, at);
    for (const item of record.items) {
      if (!item.stockRestored) continue;
      const product = findProduct(d, item.productId);
      product.stock = clean(num(product.stock) + item.stockRestored);
    }
    d.returns.push(record);
    d.counter = sequence(number);
    return { record };
  }

  /* ---------- Correcting a saved return (administrator) ---------- */

  // The data as if one saved return had never been made: the goods it put back are off the shelf again and its credit is off
  // the invoices. A copy (only what differs is new); nothing is changed.
  function without(data, returnId) {
    const ret = (data.returns || []).find((r) => r.id === returnId);
    if (!ret) return data;
    const restocked = new Map();
    if (isPosted(ret)) for (const item of ret.items) if (item.stockRestored > 0) restocked.set(item.productId, clean((restocked.get(item.productId) || 0) + item.stockRestored));
    return {
      ...data,
      products: data.products.map((p) => (restocked.has(p.id) ? { ...p, stock: clean(num(p.stock) - restocked.get(p.id)) } : p)),
      invoices: data.invoices.map((inv) => (V.creditsOf(inv).some((c) => c.returnId === returnId) ? { ...inv, credits: inv.credits.filter((c) => c.returnId !== returnId) } : inv)),
      returns: data.returns.filter((r) => r.id !== returnId),
    };
  }

  // Saves the corrected return `draft` over the saved one, on the data copy `d`. The number and date stay. Stock moves by the
  // difference only (old effect off, new effect on, saved as one figure), and money that did not change keeps its own record, so
  // nothing is processed twice. A cancelled return that is corrected is in force again. { record, correction } or { error }.
  function revise(d, returnId, draft, options = {}) {
    const index = (d.returns || []).findIndex((r) => r.id === returnId);
    if (index < 0) return { error: t("ret.err.gone") };
    const ret = d.returns[index];
    if (draft.base && !V.sameValue(draft.base, ret)) return { error: t("edit.changedElsewhere") };
    const at = options.now || new Date().toISOString();
    const oldCash = money2(settledBy(ret, "cash"));
    const base = without(d, returnId);
    const p = plan(base, draft, { keepCash: oldCash, sync: options.sync });
    if (p.errors.length) return { error: p.errors[0] };

    // A line nothing changed keeps its value to the cent, whatever other returns were made in between.
    const items = p.items.map((item) => {
      const old = ret.items.find((o) => o.id === item.id);
      const same = old && !old.valueOverridden && !item.valueOverridden && old.invoiceQty === item.invoiceQty && old.invoiceNet === item.invoiceNet &&
        old.key === item.key && old.qty === item.qty && old.unit === item.unit && old.originalPrice === item.originalPrice;
      return same ? { ...item, value: old.value } : item;
    });
    const total = sum(items, (i) => i.value);

    const settlements = ret.settlements.filter((s) => s.invoiceDeleted);
    const credits = new Map();   // invoice id -> credit entries of this return
    const cashRecords = ret.settlements.filter((s) => s.type === "cash");
    if (Math.abs(p.cash - oldCash) < EPS) settlements.push(...cashRecords);
    else if (p.cash > 0) settlements.push({ id: uid(), type: "cash", amount: p.cash, at: cashRecords.length ? cashRecords[0].at : at });
    for (const a of p.allocations) {
      const olds = ret.settlements.filter((s) => s.type === "invoice" && s.invoiceId === a.invoiceId && !s.invoiceDeleted);
      const invoice = d.invoices.find((i) => i.id === a.invoiceId);
      if (olds.length && Math.abs(sum(olds, netOf) - a.amount) < EPS) {
        settlements.push(...olds);
        credits.set(a.invoiceId, V.creditsOf(invoice).filter((c) => c.returnId === returnId));
      } else {
        const id = uid();
        const when = olds.length ? olds[0].at : at;
        settlements.push({ id, type: "invoice", amount: a.amount, at: when, invoiceId: a.invoiceId, invoiceNumber: a.invoiceNumber });
        credits.set(a.invoiceId, [{ id, returnId, returnNumber: ret.returnNumber, amount: a.amount, timestamp: when }]);
      }
    }
    const customer = {
      name: String(draft.customer.name || "").trim(), phone: String(draft.customer.phone || "").trim(), address: String(draft.customer.address || "").trim(),
      ...(p.group && p.group.ids[0] ? { id: p.group.ids[0] } : ret.customer.id ? { id: ret.customer.id } : {}),
    };
    const record = {
      ...ret, status: "posted", customer, items, total, settlements, note: String(draft.note || "").trim(),
      edits: [...(ret.edits || []), { at, totalBefore: ret.total, totalAfter: total, cashBefore: oldCash, cashAfter: p.cash,
        itemsBefore: ret.items.map((i) => ({ name: i.name, qty: i.qty, unit: i.unit, value: i.value })), ...(ret.cancellation ? { reinstated: ret.cancellation } : {}) }],
    };
    delete record.cancellation;
    if (settledBy(record) > total + EPS) return { error: t("ret.err.overSettled") };

    const stock = new Map(base.products.map((x) => [x.id, num(x.stock)]));
    for (const item of items) if (item.stockRestored > 0) stock.set(item.productId, clean(stock.get(item.productId) + item.stockRestored));
    for (const product of d.products) {
      const next = stock.get(product.id);
      if (next === num(product.stock)) continue;
      if (next < -QEPS) return { error: t("ret.err.cancelStock", { name: [product.name, product.tileSize].filter(Boolean).join(" ") }) };
      product.stock = Math.max(0, next);
    }
    d.invoices.forEach((inv, i) => {
      const own = credits.get(inv.id) || [];
      if (!own.length && !V.creditsOf(inv).some((c) => c.returnId === returnId)) return;
      const next = V.creditsOf(inv).filter((c) => c.returnId !== returnId).concat(own);
      if (!V.sameValue(next, V.creditsOf(inv))) d.invoices[i] = { ...inv, credits: next };
    });
    d.returns[index] = record;
    const broken = problems(d.invoices, d.returns);
    if (broken.length) return { error: broken[0] };
    return { record, correction: true };
  }

  // An invoice was corrected (`before` -> `after`, already in `d`): the returns made from it follow, on the data copy `d`.
  // `keys` says which key a returned line has now. A return is only touched when what it relies on changed: its line's price or
  // share of the discount, or fewer goods than it brought back. { changes: [{ id, number, before, after | null }] } or { error }.
  function syncInvoice(d, before, after, keys, at) {
    const changes = [];
    const oldGoods = invoiceGoods(before);
    const newGoods = invoiceGoods(after);
    const nowKey = (key) => (newGoods.has(key) ? key : keys.get(key) || key);
    for (const id of postedFor(d.returns, after.id).map((r) => r.id)) {
      const ret = d.returns.find((r) => r.id === id);
      const taken = new Map();   // key -> quantity (in the unit sold) the lines of this return take, so far
      const others = returnedFrom(d.returns.filter((r) => r.id !== id), after.id);
      const mine = returnedFrom([ret], after.id);
      const affected = ret.items.some((item) => {
        if (item.invoiceId !== after.id) return false;
        const key = nowKey(item.key);
        const was = oldGoods.get(item.key);
        const is = newGoods.get(key);
        if (!is || key !== item.key || is.soldQty < item.invoiceQty - QEPS) return true;
        if (was && Math.abs(is.net / is.soldQty - was.net / was.soldQty) * item.soldQty > EPS) return true;
        return is.deliveredQty + QEPS < mine.get(item.key).qty + ((others.get(key) || {}).qty || 0);
      });
      if (!affected) continue;

      const lines = [];
      for (const item of ret.items) {
        const line = { lineId: item.id, source: item.source, invoiceId: item.invoiceId, key: item.key, productId: item.productId, name: item.name,
          qty: item.qty, unit: item.unit, restock: item.restock, value: item.valueOverridden ? item.value : "", ...(item.source === "manual" ? { price: item.originalPrice } : {}) };
        if (item.source !== "invoice" || item.invoiceId !== after.id) { lines.push(line); continue; }
        line.key = nowKey(item.key);
        const goods = newGoods.get(line.key);
        if (!goods) continue;   // the goods are no longer on the invoice
        const was = oldGoods.get(item.key);
        if (goods.unit !== item.soldUnit) {
          const qty = was && was.soldQty > 0 ? (item.soldQty * goods.soldQty) / was.soldQty : item.soldQty;
          line.unit = goods.unit;
          line.qty = Calc.isWholeUnit(goods.unit) ? Math.floor(qty + QEPS) : clean(qty);
        }
        const perBox = line.unit === goods.unit ? 1 : piecesPerBox(goods);
        if (!perBox) { line.unit = goods.unit; }
        const factor = line.unit === goods.unit ? 1 : perBox;
        const free = Math.max(0, goods.deliveredQty - ((others.get(line.key) || {}).qty || 0) - (taken.get(line.key) || 0));
        if (line.qty / factor > free + QEPS) line.qty = Calc.isWholeUnit(line.unit) ? Math.floor(free * factor + QEPS) : clean(free * factor);
        if (!(line.qty > 0)) continue;
        taken.set(line.key, clean((taken.get(line.key) || 0) + line.qty / factor));
        if (item.valueOverridden) line.value = money2((item.value * (line.qty / factor)) / item.soldQty);
        lines.push(line);
      }
      if (!lines.length) {
        const removed = remove(d, id);
        if (removed.error) return { error: removed.error };
        changes.push({ id, number: ret.returnNumber, before: ret.total, after: null });
        continue;
      }
      const cash = money2(settledBy(ret, "cash"));
      const draft = { customer: ret.customer, lines, cash: 0, allocations: {}, note: ret.note };
      const value = plan(without(d, id), draft, { sync: true });
      if (value.errors.length) return { error: value.errors[0] };
      // Cash that was handed over is a fact: it is never rewritten behind the person's back.
      if (cash > value.total + EPS) return { error: t("ret.err.syncCash", { number: ret.returnNumber, cash: moneyText(cash), total: moneyText(value.total) }) };
      // Credit given on invoices shrinks to what the return is now worth (and what each invoice still owes).
      let left = money2(value.total - cash);
      for (const s of ret.settlements) {
        if (s.type !== "invoice" || s.invoiceDeleted) continue;
        const target = value.targets.find((x) => x.invoice.id === s.invoiceId);
        const amount = money2(Math.min(netOf(s), left, target ? target.remaining : 0));
        if (!(amount > 0)) continue;
        draft.allocations[s.invoiceId] = money2((draft.allocations[s.invoiceId] || 0) + amount);
        left = money2(left - amount);
      }
      draft.cash = cash;
      const revised = revise(d, id, draft, { sync: true, now: at });
      if (revised.error) return { error: revised.error };
      // Listed for the person only when its figures move (otherwise only its note of the invoice was brought up to date).
      const moved = revised.record.total !== ret.total || !V.sameValue(revised.record.items.map((i) => [i.qty, i.unit]), ret.items.map((i) => [i.qty, i.unit]));
      if (moved) changes.push({ id, number: ret.returnNumber, before: ret.total, after: revised.record.total });
    }
    return { changes };
  }

  // Reverses a return: the goods leave stock again, applied credit comes off the invoices, cash is recorded as received back.
  function cancel(d, returnId, reason, now) {
    const ret = (d.returns || []).find((r) => r.id === returnId);
    if (!ret) return { error: t("ret.err.gone") };
    if (!isPosted(ret)) return { skip: true, record: ret };
    const at = now || new Date().toISOString();
    const take = new Map();
    for (const item of ret.items) {
      if (item.stockRestored > 0) take.set(item.productId, clean((take.get(item.productId) || 0) + item.stockRestored));
    }
    const changes = [];
    for (const [productId, qty] of take) {
      const product = findProduct(d, productId);
      if (!product) continue;   // deleted since: there is no stock left to correct
      const name = [product.name, product.tileSize].filter(Boolean).join(" ");
      const item = ret.items.find((i) => i.productId === productId);
      if (item.stockUnit && Calc.isUnit(product.stockUnit) && item.stockUnit !== product.stockUnit) return { error: t("ret.err.stockUnit", { name }) };
      if (!Calc.hasEnoughStock(num(product.stock), qty)) return { error: t("ret.err.cancelStock", { name }) };
      changes.push([product, Math.max(0, clean(num(product.stock) - qty))]);
    }
    for (const [product, stock] of changes) product.stock = stock;
    for (const s of ret.settlements) {
      const left = netOf(s);
      if (left > 0) reverse(ret, s.type === "invoice" ? d.invoices.find((i) => i.id === s.invoiceId) : null, s, left, "return-cancelled", at);
    }
    ret.status = "cancelled";
    ret.cancellation = { at, ...(String(reason || "").trim() ? { reason: String(reason).trim() } : {}) };
    return { record: ret };
  }

  /* ---------- Deleting a return ---------- */

  // What deleting a return undoes, worked out WITHOUT changing anything, as deleting an invoice does: the goods it put
  // back leave stock again, the credit it gave comes off the invoices (they are owed again) and the cash refund recorded
  // on it leaves the books. A cancelled return has already undone all of that. The original invoices are never touched
  // beyond the credit. { gone } when it no longer exists, { error }, or the plan.
  function planDelete(d, returnId) {
    const ret = (d.returns || []).find((r) => r.id === returnId);
    if (!ret) return { gone: true };
    const stockChanges = new Map();
    const stock = [];
    const notRestored = [];
    if (isPosted(ret)) {
      for (const item of ret.items) {
        if (!(item.stockRestored > 0)) continue;
        const e = stock.find((s) => s.productId === item.productId);
        if (e) e.qty = clean(e.qty + item.stockRestored);
        else stock.push({ productId: item.productId, name: [item.name, item.tileSize].filter(Boolean).join(" "), unit: item.stockUnit, qty: item.stockRestored });
      }
      for (const s of [...stock]) {
        const product = findProduct(d, s.productId);
        if (!product) { notRestored.push(s.name); stock.splice(stock.indexOf(s), 1); continue; }   // deleted since: no stock left to correct
        if (s.unit && Calc.isUnit(product.stockUnit) && s.unit !== product.stockUnit) return { error: t("ret.err.stockUnit", { name: s.name }) };
        if (!Calc.hasEnoughStock(num(product.stock), s.qty)) return { error: t("ret.err.cancelStock", { name: s.name }) };
        stockChanges.set(s.productId, Math.max(0, clean(num(product.stock) - s.qty)));
      }
    }
    const cash = money2(settledBy(ret, "cash"));
    const credits = [];
    for (const inv of d.invoices) {
      const amount = sum(V.creditsOf(inv).filter((c) => c.returnId === ret.id), netOf);
      if (amount > 0) credits.push({ invoiceId: inv.id, invoiceNumber: inv.invoiceNumber, amount });
    }
    const originals = [...new Set(ret.items.map((i) => i.invoiceNumber).filter(Boolean))];
    return { ret, stockChanges, stock, notRestored, cash, credits, unused: available(ret), originals };
  }

  // What the person agreed to; a deletion is refused when this changed while the question was open.
  const deleteSignature = (plan) => JSON.stringify([plan.cash, plan.credits, plan.stock, plan.unused]);

  // Deletes on the data copy `d` (for commit): record removed, stock, invoice credits and the log entry, all together.
  function remove(d, returnId, options) {
    const plan = planDelete(d, returnId);
    if (plan.gone) return { skip: true, gone: true };
    if (plan.error) return { error: plan.error };
    const { ret } = plan;
    if (options && options.confirmed !== undefined && options.confirmed !== deleteSignature(plan)) return { error: t("ret.delete.changed", { number: ret.returnNumber }) };
    for (const [productId, stock] of plan.stockChanges) findProduct(d, productId).stock = stock;
    for (const inv of d.invoices) {
      if (V.creditsOf(inv).some((c) => c.returnId === ret.id)) inv.credits = inv.credits.filter((c) => c.returnId !== ret.id);
    }
    d.returns = d.returns.filter((r) => r.id !== ret.id);
    // The same record a deleted invoice leaves. `refund` (cash still to hand back) is 0: a return owes the shop nothing.
    d.settings.rollbackLog = [...V.rollbackLogOf(d.settings), {
      id: uid(), at: new Date().toISOString(), reason: "delete", document: "return",
      invoiceId: ret.id, invoiceNumber: ret.returnNumber, invoiceDate: ret.date,
      customer: { name: ret.customer.name || "", phone: ret.customer.phone || "" },
      ...(ret.currency ? { currency: ret.currency } : {}),
      total: ret.total, paid: 0, alreadyRefunded: 0, refund: 0, cashRemoved: plan.cash, payments: [],
      items: ret.items.map((i) => ({ name: [i.name, i.tileSize].filter(Boolean).join(" "), qty: i.qty, unit: i.unit })),
      stock: plan.stock,
      ...(plan.notRestored.length ? { notRestored: plan.notRestored } : {}),
    }];
    return { deleted: true, record: ret, notRestored: plan.notRestored };
  }

  // Returned goods that moved stock, for one product: the stock-in (and reversal) history.
  function stockMovements(returns, productId) {
    const out = [];
    for (const ret of returns || []) {
      for (const item of ret.items) {
        if (item.productId !== productId || !(item.stockRestored > 0)) continue;
        out.push({ at: ret.date, ref: ret.returnNumber, qty: item.stockRestored, unit: item.stockUnit });
        if (ret.cancellation) out.push({ at: ret.cancellation.at, ref: ret.returnNumber, qty: -item.stockRestored, unit: item.stockUnit });
      }
    }
    return out.sort((a, b) => String(b.at).localeCompare(String(a.at)));
  }

  /* ---------- What may be saved ---------- */

  const isDate = (v) => typeof v === "string" && !Number.isNaN(Date.parse(v));
  const isAmount = (v) => typeof v === "number" && Number.isFinite(v) && v >= 0;

  function recordProblem(r) {
    if (!r || typeof r !== "object" || !r.id || !/^(INV|RET)-\d+$/.test(r.returnNumber) || !isDate(r.date)) return true;
    if (!["posted", "cancelled"].includes(r.status) || !r.customer || typeof r.customer !== "object") return true;
    if (!Array.isArray(r.items) || !r.items.length || !Array.isArray(r.settlements) || !isAmount(r.total)) return true;
    if (r.items.some((i) => !i || !(i.qty > 0) || !(i.soldQty > 0) || !isAmount(i.value) || !isAmount(i.stockRestored) || (i.source === "invoice" && (!i.invoiceId || !i.key)))) return true;
    if (Math.abs(sum(r.items, (i) => i.value) - r.total) > EPS) return true;
    const ids = new Set();
    for (const s of r.settlements) {
      if (!s || !s.id || ids.has(s.id) || !["cash", "invoice"].includes(s.type) || !(s.amount > 0) || !isDate(s.at) || (s.type === "invoice" && !s.invoiceId)) return true;
      if (netOf(s) < -EPS) return true;
      ids.add(s.id);
    }
    // Never more given out than the return is worth, and nothing left in force on a cancelled one.
    if (settledBy(r) > r.total + EPS) return true;
    return r.status === "cancelled" && (!r.cancellation || !isDate(r.cancellation.at) || settledBy(r) > EPS);
  }

  // Returns and invoices must tell the same story. Checked by the database inside every transaction that touches either,
  // and on every backup before it is restored. [] = consistent.
  function problems(invoices, returns) {
    const out = [];
    const byId = new Map((invoices || []).map((i) => [i.id, i]));
    const seen = new Set();
    const applied = new Map();   // settlement id -> { settlement, ret }
    const back = new Map();      // invoice id | key -> quantity returned
    const numbers = new Set((invoices || []).map((i) => i.invoiceNumber));   // one sequence: a number is used once
    for (const r of returns || []) {
      if (recordProblem(r)) { out.push(t("ret.problem.record", { number: (r && r.returnNumber) || "?" })); continue; }
      if (seen.has(r.id) || seen.has(r.returnNumber) || numbers.has(r.returnNumber)) out.push(t("ret.problem.record", { number: r.returnNumber }));
      seen.add(r.id).add(r.returnNumber);
      for (const s of r.settlements) {
        if (s.type !== "invoice") continue;
        applied.set(s.id, { s, r });
        const inv = byId.get(s.invoiceId);
        if (inv ? !V.creditsOf(inv).some((c) => c.id === s.id) : !s.invoiceDeleted) out.push(t("ret.problem.credit", { number: r.returnNumber, invoice: s.invoiceNumber }));
      }
      if (!isPosted(r)) continue;
      for (const item of r.items) {
        if (item.source !== "invoice") continue;
        const inv = byId.get(item.invoiceId);
        const goods = inv && invoiceGoods(inv).get(item.key);
        // The goods stay on the invoice, in at least the quantity and worth at least what they were when they came back:
        // lowering either afterwards would hand the same money back twice.
        if (!goods || goods.soldQty < item.invoiceQty - QEPS || goods.net / goods.soldQty < item.invoiceNet / item.invoiceQty - 0.02 / goods.soldQty) {
          out.push(t("ret.problem.locked", { number: item.invoiceNumber, ret: r.returnNumber }));
          continue;
        }
        const k = item.invoiceId + "|" + item.key;
        back.set(k, clean((back.get(k) || 0) + item.soldQty));
        if (back.get(k) > goods.deliveredQty + QEPS) out.push(t("ret.problem.tooMany", { number: item.invoiceNumber }));
      }
    }
    for (const inv of invoices || []) {
      for (const c of V.creditsOf(inv)) {
        const match = applied.get(c.id);
        if (!match || match.r.id !== c.returnId || match.s.invoiceId !== inv.id || Math.abs(netOf(match.s) - netOf(c)) > EPS) {
          out.push(t("ret.problem.credit", { number: c.returnNumber, invoice: inv.invoiceNumber }));
        }
      }
      if (V.creditedTotal(inv) > V.amountDue(inv) + 0.01) out.push(t("ret.problem.overCredit", { invoice: inv.invoiceNumber }));
    }
    return out;
  }

  // Outside a correction a saved return is a fixed record: it can only be cancelled and gain settlements and reversals.
  function historyProblem(stored, next) {
    const fixed = ["returnNumber", "legacyNumber", "date", "customer", "items", "total", "note"].every((k) => V.sameValue(stored[k], next[k]));
    const grows = (a, b) => (b || []).length >= (a || []).length && (a || []).every((x, i) => V.sameValue(x, b[i]));
    const settled = next.settlements.length >= stored.settlements.length && stored.settlements.every((s, i) => {
      const n = next.settlements[i];
      return n.id === s.id && n.amount === s.amount && n.type === s.type && n.invoiceId === s.invoiceId && grows(s.reversals, n.reversals);
    });
    const status = stored.status === "posted" || V.sameValue([stored.status, stored.cancellation, stored.settlements], [next.status, next.cancellation, next.settlements]);
    return !(fixed && settled && status);
  }

  globalThis.Returns = {
    highestNumber, nextNumber, unifyNumbers, isLegacy, settle, settlementOptions, account, history, methodOf, stateOf, isPosted, available, settledBy, stockTaken, lineKey, lineNets, invoiceGoods, returnedFrom,
    returnable, postedFor, without, revise, syncInvoice, valueFor, returnUnits, piecesPerBox, directory, confirmedGroup, cashLimit,
    applyCredit, releaseCredit, plan, apply, cancel, planDelete, deleteSignature, remove, lookalike, stockMovements, recordProblem, problems, historyProblem,
  };
})();

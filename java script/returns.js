"use strict";

/* ==========================================================================
   Returns - "Bon de retour", refunds and customer credit.

   Plain script, no DOM and no storage: pure functions over a data set
   ({ products, invoices, returns, debtTransfers, ... }), so the Sell page, the
   database checks, backups and tests share exactly the same arithmetic.
   Loaded after validation.js and before database.js.

   The accounting model
     - A return is its own record (store "returns"). The invoice it refers to keeps
       its lines, prices, total and payments exactly as sold.
     - The value of a return is money owed to the customer. It is used up by
       "settlements" kept on the return: cash handed back ("cash") or credit applied
       to an invoice ("invoice"). What is left is the customer's credit. No balance
       is stored anywhere: it is always  total - settlements (net of reversals).
     - Credit applied to an invoice is also written on that invoice (inv.credits[]),
       so its balance follows. It is never a payment: no cash moved.
     - Nothing is ever erased. A correction cancels the return (stock and money are
       reversed with their own dated records) and a new one is made.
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
  const formatNumber = (n) => "RET-" + String(n).padStart(6, "0");
  const sequence = (number) => parseInt(String(number).replace(/\D/g, ""), 10) || 0;
  const highestNumber = (returns) => (returns || []).reduce((m, r) => Math.max(m, sequence(r.returnNumber)), 0);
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

  // Cash actually held for this customer's purchases, less what returns already handed back.
  function cashReceived(invoices, returns) {
    const held = sum(invoices, (i) => V.paidTotal(i) - V.refundedTotal(i));
    return Math.max(0, money2(held - sum(returns.filter(isPosted), (r) => settledBy(r, "cash"))));
  }

  // Every credit movement of one customer, oldest first. amount > 0 adds to what the business owes them.
  function movements(returns) {
    const out = [];
    for (const ret of returns) {
      const ref = ret.returnNumber;
      out.push({ at: ret.date, type: "return", ref, amount: ret.total });
      for (const s of ret.settlements) {
        out.push({ at: s.at, type: s.type, ref, invoiceNumber: s.invoiceNumber, amount: -s.amount });
        for (const r of s.reversals || []) out.push({ at: r.at, type: s.type + "Back", ref, invoiceNumber: s.invoiceNumber, amount: r.amount });
      }
      if (ret.cancellation) out.push({ at: ret.cancellation.at, type: "cancelled", ref, amount: -ret.total });
    }
    return out.sort((a, b) => String(a.at).localeCompare(String(b.at)));
  }

  /* ---------- Using and releasing credit (on a data draft) ---------- */

  const remainingOf = (inv, transfers) => V.paymentDetail(inv, transfers || []).remaining;

  function addCredit(ret, inv, amount, at) {
    const id = uid();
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
    const restock = Boolean(product) && base.restock;
    return {
      item: { ...item, restock, stockRestored: restock ? stock : 0, stockUnit: product ? product.stockUnit || null : null },
      ...(base.restock && !product && item.itemType === "inventory" ? { warning: t("ret.warn.productGone", { name }) } : {}),
    };
  }

  // Works a draft out WITHOUT changing anything: values, who is owed what, and every problem.
  //   draft = { id, customer, identity, lines, cash, allocations: { invoiceId: typed }, note }
  function plan(data, draft) {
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
    const theirs = new Map((group ? group.invoices : []).concat(sources).map((i) => [i.id, i]));
    // All the goods must have been bought by the person the return is for. Walk-in invoices have no name to check,
    // so only one of them can be returned at a time (unless the person is identified as a known customer).
    const typed = V.customerKeys(draft.customer);
    const mine = new Set(group ? group.invoices.map((i) => i.id) : []);
    const foreign = sources.some((i) => {
      const keys = V.customerKeys(i.customer);
      return keys.length ? !mine.has(i.id) && !keys.some((k) => typed.includes(k)) : sources.length > 1;
    });
    if (foreign) errors.push(t("ret.err.mixedCustomers"));
    const manual = items.filter((i) => i.source === "manual");
    if (manual.length && !String(draft.note || "").trim()) errors.push(t("ret.err.explain"));

    const targets = [...theirs.values()].map((invoice) => ({ invoice, remaining: remainingOf(invoice, data.debtTransfers) }))
      .filter((x) => x.remaining > EPS).sort((a, b) => V.invoiceSequence(a.invoice.invoiceNumber) - V.invoiceSequence(b.invoice.invoiceNumber));
    const read = (raw) => {
      const text = String(raw == null ? "" : raw).trim();
      const n = text === "" ? 0 : Number(text);
      return Number.isFinite(n) && n >= 0 ? money2(n) : null;
    };
    const cash = read(draft.cash);
    if (cash === null) errors.push(t("ret.err.amount"));
    const allocations = [];
    for (const [invoiceId, raw] of Object.entries(draft.allocations || {})) {
      const amount = read(raw);
      if (amount === 0) continue;
      const target = targets.find((x) => x.invoice.id === invoiceId);
      if (amount === null) errors.push(t("ret.err.amount"));
      else if (!target) errors.push(t("ret.err.targetGone"));
      else if (amount > target.remaining + EPS) errors.push(t("ret.err.overInvoice", { number: target.invoice.invoiceNumber }));
      else allocations.push({ invoiceId, invoiceNumber: target.invoice.invoiceNumber, amount });
    }
    const applied = sum(allocations, (a) => a.amount);
    const credit = money2(total - (cash || 0) - applied);
    if (credit < -EPS) errors.push(t("ret.err.overSettled"));
    // Cash can only go back out of money that came in. Goods with no purchase on record are the explained exception.
    // Cash already handed back: on this customer's returns, and on any return against the same invoices (made without a name).
    const earlier = new Set((group ? group.returns : []).concat((data.returns || []).filter((r) => r.items.some((i) => sourceIds.has(i.invoiceId)))));
    const cashLimit = money2(cashReceived([...theirs.values()], [...earlier]) + sum(manual, (i) => i.value));
    if (cash > cashLimit + EPS) errors.push(t("ret.err.cashLimit", { max: moneyText(cashLimit) }));
    const owes = sum(targets, (x) => x.remaining);
    if (cash > 0 && owes - applied > EPS) warnings.push(t("ret.warn.stillOwes", { amount: moneyText(money2(owes - applied)) }));
    if (credit > EPS && !V.customerKeys(draft.customer).length) errors.push(t("ret.err.creditNeedsName"));
    if (total <= 0 && items.length) errors.push(t("ret.err.zero"));
    return { items, rows, total, cash: cash || 0, allocations, applied, credit: Math.max(0, credit), cashLimit, targets, group, errors, warnings };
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
    const number = Math.max(d.returnCounter || 0, highestNumber(d.returns)) + 1;
    const record = {
      id: draft.id, returnNumber: formatNumber(number), date: at, status: "posted", customer, items: p.items, total: p.total, settlements: [],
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
    d.returnCounter = number;
    return { record };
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
    if (!r || typeof r !== "object" || !r.id || !/^RET-\d+$/.test(r.returnNumber) || !isDate(r.date)) return true;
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
    for (const r of returns || []) {
      if (recordProblem(r)) { out.push(t("ret.problem.record", { number: (r && r.returnNumber) || "?" })); continue; }
      if (seen.has(r.id) || seen.has(r.returnNumber)) out.push(t("ret.problem.record", { number: r.returnNumber }));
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

  // A saved return is a fixed record. Later it can only be cancelled and gain settlements and reversals.
  function historyProblem(stored, next) {
    const fixed = ["returnNumber", "date", "customer", "items", "total", "note"].every((k) => V.sameValue(stored[k], next[k]));
    const grows = (a, b) => (b || []).length >= (a || []).length && (a || []).every((x, i) => V.sameValue(x, b[i]));
    const settled = next.settlements.length >= stored.settlements.length && stored.settlements.every((s, i) => {
      const n = next.settlements[i];
      return n.id === s.id && n.amount === s.amount && n.type === s.type && n.invoiceId === s.invoiceId && grows(s.reversals, n.reversals);
    });
    const status = stored.status === "posted" || V.sameValue([stored.status, stored.cancellation, stored.settlements], [next.status, next.cancellation, next.settlements]);
    return !(fixed && settled && status);
  }

  globalThis.Returns = {
    formatNumber, highestNumber, isPosted, available, settledBy, stockTaken, lineKey, lineNets, invoiceGoods, returnedFrom,
    returnable, postedFor, valueFor, returnUnits, piecesPerBox, directory, confirmedGroup, cashReceived, movements,
    applyCredit, releaseCredit, plan, apply, cancel, lookalike, stockMovements, recordProblem, problems, historyProblem,
  };
})();

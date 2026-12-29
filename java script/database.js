"use strict";

/* ==========================================================================
   Database - everything Invoisy saves lives in the browser's IndexedDB.

   Plain script (no modules, so index.html still works when opened directly).
   No DOM and no localStorage writes: this file only talks to IndexedDB, and
   to localStorage only to READ data an older version left there (migration).
   Loaded after validation.js and before script.js.

   Stores (database "invoisy", versions 1 to 8)
     products   one record per product            key: id
     invoices   one record per invoice            key: id   index: invoiceNumber (unique), date
                (customer, items and payments are saved inside the invoice, as before)
     settings   business settings                 key: "app"
     counters   the invoice counter ("invoice") and the purchase reference counter ("purchase")   key: name
     meta       revision, migration, backup info  key: name
     kv         (version 1 only) the old data-file handle. Left untouched.
   Added in version 3 (purchases from suppliers; customers' sales are never mixed with them)
     suppliers        one record per supplier                         key: id   index: name
     purchases        one record per purchase, lines and deliveries inside   key: id   index: supplierId, invoiceDate, status,
                      invoiceKey (unique), refKey (unique)
     supplierPayments one record per payment made to a supplier       key: id   index: purchaseId, supplierId, date
     attachments      the scanned supplier invoice files (data URLs)  key: id   index: purchaseId

   Added in version 4 (customer debt carried forward from an older invoice to a newer one)
     debtTransfers    the debt-transfer ledger: one record per amount of an older invoice's unpaid balance carried
                      to a newer invoice (the invoice itself holds the printed "carried forward" line)
                      key: id   index: sourceInvoiceId, targetInvoiceId

   Added in version 5 (money given to a supplier without naming an invoice)
     supplierDeposits   the supplier's deposits / advance payments and refunds: one record each, linked to the supplier only
                        (never to an invoice)                            key: id   index: supplierId, date
     advanceAllocations the part of a deposit applied to ONE purchase: its own record that points at the deposit and the
                        purchase, so the original deposit is never edited or counted twice
                        key: id   index: supplierId, purchaseId, depositId
                        Nothing here stores a balance: every balance is worked out from these records (Purchases.supplierSummary).

   Added in version 6 (the shop's workers and their payroll; never mixed with sales, purchases or suppliers)
     workers            one record per worker, with the salary of every period as it was (salaryHistory)   key: id   index: name
     workerTransactions one record per salary advance, salary payment, salary adjustment or debt recovery  key: id   index: workerId, date
                        Nothing here stores a balance or a salary period: they are worked out from these records (Workers.compute).
                        A worker is never deleted (set inactive instead), so payroll history can not be lost.

   Added in version 7 (customer returns; see returns.js)
     returns            one record per Bon de retour, with what was done with its value (cash, credit on invoices)
                        key: id   index: returnNumber (unique). Removed only by deleting it, together with its entry
                        in settings.rollbackLog. Customer credit is not stored anywhere else; it is worked out from
                        these records.

   Changed in version 8: returns are numbered from the invoice counter. The ones saved with RET numbers get the next free
   invoice numbers in the upgrade itself (see Returns.unifyNumbers); the old number stays on the record as legacyNumber.

   Rules this file enforces
     - A change touching several records is ONE transaction: it is saved completely or not at all.
       A purchase, the stock it adds and its payments are such a change.
     - An invoice can be removed whatever its status (paid, partial, unpaid, cancelled, delivered in steps). The caller's
       transaction also restores its stock and records the refund to hand back (settings.rollbackLog); the ledger check
       below still refuses removing an invoice whose unpaid balance was carried to a newer one.
     - History is never deleted here by accident: a DRAFT purchase can be removed; a confirmed or cancelled purchase
       only together with ALL its payments, advance allocations and attached files (an explicit "delete purchase", one
       transaction); a payment, a deposit and an allocation never on their own (they are voided or reversed instead); a
       supplier only together with ALL its purchases, payments, deposits and allocations (one transaction).
     - The supplier's deposits can never be applied for more than they hold, and an invoice can never be settled for more
       than its total by payments and allocations together. A violation aborts the whole transaction.
     - After any change that touches invoices or the ledger, the whole ledger is checked against the invoices INSIDE
       that transaction (Validation.ledgerProblems): payments + balance carried away can never exceed what an invoice
       asked for. A violation (a balance carried twice, or paid in another window meanwhile) aborts the transaction.
     - A save is only reported as done after the transaction has committed.
     - Every record is validated here before it is written, not only in the forms.
     - Every write checks a revision number, so a window that is out of date cannot overwrite newer data.
       The invoice number is chosen from that same up-to-date data, and the unique invoiceNumber index
       is the last line of defence against two invoices with the same number.
     - Nothing here ever clears the database as error recovery. The only operations that replace data
       are restore() and the first-run migration, and both verify what they wrote before it commits.
     - After EVERY committed change to business data a "commit" event is emitted (see markCommit below). The
       automatic backup file (autobackup.js) listens to it. It is never emitted for a transaction that aborts,
       for a read, or for a write that only touches the meta store (backup bookkeeping, migration notes).
   ========================================================================== */

(function () {
  const V = globalThis.Validation;
  const P = globalThis.Purchases;
  const W = globalThis.Workers;
  const t = (key, params) => I18n.t(key, params);

  const DB_NAME = "invoisy";
  const DB_VERSION = 8;
  const PRODUCTS = "products";
  const INVOICES = "invoices";
  const DEBT_TRANSFERS = "debtTransfers";
  const SETTINGS = "settings";
  const COUNTERS = "counters";
  const META = "meta";
  const SUPPLIERS = "suppliers";
  const PURCHASES = "purchases";
  const SUPPLIER_PAYMENTS = "supplierPayments";
  const ATTACHMENTS = "attachments";
  const SUPPLIER_DEPOSITS = "supplierDeposits";
  const ADVANCE_ALLOCATIONS = "advanceAllocations";
  const WORKERS = "workers";
  const WORKER_TRANSACTIONS = "workerTransactions";
  const RETURNS = "returns";
  const R = () => globalThis.Returns;
  const LEGACY_FILE_STORE = "kv";
  const DATA_STORES = [PRODUCTS, INVOICES, DEBT_TRANSFERS, SETTINGS, COUNTERS];
  const ALL_STORES = [PRODUCTS, INVOICES, SETTINGS, COUNTERS, META, SUPPLIERS, PURCHASES, SUPPLIER_PAYMENTS, ATTACHMENTS, DEBT_TRANSFERS, SUPPLIER_DEPOSITS, ADVANCE_ALLOCATIONS, WORKERS, WORKER_TRANSACTIONS, RETURNS];
  const SETTINGS_KEY = "app";
  const COUNTER_NAME = "invoice";
  const PURCHASE_COUNTER_NAME = "purchase";
  const STATE_KEY = "state";
  const MIGRATION_KEY = "migration";
  const BACKUP_KEY = "backup";
  const MIGRATION_VERSION = 1;
  const MAX_REJECTED_KEPT = 200;

  /* ---------- Commit marking ---------- */

  // The revision in meta/state is moved on by exactly two pieces of code (commitInTx and writeDataset), and
  // every change to business data goes through one of them. They call markCommit(tx, revision); withTx() then
  // emits "commit" once the transaction has really committed. A transaction that aborts never gets that far.
  // A future write that moves the revision on through the same helper is covered without touching anything else.
  const committedRevision = new WeakMap();

  function markCommit(tx, revision) {
    committedRevision.set(tx, revision);
  }

  /* ---------- Errors ---------- */

  // Read at the moment an error is made, so the text is in the language of the moment (see lang/*.js).
  const MSG = {
    get UNAVAILABLE() { return t("db.unavailable"); },
    get BLOCKED() { return t("db.blocked"); },
    get VERSION() { return t("db.version"); },
    get QUOTA() { return t("db.quota"); },
    get CONFLICT() { return t("db.conflict"); },
    get CONSTRAINT() { return t("db.constraint"); },
    get CLOSED() { return t("db.closed"); },
    get ABORTED() { return t("db.aborted"); },
    get MIGRATION_UNREADABLE() { return t("db.migrationUnreadable"); },
  };

  class DbError extends Error {
    constructor(code, message, options) {
      super(message);
      this.name = "DbError";
      this.code = code;
      this.cause = options && options.cause;
      this.problems = (options && options.problems) || [];
    }
  }

  // Turns whatever IndexedDB threw into a DbError with a message a person can act on.
  function wrapError(e, phase) {
    if (e instanceof DbError) return e;
    const name = e && e.name;
    const detail = e && e.message ? ` (${e.message})` : "";
    if (name === "QuotaExceededError" || (e && e.code === 22 && name !== "NotFoundError")) return new DbError("QUOTA", MSG.QUOTA, { cause: e });
    if (name === "ConstraintError") return new DbError("CONSTRAINT", MSG.CONSTRAINT, { cause: e });
    if (name === "VersionError") return new DbError("VERSION", MSG.VERSION, { cause: e });
    if (phase === "open" || name === "SecurityError" || name === "NotSupportedError") return new DbError("UNAVAILABLE", MSG.UNAVAILABLE + detail, { cause: e });
    if (name === "InvalidStateError" || name === "TransactionInactiveError") return new DbError("CLOSED", MSG.CLOSED, { cause: e });
    return new DbError("ABORTED", MSG.ABORTED + detail, { cause: e });
  }

  /* ---------- Small IndexedDB helpers ---------- */

  function req(request) {
    return new Promise((resolve, reject) => {
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);   // not handled here, so the transaction still aborts
    });
  }

  // Used when the browser gives no reason for an abort. Plain Error, so it needs no browser-only class.
  function abortedError() {
    const e = new Error("The transaction was aborted.");
    e.name = "AbortError";
    return e;
  }

  function transactionDone(tx) {
    return new Promise((resolve, reject) => {
      // A failed request aborts the transaction. Browsers report why in tx.error; the request's own
      // error is remembered as well so the reason is never lost.
      let requestError = null;
      tx.onerror = (event) => { requestError = (event && event.target && event.target.error) || requestError; };
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(tx.error || requestError || abortedError());
    });
  }

  // Runs inside the version change transaction, so it happens completely or not at all. Request callbacks only: the
  // transaction must never be left waiting on anything else.
  function unifyReturnNumbers(tx) {
    const counters = tx.objectStore(COUNTERS);
    tx.objectStore(RETURNS).getAll().onsuccess = (e1) => {
      const returns = e1.target.result;
      tx.objectStore(INVOICES).getAll().onsuccess = (e2) => {
        const invoices = e2.target.result;
        counters.get(COUNTER_NAME).onsuccess = (e3) => {
          const stored = e3.target.result ? e3.target.result.value : 0;
          const changed = globalThis.Returns.unifyNumbers({ returns, invoices }, stored);
          for (const r of changed.returns) tx.objectStore(RETURNS).put(r);
          for (const inv of changed.invoices) tx.objectStore(INVOICES).put(inv);
          if (changed.returns.length) counters.put({ name: COUNTER_NAME, value: changed.counter });
          counters.delete("return");   // the separate RET counter is retired
        };
      };
    };
  }

  function upgradeSchema(db, tx, oldVersion) {
    if (oldVersion < 2) {
      // Version 1 only had "kv" (the remembered data-file handle). It is kept as it is.
      const products = db.createObjectStore(PRODUCTS, { keyPath: "id" });
      products.createIndex("sku", "sku");
      products.createIndex("name", "name");
      const invoices = db.createObjectStore(INVOICES, { keyPath: "id" });
      invoices.createIndex("invoiceNumber", "invoiceNumber", { unique: true });
      invoices.createIndex("date", "date");
      db.createObjectStore(SETTINGS, { keyPath: "key" });
      db.createObjectStore(COUNTERS, { keyPath: "name" });
      db.createObjectStore(META, { keyPath: "key" });
    }
    if (oldVersion < 3) {
      // Purchases from suppliers. Only NEW stores are created: products, invoices, settings and the counters
      // are not touched, so everything already saved stays exactly as it was.
      const suppliers = db.createObjectStore(SUPPLIERS, { keyPath: "id" });
      suppliers.createIndex("name", "name");
      const purchases = db.createObjectStore(PURCHASES, { keyPath: "id" });
      purchases.createIndex("supplierId", "supplierId");
      purchases.createIndex("invoiceDate", "invoiceDate");
      purchases.createIndex("status", "status");
      // Only purchases that are not cancelled (and have an invoice number / a reference) carry these two fields,
      // so a cancelled purchase's numbers can be used again. They are the last line of defence against duplicates.
      purchases.createIndex("invoiceKey", "invoiceKey", { unique: true });
      purchases.createIndex("refKey", "refKey", { unique: true });
      const payments = db.createObjectStore(SUPPLIER_PAYMENTS, { keyPath: "id" });
      payments.createIndex("purchaseId", "purchaseId");
      payments.createIndex("supplierId", "supplierId");
      payments.createIndex("date", "date");
      const attachments = db.createObjectStore(ATTACHMENTS, { keyPath: "id" });
      attachments.createIndex("purchaseId", "purchaseId");
    }
    if (oldVersion < 4) {
      // The debt-transfer ledger. A new, empty store: no existing record is read, changed or moved, so a database
      // made by an earlier version upgrades without touching a single invoice, product, purchase or payment.
      const transfers = db.createObjectStore(DEBT_TRANSFERS, { keyPath: "id" });
      transfers.createIndex("sourceInvoiceId", "sourceInvoiceId");
      transfers.createIndex("targetInvoiceId", "targetInvoiceId");
    }
    if (oldVersion < 5) {
      // Supplier deposits and the allocations of them to purchases. Two new, empty stores: no existing record is read,
      // changed or moved, so a database made by an earlier version upgrades without touching a single product, invoice,
      // supplier, purchase or payment. Records that predate deposits simply have none.
      const deposits = db.createObjectStore(SUPPLIER_DEPOSITS, { keyPath: "id" });
      deposits.createIndex("supplierId", "supplierId");
      deposits.createIndex("date", "date");
      const allocations = db.createObjectStore(ADVANCE_ALLOCATIONS, { keyPath: "id" });
      allocations.createIndex("supplierId", "supplierId");
      allocations.createIndex("purchaseId", "purchaseId");
      allocations.createIndex("depositId", "depositId");
    }
    if (oldVersion < 6) {
      // Workers and their payroll transactions. Two new, empty stores: nothing already saved is read, changed or moved, so a
      // database made by an earlier version upgrades without touching a single product, invoice, supplier or purchase.
      // Data saved before workers existed simply has none.
      const workers = db.createObjectStore(WORKERS, { keyPath: "id" });
      workers.createIndex("name", "name");
      const workerTransactions = db.createObjectStore(WORKER_TRANSACTIONS, { keyPath: "id" });
      workerTransactions.createIndex("workerId", "workerId");
      workerTransactions.createIndex("date", "date");
    }
    if (oldVersion < 7) {
      // Customer returns. Only a NEW store: nothing already saved is touched.
      db.createObjectStore(RETURNS, { keyPath: "id" }).createIndex("returnNumber", "returnNumber", { unique: true });
    }
    if (oldVersion === 7) unifyReturnNumbers(tx);   // only version 7 can hold RET numbers
    // Later versions: add `if (oldVersion < 7) { ... }` here. Never delete or rewrite existing stores in place.
  }

  /* ---------- Validation of what is about to be written ---------- */

  // `extra` holds the supplier side: { suppliers, purchases, supplierPayments, attachments } (any may be missing).
  function validateRecords(products, invoices, settings, extra) {
    const problems = [];
    const label = (r, fallback) => (r && (r.name || r.invoiceNumber || r.reference || r.id)) || fallback;
    const seenProducts = new Set();
    for (const p of products || []) {
      const why = V.productProblem(p);
      if (why) problems.push(`Product "${label(p, "?")}" ${why}.`);
      else if (seenProducts.has(p.id)) problems.push(`Two products share the id ${p.id}.`);
      else seenProducts.add(p.id);
    }
    const seenInvoices = new Set();
    const seenNumbers = new Set();
    for (const inv of invoices || []) {
      const why = V.invoiceProblem(inv);
      if (why) problems.push(`Invoice "${label(inv, "?")}" ${why}.`);
      else if (seenInvoices.has(inv.id)) problems.push(`Two invoices share the id ${inv.id}.`);
      else if (seenNumbers.has(inv.invoiceNumber)) problems.push(`Two invoices share the number ${inv.invoiceNumber}.`);
      else { seenInvoices.add(inv.id); seenNumbers.add(inv.invoiceNumber); }
    }
    if (settings !== undefined && settings !== null) {
      const why = V.settingsProblem(settings);
      if (why) problems.push(why);
    }
    const x = extra || {};
    const kinds = [
      [x.suppliers, P.supplierProblem, "Supplier"],
      [x.purchases, P.purchaseProblem, "Purchase"],
      [x.supplierPayments, P.paymentProblem, "Supplier payment"],
      [x.attachments, P.attachmentProblem, "Attachment"],
      [x.supplierDeposits, P.depositProblem, "Supplier deposit"],
      [x.advanceAllocations, P.allocationProblem, "Advance allocation"],
      [x.workers, W.workerProblem, "Worker"],
      [x.workerTransactions, W.transactionProblem, "Worker transaction"],
    ];
    for (const [list, check, kind] of kinds) {
      const seen = new Set();
      for (const r of list || []) {
        const why = check(r);
        if (why) problems.push(`${kind} "${label(r, "?")}" ${why}.`);
        else if (seen.has(r.id)) problems.push(`Two records of ${kind.toLowerCase()} share the id ${r.id}.`);
        else seen.add(r.id);
      }
    }
    for (const r of x.returns || []) {
      if (R().recordProblem(r)) problems.push(t("ret.problem.record", { number: label(r, "?") }));
    }
    return problems;
  }

  const putsOf = (changes, key) => (changes && changes[key] && changes[key].put) || undefined;

  // The shape of ledger records. Whether the ledger agrees with the invoices needs the whole dataset, so that is
  // checked inside the transaction (commitInTx) and on restore (see ledgerProblems in validation.js).
  function validateTransfers(transfers) {
    const problems = [];
    const seen = new Set();
    for (const tr of transfers || []) {
      const why = V.transferProblem(tr);
      if (why) problems.push(`Debt transfer "${(tr && tr.id) || "?"}" ${why}.`);
      else if (seen.has(tr.id)) problems.push(`Two debt transfers share the id ${tr.id}.`);
      else seen.add(tr.id);
    }
    return problems;
  }

  function validateChanges(changes) {
    const c = changes || {};
    const problems = validateRecords(c.products && c.products.put, c.invoices && c.invoices.put, c.settings, {
      suppliers: putsOf(c, "suppliers"), purchases: putsOf(c, "purchases"), supplierPayments: putsOf(c, "supplierPayments"), attachments: putsOf(c, "attachments"),
      supplierDeposits: putsOf(c, "supplierDeposits"), advanceAllocations: putsOf(c, "advanceAllocations"),
      workers: putsOf(c, "workers"), workerTransactions: putsOf(c, "workerTransactions"), returns: putsOf(c, "returns"),
    });
    problems.push(...validateTransfers(c.debtTransfers && c.debtTransfers.put));
    if (c.counter && (!Number.isInteger(c.counter.next) || c.counter.next < 0)) problems.push(t("data.badCounter"));
    if (c.purchaseCounter && (!Number.isInteger(c.purchaseCounter.next) || c.purchaseCounter.next < 0)) problems.push(t("db.badPurchaseCounter"));
    return problems;
  }

  function invalid(problems) {
    return new DbError("INVALID", t("db.invalid", { problem: problems[0] }), { problems });
  }

  /* ---------- Changes ---------- */

  function diffList(before, after) {
    const old = new Map(before.map((r) => [r.id, r]));
    const seen = new Set();
    const put = [];
    for (const record of after) {
      seen.add(record.id);
      const previous = old.get(record.id);
      if (!previous || !V.sameValue(previous, record)) put.push(record);
    }
    const remove = before.filter((r) => !seen.has(r.id)).map((r) => r.id);
    return { put, remove };
  }

  // What changed between two copies of { products, invoices, debtTransfers, settings, counter, suppliers,
  // purchases, supplierPayments, supplierDeposits, advanceAllocations, workers, workerTransactions, purchaseCounter }. Only this is written. The supplier lists and debtTransfers may be missing (older callers): they then count as empty.
  // Attached files are not compared (they are not kept in memory): the caller passes them in `after.attachments`
  // as { put: [records], remove: [ids] } and they are written as given.
  function diff(before, after) {
    const att = after.attachments || {};
    return {
      products: diffList(before.products, after.products),
      invoices: diffList(before.invoices, after.invoices),
      debtTransfers: diffList(before.debtTransfers || [], after.debtTransfers || []),
      settings: V.sameValue(before.settings, after.settings) ? null : after.settings,
      counter: after.counter === before.counter ? null : { next: after.counter },
      suppliers: diffList(before.suppliers || [], after.suppliers || []),
      purchases: diffList(before.purchases || [], after.purchases || []),
      supplierPayments: diffList(before.supplierPayments || [], after.supplierPayments || []),
      supplierDeposits: diffList(before.supplierDeposits || [], after.supplierDeposits || []),
      advanceAllocations: diffList(before.advanceAllocations || [], after.advanceAllocations || []),
      workers: diffList(before.workers || [], after.workers || []),
      workerTransactions: diffList(before.workerTransactions || [], after.workerTransactions || []),
      attachments: { put: att.put || [], remove: att.remove || [] },
      returns: diffList(before.returns || [], after.returns || []),
      purchaseCounter: (after.purchaseCounter || 0) === (before.purchaseCounter || 0) ? null : { next: after.purchaseCounter || 0 },
    };
  }

  function isEmptyChange(c) {
    const none = (x) => !x || (!(x.put && x.put.length) && !(x.remove && x.remove.length));
    return none(c.products) && none(c.invoices) && !c.settings && !c.counter &&
      none(c.debtTransfers) && none(c.suppliers) && none(c.purchases) && none(c.supplierPayments) && none(c.attachments) && none(c.supplierDeposits) && none(c.advanceAllocations) && none(c.workers) && none(c.workerTransactions) && !c.purchaseCounter && none(c.returns);
  }

  /* ---------- The database ---------- */

  // create() makes one database connection. The app uses one; tests make as many disposable ones as they like.
  //   options.indexedDB : the IndexedDB factory to use (default: the browser's)
  //   options.name      : database name (default "invoisy")
  //   options.channel   : false to turn off messages to other windows
  function create(options) {
    const opts = options || {};
    const name = opts.name || DB_NAME;
    const instanceId = Math.random().toString(36).slice(2);
    const listeners = { versionchange: [], blocked: [], closed: [], change: [], commit: [] };
    let conn = null;
    let channel = null;

    const emit = (event, payload) => listeners[event].forEach((fn) => { try { fn(payload); } catch { /* a listener must not break the database */ } });
    const nowIso = () => (opts.now ? opts.now() : new Date()).toISOString();

    function factory() {
      if (opts.indexedDB) return opts.indexedDB;
      return typeof indexedDB !== "undefined" ? indexedDB : null;
    }

    function openConnection(idb) {
      return new Promise((resolve, reject) => {
        let request;
        try {
          request = idb.open(name, DB_VERSION);
        } catch (e) {
          reject(e);
          return;
        }
        let upgradeError = null;
        request.onupgradeneeded = (event) => {
          try {
            upgradeSchema(request.result, request.transaction, event.oldVersion);
          } catch (e) {
            upgradeError = e;
            try { request.transaction.abort(); } catch { /* already aborting */ }
          }
        };
        request.onblocked = () => emit("blocked");
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(upgradeError || request.error);
      });
    }

    // Opens the database (creating or upgrading it). Safe to call more than once.
    async function initDatabase() {
      if (conn) return { name, version: conn.version };
      const idb = factory();
      if (!idb) throw new DbError("UNAVAILABLE", MSG.UNAVAILABLE);
      try {
        conn = await openConnection(idb);
      } catch (e) {
        conn = null;
        throw wrapError(e, "open");
      }
      conn.onversionchange = () => { try { conn.close(); } catch { /* ignore */ } conn = null; emit("versionchange"); };
      conn.onclose = () => { conn = null; emit("closed"); };
      if (opts.channel !== false && typeof BroadcastChannel === "function") {
        // Opening again after the connection was lost: the earlier channel would keep delivering every message too.
        if (channel) { try { channel.close(); } catch { /* ignore */ } channel = null; }
        try {
          channel = new BroadcastChannel(name + "-changes");
          channel.onmessage = (event) => {
            const m = event.data;
            if (m && m.type === "changed" && m.origin !== instanceId) emit("change", m);
          };
        } catch { channel = null; }
      }
      return { name, version: conn.version };
    }

    function close() {
      if (channel) { try { channel.close(); } catch { /* ignore */ } channel = null; }
      if (conn) { try { conn.close(); } catch { /* ignore */ } conn = null; }
    }

    function requireConnection() {
      if (!conn) throw new DbError(factory() ? "CLOSED" : "UNAVAILABLE", factory() ? MSG.CLOSED : MSG.UNAVAILABLE);
      return conn;
    }

    // Runs `work` inside one transaction. Resolves only after the transaction has committed.
    // If `work` throws, or any request in it fails, the whole transaction is rolled back.
    async function withTx(storeNames, mode, work) {
      const c = requireConnection();
      let tx;
      try {
        tx = mode === "readwrite" ? c.transaction(storeNames, mode, { durability: "strict" }) : c.transaction(storeNames, mode);
      } catch (e) {
        throw wrapError(e);
      }
      const done = transactionDone(tx);
      done.catch(() => {});   // reported through the await below, never as an unhandled rejection
      let result;
      try {
        result = await work(tx);
      } catch (e) {
        try { tx.abort(); } catch { /* already aborting */ }
        const reason = await done.then(() => null, (err) => err);
        // A failed write aborts the transaction, so the next read in `work` fails with a follow-on
        // AbortError. Report the real reason (for example a duplicate invoice number), not that echo.
        const real = e && e.name === "AbortError" && reason && reason.name !== "AbortError" ? reason : e;
        throw wrapError(real);
      }
      try {
        await done;
      } catch (e) {
        throw wrapError(e);
      }
      // The transaction has committed. If it moved the revision on, tell the listeners (they must not throw:
      // emit() contains any failure, and a committed change is never undone or delayed by a listener).
      if (committedRevision.has(tx)) emit("commit", { revision: committedRevision.get(tx) });
      return result;
    }

    function announce(revision) {
      if (channel) { try { channel.postMessage({ type: "changed", revision, origin: instanceId }); } catch { /* best effort */ } }
    }

    /* -- Reading -- */

    async function getAll(storeName) {
      return withTx([storeName], "readonly", (tx) => req(tx.objectStore(storeName).getAll()));
    }

    async function getById(storeName, id) {
      return withTx([storeName], "readonly", (tx) => req(tx.objectStore(storeName).get(id)));
    }

    async function count(storeName) {
      return withTx([storeName], "readonly", (tx) => req(tx.objectStore(storeName).count()));
    }

    const byCreated = (a, b) => String(a.createdAt).localeCompare(String(b.createdAt)) || String(a.id).localeCompare(String(b.id));

    function assemble(products, invoices, settingsRecord, counterRecord, stateRecord, supplierSide, transfers) {
      const side = supplierSide || {};
      // Invoices come back in the order they were issued (not in id order), as the screens expect.
      const sorted = [...invoices].sort((a, b) => V.invoiceSequence(a.invoiceNumber) - V.invoiceSequence(b.invoiceNumber) || String(a.date).localeCompare(String(b.date)) || String(a.id).localeCompare(String(b.id)));
      // The ledger in the order the debt was carried forward.
      const ledger = [...(transfers || [])].sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)) || String(a.id).localeCompare(String(b.id)));
      const stored = counterRecord ? counterRecord.value : 0;
      const highest = V.highestInvoiceNumber(sorted);
      const state = (stateRecord && stateRecord.value) || { revision: 0, lastSaved: "" };
      return {
        products,
        invoices: sorted,
        debtTransfers: ledger,
        settings: V.normalizeSettings(settingsRecord && settingsRecord.value),
        counter: Math.max(stored, highest, R().highestNumber(side.returns)),
        revision: state.revision,
        lastSaved: state.lastSaved || "",
        suppliers: side.suppliers || [],
        // The two index fields only exist in the database; the app never sees them.
        purchases: (side.purchases || []).map(P.stripKeys),
        supplierPayments: side.supplierPayments || [],
        // Deposits and allocations in the order they were made, so a statement reads the same every time.
        supplierDeposits: [...(side.supplierDeposits || [])].sort(byCreated),
        advanceAllocations: [...(side.advanceAllocations || [])].sort(byCreated),
        // Workers in the order they were registered, their transactions in the order they happened. Older data has none.
        workers: [...(side.workers || [])].sort(byCreated),
        workerTransactions: [...(side.workerTransactions || [])].sort((a, b) => String(a.date).localeCompare(String(b.date)) || byCreated(a, b)),
        returns: [...(side.returns || [])].sort((a, b) => String(a.date).localeCompare(String(b.date)) || String(a.returnNumber).localeCompare(String(b.returnNumber))),
        purchaseCounter: Math.max(side.purchaseCounter || 0, P.highestReference(side.purchases || [])),
      };
    }

    // Everything the application stores, read in ONE transaction so the stores agree with each other.
    // This is what the screens load and what Export Backup writes.
    // The attached supplier-invoice files are large, so the screens do not load them (see getAttachment).
    // Export Backup and the safety copy before a restore pass { withAttachments: true } so nothing is left out.
    async function loadAll(loadOptions) {
      const withAttachments = Boolean(loadOptions && loadOptions.withAttachments);
      return withTx(ALL_STORES, "readonly", async (tx) => {
        const [products, invoices, settingsRecord, counterRecord, stateRecord, suppliers, purchases, supplierPayments, purchaseCounterRecord, attachments, transfers, supplierDeposits, advanceAllocations, workers, workerTransactions, returns] = await Promise.all([
          req(tx.objectStore(PRODUCTS).getAll()),
          req(tx.objectStore(INVOICES).getAll()),
          req(tx.objectStore(SETTINGS).get(SETTINGS_KEY)),
          req(tx.objectStore(COUNTERS).get(COUNTER_NAME)),
          req(tx.objectStore(META).get(STATE_KEY)),
          req(tx.objectStore(SUPPLIERS).getAll()),
          req(tx.objectStore(PURCHASES).getAll()),
          req(tx.objectStore(SUPPLIER_PAYMENTS).getAll()),
          req(tx.objectStore(COUNTERS).get(PURCHASE_COUNTER_NAME)),
          withAttachments ? req(tx.objectStore(ATTACHMENTS).getAll()) : Promise.resolve(null),
          req(tx.objectStore(DEBT_TRANSFERS).getAll()),
          req(tx.objectStore(SUPPLIER_DEPOSITS).getAll()),
          req(tx.objectStore(ADVANCE_ALLOCATIONS).getAll()),
          req(tx.objectStore(WORKERS).getAll()),
          req(tx.objectStore(WORKER_TRANSACTIONS).getAll()),
          req(tx.objectStore(RETURNS).getAll()),
        ]);
        const all = assemble(products, invoices, settingsRecord, counterRecord, stateRecord, {
          suppliers, purchases, supplierPayments, supplierDeposits, advanceAllocations, workers, workerTransactions, purchaseCounter: purchaseCounterRecord ? purchaseCounterRecord.value : 0,
          returns,
        }, transfers);
        if (attachments) all.attachments = attachments;
        return all;
      });
    }

    // The current database revision (0 for a database nothing was ever saved in). Reads one small record.
    async function getRevision() {
      const record = await withTx([META], "readonly", (tx) => req(tx.objectStore(META).get(STATE_KEY)));
      return record && record.value && Number.isInteger(record.value.revision) ? record.value.revision : 0;
    }

    // One attached file (with its data), or all the files of one purchase (with their data).
    async function getAttachment(id) {
      return withTx([ATTACHMENTS], "readonly", (tx) => req(tx.objectStore(ATTACHMENTS).get(id)));
    }

    async function getAttachmentsOf(purchaseId) {
      return withTx([ATTACHMENTS], "readonly", (tx) => req(tx.objectStore(ATTACHMENTS).index("purchaseId").getAll(purchaseId)));
    }

    async function getSettings() {
      const record = await withTx([SETTINGS], "readonly", (tx) => req(tx.objectStore(SETTINGS).get(SETTINGS_KEY)));
      return V.normalizeSettings(record && record.value);
    }

    async function getInvoiceCounter() {
      const record = await withTx([COUNTERS], "readonly", (tx) => req(tx.objectStore(COUNTERS).get(COUNTER_NAME)));
      return record ? record.value : 0;
    }

    // Highest invoice number in use, read from the invoiceNumber index keys only (the invoices are not loaded).
    function highestStoredInvoice(tx) {
      return new Promise((resolve, reject) => {
        let max = 0;
        const cursor = tx.objectStore(INVOICES).index("invoiceNumber").openKeyCursor();
        cursor.onsuccess = () => {
          const c = cursor.result;
          if (!c) { resolve(max); return; }
          max = Math.max(max, V.invoiceSequence(c.key));
          c.continue();
        };
        cursor.onerror = () => reject(cursor.error);
      });
    }

    // The number the next invoice would get. It only LOOKS: it does not reserve the number. The number is
    // really taken when the invoice is saved, in the same transaction (see commitChanges).
    async function getNextInvoiceNumber() {
      return withTx([COUNTERS, INVOICES], "readonly", async (tx) => {
        const [record, highest] = await Promise.all([
          req(tx.objectStore(COUNTERS).get(COUNTER_NAME)),
          highestStoredInvoice(tx),
        ]);
        return V.formatInvoiceNumber(Math.max(record ? record.value : 0, highest) + 1);
      });
    }

    /* -- Writing -- */

    // Runs inside a transaction that already includes every store. Checks the revision, writes the
    // changes, keeps the counter in line with the invoices and moves the revision on.
    async function commitInTx(tx, changes, commitOptions) {
      const meta = tx.objectStore(META);
      const stateRecord = await req(meta.get(STATE_KEY));
      const state = (stateRecord && stateRecord.value) || { revision: 0, lastSaved: "" };
      if (commitOptions.expectedRevision !== undefined && commitOptions.expectedRevision !== state.revision) {
        throw new DbError("CONFLICT", MSG.CONFLICT);
      }

      const productChanges = changes.products || {};
      const invoiceChanges = changes.invoices || {};
      const supplierChanges = changes.suppliers || {};
      const purchaseChanges = changes.purchases || {};
      const paymentChanges = changes.supplierPayments || {};
      const depositChanges = changes.supplierDeposits || {};
      const allocationChanges = changes.advanceAllocations || {};
      const attachmentChanges = changes.attachments || {};
      const workerChanges = changes.workers || {};
      const workerTxChanges = changes.workerTransactions || {};
      const products = tx.objectStore(PRODUCTS);
      const invoices = tx.objectStore(INVOICES);
      const transferChanges = changes.debtTransfers || {};
      const transfers = tx.objectStore(DEBT_TRANSFERS);

      const removedTouch = await guardSupplierSide(tx, { supplierChanges, purchaseChanges, paymentChanges, depositChanges, allocationChanges });
      // A worker is never deleted (the history of what the shop paid and advanced can not be lost): it is set inactive.
      if ((workerChanges.remove || []).length) throw invalid([t("db.cannotDeleteWorker")]);

      // The administrator correcting an invoice or a return says so (commitOptions.correction): recorded history may then be
      // rewritten. Every other write (a sale, a payment, a collection, a settlement) is held to the rules below. This is the one
      // place where a role could later be required. The totals, debt and return checks further down apply to every write.
      const correction = commitOptions.correction === true;

      // While an invoice STAYS, its delivery log (goods handed over in several steps) only ever grows, an invoice can not
      // become "partly delivered" after it was sold, and a cancelled sale saved by an earlier version can not be changed back,
      // cancelled or refunded a second time. Removing an invoice is the administrator's rollback (script.js, rollbackInvoice):
      // the invoice, its stock and its refund record are one change, so the database accepts it for every invoice.
      for (const inv of correction ? [] : invoiceChanges.put || []) {
        const stored = await req(invoices.get(inv.id));
        const why = stored && (V.deliveryHistoryProblem(stored, inv) || V.cancellationHistoryProblem(stored, inv));
        if (why) throw invalid([`Invoice "${inv.invoiceNumber}" ${why}.`]);
      }

      // A return is never rewritten, and is removed only together with the record of its deletion (settings.rollbackLog),
      // so what was given back to a customer can always be traced.
      const returnChanges = changes.returns || {};
      const returnStore = tx.objectStore(RETURNS);
      for (const id of returnChanges.remove || []) {
        const logged = V.rollbackLogOf(changes.settings).some((e) => e.document === "return" && e.invoiceId === id);
        if (!logged) throw invalid([t("ret.problem.noDelete")]);
        returnStore.delete(id);
      }
      for (const r of returnChanges.put || []) {
        const stored = await req(returnStore.get(r.id));
        if (!correction && stored && R().historyProblem(stored, r)) throw invalid([t("ret.problem.record", { number: r.returnNumber })]);
      }

      for (const id of productChanges.remove || []) products.delete(id);
      for (const p of productChanges.put || []) products.put(p);
      for (const id of invoiceChanges.remove || []) invoices.delete(id);
      for (const inv of invoiceChanges.put || []) invoices.put(V.stripDerived(inv));
      // Removing an invoice also removes the ledger records that carried debt INTO it: that balance can be collected
      // on the older invoice again, so it is never lost and never owed twice. (An invoice whose own balance was carried
      // to a newer one can not be removed: the check below reports it.)
      for (const id of invoiceChanges.remove || []) {
        const keys = await req(transfers.index("targetInvoiceId").getAllKeys(id));
        for (const key of keys) transfers.delete(key);
      }
      for (const id of transferChanges.remove || []) transfers.delete(id);
      for (const tr of transferChanges.put || []) transfers.put(tr);
      if (changes.settings) tx.objectStore(SETTINGS).put({ key: SETTINGS_KEY, value: changes.settings });

      writeSupplierSide(tx, { supplierChanges, purchaseChanges, paymentChanges, depositChanges, allocationChanges, attachmentChanges });
      // The scanned files of a deleted purchase go with it, whether or not the caller listed them.
      for (const id of purchaseChanges.remove || []) {
        const keys = await req(tx.objectStore(ATTACHMENTS).index("purchaseId").getAllKeys(id));
        for (const key of keys) tx.objectStore(ATTACHMENTS).delete(key);
      }
      await checkSupplierLinks(tx, { supplierChanges, purchaseChanges, paymentChanges, depositChanges, allocationChanges, attachmentChanges }, removedTouch);
      // Payroll: transactions are written after their worker, and each one must point at a worker that exists.
      const workerStore = tx.objectStore(WORKERS);
      const workerTxStore = tx.objectStore(WORKER_TRANSACTIONS);
      for (const w of workerChanges.put || []) workerStore.put(w);
      for (const id of workerTxChanges.remove || []) workerTxStore.delete(id);
      for (const x of workerTxChanges.put || []) {
        if (!(await req(workerStore.getKey(x.workerId)))) throw invalid([`Worker transaction "${x.id}" ${t("problem.badWorkerLink")}.`]);
        workerTxStore.put(x);
      }
      // The nothing-owed-twice check. It runs on the data as it will be AFTER this change, inside the same transaction,
      // so a payment recorded in another window a moment ago, or a second carry of the same balance, is caught here.
      const touchesLedger = (invoiceChanges.put || []).length || (invoiceChanges.remove || []).length || (transferChanges.put || []).length || (transferChanges.remove || []).length;
      if (touchesLedger) {
        const carries = (invoiceChanges.put || []).some((inv) => V.carriedLines(inv).length);
        if (carries || (await req(transfers.count())) > 0) {
          const [allInvoices, allTransfers] = await Promise.all([req(invoices.getAll()), req(transfers.getAll())]);
          const problems = V.ledgerProblems(allInvoices, allTransfers);
          if (problems.length) throw invalid(problems);
        }
      }

      // Returns against the invoices as they will be: credit on both sides, never more returned than sold.
      for (const r of returnChanges.put || []) returnStore.put(r);
      const removed = (returnChanges.remove || []).length;
      if (removed || (returnChanges.put || []).length || (invoiceChanges.put || []).length || (invoiceChanges.remove || []).length) {
        const allReturns = await req(returnStore.getAll());
        const hasCredit = (invoiceChanges.put || []).some((inv) => V.creditsOf(inv).length);
        if (allReturns.length || hasCredit || removed) {
          const problems = R().problems(await req(invoices.getAll()), allReturns);
          if (problems.length) throw invalid(problems);
        }
      }

      const counters = tx.objectStore(COUNTERS);
      const counterRecord = await req(counters.get(COUNTER_NAME));
      const stored = counterRecord ? counterRecord.value : 0;
      let next = stored;
      if (changes.counter) {
        if (changes.counter.next < stored) throw invalid([t("db.counterBackwards")]);
        next = changes.counter.next;
      }
      for (const inv of invoiceChanges.put || []) next = Math.max(next, V.invoiceSequence(inv.invoiceNumber));
      next = Math.max(next, R().highestNumber(returnChanges.put));   // returns use the same sequence
      if (next !== stored || !counterRecord) counters.put({ name: COUNTER_NAME, value: next });

      // The purchase reference counter, kept the same way: it only ever goes up.
      const purchaseCounterRecord = await req(counters.get(PURCHASE_COUNTER_NAME));
      const purchaseStored = purchaseCounterRecord ? purchaseCounterRecord.value : 0;
      let purchaseNext = purchaseStored;
      if (changes.purchaseCounter) {
        if (changes.purchaseCounter.next < purchaseStored) throw invalid([t("db.purchaseCounterBackwards")]);
        purchaseNext = changes.purchaseCounter.next;
      }
      for (const p of purchaseChanges.put || []) purchaseNext = Math.max(purchaseNext, P.referenceSequence(p.reference));
      if (purchaseNext !== purchaseStored) counters.put({ name: PURCHASE_COUNTER_NAME, value: purchaseNext });

      const previous = Date.parse(state.lastSaved);
      const lastSaved = new Date(Math.max(Date.parse(nowIso()), Number.isNaN(previous) ? 0 : previous + 1)).toISOString();
      const revision = state.revision + 1;
      meta.put({ key: STATE_KEY, value: { revision, lastSaved } });
      markCommit(tx, revision);
      return { revision, lastSaved, counter: next, purchaseCounter: purchaseNext };
    }

    /* -- The supplier side of a write: what may never happen, checked before anything is written -- */

    // Returns what the removals touch, { suppliers, purchases } (ids), so checkSupplierLinks can re-check their totals after the writes.
    async function guardSupplierSide(tx, { supplierChanges, purchaseChanges, paymentChanges, depositChanges, allocationChanges }) {
      const purchases = tx.objectStore(PURCHASES);
      const payments = tx.objectStore(SUPPLIER_PAYMENTS);
      const depositStore = tx.objectStore(SUPPLIER_DEPOSITS);
      const allocationStore = tx.objectStore(ADVANCE_ALLOCATIONS);
      const removedTouch = { suppliers: new Set(), purchases: new Set() };

      // A payment, a deposit (advance or refund) and an allocation CAN be deleted for good (Purchases.deletePayment /
      // deleteDeposit). What may never happen is a record left pointing at something that is gone:
      //   - a deposit only goes together with every allocation drawn from it;
      //   - an allocation only goes together with the purchase it was applied to, or with its deposit.
      // Whatever a removal touches is checked again after the writes (checkSupplierLinks), inside the same transaction.
      const removingPurchasesNow = new Set(purchaseChanges.remove || []);
      const removingDepositsNow = new Set(depositChanges.remove || []);
      const removingAllocationsNow = new Set(allocationChanges.remove || []);
      for (const id of removingDepositsNow) {
        const stored = await req(depositStore.get(id));
        if (!stored) continue;
        const keys = await req(allocationStore.index("depositId").getAllKeys(id));
        if (keys.some((key) => !removingAllocationsNow.has(key))) throw invalid([t("db.depositHasAllocations")]);
        removedTouch.suppliers.add(stored.supplierId);
      }
      for (const id of removingAllocationsNow) {
        const stored = await req(allocationStore.get(id));
        if (!stored) continue;
        if (!removingPurchasesNow.has(stored.purchaseId) && !removingDepositsNow.has(stored.depositId)) throw invalid([t("db.cannotDeleteAllocation")]);
        if (!removingPurchasesNow.has(stored.purchaseId)) { removedTouch.purchases.add(stored.purchaseId); removedTouch.suppliers.add(stored.supplierId); }
      }

      // A payment can be deleted on its own. When its whole purchase is deleted the payments go with it (checked below).
      const removingPurchases = new Set(purchaseChanges.remove || []);
      const removingPayments = new Set(paymentChanges.remove || []);
      for (const id of removingPayments) {
        const stored = await req(payments.get(id));
        if (stored && !removingPurchases.has(stored.purchaseId)) { removedTouch.purchases.add(stored.purchaseId); removedTouch.suppliers.add(stored.supplierId); }
      }

      // A draft purchase may be deleted. A confirmed or cancelled one is a financial record: it may only be deleted
      // completely, together with every payment made for it, never leaving a payment without its purchase.
      for (const id of removingPurchases) {
        const stored = await req(purchases.get(id));
        if (!stored || stored.status === "draft") continue;
        const paymentKeys = await req(payments.index("purchaseId").getAllKeys(id));
        if (paymentKeys.some((key) => !removingPayments.has(key))) throw invalid([t("db.cannotDeletePurchase")]);
        const allocationKeys = await req(allocationStore.index("purchaseId").getAllKeys(id));
        if (allocationKeys.some((key) => !(allocationChanges.remove || []).includes(key))) throw invalid([t("db.cannotDeletePurchase")]);
      }

      // A supplier is only removed together with everything that belongs to it: every purchase, payment, advance (deposit /
      // refund) and allocation of the supplier must be removed by this same change. One left behind would point at a
      // supplier that no longer exists, so the whole change is refused and nothing is written.
      for (const id of supplierChanges.remove || []) {
        const purchaseKeys = await req(purchases.index("supplierId").getAllKeys(id));
        if (purchaseKeys.some((key) => !removingPurchases.has(key))) throw invalid([t("db.cannotDeleteSupplier")]);
        const paymentKeys = await req(payments.index("supplierId").getAllKeys(id));
        if (paymentKeys.some((key) => !removingPayments.has(key))) throw invalid([t("db.cannotDeleteSupplier")]);
        const depositKeys = await req(depositStore.index("supplierId").getAllKeys(id));
        if (depositKeys.some((key) => !removingDepositsNow.has(key))) throw invalid([t("db.cannotDeleteSupplier")]);
        const allocationKeys = await req(allocationStore.index("supplierId").getAllKeys(id));
        if (allocationKeys.some((key) => !removingAllocationsNow.has(key))) throw invalid([t("db.cannotDeleteSupplier")]);
      }

      const puts = purchaseChanges.put || [];
      const mine = new Map(puts.map((p) => [p.id, P.withKeys(p)]));
      const seenInvoice = new Map();
      const seenRef = new Map();
      for (const keyed of mine.values()) {
        const stored = await req(purchases.get(keyed.id));
        // A confirmed purchase never becomes a draft again.
        if (stored && stored.status !== "draft" && keyed.status === "draft") throw invalid([t("db.purchaseBackToDraft")]);
        if (keyed.status === "cancelled") {
          const active = (await req(payments.index("purchaseId").getAll(keyed.id))).filter((x) => x.status !== "voided");
          const incoming = (paymentChanges.put || []).filter((x) => x.purchaseId === keyed.id);
          const stillActive = active.filter((x) => !incoming.some((y) => y.id === x.id)).length + incoming.filter((x) => x.status !== "voided").length;
          if (stillActive) throw invalid([t("db.cancelWithPayments")]);
          // A cancelled purchase has no advance applied to it: its allocations are reversed in the same change.
          const storedAllocations = (await req(allocationStore.index("purchaseId").getAll(keyed.id))).filter((x) => x.status !== "reversed");
          const incomingAllocations = (allocationChanges.put || []).filter((x) => x.purchaseId === keyed.id);
          const allocationsActive = storedAllocations.filter((x) => !incomingAllocations.some((y) => y.id === x.id)).length + incomingAllocations.filter((x) => x.status !== "reversed").length;
          if (allocationsActive) throw invalid([t("db.cancelWithAllocations")]);
        }
        // Same supplier invoice number twice (or the same internal reference twice) among purchases that count.
        for (const [field, label, seen] of [["invoiceKey", "db.duplicateInvoice", seenInvoice], ["refKey", "db.duplicateReference", seenRef]]) {
          const key = keyed[field];
          if (!key) continue;
          if (seen.has(key)) throw new DbError("CONSTRAINT", t(label, { value: field === "invoiceKey" ? keyed.supplierInvoiceNumber : keyed.reference }));
          seen.set(key, keyed.id);
          const hit = await req(purchases.index(field).get(key));
          if (!hit || hit.id === keyed.id) continue;
          // The other purchase is changed by this same write: only a clash with its NEW state counts.
          const other = mine.get(hit.id);
          if (other && other[field] !== key) continue;
          throw new DbError("CONSTRAINT", t(label, { value: field === "invoiceKey" ? keyed.supplierInvoiceNumber : keyed.reference }));
        }
      }
      return removedTouch;
    }

    function writeSupplierSide(tx, { supplierChanges, purchaseChanges, paymentChanges, depositChanges, allocationChanges, attachmentChanges }) {
      const suppliers = tx.objectStore(SUPPLIERS);
      const allocationStore = tx.objectStore(ADVANCE_ALLOCATIONS);
      const depositStore = tx.objectStore(SUPPLIER_DEPOSITS);
      const purchases = tx.objectStore(PURCHASES);
      const payments = tx.objectStore(SUPPLIER_PAYMENTS);
      const attachments = tx.objectStore(ATTACHMENTS);
      for (const id of purchaseChanges.remove || []) purchases.delete(id);
      for (const id of paymentChanges.remove || []) payments.delete(id);
      for (const id of allocationChanges.remove || []) allocationStore.delete(id);
      for (const id of depositChanges.remove || []) depositStore.delete(id);
      for (const id of supplierChanges.remove || []) suppliers.delete(id);
      for (const s of supplierChanges.put || []) suppliers.put(s);
      // Purchases that carry no unique keys go first, so a cancelled purchase frees its numbers before another uses them.
      const keyed = (purchaseChanges.put || []).map(P.withKeys).sort((a, b) => Number(Boolean(a.invoiceKey || a.refKey)) - Number(Boolean(b.invoiceKey || b.refKey)));
      for (const p of keyed) purchases.put(p);
      for (const pay of paymentChanges.put || []) payments.put(pay);
      for (const x of depositChanges.put || []) depositStore.put(x);
      for (const a of allocationChanges.put || []) allocationStore.put(a);
      for (const id of attachmentChanges.remove || []) attachments.delete(id);
      for (const a of attachmentChanges.put || []) attachments.put(a);
    }

    // After the writes (still inside the transaction): every link must point at something that exists.
    async function checkSupplierLinks(tx, { supplierChanges, purchaseChanges, paymentChanges, depositChanges, allocationChanges, attachmentChanges }, removedTouch) {
      const suppliers = tx.objectStore(SUPPLIERS);
      const purchases = tx.objectStore(PURCHASES);
      const payments = tx.objectStore(SUPPLIER_PAYMENTS);
      const depositStore = tx.objectStore(SUPPLIER_DEPOSITS);
      const allocationStore = tx.objectStore(ADVANCE_ALLOCATIONS);
      for (const p of purchaseChanges.put || []) {
        if ((await req(suppliers.getKey(p.supplierId))) === undefined) throw invalid([t("db.supplierGone")]);
      }
      const touched = new Set();
      for (const pay of paymentChanges.put || []) {
        const purchase = await req(purchases.get(pay.purchaseId));
        if (!purchase) throw invalid([t("db.purchaseGone")]);
        if (purchase.supplierId !== pay.supplierId || (pay.status !== "voided" && purchase.status !== "confirmed")) throw invalid([t("db.paymentPurchase")]);
        touched.add(purchase.id);
      }
      // Deposits and allocations: every link points at something that exists, and for the suppliers and purchases this
      // change touches the numbers still add up (read back from the database, inside this transaction).
      const touchedSuppliers = new Set(removedTouch ? removedTouch.suppliers : []);
      for (const id of removedTouch ? removedTouch.purchases : []) touched.add(id);
      for (const x of depositChanges.put || []) {
        if ((await req(suppliers.getKey(x.supplierId))) === undefined) throw invalid([t("db.supplierGone")]);
        touchedSuppliers.add(x.supplierId);
      }
      for (const a of allocationChanges.put || []) {
        const purchase = await req(purchases.get(a.purchaseId));
        const deposit = await req(depositStore.get(a.depositId));
        if (!purchase) throw invalid([t("db.purchaseGone")]);
        if (!deposit) throw invalid([t("db.depositGone")]);
        if (purchase.supplierId !== a.supplierId || deposit.supplierId !== a.supplierId || deposit.kind === "refund") throw invalid([t("db.allocationSupplier")]);
        if (a.status !== "reversed" && (purchase.status !== "confirmed" || deposit.status === "voided")) throw invalid([t("db.allocationState")]);
        touched.add(purchase.id);
        touchedSuppliers.add(a.supplierId);
      }
      // A purchase changed in this write that has advance applied to it is checked too (only those, so a purchase saved
      // by an earlier version is never refused for something this change did not touch).
      for (const p of purchaseChanges.put || []) {
        if ((await req(allocationStore.index("purchaseId").count(p.id))) > 0) touched.add(p.id);
      }
      // Payments and advance applied to a purchase can never add up to more than the purchase total.
      for (const id of touched) {
        const purchase = await req(purchases.get(id));
        if (!purchase) continue;
        const active = (await req(payments.index("purchaseId").getAll(id))).filter((x) => x.status !== "voided");
        const used = (await req(allocationStore.index("purchaseId").getAll(id))).filter((x) => x.status !== "reversed");
        const paid = V.round2(active.reduce((sum, x) => sum + x.amount, 0) + used.reduce((sum, x) => sum + x.amount, 0));
        if (paid > V.round2(purchase.total) + 0.01) throw invalid([t("db.paymentOver")]);
      }
      // A supplier can never have more applied than was deposited (refunds included), and a deposit can never be applied for more than it holds.
      for (const id of touchedSuppliers) {
        const deposits = (await req(depositStore.index("supplierId").getAll(id))).filter((x) => x.status !== "voided");
        const used = (await req(allocationStore.index("supplierId").getAll(id))).filter((x) => x.status !== "reversed");
        const given = deposits.filter((x) => x.kind !== "refund").reduce((sum, x) => sum + x.amount, 0);
        const back = deposits.filter((x) => x.kind === "refund").reduce((sum, x) => sum + x.amount, 0);
        const applied = used.reduce((sum, x) => sum + x.amount, 0);
        if (V.round2(given - back - applied) < -0.01) throw invalid([t("db.advanceOver")]);
        for (const x of deposits.filter((y) => y.kind !== "refund")) {
          const from = used.filter((a) => a.depositId === x.id).reduce((sum, a) => sum + a.amount, 0);
          if (V.round2(from) > V.round2(x.amount) + 0.01) throw invalid([t("db.advanceOver")]);
        }
        for (const a of used) {
          const deposit = deposits.find((x) => x.id === a.depositId);
          if (!deposit) throw invalid([t("db.allocationState")]);
        }
      }
      for (const a of attachmentChanges.put || []) {
        if ((await req(purchases.getKey(a.purchaseId))) === undefined) throw invalid([t("db.purchaseGone")]);
      }
    }

    // Saves a set of changes as ONE transaction (for example a sale: the invoice, the lower stock of
    // every product sold, and the new counter). Either everything is saved or nothing is.
    //   changes: { products: { put: [], remove: [ids] }, invoices: { put: [], remove: [ids] },
    //              settings: object | null, counter: { next } | null }
    //   commitOptions.expectedRevision: the revision the caller last loaded. If another window has saved
    //              since, nothing is written and a CONFLICT error is thrown.
    async function commitChanges(changes, commitOptions) {
      const problems = validateChanges(changes);
      if (problems.length) throw invalid(problems);
      const result = await withTx(ALL_STORES, "readwrite", (tx) => commitInTx(tx, changes || {}, commitOptions || {}));
      announce(result.revision);
      return result;
    }

    function dataStoreCheck(storeName) {
      if (storeName !== PRODUCTS && storeName !== INVOICES) throw new DbError("INVALID", t("db.notStore", { store: storeName }));
    }

    // Adds one record. Fails (and saves nothing) if a record with that id already exists.
    async function add(storeName, record) {
      dataStoreCheck(storeName);
      const problems = validateRecords(storeName === PRODUCTS ? [record] : [], storeName === INVOICES ? [record] : []);
      if (problems.length) throw invalid(problems);
      const result = await withTx(ALL_STORES, "readwrite", async (tx) => {
        const existing = await req(tx.objectStore(storeName).getKey(record.id));
        if (existing !== undefined) throw new DbError("CONSTRAINT", MSG.CONSTRAINT);
        return commitInTx(tx, { [storeName]: { put: [record] } }, {});
      });
      announce(result.revision);
      return result;
    }

    // Replaces one existing record. Fails (and saves nothing) if there is no record with that id.
    async function update(storeName, record) {
      dataStoreCheck(storeName);
      const problems = validateRecords(storeName === PRODUCTS ? [record] : [], storeName === INVOICES ? [record] : []);
      if (problems.length) throw invalid(problems);
      const result = await withTx(ALL_STORES, "readwrite", async (tx) => {
        const existing = await req(tx.objectStore(storeName).getKey(record.id));
        if (existing === undefined) throw new DbError("INVALID", t("db.recordGone"));
        return commitInTx(tx, { [storeName]: { put: [record] } }, {});
      });
      announce(result.revision);
      return result;
    }

    async function remove(storeName, id) {
      dataStoreCheck(storeName);
      const result = await withTx(ALL_STORES, "readwrite", (tx) => commitInTx(tx, { [storeName]: { remove: [id] } }, {}));
      announce(result.revision);
      return result;
    }

    async function saveSettings(settings) {
      return commitChanges({ settings });
    }

    /* -- Replacing the whole dataset: restore and first-run migration -- */

    function writeDataset(tx, data, counter, state, purchaseCounter) {
      const products = tx.objectStore(PRODUCTS);
      const invoices = tx.objectStore(INVOICES);
      const transfers = tx.objectStore(DEBT_TRANSFERS);
      products.clear();
      invoices.clear();
      transfers.clear();
      for (const p of data.products) products.put(p);
      for (const inv of data.invoices) invoices.put(V.stripDerived(inv));
      for (const tr of data.debtTransfers || []) transfers.put(tr);
      tx.objectStore(SETTINGS).put({ key: SETTINGS_KEY, value: data.settings });
      tx.objectStore(COUNTERS).put({ name: COUNTER_NAME, value: counter });
      tx.objectStore(META).put({ key: STATE_KEY, value: state });
      markCommit(tx, state.revision);
      // The supplier side. A dataset without it (an older backup) leaves these stores empty.
      const suppliers = tx.objectStore(SUPPLIERS);
      const purchases = tx.objectStore(PURCHASES);
      const payments = tx.objectStore(SUPPLIER_PAYMENTS);
      const attachments = tx.objectStore(ATTACHMENTS);
      const depositStore = tx.objectStore(SUPPLIER_DEPOSITS);
      const allocationStore = tx.objectStore(ADVANCE_ALLOCATIONS);
      const workerStore = tx.objectStore(WORKERS);
      const workerTxStore = tx.objectStore(WORKER_TRANSACTIONS);
      const returnStore = tx.objectStore(RETURNS);
      for (const store of [suppliers, purchases, payments, attachments, depositStore, allocationStore, workerStore, workerTxStore, returnStore]) store.clear();
      for (const r of data.returns || []) returnStore.put(r);
      for (const w of data.workers || []) workerStore.put(w);
      for (const x of data.workerTransactions || []) workerTxStore.put(x);
      for (const s of data.suppliers || []) suppliers.put(s);
      for (const p of (data.purchases || []).map(P.withKeys)) purchases.put(p);
      for (const pay of data.supplierPayments || []) payments.put(pay);
      for (const x of data.supplierDeposits || []) depositStore.put(x);
      for (const a of data.advanceAllocations || []) allocationStore.put(a);
      for (const a of data.attachments || []) attachments.put(a);
      if (purchaseCounter > 0) tx.objectStore(COUNTERS).put({ name: PURCHASE_COUNTER_NAME, value: purchaseCounter });
    }

    // Reads back, inside the same transaction, what was just written. If anything differs the
    // transaction is aborted by the caller, so a bad write never commits.
    async function verifyDataset(tx, data, counter, purchaseCounter) {
      const [products, invoices, settingsRecord, counterRecord, suppliers, purchases, payments, attachments, purchaseCounterRecord, transfers, deposits, allocations, workers, workerTransactions, returns] = await Promise.all([
        req(tx.objectStore(PRODUCTS).getAll()),
        req(tx.objectStore(INVOICES).getAll()),
        req(tx.objectStore(SETTINGS).get(SETTINGS_KEY)),
        req(tx.objectStore(COUNTERS).get(COUNTER_NAME)),
        req(tx.objectStore(SUPPLIERS).getAll()),
        req(tx.objectStore(PURCHASES).getAll()),
        req(tx.objectStore(SUPPLIER_PAYMENTS).getAll()),
        req(tx.objectStore(ATTACHMENTS).getAll()),
        req(tx.objectStore(COUNTERS).get(PURCHASE_COUNTER_NAME)),
        req(tx.objectStore(DEBT_TRANSFERS).getAll()),
        req(tx.objectStore(SUPPLIER_DEPOSITS).getAll()),
        req(tx.objectStore(ADVANCE_ALLOCATIONS).getAll()),
        req(tx.objectStore(WORKERS).getAll()),
        req(tx.objectStore(WORKER_TRANSACTIONS).getAll()),
        req(tx.objectStore(RETURNS).getAll()),
      ]);
      const fail = (what) => new DbError("VERIFY", t("db.verifyFailed", { what: t("db.what." + what) }));
      if (products.length !== data.products.length) throw fail("products");
      if (invoices.length !== data.invoices.length) throw fail("invoices");
      const wantedTransfers = data.debtTransfers || [];
      if (transfers.length !== wantedTransfers.length) throw fail("transfers");
      const transferById = new Map(transfers.map((tr) => [tr.id, tr]));
      for (const tr of wantedTransfers) if (!V.sameValue(transferById.get(tr.id), tr)) throw fail("transfer");
      const byId = new Map(products.map((p) => [p.id, p]));
      for (const p of data.products) if (!V.sameValue(byId.get(p.id), p)) throw fail("product");
      const invById = new Map(invoices.map((i) => [i.id, i]));
      for (const inv of data.invoices) if (!V.sameValue(invById.get(inv.id), V.stripDerived(inv))) throw fail("invoice");
      if (!settingsRecord || !V.sameValue(settingsRecord.value, data.settings)) throw fail("settings");
      if (!counterRecord || counterRecord.value !== counter) throw fail("counter");

      const sides = [
        ["suppliers", suppliers, data.suppliers || [], (x) => x],
        ["purchases", purchases, data.purchases || [], P.stripKeys],
        ["supplierPayments", payments, data.supplierPayments || [], (x) => x],
        ["supplierDeposits", deposits, data.supplierDeposits || [], (x) => x],
        ["advanceAllocations", allocations, data.advanceAllocations || [], (x) => x],
        ["workers", workers, data.workers || [], (x) => x],
        ["workerTransactions", workerTransactions, data.workerTransactions || [], (x) => x],
        ["attachments", attachments, data.attachments || [], (x) => x],
        ["returns", returns, data.returns || [], (x) => x],
      ];
      for (const [what, stored, wanted, clean] of sides) {
        if (stored.length !== wanted.length) throw fail(what);
        const storedById = new Map(stored.map((r) => [r.id, r]));
        for (const r of wanted) if (!V.sameValue(clean(storedById.get(r.id)), r)) throw fail(what);
      }
      if ((purchaseCounterRecord ? purchaseCounterRecord.value : 0) !== purchaseCounter) throw fail("purchaseCounter");
    }

    // Replaces ALL products, invoices, settings and the supplier side with a validated backup, as ONE transaction.
    // Validation failure, a write error or a verification mismatch all roll back to the data as it was.
    // The invoice counter and the purchase reference counter never go backwards, so numbers that were already
    // issued are never reused.
    //   data: the `data` from Validation.parseBackup()
    async function restore(data, restoreOptions) {
      const extra = {
        suppliers: data.suppliers, purchases: data.purchases, supplierPayments: data.supplierPayments, attachments: data.attachments,
        supplierDeposits: data.supplierDeposits, advanceAllocations: data.advanceAllocations,
        workers: data.workers, workerTransactions: data.workerTransactions, returns: data.returns,
      };
      const problems = validateRecords(data.products, data.invoices, data.settings, extra);
      problems.push(...validateTransfers(data.debtTransfers));
      if (!problems.length) problems.push(...P.linkProblems(extra, { checkAttachmentData: true }));
      if (!problems.length) problems.push(...W.linkProblems(extra));
      // The ledger has to agree with the invoices it points at, or a balance could be owed twice after the restore.
      if (!problems.length) problems.push(...V.ledgerProblems(data.invoices, data.debtTransfers || []));
      if (!problems.length) problems.push(...R().problems(data.invoices, data.returns || []));
      if (problems.length) throw invalid(problems);
      const expected = restoreOptions && restoreOptions.expectedRevision;
      const result = await withTx(ALL_STORES, "readwrite", async (tx) => {
        const [stateRecord, counterRecord, purchaseCounterRecord] = await Promise.all([
          req(tx.objectStore(META).get(STATE_KEY)),
          req(tx.objectStore(COUNTERS).get(COUNTER_NAME)),
          req(tx.objectStore(COUNTERS).get(PURCHASE_COUNTER_NAME)),
        ]);
        const state = (stateRecord && stateRecord.value) || { revision: 0, lastSaved: "" };
        if (expected !== undefined && expected !== state.revision) throw new DbError("CONFLICT", MSG.CONFLICT);
        let counter = Math.max(counterRecord ? counterRecord.value : 0, data.counter || 0, V.highestInvoiceNumber(data.invoices), R().highestNumber(data.returns));
        // A backup made with RET numbers is brought to the shared sequence on the way in, above every number already issued.
        let incoming = data;
        if ((data.returns || []).some(R().isLegacy)) {
          incoming = { ...data, returns: structuredClone(data.returns), invoices: structuredClone(data.invoices) };
          counter = R().unifyNumbers(incoming, counter).counter;
        }
        const purchaseCounter = Math.max(purchaseCounterRecord ? purchaseCounterRecord.value : 0, data.purchaseCounter || 0, P.highestReference(data.purchases || []));
        const next = { revision: state.revision + 1, lastSaved: nowIso() };
        writeDataset(tx, incoming, counter, next, purchaseCounter);
        await verifyDataset(tx, incoming, counter, purchaseCounter);
        return { ...next, counter, purchaseCounter };
      });
      // After the commit, read it all back once more through a fresh transaction.
      const after = await loadAll({ withAttachments: true });
      const same = after.products.length === data.products.length && after.invoices.length === data.invoices.length && after.debtTransfers.length === (data.debtTransfers || []).length && after.counter === result.counter &&
        after.suppliers.length === (data.suppliers || []).length && after.purchases.length === (data.purchases || []).length &&
        after.supplierPayments.length === (data.supplierPayments || []).length && after.attachments.length === (data.attachments || []).length &&
        after.supplierDeposits.length === (data.supplierDeposits || []).length && after.advanceAllocations.length === (data.advanceAllocations || []).length &&
        after.workers.length === (data.workers || []).length && after.workerTransactions.length === (data.workerTransactions || []).length &&
        after.returns.length === (data.returns || []).length;
      if (!same) throw new DbError("VERIFY", t("db.restoreVerify"));
      announce(result.revision);
      return {
        ...result,
        counts: {
          products: after.products.length, invoices: after.invoices.length, suppliers: after.suppliers.length,
          purchases: after.purchases.length, supplierPayments: after.supplierPayments.length, attachments: after.attachments.length,
          ...(after.supplierDeposits.length ? { supplierDeposits: after.supplierDeposits.length } : {}),
          ...(after.advanceAllocations.length ? { advanceAllocations: after.advanceAllocations.length } : {}),
          ...(after.workers.length ? { workers: after.workers.length } : {}),
          ...(after.workerTransactions.length ? { workerTransactions: after.workerTransactions.length } : {}),
          ...(after.returns.length ? { returns: after.returns.length } : {}),
        },
      };
    }

    /* -- Small settings kept next to the data (no effect on the business data) -- */

    async function getMeta(key) {
      const record = await withTx([META], "readonly", (tx) => req(tx.objectStore(META).get(key)));
      return record ? record.value : null;
    }

    async function setMeta(key, value) {
      return withTx([META], "readwrite", (tx) => { tx.objectStore(META).put({ key, value }); });
    }

    async function getBackupInfo() {
      const record = (await getMeta(BACKUP_KEY)) || {};
      return {
        lastBackupAt: record.lastBackupAt || null,
        lastBackupFile: record.lastBackupFile || "",
        lastBackupCounts: record.lastBackupCounts || null,
        intervalDays: Number.isInteger(record.intervalDays) ? record.intervalDays : V.DEFAULT_BACKUP_DAYS,
      };
    }

    // Called only after a backup file was successfully prepared and handed to the browser to download.
    async function recordBackup(info) {
      if (!V.isDate(info && info.at)) throw invalid([t("db.badBackupDate")]);
      const current = await getBackupInfo();
      await setMeta(BACKUP_KEY, { ...current, lastBackupAt: info.at, lastBackupFile: String(info.fileName || ""), lastBackupCounts: info.counts || null });
    }

    async function setBackupInterval(days) {
      if (!Number.isInteger(days) || days < 1 || days > 365) throw invalid([t("db.badInterval")]);
      const current = await getBackupInfo();
      await setMeta(BACKUP_KEY, { ...current, intervalDays: days });
    }

    /* -- Migration from the browser storage older versions used -- */

    async function legacyFileName() {
      const c = requireConnection();
      if (!c.objectStoreNames.contains(LEGACY_FILE_STORE)) return "";
      try {
        return await withTx([LEGACY_FILE_STORE], "readonly", async (tx) => {
          const handle = await req(tx.objectStore(LEGACY_FILE_STORE).get("dataFile"));
          return handle && typeof handle.name === "string" ? handle.name : "";
        });
      } catch {
        return "";
      }
    }

    // Entries that could not be used are kept, as they were stored, in the migration record. Very long
    // text is shortened here; the full text is still in the old browser copy, which is never deleted.
    function sanitizeRejected(rejected) {
      const limit = 100000;
      return rejected.slice(0, MAX_REJECTED_KEPT).map((r) => ({
        kind: r.kind,
        index: r.index,
        reason: r.reason,
        raw: typeof r.raw === "string" && r.raw.length > limit ? r.raw.slice(0, limit) + " [shortened: the full text is still in the old browser copy]" : r.raw,
      }));
    }

    // First start after the update: moves what older versions saved in localStorage into this database.
    //   legacyStorage: window.localStorage (only ever READ here)
    // Returns { status, record }. status is one of:
    //   "already"            the migration was done before; nothing happens (so it never runs twice)
    //   "nothing-to-migrate" no older data (or only an empty install); the marker is recorded
    //   "migrated"           the older data was copied, verified, and committed together with the marker
    //   "conflict"           the database already had data AND older data exists. The database wins, the
    //                        older data is left untouched and nothing is merged or guessed.
    // The older data is never deleted here. If it can not be read at all, an error is thrown and no
    // marker is written, so the next start tries again.
    async function migrateLegacy(legacyStorage) {
      requireConnection();
      const existing = await getMeta(MIGRATION_KEY);
      if (existing) return { status: "already", record: existing };

      const legacy = V.readLegacyStorage(legacyStorage);
      if (legacy.unreadable) throw new DbError("MIGRATION", MSG.MIGRATION_UNREADABLE, { problems: legacy.problems });
      const fileName = await legacyFileName();
      const stamp = nowIso();
      const base = {
        version: MIGRATION_VERSION,
        at: stamp,
        source: legacy.source || "none",
        legacyDataFile: fileName,
        legacyRetained: legacy.found,
        rejectedCount: legacy.rejected.length,
        rejected: sanitizeRejected(legacy.rejected),
        problems: legacy.problems.slice(0, 50),
        warnings: legacy.warnings.slice(0, 50),
        notes: legacy.notes.slice(0, 20),
        noticeShown: false,
      };
      const hasLegacyContent = legacy.found && !!legacy.data && (V.hasMeaningfulData(legacy.data) || legacy.rejected.length > 0);

      const result = await withTx(ALL_STORES, "readwrite", async (tx) => {
        // Checked again inside the transaction: another window may have finished the migration meanwhile.
        const marker = await req(tx.objectStore(META).get(MIGRATION_KEY));
        if (marker) return { status: "already", record: marker.value };
        const put = (record) => tx.objectStore(META).put({ key: MIGRATION_KEY, value: record });

        if (!hasLegacyContent) {
          const record = { ...base, status: "nothing-to-migrate", counts: { products: 0, invoices: 0 } };
          put(record);
          return { status: record.status, record };
        }

        const [stateRecord, productCount, invoiceCount, settingsRecord, counterRecord, supplierCount, purchaseCount, paymentCount, depositCount, workerCount] = await Promise.all([
          req(tx.objectStore(META).get(STATE_KEY)),
          req(tx.objectStore(PRODUCTS).count()),
          req(tx.objectStore(INVOICES).count()),
          req(tx.objectStore(SETTINGS).get(SETTINGS_KEY)),
          req(tx.objectStore(COUNTERS).get(COUNTER_NAME)),
          req(tx.objectStore(SUPPLIERS).count()),
          req(tx.objectStore(PURCHASES).count()),
          req(tx.objectStore(SUPPLIER_PAYMENTS).count()),
          req(tx.objectStore(SUPPLIER_DEPOSITS).count()),
          req(tx.objectStore(WORKERS).count()),
        ]);
        const current = {
          products: new Array(productCount),
          invoices: new Array(invoiceCount),
          suppliers: new Array(supplierCount),
          purchases: new Array(purchaseCount),
          supplierPayments: new Array(paymentCount),
          supplierDeposits: new Array(depositCount),
          workers: new Array(workerCount),
          settings: settingsRecord ? settingsRecord.value : null,
          counter: counterRecord ? counterRecord.value : 0,
        };
        const legacyCounts = { products: legacy.data.products.length, invoices: legacy.data.invoices.length };

        if (V.hasMeaningfulData(current)) {
          const record = { ...base, status: "conflict", legacyCounts, counts: { products: productCount, invoices: invoiceCount } };
          put(record);
          return { status: "conflict", record };
        }

        const state = (stateRecord && stateRecord.value) || { revision: 0, lastSaved: "" };
        const next = { revision: state.revision + 1, lastSaved: stamp };
        writeDataset(tx, legacy.data, legacy.data.counter, next, 0);
        await verifyDataset(tx, legacy.data, legacy.data.counter, 0);
        const record = { ...base, status: "migrated", legacyCounts, counts: legacyCounts };
        put(record);
        return { status: "migrated", record };
      });

      if (result.status === "migrated") {
        const after = await loadAll();
        if (after.products.length !== result.record.counts.products || after.invoices.length !== result.record.counts.invoices) {
          throw new DbError("VERIFY", t("db.migrationVerify"));
        }
        announce(after.revision);
      }
      return result;
    }

    async function getMigrationRecord() {
      return getMeta(MIGRATION_KEY);
    }

    // Lets the person start with an empty database when their older data can not be read. The older data
    // stays where it is. Only used after an explicit confirmation.
    async function skipMigration(reason) {
      return withTx(ALL_STORES, "readwrite", async (tx) => {
        const marker = await req(tx.objectStore(META).get(MIGRATION_KEY));
        if (marker) return marker.value;
        const record = { version: MIGRATION_VERSION, at: nowIso(), status: "skipped", source: "none", legacyRetained: true, reason: String(reason || ""), rejected: [], rejectedCount: 0, problems: [], warnings: [], notes: [], counts: { products: 0, invoices: 0 }, noticeShown: true };
        tx.objectStore(META).put({ key: MIGRATION_KEY, value: record });
        return record;
      });
    }

    async function updateMigrationRecord(patch) {
      const record = await getMeta(MIGRATION_KEY);
      if (!record) return null;
      const next = { ...record, ...patch };
      await setMeta(MIGRATION_KEY, next);
      return next;
    }

    // Removes the old browser copy (the entries older versions saved in localStorage). Allowed only when
    // that data is safe elsewhere: it was migrated AND a backup file has been exported, or it was
    // not migrated (conflict) AND a copy of it was downloaded.
    async function removeLegacyData(legacyStorage) {
      const record = await getMigrationRecord();
      const backup = await getBackupInfo();
      const safe = record && ((record.status === "migrated" && backup.lastBackupAt) || (record.status === "conflict" && record.legacyCopyDownloadedAt));
      if (!safe) throw invalid([t("db.removeNotAllowed")]);
      for (const key of [V.MIRROR_KEY, ...V.LEGACY_KEYS]) legacyStorage.removeItem(key);
      await updateMigrationRecord({ legacyRetained: false, legacyRemovedAt: nowIso() });
    }

    return {
      name, DbError,
      initDatabase, close,
      on(event, fn) { if (listeners[event]) listeners[event].push(fn); },
      getAll, getById, count, add, update, remove,
      loadAll, getAttachment, getAttachmentsOf, getRevision, getSettings, saveSettings, getInvoiceCounter, getNextInvoiceNumber,
      commitChanges, restore,
      getMeta, setMeta, getBackupInfo, recordBackup, setBackupInterval,
      migrateLegacy, getMigrationRecord, skipMigration, updateMigrationRecord, removeLegacyData,
    };
  }

  globalThis.InvoisyDB = {
    DB_NAME, DB_VERSION, STORES: { PRODUCTS, INVOICES, SETTINGS, COUNTERS, META, SUPPLIERS, PURCHASES, SUPPLIER_PAYMENTS, ATTACHMENTS, DEBT_TRANSFERS, SUPPLIER_DEPOSITS, ADVANCE_ALLOCATIONS, WORKERS, WORKER_TRANSACTIONS, RETURNS }, DATA_STORES, ALL_STORES,
    DbError, MSG, create, diff, isEmptyChange, validateChanges,
  };
})();

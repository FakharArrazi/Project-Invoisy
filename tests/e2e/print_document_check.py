"""Real-browser check of the print choice: Bon de livraison / Facture / Les deux.

Optional and manual (NOT part of `npm test`; needs a browser):
    pip install playwright && playwright install chromium
    python3 tests/e2e/print_document_check.py
Brand new browser profile and disposable IndexedDB: no real business data is touched. Screenshots and PDFs go to SHOTS
(a temporary folder by default).
"""
import os, re, sys, tempfile
from pathlib import Path
from playwright.sync_api import sync_playwright

URL = os.environ.get("INVOISY_URL") or (Path(__file__).resolve().parents[2] / "index.html").as_uri()
OUT = Path(os.environ.get("SHOTS") or tempfile.mkdtemp())
problems = []

def check(cond, label):
    print(("PASS " if cond else "FAIL ") + label)
    if not cond:
        problems.append(label)

# window.print stand-in: does what the browser does around the dialog. With __hold the pages stay as built, for page.pdf().
STUB = """window.__prints = 0; window.print = () => { window.__prints++; window.dispatchEvent(new Event('beforeprint'));
  if (!window.__hold) window.dispatchEvent(new Event('afterprint')); };"""

# Every built page: its title, and the position of everything on it except the title text itself.
MEASURE = """() => [...document.querySelectorAll('#invoicePages .inv-page')].map((pg) => {
  const o = pg.getBoundingClientRect();
  const box = (el) => { const r = el.getBoundingClientRect(); return [el.className, Math.round(r.x - o.x), Math.round(r.y - o.y), Math.round(r.width), Math.round(r.height)].join(' '); };
  const title = pg.querySelector('.inv-title span');
  const cont = pg.querySelector('.inv-cont-title');
  const side = pg.querySelector('.inv-title');
  const t = title && title.getBoundingClientRect(), s = side && side.getBoundingClientRect();
  return { title: title ? title.textContent : cont.textContent,
    fits: !title || (title.scrollWidth <= title.clientWidth + 1 && t.bottom <= s.bottom + 1),
    geometry: [...pg.querySelectorAll('*')].filter((e) => !e.closest('.inv-title span') && !e.closest('.inv-cont-head')).map(box),
    text: pg.innerText.replace(title ? title.innerText : cont.innerText, '') };
})"""

def measure(page):
    page.emulate_media(media="print")
    result = page.evaluate(MEASURE)
    page.emulate_media(media="screen")
    return result

def print_via(page, open_dialog, choice):
    """Prints through the question. "both" ticks two documents: two print jobs, the second after "next document"."""
    before = page.evaluate("window.__prints")
    open_dialog()
    page.wait_for_selector("#printDocDialog[open]")
    check(page.is_checked("#printDocDelivery"), "the delivery note is preselected")
    if choice in ("delivery", "invoice"):
        page.check({"delivery": "#printDocDelivery", "invoice": "#printDocInvoice"}[choice])
        if choice == "invoice":
            page.uncheck("#printDocDelivery")
    else:
        page.check("#printDocInvoice")
    page.click("#printDocConfirm")
    page.wait_for_function("(n) => window.__prints === n + 1", arg=before)
    first = measure(page)
    if choice != "both":
        return first
    page.evaluate("window.dispatchEvent(new Event('afterprint'))")
    page.wait_for_selector("#printNextDialog[open]")
    page.click("#printNextPrint")
    page.wait_for_function("(n) => window.__prints === n + 2", arg=before)
    return first + measure(page)

def stored(page):
    return page.evaluate("""async () => { const name = (await indexedDB.databases())[0].name;
      const db = await new Promise((ok) => { const r = indexedDB.open(name); r.onsuccess = () => ok(r.result); });
      const rows = await new Promise((ok) => { const r = db.transaction('invoices').objectStore('invoices').getAll(); r.onsuccess = () => ok(r.result); });
      db.close(); return JSON.stringify(rows); }""")

def custom_line(page, n):
    page.click("#addCustomItem")
    page.fill("#customName", f"Article {n}")
    page.fill("#customQty", "2")
    page.fill("#customUnit", "Sac")
    page.fill("#customPrice", "150")
    page.click("#customConfirm")

with sync_playwright() as p:
    browser = p.chromium.launch()
    page = browser.new_context(viewport={"width": 1280, "height": 900}).new_page()
    page.add_init_script(STUB)
    errors = []
    page.on("console", lambda m: errors.append(m.text) if m.type == "error" else None)
    page.on("pageerror", lambda e: errors.append(str(e)))
    page.on("dialog", lambda d: d.accept())
    page.goto(URL)
    page.click('.nav-btn[data-view="settings"]')
    page.wait_for_function("document.getElementById('dataState').textContent === 'Ready'")
    page.select_option("#sLanguage", "fr")

    def sale(lines):
        page.click('.nav-btn[data-view="sell"]')
        for n in range(1, lines + 1):
            custom_line(page, n)
        page.fill("#amountPaid", "100")
        page.click("#completeSale")
        page.wait_for_selector("#saleDoneDialog[open]")

    # 1. A new sale, printed from the "sale completed" dialog.
    sale(2)
    pages = print_via(page, lambda: page.click("#saleDonePrint"), "delivery")
    check([x["title"] for x in pages] == ["BON DE LIVRAISON"], "sale dialog: delivery note")

    # 2. A long (multi-page) sale.
    page.click('.nav-btn[data-view="sell"]')
    sale(40)
    page.click("#saleDoneLater")
    before = stored(page)

    def row_print(number):
        def go():
            page.click('.nav-btn[data-view="invoices"]')
            page.click(f'#invoiceBody tr:has-text("{number}") button[data-action="print"]')
        return go

    for paper in ("A4", "A5"):
        page.click('.nav-btn[data-view="settings"]')
        page.check(f"#paper{paper}")
        page.wait_for_function(f"document.documentElement.dataset.paper === '{paper.lower()}'")
        for number in ("INV-000001", "INV-000002"):
            d = print_via(page, row_print(number), "delivery")
            f = print_via(page, row_print(number), "invoice")
            b = print_via(page, row_print(number), "both")
            n = len(d)
            label = f"{paper} {number} ({n} page(s))"
            check(d[0]["title"] == "BON DE LIVRAISON" and f[0]["title"] == "FACTURE", label + ": titles")
            check(len(f) == n and len(b) == 2 * n, label + ": both has twice the pages")
            check([x["title"] for x in b] == [x["title"] for x in d + f], label + ": delivery note first, then invoice")
            check(all(x["fits"] for x in b), label + ": the title fits its box")
            check([x["geometry"] for x in d] == [x["geometry"] for x in f], label + ": identical positions and sizes")
            check([x["text"] for x in d] == [x["text"] for x in f], label + ": identical text apart from the title")
        check(n > 1, paper + ": the long invoice really runs over several pages")
        # A real PDF of one job: one sheet per built page, nothing blank in between.
        page.evaluate("window.__hold = true")
        one = print_via(page, row_print("INV-000001"), "invoice")
        page.emulate_media(media="print")
        pdf = page.pdf(prefer_css_page_size=True, print_background=True)
        page.emulate_media(media="screen")
        (OUT / f"one-{paper}.pdf").write_bytes(pdf)
        check(len(re.findall(rb"/Type\s*/Page\b", pdf)) == len(one) == 1, paper + ": the PDF has exactly the document's page")
        page.evaluate("window.__hold = false; window.dispatchEvent(new Event('afterprint'))")

    # 3. The other entry points, on the saved invoice.
    def view_first():
        page.click('.nav-btn[data-view="invoices"]')
        page.click('#invoiceBody tr:has-text("INV-000001") button[data-action="pay"]')
        page.wait_for_selector("#printBtn", state="visible")
    view_first()
    preview = page.inner_text("#invoice")
    check("BON DE LIVRAISON" in preview and "FACTURE\n" not in preview, "the preview shows the delivery note")
    check(print_via(page, lambda: page.click("#printBtn"), "invoice")[0]["title"] == "FACTURE", "preview button: invoice")
    check(print_via(page, lambda: page.keyboard.press("Control+p"), "invoice")[0]["title"] == "FACTURE", "Ctrl+P asks too")
    check(print_via(page, lambda: page.keyboard.press("Control+p"), "delivery")[0]["title"] == "BON DE LIVRAISON", "and again: delivery note")
    page.click("#printBtn")
    page.screenshot(path=str(OUT / "dialog.png"))
    count = page.evaluate("window.__prints")
    page.keyboard.press("Escape")
    check(page.locator("#printDocDialog[open]").count() == 0 and page.evaluate("window.__prints") == count, "Escape prints nothing")
    page.click("#printBtn")
    page.keyboard.press("Enter")
    check(page.evaluate("window.__prints") == count + 1, "Enter prints the default")
    check(stored(page) == before, "printing left every saved invoice unchanged")

    # 4. Edit an old invoice, then Save and print.
    view_first()
    page.click("#editInvoiceBtn")
    page.wait_for_selector("#editSavePrint", state="visible")
    custom_line(page, 99)
    edited = print_via(page, lambda: page.click("#editSavePrint"), "invoice")
    check(edited[0]["title"] == "FACTURE" and "Article 99" in edited[0]["text"], "Save and print: the edited invoice, as Facture")

    # 5. A phone-width window.
    page.set_viewport_size({"width": 360, "height": 640})
    view_first()
    page.click("#printBtn")
    fits = page.evaluate("() => { const r = document.getElementById('printDocDialog').getBoundingClientRect(); return r.left >= 0 && r.right <= innerWidth && r.bottom <= innerHeight; }")
    check(fits, "the question fits a 360 px screen")
    page.screenshot(path=str(OUT / "dialog-phone.png"))
    check(not errors, "no console or page errors: " + " | ".join(errors))
    browser.close()

print(f"Screenshots and PDFs: {OUT}")
if problems:
    print(f"{len(problems)} FAILED: " + "; ".join(problems))
    sys.exit(1)
print("All passed")

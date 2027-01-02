"""Real-browser check of the list's enlarged preview, the preview toolbar and PDF / PNG export (file://, disposable profile).

Optional and manual, like browser_check.py:   python3 tests/e2e/preview_export_check.py
Set INVOISY_DOWNLOADS to keep the exported files.
"""
import os
import shutil
import subprocess
import tempfile
import zipfile
from pathlib import Path
from playwright.sync_api import sync_playwright
from e2e_common import SKIP_SALE_DIALOG

URL = os.environ.get("INVOISY_URL") or (Path(__file__).resolve().parents[2] / "index.html").as_uri()
OUT = Path(os.environ.get("INVOISY_DOWNLOADS") or tempfile.mkdtemp())
problems = []

def check(cond, label):
    print(("PASS " if cond else "FAIL ") + label)
    if not cond:
        problems.append(label)

# A 2-colour logo drawn in the page, so the export has a picture to carry.
LOGO = """(() => { const c = document.createElement('canvas'); c.width = 240; c.height = 120; const g = c.getContext('2d');
  g.fillStyle = '#c0182b'; g.fillRect(0, 0, 240, 120); g.fillStyle = '#1d5fa8'; g.fillRect(20, 20, 200, 80); return c.toDataURL('image/png'); })()"""

SELL = """async ([name, lines, paid]) => {
  for (let i = 1; i <= lines; i++) addCustomToSale({ name: 'Carreau marbre ' + i + ' (60 × 120) VIVA', qty: '3', unit: 'piece', unitPrice: '1250' });
  state.sale.customer.name = name; state.sale.paidValue = paid; renderAll(); await completeSale(); }"""

SELL_HELD = """async ([name, lines]) => { document.body.dataset.newSales = 'hold'; state.previewInvoice = null;
  for (let i = 1; i <= lines; i++) { const id = 'p' + Date.now() + i;
    await commit((d) => { d.products.push(normalizeProduct({ id, name: 'Faïence ' + i + ' (30 × 60)', sellingPrice: 900, priceUnit: 'box', stock: 100 })); return {}; });
    addToSale(id, '5', 'box'); }
  renderSale(); state.sale.customer.name = name; await completeSale(); viewInvoice(state.invoices.at(-1).id); }"""

def png_size(data):
    return int.from_bytes(data[16:20], "big"), int.from_bytes(data[20:24], "big")

def stored(page):
    return page.evaluate("async () => JSON.stringify(await db.loadAll({ withAttachments: false }))")

def like_print(page, png, document, label):
    """The exported page against Chrome's own print of it (needs pdftoppm and Pillow; skipped without them)."""
    try:
        from PIL import Image, ImageChops
    except ImportError:
        return
    if not shutil.which("pdftoppm"):
        return
    page.evaluate("(d) => { state.printDoc = d; state.collectionId = previewedInvoice().id; buildPrintPages(); }", document)
    page.pdf(path=str(OUT / "native.pdf"), prefer_css_page_size=True, print_background=True)
    page.evaluate("() => { state.printDoc = null; clearPrintPages(); }")
    subprocess.run(["pdftoppm", "-r", "288", "-png", "-singlefile", str(OUT / "native.pdf"), str(OUT / "native")], check=True)
    a, b = Image.open(png).convert("L"), Image.open(OUT / "native.png").convert("L")
    w, h = min(a.width, b.width), min(a.height, b.height)
    a, b = (im.crop((0, 0, w, h)).resize((w // 6, h // 6), Image.BOX) for im in (a, b))
    share = 100 * sum(ImageChops.difference(a, b).histogram()[61:]) / (a.width * a.height)
    check(share < 0.25, f"{label}: looks like Chrome's own print ({share:.3f}% of the page differs)")

def go(page, view):
    page.click(f'.nav-btn[data-view="{view}"]')

def row(page, number):
    return page.locator("#invoiceBody tr", has_text=number)

def export(page, fmt, document="delivery"):
    page.click("#pdfBtn")
    page.wait_for_selector("#printDocDialog[open]")
    check(page.is_checked("#formatPdf"), "PDF is the preselected format")
    if fmt == "png":
        page.check("#formatPng")
    for name, box in [("delivery", "#printDocDelivery"), ("invoice", "#printDocInvoice"), ("collection", "#printDocCollection")]:
        if name in document.split("+"):
            page.check(box)
        elif page.is_enabled(box):
            page.uncheck(box)
    with page.expect_download(timeout=60000) as info:
        page.click("#printDocConfirm")
    download = info.value
    target = OUT / download.suggested_filename
    download.save_as(target)
    return target

with sync_playwright() as p:
    browser = p.chromium.launch()
    page = browser.new_context(viewport={"width": 1366, "height": 850}, accept_downloads=True).new_page()
    page.add_init_script(SKIP_SALE_DIALOG)
    errors = []
    page.on("console", lambda m: errors.append(m.text) if m.type == "error" else None)
    page.on("pageerror", lambda e: errors.append("PAGEERROR " + str(e)))
    page.on("dialog", lambda d: d.accept())
    page.goto(URL)
    page.wait_for_function("document.getElementById('dataState').textContent === 'Ready'", timeout=10000)
    page.evaluate("async () => { await saveLanguage('fr'); }")
    page.evaluate(f"async () => {{ await commit((d) => {{ d.settings.logo = {LOGO}; d.settings.storeName = 'HEDJAZI CERAM'; return {{}}; }}); renderAll(); }}")
    page.evaluate(SELL, ["وليد عقون", 90, "1000"])
    page.evaluate("state.previewInvoice = null; renderAll()")
    page.evaluate(SELL, ["مصطفى حكيمي", 2, "7500"])

    # ---------- the eye: an enlarged, read-only preview over the list ----------
    go(page, "invoices")
    before = stored(page)
    row(page, "INV-000001").locator('[data-action="view"]').click()
    page.wait_for_selector(".inv-zoom")
    sheets = page.locator(".inv-zoom .inv-sheet").count()
    check(sheets >= 3, f"the whole invoice is shown, {sheets} pages")
    check(page.get_attribute("#app", "data-view") == "invoices", "the list stays where it was (no editing or payment screen)")
    check(page.inner_text(".inv-zoom-title") == "INV-000001", "the viewer names the invoice")
    check(page.locator(".inv-zoom input, .inv-zoom select, .inv-zoom textarea").count() == 0, "nothing in it can be edited")
    viewer_text = page.inner_text(".inv-zoom .inv-zoom-pages")
    check("وليد عقون" in viewer_text and "Carreau marbre 90" in viewer_text and page.locator(".inv-zoom .inv-logo-box img").count() >= 1, "client, last product and logo are there")
    check(page.inner_text(".inv-zoom-page") == f"1 / {sheets}", "page 1 of " + str(sheets))
    page.click('.inv-zoom [data-zoom="next"]')
    page.wait_for_timeout(150)
    check(page.inner_text(".inv-zoom-page") == f"2 / {sheets}" and page.evaluate("document.querySelector('.inv-zoom-view').scrollTop > 300"), "Next goes to page 2")
    page.screenshot(path=str(OUT / "viewer.png"))
    for _ in range(sheets):
        if page.is_enabled('.inv-zoom [data-zoom="next"]'):
            page.click('.inv-zoom [data-zoom="next"]')
            page.wait_for_timeout(80)
    check(page.inner_text(".inv-zoom-page") == f"{sheets} / {sheets}", "Next reaches the last page")
    page.keyboard.press("Escape")
    check(page.locator(".inv-zoom").count() == 0, "Escape closes it")
    check(stored(page) == before, "looking changed nothing in the data")

    # the same pages as the preview of the Sell page
    same = page.evaluate("""() => { const inv = state.invoices.find((i) => i.invoiceNumber === 'INV-000001');
      const box = document.createElement('div'); box.appendChild(previewSheets(inv)); const list = box.innerHTML;
      viewInvoice(inv.id); return list === document.getElementById('invoice').innerHTML; }""")
    check(same, "the eye shows exactly the pages the Sell page preview shows")

    # ---------- the other actions keep their jobs ----------
    go(page, "invoices")
    row(page, "INV-000001").locator('[data-action="pay"]').click()
    check(page.is_visible("#payBox") and page.get_attribute("#app", "data-view") == "sell", "the payment icon opens payments")
    go(page, "invoices")
    check(row(page, "INV-000002").locator('[data-action="pay"]').is_enabled(), "a paid invoice can still open its payments")
    row(page, "INV-000002").locator('[data-action="edit"]').click()
    check(page.is_visible("#editSave") and page.is_hidden("#pdfBtn") and page.is_hidden("#printBtn"), "the pencil edits; nothing is exported from an unsaved edit")
    page.click("#editCancel")

    # ---------- the toolbar never scrolls sideways ----------
    row(page, "INV-000001").locator('[data-action="pay"]').click()
    for width, height in [(1440, 900), (1280, 800), (1024, 700), (700, 900), (390, 844), (320, 700)]:
        page.set_viewport_size({"width": width, "height": height})
        page.wait_for_timeout(200)
        fits = page.evaluate("""() => { const panel = document.querySelector('.preview-panel'), bar = document.querySelector('.preview-bar');
          const r = bar.getBoundingClientRect();
          const inside = [...bar.querySelectorAll('button')].filter((b) => !b.hidden).every((b) => { const q = b.getBoundingClientRect(); return q.width > 0 && q.left >= r.left - 1 && q.right <= r.right + 1; });
          return inside && panel.scrollWidth <= panel.clientWidth && bar.scrollWidth <= bar.clientWidth; }""")
        visible = page.locator(".preview-bar button:visible").count()
        check(fits and visible == 4, f"{width}px: all four buttons in view, no sideways scrolling")
    page.set_viewport_size({"width": 1366, "height": 850})
    page.hover("#printBtn")
    check(page.locator(".ui-tip:visible").count() == 1 and "Imprimer" in page.inner_text(".ui-tip"), "an icon button explains itself on hover")

    # ---------- export ----------
    before = stored(page)
    pdf = export(page, "pdf")
    data = pdf.read_bytes()
    check(pdf.name == "INV-000001-bon-de-livraison.pdf" and data.startswith(b"%PDF-"), "PDF downloaded as " + pdf.name)
    check(data.count(b"/Type /Page ") == sheets, f"the PDF has {sheets} pages")
    check(b"/MediaBox [0 0 595.28 841.89]" in data, "A4 pages")

    archive = export(page, "png")
    with zipfile.ZipFile(archive) as z:
        names = z.namelist()
        check(z.testzip() is None and archive.name == "INV-000001-png.zip", "several pages arrive as one ZIP")
        check(names == [f"INV-000001-bon-de-livraison-page-{i}.png" for i in range(1, sheets + 1)], "one PNG per page: " + ", ".join(names))
        check(all(png_size(z.read(n)) == (2381, 3368) for n in names), "each PNG is one whole A4 page at 288 dpi")
        z.extractall(OUT)

    both = export(page, "png", "delivery+invoice")
    with zipfile.ZipFile(both) as z:
        check(len(z.namelist()) == 2 * sheets, "two ticked documents give the pages of both")

    go(page, "invoices")
    row(page, "INV-000002").locator('[data-action="pay"]').click()
    for document in ["delivery", "invoice"]:
        like_print(page, export(page, "png", document), document, "French " + document)
    single = export(page, "png", "invoice")
    check(single.name == "INV-000002-facture-page-1.png" and png_size(single.read_bytes()) == (2381, 3368), "a one-page invoice is one PNG")
    check(stored(page) == before, "exporting changed nothing in the data")
    check(page.locator(".export-pages").count() == 0 and page.locator("#invoicePages .inv-page").count() == 0, "nothing is left behind in the page")

    # ---------- the Bon de retrait, and several documents as separate files ----------
    page.evaluate(SELL_HELD, ["زهير قروي", 4])
    short = export(page, "png", "collection")
    check(short.name == "INV-000003-bon-de-retrait-page-1.png", "the slip alone is one picture: " + short.name)
    like_print(page, short, "collection", "Bon de retrait")
    three = export(page, "pdf", "delivery+invoice+collection")
    with zipfile.ZipFile(three) as z:
        names = z.namelist()
        check(names == [f"INV-000003-{n}.pdf" for n in ["bon-de-livraison", "facture", "bon-de-retrait"]], "three separate PDF files: " + ", ".join(names))
        check(all(z.read(n).startswith(b"%PDF-") for n in names), "each is a complete PDF")
    page.evaluate(SELL_HELD, ["مصطفى حكيمي", 70])
    long = export(page, "png", "collection")
    with zipfile.ZipFile(long) as z:
        check(len(z.namelist()) >= 2, f"a long slip continues on {len(z.namelist())} pages")
        z.extractall(OUT)
    text = page.evaluate("""() => { state.printDoc = 'collection'; state.collectionId = previewedInvoice().id; buildPrintPages();
      const host = document.getElementById('invoicePages'); host.classList.add('measuring');
      const pages = [...host.querySelectorAll('.inv-page-body')].map((p) => ({ rows: p.querySelectorAll('.collect-table tbody tr').length,
        head: !p.querySelector('.collect-table') || Boolean(p.querySelector('.collect-table thead')), fits: p.scrollHeight <= p.clientHeight + 1 }));
      host.classList.remove('measuring'); state.printDoc = null; clearPrintPages(); return pages; }""")
    check(sum(p["rows"] for p in text) == 70 and all(p["head"] and p["fits"] for p in text), f"no row lost or cut, headings repeated: {text}")

    # ---------- printing: one job per ticked document ----------
    page.evaluate("""() => { window.__jobs = []; window.print = () => { dispatchEvent(new Event('beforeprint'));
      window.__jobs.push([document.title, document.querySelector('#invoicePages .collect-table') ? 'collection' : 'pages']); dispatchEvent(new Event('afterprint')); }; }""")
    page.click("#printBtn")
    page.wait_for_selector("#printDocDialog[open]")
    check(page.is_checked("#printDocDelivery") and not page.is_checked("#printDocInvoice") and not page.is_checked("#printDocCollection"), "only the delivery note is ticked")
    page.uncheck("#printDocDelivery")
    check(page.is_disabled("#printDocConfirm"), "with nothing ticked the Print button is off")
    for box in ["#printDocDelivery", "#printDocInvoice", "#printDocCollection"]:
        page.check(box)
    page.screenshot(path=str(OUT / "choose.png"))
    page.click("#printDocConfirm")
    for i in (2, 3):
        page.wait_for_selector("#printNextDialog[open]")
        check(f"{i}" in page.inner_text("#printNextTitle"), "asks for document " + str(i) + ": " + page.inner_text("#printNextName"))
        if i == 2:
            page.screenshot(path=str(OUT / "next.png"))
        page.keyboard.press("Enter")
        page.wait_for_function("(n) => window.__jobs.length === n", arg=i)
    page.wait_for_timeout(100)
    check(page.locator("#printNextDialog[open]").count() == 0, "no further question after the last one")
    jobs = page.evaluate("window.__jobs")
    check(jobs == [["INV-000004-bon-de-livraison", "pages"], ["INV-000004-facture", "pages"], ["INV-000004-bon-de-retrait", "collection"]], f"three print jobs: {jobs}")
    check(page.evaluate("!state.printDoc && document.title") == "Invoisy", "the page is back to normal")

    # ---------- Arabic interface ----------
    page.evaluate("async () => { await saveLanguage('ar'); viewInvoice(state.invoices.find((i) => i.invoiceNumber === 'INV-000002').id); }")
    arabic = export(page, "png")
    check(png_size(arabic.read_bytes()) == (2381, 3368), "export works in Arabic (right to left)")
    (OUT / "arabic.png").write_bytes(arabic.read_bytes())
    like_print(page, OUT / "arabic.png", "delivery", "Arabic delivery note")
    # ---------- A5 paper (Settings) ----------
    page.evaluate("async () => { await saveLanguage('fr'); await commit((d) => { d.settings.paper = 'A5'; return {}; }); renderAll(); }")
    check(page.evaluate("document.documentElement.dataset.paper") == "a5", "A5 paper is selected")
    a5 = export(page, "png")
    check(png_size(a5.read_bytes()) == (1678, 2381), "on A5 paper each PNG is one A5 page")
    like_print(page, a5, "delivery", "A5 delivery note")
    check(not errors, "no errors in the console: " + "; ".join(errors[:3]))
    browser.close()

print("\nFAILED:" if problems else "\nAll checks passed.", *problems, sep="\n  ")
raise SystemExit(1 if problems else 0)

"""Real printed A4 / A5 pages of the compact invoice layout: coverage per box, the horizontal summary, the customer row, capacity per page,
the thank-you, long and mixed content, French and Arabic. Run: python3 tests/e2e/invoice_compact_layout_check.py   (needs playwright + pdfplumber)"""
import os, re, sys, tempfile
from pathlib import Path
from playwright.sync_api import sync_playwright
import pdfplumber

ROOT = Path(__file__).resolve().parents[2]
URL = (ROOT / "index.html").as_uri()
OUT = Path(os.environ.get("INVOISY_PDF_DIR") or tempfile.mkdtemp(prefix="invoisy-compact-")); OUT.mkdir(parents=True, exist_ok=True)
MM = 72 / 25.4
problems = []

def check(cond, label):
    print(("PASS " if cond else "FAIL ") + label)
    if not cond: problems.append(label)

# Kinds: tile (coverage), sink / seat / adhesive (no coverage). Names start with a P-number so a row can be found in the PDF text.
BUILD = """
(spec) => {
  const kinds = spec.mixed
    ? [["Tile", 1.44, "box"], ["Sink", null, "piece"], ["Tile", 1.62, "box"], ["Seat", null, "piece"], ["Adhesive", 0, "piece"], ["Tile", 1.215, "box"], ["Tap", undefined, "piece"]]
    : [["Tile", 1.44, "box"], ["Tile", 1.62, "box"], ["Tile", 2.16, "box"]];
  const long = spec.longNames ? " Extra Polished Rectified Glazed Wall And Floor Porcelain Tile With A Very Long Commercial Name" : "";
  const items = [];
  for (let i = 0; i < spec.items; i++) {
    const [kind, cov, unit] = kinds[i % kinds.length], qty = 2 + (i % 5), unitPrice = 1500 + i * 10;
    items.push({ lineId: "l" + i, productId: "p" + i, name: "P" + String(i + 1).padStart(3, "0") + " " + kind + long, manufacturer: "", tileSize: cov ? "60*120" : "",
      coveragePerBox: cov, sellingUnit: unit, sku: "S" + i, qty, unitPrice, total: qty * unitPrice, priceUnit: unit, productPrice: unitPrice, productType: cov && i % 2 ? "Porcelain" : "" });
  }
  const subtotal = items.reduce((s, i) => s + i.total, 0), discount = 100, total = subtotal - discount;
  const paid = spec.paid === undefined ? Math.round(total / 2) : spec.paid;
  const inv = { id: "i-" + Math.random().toString(36).slice(2), invoiceNumber: "INV-000018", date: new Date(2026, 9, 17, 14, 32).toISOString(),
    customer: { name: spec.customer || "Yacine Benali", phone: spec.phone === undefined ? "0555 11 22 33" : spec.phone, address: spec.address === undefined ? "Rue 12, Sétif" : spec.address },
    items, subtotal, discount, tax: 0, total, payments: paid ? [{ amount: paid, timestamp: new Date(2026, 9, 17, 14, 40).toISOString() }] : [],
    discountPercent: null, taxPercent: null, currency: "DA",
    business: { name: "Hedjazi Ceramic", address: "Zone industrielle, Sétif", phone: "0555 12 34 56", email: "contact@hedjazi.example" } };
  if (spec.builder) inv.secondCustomer = { name: spec.builder };
  state.settings.logo = ""; state.invoices = [inv]; state.previewInvoice = null; viewInvoice(inv.id);
  return { total, paid, subtotal };
}
"""
# Geometry of the printed pages, measured from the DOM the printer uses (the sheets built just before printing).
GEOMETRY = """
() => {
  window.dispatchEvent(new Event('beforeprint')); document.body.classList.add('x');
  const host = document.getElementById('invoicePages'), mm = (px) => px * 25.4 / 96;
  const pages = [...host.querySelectorAll('.inv-page')].map((pg) => {
    const pr = pg.getBoundingClientRect(), body = pg.querySelector('.inv-page-body').getBoundingClientRect();
    const sum = pg.querySelector('.inv-summary'), meta = pg.querySelector('.inv-meta-row'), thanks = pg.querySelector('.inv-foot-thanks');
    const blocks = [...pg.querySelectorAll('.inv-summary .inv-totals tr')].map((x) => x.getBoundingClientRect());
    return { summaryMm: sum ? mm(sum.getBoundingClientRect().height) : 0, metaMm: meta ? mm(meta.getBoundingClientRect().height) : 0,
      metaOverflow: meta ? meta.scrollWidth > meta.clientWidth + 1 : false, metaRightInBody: meta ? meta.getBoundingClientRect().right <= body.right + 1 : true,
      thanks: !!thanks, thanksText: thanks ? thanks.textContent : "", dir: getComputedStyle(pg).direction,
      cov: [...pg.querySelectorAll('.inv-cov')].map((x) => x.textContent.trim()), blocksInBody: blocks.every((b) => b.left >= body.left - 1 && b.right <= body.right + 1), rows: pg.querySelectorAll('.inv-table tbody tr').length };
  });
  return pages;
}
"""

def print_pdf(page, name, spec, paper="A4", language="en"):
    page.evaluate("([p, l]) => { state.settings.paper = p; applyPaperSize(); I18n.setLanguage(l); }", [paper, language])
    info = page.evaluate(BUILD, spec)
    path = OUT / (name + ".pdf")
    page.pdf(path=str(path), prefer_css_page_size=True, print_background=True)
    page.emulate_media(media="print")          # the sheets are only laid out in print media
    geo = page.evaluate(GEOMETRY)
    page.emulate_media(media=None)             # back to the default, so page.pdf() prints with the real print media
    with pdfplumber.open(path) as pdf:
        pages = [{"text": pg.extract_text() or "", "words": pg.extract_words(), "w": pg.width, "h": pg.height} for pg in pdf.pages]
    return pages, geo, info

def product_rows(pages):
    return [[int(n) for n in re.findall(r"^P(\d{3})\b", p["text"], re.M)] for p in pages]

with sync_playwright() as pw:
    browser = pw.chromium.launch(); page = browser.new_context().new_page(); page.goto(URL)
    page.click('.nav-btn[data-view="settings"]')
    page.wait_for_function("document.getElementById('dataState').textContent === 'Ready'", timeout=10000)

    print("--- TEST 1 / 2: coverage per box, tiles and mixed products")
    pages, geo, _ = print_pdf(page, "t1-tiles", {"items": 6})
    lines = pages[0]["text"].splitlines()
    covs = [re.search(r"([\d.,]+) m²/box", l).group(1) for l in lines if "m²/box" in l]
    check(covs == ["1.44", "1.62", "2.16", "1.44", "1.62", "2.16"], "each tile shows its own coverage: " + str(covs))
    pages, geo, _ = print_pdf(page, "t2-mixed", {"items": 14, "mixed": True})
    text = pages[0]["text"]; rows = text.splitlines()
    expected = {"Tile": True, "Sink": False, "Seat": False, "Adhesive": False, "Tap": False}
    ok = True
    for idx, l in enumerate(rows):
        m = re.match(r"^P\d{3} (Tile|Sink|Seat|Adhesive|Tap)\b", l)
        if not m: continue
        nxt = rows[idx + 1] if idx + 1 < len(rows) else ""
        has = "m²/box" in nxt
        if has != expected[m.group(1)]: ok = False; print("   wrong:", l, "->", nxt)
    check(ok, "coverage only under the tiles; none under sinks, seats, adhesives (0) or taps (missing)")
    check(not re.search(r"\b0 m²/box|—\s*m²|N/A|undefined|null|NaN", text), "no zero, dash or placeholder is ever printed")
    check("1.215 m²/box" in text, "1.215 keeps its three decimals")

    print("--- TEST 3: capacity of page 1 (before the redesign: 14 rows with this content)")
    pages, geo, _ = print_pdf(page, "t3-capacity", {"items": 60})
    per = [len(r) for r in product_rows(pages)]
    check(per[0] >= 20 and all(n >= 26 for n in per[1:-1]), f"rows per page {per} (old layout: [14, 19, 19, 8])")

    print("--- TEST 4: long invoice, every product once, in order, no blank page")
    flat = [n for r in product_rows(pages) for n in r]
    check(flat == list(range(1, 61)), "60 products, each exactly once, in order")
    check(all(len(r) for r in product_rows(pages)), "no page without products")
    check(all(("INVOICE — CONTINUED" in p["text"]) for p in pages[1:]) and all("Product" in p["text"] and "Total (DA)" in p["text"] for p in pages), "the table header repeats on every page")
    check(sum(1 for p in pages if "Thank you for your purchase." in p["text"]) == 1 and "Thank you" in pages[-1]["text"], "the thank-you is printed once, on the last page")

    print("--- TEST 5: the financial summary")
    pages, geo, info = print_pdf(page, "t5-summary", {"items": 3, "paid": 1000})
    t = pages[0]["text"].replace("\u00a0", " ")
    total, paid = info["total"], info["paid"]
    fmt = lambda n: f"{n:,}"
    check(all(k.upper() in t.upper() for k in ["Subtotal", "Discount", "TOTAL", "Total Paid", "Remaining", "STATUS: PARTIALLY PAID"]), "all the labels and the status (the labels are printed in capitals)")
    check(all(f"{fmt(v)} DA" in t for v in (info["subtotal"], 100, total, paid, total - paid)), f"subtotal {info['subtotal']}, total {total}, paid {paid}, remaining {total - paid}")
    check(geo[0]["summaryMm"] < 16, f"the summary is {geo[0]['summaryMm']:.1f} mm tall (a horizontal row)")
    check(geo[0]["blocksInBody"], "every block stays inside the page body")
    pages, geo, _ = print_pdf(page, "t5-paid", {"items": 3, "paid": 0})
    check("STATUS: UNPAID" in pages[0]["text"], "unpaid status")

    print("--- TEST 6: long and missing customer / builder information")
    long_name = "Mohamed Abdelkader Ben Mohamed El Hadj Ahmed Ould Sidi Brahim " * 3
    for label, spec in (("long names", {"customer": long_name, "builder": long_name, "address": "Cité des 1000 logements, bâtiment B, escalier 4, Sétif " * 2}),
                        ("no phone, no address, no builder", {"phone": "", "address": ""}),
                        ("only the builder column", {"customer": "", "phone": "", "address": "", "builder": "Entreprise Benali"}),
                        ("long unbroken text", {"customer": "A" * 120, "builder": "B" * 120})):
        pages, geo, _ = print_pdf(page, "t6-" + label.replace(" ", "-").replace(",", ""), {"items": 4, **spec})
        side_ok = all(w["x0"] >= 9 * MM and w["x1"] <= pages[0]["w"] - 9 * MM for w in pages[0]["words"])
        check(len(pages) == 1 and not geo[0]["metaOverflow"] and geo[0]["metaRightInBody"] and side_ok, f"{label}: nothing overflows, one page, inside the margins (row {geo[0]['metaMm']:.1f} mm)")
        check("undefined" not in pages[0]["text"] and "null" not in pages[0]["text"], f"{label}: no undefined / null")

    print("--- TEST 7: languages (French, Arabic right to left), mixed content")
    pages, geo, _ = print_pdf(page, "t7-fr", {"items": 6, "builder": "Entreprise Benali"}, language="fr")
    check("m²/carton" in pages[0]["text"] and "Merci pour votre achat." in pages[0]["text"], "French: coverage and thank-you in French")
    pages, geo, _ = print_pdf(page, "t7-ar", {"items": 6, "builder": "شركة بنعلي", "customer": "ياسين بن علي Yacine"}, language="ar")
    check(geo[0]["dir"] == "rtl" and geo[0]["cov"] and all("م²/كرتونة" in c for c in geo[0]["cov"]) and geo[0]["blocksInBody"] and not geo[0]["metaOverflow"], "Arabic: right to left, coverage in Arabic, summary and customer row inside the page")
    side_ok = all(w["x0"] >= 9 * MM and w["x1"] <= pages[0]["w"] - 9 * MM for w in pages[0]["words"])
    check(side_ok and len(pages) == 1, "Arabic: everything inside the side margins")

    print("--- TEST 8: the thank-you never makes a page of its own (sweep of lengths, A4 and A5)")
    for paper in ("A4", "A5"):
        bad = []
        for n in range(8, 70):
            pages, geo, _ = print_pdf(page, f"t8-{paper}-{n}", {"items": n, "paid": 0}, paper=paper)
            body = [re.sub(r"Thank you for your purchase\.|INV-000018|Page \d+ of \d+", "", p["text"]).strip() for p in pages]
            if any(len(b) < 40 for b in body) or [n for r in product_rows(pages) for n in r] != list(range(1, n + 1)) or not geo[-1]["thanks"] or sum(g["thanks"] for g in geo) != 1:
                bad.append(n)
        check(not bad, f"{paper}: 62 lengths, every product once, the thank-you once and on a page that has content (bad: {bad})")
    browser.close()

print("\nPDFs:", OUT)
if problems:
    print("FAILED:", len(problems)); sys.exit(1)
print("All compact-layout checks passed.")

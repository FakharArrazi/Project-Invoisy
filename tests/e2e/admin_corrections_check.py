"""Real-browser check of administrator corrections (file://, disposable profile).

Optional and manual, like browser_check.py:   python3 tests/e2e/admin_corrections_check.py
Sells and delivers an invoice, then corrects it: delivered quantity, payment, a new product, and a return.
"""
import os
from pathlib import Path
from playwright.sync_api import sync_playwright
from e2e_common import SKIP_SALE_DIALOG, wait_invoice_shown, open_product_form

URL = os.environ.get("INVOISY_URL") or (Path(__file__).resolve().parents[2] / "index.html").as_uri()
SHOTS = os.environ.get("INVOISY_SHOTS")
problems = []

def check(cond, label):
    print(("PASS " if cond else "FAIL ") + label)
    if not cond:
        problems.append(label)

def go(page, view):
    page.click(f'.nav-btn[data-view="{view}"]')

def shot(page, name):
    if SHOTS:
        page.screenshot(path=f"{SHOTS}/{name}.png", full_page=True)

def add_product(page, name, price, stock):
    go(page, "stock")
    open_product_form(page)
    page.fill("#pName", name)
    page.locator("#priceRows input[data-field='price']").first.fill(price)
    page.locator("#priceRows select[data-field='unit']").first.select_option("box")
    page.fill("#pStock", stock)
    page.click("#productSubmit")
    page.wait_for_selector("#stockFormPanel", state="hidden")

def add_to_sale(page, name, qty):
    page.fill("#search", name)
    page.wait_for_selector("#results .result")
    page.click("#results .result")
    page.fill("#addQty", qty)
    page.click('#addForm button[type="submit"]')

def stock_of(page, name):
    go(page, "stock")
    return page.locator("#stockBody tr", has_text=name).locator("td").nth(5).inner_text().split()[0]

def edit_first(page):
    go(page, "invoices")
    page.locator("#invoiceBody tr", has_text="INV-000001").locator('[data-action="edit"]').click()
    page.wait_for_selector("#editSave", state="visible")

def save(page):
    page.click("#editSave")
    page.wait_for_selector("#editSave", state="hidden")

with sync_playwright() as p:
    browser = p.chromium.launch()
    page = browser.new_context(viewport={"width": 1366, "height": 900}).new_page()
    page.add_init_script(SKIP_SALE_DIALOG)
    errors = []
    page.on("console", lambda m: errors.append(m.text) if m.type == "error" else None)
    page.on("pageerror", lambda e: errors.append("PAGEERROR " + str(e)))
    page.on("dialog", lambda d: d.accept())
    page.goto(URL)
    go(page, "settings")
    page.wait_for_function("document.getElementById('dataState').textContent === 'Ready'", timeout=10000)
    add_product(page, "Golden Era", "1000", "50")
    add_product(page, "Silver Line", "500", "20")

    go(page, "sell")
    add_to_sale(page, "Golden", "20")
    page.fill("#custName", "Ahmed")
    page.fill("#amountPaid", "5000")
    page.click("#completeSale")
    wait_invoice_shown(page, "INV-000001")
    check(stock_of(page, "Golden Era") == "50", "a new sale takes no stock until delivered")

    edit_first(page)
    check(page.is_enabled("#search") and page.is_enabled("#saleBody input[data-field='qty']"), "nothing is locked while editing")
    page.locator("#saleBody input[data-field='deliver']").fill("20")
    save(page)
    check(stock_of(page, "Golden Era") == "30", "marking 20 delivered takes 20 boxes")

    edit_first(page)
    qty = page.locator("#saleBody input[data-field='qty']")
    qty.fill("")
    qty.press_sequentially("25")
    check(page.locator("#saleBody input[data-field='deliver']").input_value() == "20", "retyping the quantity keeps the delivered figure")
    qty.fill("")
    qty.press_sequentially("20")
    page.locator("#saleBody input[data-field='deliver']").first.fill("")
    page.locator("#saleBody input[data-field='deliver']").first.press_sequentially("15")
    page.locator('#editMoney input[data-money-field="amount"]').fill("")
    page.locator('#editMoney input[data-money-field="amount"]').press_sequentially("3000")
    check(page.locator('#editMoney input[data-money-field="amount"]').input_value() == "3000", "typing in the payment box keeps focus")
    add_to_sale(page, "Silver", "4")
    check(page.locator("#saleBody input[data-field='deliver']").nth(1).input_value() == "0", "the added product starts not delivered")
    page.click('[data-money-add="payments"]')
    page.locator('#editMoney input[data-money-field="amount"]').nth(1).fill("1000")
    page.locator('#editMoney input[data-money-field="receivedBy"]').nth(1).fill("Karim")
    shot(page, "edit")
    totals = page.inner_text(".sell-sale .totals")
    check("22,000" in totals and "18,000" in totals, "total 22,000 and remaining 18,000 shown before saving")
    save(page)
    check(stock_of(page, "Golden Era") == "35" and stock_of(page, "Silver Line") == "20", "stock follows the delivered quantities")

    page.reload()
    go(page, "invoices")
    page.wait_for_selector("#invoiceBody tr[data-id]")
    row = page.inner_text("#invoiceBody tr")
    check("22,000" in row and "4,000" in row and "18,000" in row, "kept after a reload: " + " ".join(row.split()))

    # a return of 5 boxes, then corrected to 2
    go(page, "sell")
    page.click("#modeReturn")
    page.fill("#retName", "Ahmed")
    page.locator("#retSuggest button").first.click()
    page.locator("#retHistory [data-ret-add]:not([disabled])").first.click()
    page.locator("#retBody input[data-field='qty']").fill("5")
    page.check('input[name="retMethod"][value="credit"]')
    page.click("#retSave")
    page.wait_for_selector("#returnBox:not([hidden])")
    check(stock_of(page, "Golden Era") == "40", "the return put 5 boxes back")

    go(page, "invoices")
    page.locator('#invoiceBody [data-action="edit-return"]').click()
    page.wait_for_selector("#retEditHeading", state="visible")
    page.locator("#retBody input[data-field='qty']").fill("2")
    shot(page, "return-edit")
    check(page.is_enabled("#retSave"), "the corrected return can be saved: " + page.inner_text("#retError"))
    page.click("#retSave")
    page.wait_for_selector("#returnBox:not([hidden])")
    check("2,000" in page.inner_text("#returnBox"), "return value is now 2,000")
    check(stock_of(page, "Golden Era") == "37", "stock moved by the difference only")
    go(page, "invoices")
    check(page.locator("#invoiceBody tr").count() == 2, "no second return or invoice was created")

    for lang in ["fr", "ar"]:
        go(page, "settings")
        page.evaluate("async (code) => { await saveLanguage(code); }", lang)
        edit_first(page)
        text = page.inner_text("#view-sell")
        check("edit." not in text and "ret." not in text, f"no missing text in {lang}")
        shot(page, "edit-" + lang)
        page.click("#editCancel")

    check(not errors, "no errors in the console: " + "; ".join(errors[:3]))
    browser.close()

print("\nFAILED:" if problems else "\nAll checks passed.", *problems, sep="\n  ")
raise SystemExit(1 if problems else 0)

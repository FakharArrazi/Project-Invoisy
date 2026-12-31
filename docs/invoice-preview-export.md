# Enlarged preview, toolbar and export

- **Invoices list, eye:** the saved invoice opens enlarged over the list (`openInvoiceViewer`). It is built by the same
  `previewSheets` as the Sell page preview, is read-only, and has page arrows when there is more than one page.
- **Payment button:** always enabled. On a settled invoice it reads "Payments" (history, receiver, refunds).
- **Preview toolbar:** back, edit, save, print as icon buttons with tooltips.
- **Save:** asks which document (delivery note, invoice, both) and the format. PDF is preselected.
  - PDF, desktop: Electron's vector PDF through the Save dialog, as before.
  - PDF, browser: the pages as lossless images in a PDF (text can't be selected).
  - PNG: one image per page at 288 dpi; several pages arrive as one ZIP.
- Pages are drawn by the browser (`invoice-export.js`, SVG `foreignObject` with computed styles, so it works from `file://`).
  A new `::before` / `::after` on the invoice is carried over automatically.

Tests: `tests/invoice-export.test.js`, `tests/electron/pdf.test.js`, `python3 tests/e2e/preview_export_check.py`.

## Choosing documents (print and save)

- Three tick boxes, in any combination: **delivery note** (ticked every time), **invoice**, **Bon de retrait**.
- The Bon de retrait is the existing collection document. It can be ticked only for a saved sale with goods left to collect;
  otherwise the box says why.
- Each ticked document is its own file or print job: `INV-000001-bon-de-livraison`, `-facture`, `-bon-de-retrait`.
- **Print:** between two documents the app asks "next document" with one button. This also keeps the browser from silently
  ignoring a second print made by the page itself.
- **Save PDF, desktop:** one Save dialog per document; closing one stops. **Browser, or PNG:** several files arrive as one ZIP.

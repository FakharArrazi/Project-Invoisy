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

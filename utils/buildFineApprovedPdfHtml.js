import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { buildAssetLossFineEmailFields } from './buildAssetLossFineEmailFields.js';
import { buildApprovedFineReportInnerHtml } from './buildApprovedFineReportInnerHtml.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const VEGA_LOGO_PATH = path.join(__dirname, '../assets/salary-slip/vega_logo.png');

export const FINE_APPROVED_PDF_SELECTOR = '#fine-approved-pdf[data-fine-approved-ready="true"]';

function esc(text) {
    return String(text ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
}

function getLogoDataUrl() {
    if (!fs.existsSync(VEGA_LOGO_PATH)) return '';
    return `data:image/png;base64,${fs.readFileSync(VEGA_LOGO_PATH).toString('base64')}`;
}

/**
 * Approved employee fine report PDF on the VEGA report layout.
 */
export function buildFineApprovedPdfHtml({
    fine,
    assigned,
    formSummary,
    employeeName,
    hodName,
    signatureUrls,
}) {
    const fields = buildAssetLossFineEmailFields(fine, {
        employeeName: employeeName || assigned?.employeeName,
        hodName: hodName || formSummary?.employeeStats?.hodName,
        assignedEmployeeId: assigned?.employeeId,
        fineSummaries: formSummary || {},
    });

    const formHtml = buildApprovedFineReportInnerHtml(fields, {
        signatureUrls,
        includeSignatures: true,
        includeAcknowledgement: true,
        includeFooter: true,
        rawPayableAmount: fields.yourFinePayment,
        logoDataUrl: getLogoDataUrl(),
    });

    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8"/>
<title>Employee fine report — ${esc(fine.fineId)}</title>
<style>
  @page {
    size: A4 portrait;
    margin: 12mm 14mm 12mm;
  }
  html, body {
    margin: 0;
    padding: 0;
    background: #ffffff;
    -webkit-print-color-adjust: exact;
    print-color-adjust: exact;
  }
  #fine-approved-pdf,
  #fine-approved-pdf * {
    box-sizing: border-box;
  }
  #fine-approved-pdf {
    width: 100%;
    margin: 0 auto;
    font-family: Arial, Helvetica, sans-serif;
    color: #12344d;
    background: #ffffff;
  }
</style>
</head>
<body>
<div id="fine-approved-pdf" data-fine-approved-ready="true">
  ${formHtml}
</div>
</body>
</html>`;
}

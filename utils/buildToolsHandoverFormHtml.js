import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const NAVY = '#12324d';
const TEAL = '#1a9bb0';
const MUTED = '#64748b';
const CARD_BG = '#f4f7fa';
const LINE = '#e2e8f0';
const FONT = "Arial, Helvetica, sans-serif";

function escapeHtml(value) {
    if (value == null) return '';
    return String(value)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
}

function recordedOrMissing(value) {
    const text = String(value || '').trim();
    if (!text || text === '—' || text === '-') return 'Not recorded';
    return text;
}

function formatHeaderDate(value) {
    const date = value instanceof Date ? value : new Date(value || Date.now());
    if (Number.isNaN(date.getTime())) return '';
    return date
        .toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' })
        .replace(/ /g, ' ')
        .toUpperCase();
}

function formatShortDate(value) {
    if (!value) return 'Not recorded';
    const date = value instanceof Date ? value : new Date(value);
    if (Number.isNaN(date.getTime())) return 'Not recorded';
    return date.toLocaleDateString('en-GB', {
        day: '2-digit',
        month: '2-digit',
        year: 'numeric',
    });
}

function formatGeneratedAt(value = new Date()) {
    const date = value instanceof Date ? value : new Date(value);
    if (Number.isNaN(date.getTime())) return '';
    return date.toLocaleString('en-GB', {
        day: '2-digit',
        month: 'short',
        year: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
    });
}

function formatPrice(value) {
    const n = Number(value);
    if (!Number.isFinite(n)) return '—';
    return n.toLocaleString('en-US', { maximumFractionDigits: 2 });
}

function formatAed(value) {
    const n = Number(value);
    if (!Number.isFinite(n)) return 'AED —';
    return `AED ${n.toLocaleString('en-US', { maximumFractionDigits: 2 })}`;
}

function filterAttachedAccessories(accList) {
    if (!Array.isArray(accList)) return [];
    return accList.filter((acc) => {
        const status = String(acc?.status || '').trim();
        return !status || status === 'Attached';
    });
}

function collectAccessories(rows) {
    const list = [];
    for (const row of rows || []) {
        filterAttachedAccessories(row.accessories).forEach((acc, index) => {
            list.push({
                name: acc?.name || '—',
                accessoryId:
                    acc?.accessoryId != null && String(acc.accessoryId).trim() !== ''
                        ? String(acc.accessoryId).trim()
                        : `${row.assetId || '—'}${String.fromCharCode(65 + index)}`,
                amount: Number(acc?.amount) || 0,
            });
        });
    }
    return list;
}

function logoDataUri() {
    const candidates = [
        path.join(__dirname, '../assets/vega-handover-logo.png'),
        path.join(__dirname, '../../VERP_frontend/public/assets/vega-handover-logo.png'),
    ];
    for (const filePath of candidates) {
        try {
            if (!fs.existsSync(filePath)) continue;
            const buf = fs.readFileSync(filePath);
            return `data:image/png;base64,${buf.toString('base64')}`;
        } catch {
            /* try the next path */
        }
    }
    return '';
}

function detailCard(label, value) {
    return `<div style="background:${CARD_BG};border:1px solid ${LINE};border-radius:8px;padding:10px 12px;">
      <div style="font-size:11px;color:${MUTED};margin:0 0 4px 0;">${escapeHtml(label)}</div>
      <div style="font-size:13px;font-weight:700;color:${NAVY};">${escapeHtml(value)}</div>
    </div>`;
}

function sectionTitle(title, first = false) {
    return `<div style="display:flex;align-items:center;gap:8px;margin:${first ? '10px' : '14px'} 0 8px 0;">
      <span style="display:inline-block;width:4px;height:16px;background:${TEAL};border-radius:2px;"></span>
      <span style="font-size:15px;font-weight:700;color:${NAVY};">${escapeHtml(title)}</span>
    </div>`;
}

function itemsTable(rows, { accessory = false } = {}) {
    const body = (rows || [])
        .map((row, index) => {
            const id = accessory ? row.accessoryId : row.assetId;
            const remarks = accessory ? 'Included' : 'Core Asset';
            const qty = accessory ? 1 : row.quantity || 1;
            const price = accessory ? row.amount : row.assetValue;
            return `<tr>
              <td style="padding:9px 10px;border-bottom:1px solid ${LINE};color:${NAVY};">${index + 1}</td>
              <td style="padding:9px 10px;border-bottom:1px solid ${LINE};color:${NAVY};">${escapeHtml(row.name || '—')}</td>
              <td style="padding:9px 10px;border-bottom:1px solid ${LINE};color:${TEAL};font-weight:700;white-space:nowrap;">${escapeHtml(id || '—')}</td>
              <td style="padding:9px 10px;border-bottom:1px solid ${LINE};text-align:center;color:${NAVY};">${qty}</td>
              <td style="padding:9px 10px;border-bottom:1px solid ${LINE};text-align:right;color:${NAVY};white-space:nowrap;">${escapeHtml(formatPrice(price))}</td>
              <td style="padding:9px 10px;border-bottom:1px solid ${LINE};color:${NAVY};">${remarks}</td>
            </tr>`;
        })
        .join('');

    if (!body) {
        return `<p style="margin:0;padding:10px 12px;border:1px solid ${LINE};border-radius:8px;color:${MUTED};font-size:12px;">No accessories attached</p>`;
    }

    return `<table style="width:100%;border-collapse:collapse;font-size:12px;">
      <thead>
        <tr style="background:${NAVY};color:#ffffff;">
          <th style="padding:8px 10px;text-align:left;font-weight:700;width:36px;">No.</th>
          <th style="padding:8px 10px;text-align:left;font-weight:700;">Item / accessory</th>
          <th style="padding:8px 10px;text-align:left;font-weight:700;">Asset ID</th>
          <th style="padding:8px 10px;text-align:center;font-weight:700;width:44px;">Qty</th>
          <th style="padding:8px 10px;text-align:right;font-weight:700;width:88px;">Price (AED)</th>
          <th style="padding:8px 10px;text-align:left;font-weight:700;width:88px;">Remarks</th>
        </tr>
      </thead>
      <tbody>${body}</tbody>
    </table>`;
}

function signatureCard(title, name, signatureUrl, pendingLabel) {
    const signature = signatureUrl
        ? `<img src="${escapeHtml(signatureUrl)}" alt="" style="max-height:48px;max-width:180px;object-fit:contain;display:block;margin-top:10px;" />`
        : `<div style="margin-top:18px;font-size:11px;color:${MUTED};">${escapeHtml(pendingLabel)}</div>`;
    return `<div style="flex:1;border:1px solid ${LINE};border-radius:8px;padding:12px 14px;min-height:88px;">
      <div style="font-size:12px;font-weight:700;color:${NAVY};">${escapeHtml(title)}</div>
      <div style="font-size:13px;font-weight:700;color:${NAVY};margin-top:6px;">${escapeHtml(name || '—')}</div>
      ${signature}
    </div>`;
}

/**
 * VEGA tools asset handover form HTML used by email attachments and server PDFs.
 */
export function buildToolsHandoverFormHtml(rows, ctx = {}) {
    const rowList = Array.isArray(rows) ? rows : [];
    const accessories = collectAccessories(rowList);
    const assetsTotal = rowList.reduce((sum, row) => sum + (Number(row.assetValue) || 0), 0);
    const accessoriesTotal = accessories.reduce((sum, acc) => sum + (Number(acc.amount) || 0), 0);
    const grandTotal = assetsTotal + accessoriesTotal;
    const handoverDate = ctx.handoverDate instanceof Date && !Number.isNaN(ctx.handoverDate.getTime())
        ? ctx.handoverDate
        : new Date();
    const generatedAt = new Date();
    const isCompany = ctx.isCompany === true;
    const assigneeName = recordedOrMissing(ctx.assigneeName);
    const employeeCode = recordedOrMissing(ctx.employeeCode);
    const department = recordedOrMissing(ctx.department);
    const hodName = recordedOrMissing(ctx.hodName);
    const assignerName = recordedOrMissing(ctx.assignerName);
    const headerId =
        rowList.length === 1
            ? rowList[0]?.assetId || '—'
            : `${rowList.length} assets`;
    const logo = logoDataUri();
    const showAck = ctx.showAssigneeSignature === true;
    const ackName = recordedOrMissing(ctx.assigneeAcknowledgeName || ctx.assigneeName);
    const declaration = isCompany
        ? `${assigneeName} acknowledges receipt of the above-mentioned asset(s) allocated for company use, subject to company policy on care, loss, and damage of company property.`
        : `I, ${assigneeName}, acknowledge receipt of the above-mentioned asset(s) for use in the course of my assignment with the company, subject to company policy on care, loss, and damage of company property.`;
    const assetCountLabel = `${rowList.length} main asset${rowList.length === 1 ? '' : 's'} + ${accessories.length} accessor${accessories.length === 1 ? 'y' : 'ies'}`;

    const empty = rowList.length === 0;
    const body = empty
        ? `<p style="padding:24px;font-family:${FONT};">No assets in this assignment.</p>`
        : `
    <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:16px;">
      <div>
        ${logo ? `<img src="${logo}" alt="VEGA" style="height:42px;width:auto;display:block;" />` : `<div style="font-size:22px;font-weight:800;color:${NAVY};">VEGA</div>`}
      </div>
      <div style="text-align:right;">
        <div style="font-size:12px;font-weight:700;color:${NAVY};letter-spacing:0.02em;">VEGA DIGITAL IT SOLUTIONS LLC</div>
        <div style="font-size:11px;color:${MUTED};margin-top:2px;">Asset management / VeRP</div>
      </div>
    </div>
    <div style="height:3px;background:${TEAL};margin:12px 0 16px 0;"></div>

    <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:16px;margin-bottom:8px;">
      <div>
        <div style="font-size:26px;font-weight:800;color:${NAVY};line-height:1.15;">Asset handover form</div>
        <div style="font-size:12px;color:${MUTED};margin-top:4px;">Assignment and employee acknowledgement</div>
      </div>
      <div style="text-align:right;">
        <div style="font-size:12px;font-weight:700;color:${TEAL};">${escapeHtml(formatHeaderDate(handoverDate))}</div>
        <div style="font-size:12px;font-weight:700;color:${NAVY};margin-top:4px;">${escapeHtml(headerId)}</div>
      </div>
    </div>

    ${sectionTitle(isCompany ? 'Company & handover details' : 'Employee & handover details', true)}
    <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px;">
      ${detailCard(isCompany ? 'Company name' : 'Employee name', assigneeName)}
      ${detailCard('Handover by', assignerName)}
      ${detailCard(isCompany ? 'Company ID' : 'Employee code', employeeCode)}
      ${detailCard('Handover date', formatShortDate(handoverDate))}
      ${detailCard('HOD name', isCompany ? 'Not recorded' : hodName)}
      ${detailCard('Department', isCompany ? 'Not recorded' : department)}
    </div>

    ${sectionTitle('Assets handed over')}
    <p style="margin:0 0 10px 0;font-size:12px;color:${MUTED};">${
        isCompany
            ? `Please find the below assets allocated to ${escapeHtml(assigneeName)}.`
            : 'Please find the below assets handed over to you to carry out your assignment.'
    }</p>
    ${itemsTable(rowList)}

    ${sectionTitle('Attached accessories')}
    ${itemsTable(accessories, { accessory: true })}

    <div style="margin-top:14px;background:${CARD_BG};border:1px solid ${LINE};border-radius:8px;padding:12px 14px;display:flex;justify-content:space-between;align-items:center;">
      <div>
        <div style="font-size:11px;font-weight:700;letter-spacing:0.04em;color:${NAVY};">TOTAL ASSET VALUE</div>
        <div style="font-size:11px;color:${MUTED};margin-top:3px;">${escapeHtml(assetCountLabel)}</div>
      </div>
      <div style="font-size:22px;font-weight:800;color:${TEAL};">${escapeHtml(formatAed(grandTotal))}</div>
    </div>

    ${sectionTitle('Acknowledgement & declaration')}
    <p style="margin:0;font-size:12px;line-height:1.55;color:${NAVY};">${escapeHtml(declaration)}</p>

    <div style="display:flex;gap:12px;margin-top:16px;">
      ${signatureCard('Handover by', assignerName, ctx.assignerSignatureUrl, 'Signature recorded on original')}
      ${signatureCard(
          'Received and acknowledged',
          ackName,
          showAck ? ctx.assigneeSignatureUrl : '',
          showAck ? 'Signature recorded on original' : 'Signature pending',
      )}
    </div>

    <div style="margin-top:14px;padding-top:8px;border-top:1px solid ${LINE};display:flex;justify-content:space-between;font-size:10px;color:${MUTED};">
      <div>
        <div>Source generated: ${escapeHtml(formatGeneratedAt(generatedAt))} | Handover date: ${escapeHtml(formatShortDate(handoverDate))}</div>
        <div>Original signed record remains authoritative.</div>
      </div>
      <div>1 / 1</div>
    </div>`;

    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8"/>
<title>Asset handover form</title>
<style>
  @page { size: A4 portrait; margin: 0; }
  html, body { margin: 0; padding: 0; background: #ffffff; }
</style>
</head>
<body>
<div id="bulk-assignment-handover-pdf" class="vega-asset-handover-root" data-bulk-handover-ready="true" style="box-sizing:border-box;width:210mm;margin:0 auto;padding:12mm 14mm 10mm 14mm;font-family:${FONT};color:${NAVY};background:#ffffff;">
  ${body}
</div>
</body>
</html>`;
}

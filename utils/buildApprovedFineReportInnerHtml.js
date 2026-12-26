import {
    buildEmployeeFineReportAcknowledgementHtml,
    formatMoney,
} from './buildAssetLossFineEmailFields.js';

function esc(text) {
    return String(text ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
}

const NAVY = '#12344d';
const TEAL = '#1aa3a0';
const LABEL = '#8b97a3';
const CARD_BG = '#f3f6f8';
const LINE = '#e4eaee';
const MUTED = '#6b7c8a';

function moneyAed(value) {
    return `AED ${formatMoney(value)}`;
}

function sectionTitle(title) {
    return `
        <div style="margin:14px 0 8px;display:flex;align-items:center;">
            <span style="display:inline-block;width:4px;height:14px;background:${TEAL};border-radius:2px;margin-right:8px;"></span>
            <span style="font-size:13px;font-weight:bold;color:${NAVY};">${esc(title)}</span>
        </div>`;
}

function fieldCard(label, value) {
    return `
        <div style="background:${CARD_BG};border:1px solid ${LINE};border-radius:8px;padding:8px 10px;min-height:46px;">
            <div style="font-size:8px;color:${LABEL};margin-bottom:4px;">${esc(label)}</div>
            <div style="font-size:12px;font-weight:bold;color:${NAVY};line-height:1.3;word-wrap:break-word;">${esc(value || 'Not recorded')}</div>
        </div>`;
}

function cardRow(cards) {
    const width = `${Math.floor(100 / cards.length)}%`;
    const cells = cards
        .map((card, index) => {
            const pad = index === 0 ? '0 5px 8px 0' : index === cards.length - 1 ? '0 0 8px 5px' : '0 5px 8px';
            return `<td width="${width}" valign="top" style="width:${width};padding:${pad};">${fieldCard(card.label, card.value)}</td>`;
        })
        .join('');
    return `<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="width:100%;border-collapse:separate;">${`<tr>${cells}</tr>`}</table>`;
}

function signatureCard(role, sig) {
    const name = sig?.name ? esc(sig.name) : '—';
    const url = sig?.url ? esc(sig.url) : '';
    const signature = url
        ? `<img src="${url}" alt="" style="max-height:36px;max-width:110px;object-fit:contain;display:block;margin:8px auto 0;" />`
        : `<div style="height:36px;margin-top:8px;border-bottom:1px solid #c5d0d8;"></div>`;
    return `
        <td width="25%" valign="top" style="width:25%;padding:0 5px;">
            <div style="border:1px solid ${LINE};border-radius:8px;padding:10px 10px 12px;min-height:108px;background:#ffffff;">
                <div style="font-size:9px;color:${LABEL};">${esc(role)}</div>
                <div style="font-size:11px;font-weight:bold;color:${NAVY};margin-top:3px;">${name}</div>
                ${signature}
            </div>
        </td>`;
}

/**
 * Employee fine report body matching the approved VEGA layout:
 * header, sectioned field cards, declaration, and signature record.
 */
export function buildApprovedFineReportInnerHtml(
    fields,
    {
        signatureUrls = null,
        includeSignatures = false,
        includeAcknowledgement = false,
        includeFooter = false,
        rawPayableAmount = 0,
        logoDataUrl = '',
    } = {},
) {
    const fineId = fields?.fineId || '—';
    const payable = Number(rawPayableAmount || fields.yourFinePayment || fields.totalFine) || 0;
    const logo = logoDataUrl
        ? `<img src="${esc(logoDataUrl)}" alt="VEGA" style="height:42px;width:auto;display:block;" />`
        : `<div style="font-size:22px;font-weight:bold;color:${NAVY};letter-spacing:0.08em;">VEGA</div>`;

    const acknowledgement = includeAcknowledgement
        ? `
        ${sectionTitle('Declaration & acknowledgement')}
        <div style="font-size:11px;line-height:1.55;color:${NAVY};text-align:justify;">
            ${buildEmployeeFineReportAcknowledgementHtml(fields.employeeName, payable)}
        </div>`
        : '';

    const signatures = includeSignatures
        ? `
        ${sectionTitle('Signature & approval record')}
        <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="width:100%;border-collapse:separate;margin:0 -5px;">
            <tr>
                ${signatureCard('Employee', signatureUrls?.employee || { name: fields.employeeName })}
                ${signatureCard('HOD', signatureUrls?.hod || { name: fields.hodName })}
                ${signatureCard('HR Officer', signatureUrls?.hr)}
                ${signatureCard('Accounts', signatureUrls?.accounts)}
            </tr>
        </table>`
        : '';

    const footer = includeFooter
        ? `
        <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="width:100%;margin-top:18px;border-top:1px solid ${LINE};">
            <tr>
                <td style="padding-top:8px;font-size:9px;color:${MUTED};">
                    +971 50 168 6786 | hello@vitsllc.com | www.vitsllc.com
                </td>
                <td style="padding-top:8px;font-size:9px;color:${MUTED};text-align:right;">1 / 1</td>
            </tr>
            <tr>
                <td style="font-size:8px;color:${MUTED};">Employee fine report</td>
                <td style="font-size:8px;color:${MUTED};text-align:right;">Musaffah, Abu Dhabi, UAE</td>
            </tr>
        </table>`
        : '';

    return `
    <div style="width:100%;font-family:Arial,Helvetica,sans-serif;color:${NAVY};">
        <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="width:100%;border-collapse:collapse;">
            <tr>
                <td valign="middle" style="padding-bottom:8px;">${logo}</td>
                <td valign="middle" align="right" style="text-align:right;padding-bottom:8px;">
                    <div style="font-size:11px;font-weight:bold;color:${NAVY};">VEGA DIGITAL IT SOLUTIONS LLC</div>
                    <div style="font-size:9px;color:${MUTED};margin-top:2px;">HR &amp; Accounts / VeRP</div>
                </td>
            </tr>
        </table>
        <div style="height:2px;background:${TEAL};margin:0 0 12px;"></div>

        <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="width:100%;border-collapse:collapse;">
            <tr>
                <td valign="top">
                    <div style="font-size:22px;font-weight:bold;color:${NAVY};line-height:1.15;">Employee fine report</div>
                    <div style="font-size:10px;color:${MUTED};margin-top:4px;">Fine notification, responsibility and deduction acknowledgement</div>
                </td>
                <td valign="top" align="right" style="text-align:right;">
                    <div style="font-size:13px;font-weight:bold;color:${TEAL};">${esc(fineId)}</div>
                    <div style="font-size:9px;color:${MUTED};margin-top:4px;">Report date: ${esc(fields.reportDate || 'Not recorded')}</div>
                </td>
            </tr>
        </table>

        ${sectionTitle('Employee & fine details')}
        ${cardRow([
            { label: 'Employee name', value: fields.employeeName },
            { label: 'HOD name', value: fields.hodName },
        ])}
        ${cardRow([
            { label: 'Fine number', value: fineId },
            { label: 'Fine category', value: fields.fineCategoryLabel || fields.fineType },
            { label: 'Fine type', value: fields.fineTypeLabel || fields.fineType },
        ])}
        ${cardRow([
            { label: 'Fine date (incident reference)', value: fields.fineDateLong },
            { label: 'Asset number', value: fields.assetNumberDisplay },
            { label: 'Fine reference / number', value: fields.fineReferenceNumber },
        ])}
        ${cardRow([
            { label: 'Asset purchase date', value: fields.assetPurchaseDateDisplay },
            { label: 'Asset purchase cost', value: fields.assetPurchaseCostDisplay },
            { label: 'Asset aging', value: fields.assetAgingDisplay },
        ])}

        ${sectionTitle('Fine amounts & payment responsibility')}
        ${cardRow([
            { label: 'Actual fine amount', value: moneyAed(fields.actualFineAmount) },
            { label: 'Service charges', value: moneyAed(fields.serviceCharge) },
            { label: 'Total payable fine', value: moneyAed(fields.totalFine) },
        ])}
        ${cardRow([
            { label: 'Responsible payable person', value: fields.responsiblePayablePerson || fields.payableTypeLabel },
            { label: 'Employee payable amount', value: moneyAed(fields.yourFinePayment) },
            { label: 'Other payment (as recorded)', value: moneyAed(fields.othersPayment) },
        ])}

        ${sectionTitle('Deduction schedule')}
        ${cardRow([
            { label: 'Payable start month', value: fields.payableStartMonthLong },
            { label: 'Payable end month', value: fields.payableEndMonthLong },
            { label: 'Source of deduction', value: fields.sourceOfDeduction },
        ])}
        ${cardRow([
            { label: 'Amount deducted per month', value: moneyAed(fields.monthlyDeduction) },
            { label: 'Original fine type (source)', value: fields.originalFineType || fields.fineCategory },
        ])}

        ${sectionTitle('Other description')}
        <div style="font-size:12px;font-weight:bold;color:${NAVY};">${esc(fields.otherDescription || fields.description || '—')}</div>

        ${acknowledgement}
        ${signatures}
        ${footer}
    </div>`;
}

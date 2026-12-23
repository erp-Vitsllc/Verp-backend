import nodemailer from 'nodemailer';
import { resolveFrontendBaseUrl } from './resolveFrontendBaseUrl.js';
import { resolveEmployeeEmailWithReporteeLoaded, getFallbackEmailNote, employeeDisplayName } from './resolveEmployeeEmail.js';
import { buildEmailDedupeKey, sendErpEmail } from './emailDispatch.js';
import { vehicleServiceDetailsPath } from './vehicleServiceAdminOfficerNotification.js';
import { getDepartmentHOD } from './getDepartmentHOD.js';
import { requesterNameFromService } from './vehicleServiceNotificationCopy.js';
import { signOrKeepAttachmentUrl } from './s3Upload.js';
import User from '../models/User.js';
import EmployeeBasic from '../models/EmployeeBasic.js';
import Fine from '../models/Fine.js';

/**
 * Notify flowchart role when a vehicle service workflow step is waiting or completed.
 * @param {Array<{label:string,value:string}>} [detailRows] optional key/value rows shown under the summary
 * @param {string} [serviceReqNo] VSR number for this service (shown in subject + details)
 */
export async function sendVehicleServiceWorkflowEmail({
    recipient,
    asset,
    stageLabel,
    actionLabel,
    detailLine,
    detailRows = [],
    serviceReqNo = '',
    linkPath,
    cc = [],
    subject: subjectOverride = '',
    paragraphs = [],
    html: htmlOverride = '',
    dedupeKey: dedupeKeyOverride = '',
}) {
    try {
        const { email: to, isFallbackToReportee, employee } =
            await resolveEmployeeEmailWithReporteeLoaded(recipient);
        if (!to) {
            console.warn('[VehicleServiceWorkflow] No email for recipient', recipient?.employeeId);
            return { sent: false, reason: 'no_email' };
        }
        const full = employee || recipient;
        const greetingName =
            isFallbackToReportee && full?.primaryReportee
                ? full.primaryReportee.firstName || 'there'
                : recipient.firstName || full?.firstName || '';
        const fallbackNote =
            isFallbackToReportee && full?.primaryReportee
                ? getFallbackEmailNote(
                      employeeDisplayName(full),
                      employeeDisplayName(full.primaryReportee),
                  )
                : '';
        const emailUser = process.env.EMAIL_USER?.trim();
        const emailPass = process.env.EMAIL_PASS?.trim();
        if (!emailUser || !emailPass) return { sent: false, reason: 'no_credentials' };

        const transporter = nodemailer.createTransport({
            host: 'smtp.office365.com',
            port: 587,
            secure: false,
            auth: { user: emailUser, pass: emailPass }
        });

        const base = (resolveFrontendBaseUrl()).replace(/\/$/, '');
        const workflow = asset?.activeServiceWorkflow || {};
        const servicePath = vehicleServiceDetailsPath(
            asset?._id,
            workflow.serviceRecordId,
            workflow.serviceTypeLabel,
        );
        const fallback = servicePath
            ? `${base}${servicePath}`
            : `${base}/HRM/Asset/Vehicle/details/${asset._id}?tab=service`;
        const link = linkPath
            ? `${base}${linkPath.startsWith('/') ? linkPath : `/${linkPath}`}`
            : fallback;

        const esc = (value) =>
            String(value ?? '')
                .replace(/&/g, '&amp;')
                .replace(/</g, '&lt;')
                .replace(/>/g, '&gt;')
                .replace(/"/g, '&quot;');

        const vsr = String(serviceReqNo || '').trim();
        const plate = [asset?.plateEmirate, asset?.plateNumber].filter(Boolean).join(' ').trim();
        const incomingRows = (Array.isArray(detailRows) ? detailRows : [])
            .map((row) => ({
                label: String(row?.label || '').trim(),
                value: String(row?.value ?? '').trim(),
            }))
            .filter((row) => row.label && row.value);
        const hasVsrRow = incomingRows.some((row) => /^vsr(\s*no\.?)?$/i.test(row.label));
        const rows = [
            { label: 'Asset', value: `${asset?.assetId || ''}${asset?.name ? ` — ${asset.name}` : ''}`.trim() },
            ...(vsr && !hasVsrRow ? [{ label: 'VSR No', value: vsr }] : []),
            ...(plate ? [{ label: 'Plate', value: plate }] : []),
            ...incomingRows,
        ];

        const rowsHtml = rows
            .map(
                (row) =>
                    `<tr><td style="padding:10px 14px;font-size:12px;color:#64748b;vertical-align:top;white-space:nowrap;">${esc(row.label)}</td><td style="padding:10px 14px;font-weight:600;color:#0f172a;">${esc(row.value).replace(/\n/g, '<br/>')}</td></tr>`,
            )
            .join('');

        const subjectAsset = asset.assetId || asset.name || '';
        const subject = String(subjectOverride || '').trim() || (vsr
            ? `[VeRP] Vehicle service — ${actionLabel}: ${vsr}${subjectAsset ? ` · ${subjectAsset}` : ''}`
            : `[VeRP] Vehicle service — ${actionLabel}: ${subjectAsset}`);
        const written = (Array.isArray(paragraphs) ? paragraphs : [])
            .map((line) => `<p style="color:#334155;">${esc(line)}</p>`)
            .join('');
        const letterHtml = String(htmlOverride || '').trim();
        const html = letterHtml
            ? `${fallbackNote}${letterHtml}`
            : `
            <div style="font-family:Segoe UI,sans-serif;color:#1e293b;line-height:1.6;max-width:600px;margin:0 auto;border:1px solid #e2e8f0;border-radius:12px;overflow:hidden;">
                <div style="background:#0d9488;color:#fff;padding:18px 24px;">
                    <h1 style="margin:0;font-size:18px;">${esc(actionLabel)}</h1>
                    <p style="margin:8px 0 0;font-size:13px;opacity:.95;">${esc(stageLabel)}${vsr ? ` · ${esc(vsr)}` : ''}</p>
                </div>
                <div style="padding:24px;">
                    ${fallbackNote}
                    ${written || `<p>Hello <strong>${esc(greetingName)}</strong>,</p><p style="color:#475569;">${esc(detailLine || 'Please review this vehicle service workflow in VeRP.')}</p>`}
                    <table style="width:100%;margin:16px 0;background:#f8fafc;border-radius:8px;border:1px solid #e2e8f0;border-collapse:collapse;">
                        ${rowsHtml}
                    </table>
                    ${vehicleServiceEmailOpenLinkHtml('Open Vehicle Service Request', link)}
                </div>
            </div>`;

        const ccList = (Array.isArray(cc) ? cc : [])
            .map((addr) => String(addr || '').trim())
            .filter((addr) => addr && addr.toLowerCase() !== to.toLowerCase());

        const assetId = String(asset?._id || asset?.id || '');
        const dedupeKey = String(dedupeKeyOverride || '').trim() || buildEmailDedupeKey([
            'VehicleServiceWorkflow',
            assetId,
            vsr,
            String(stageLabel || '').trim(),
            String(actionLabel || '').trim(),
            to,
        ]);

        const result = await sendErpEmail({
            transporter,
            from: `"VeRP Portal" <${emailUser}>`,
            to,
            cc: ccList,
            subject,
            html,
            dedupeKey,
            module: 'VehicleService',
            emailType: 'workflow',
            recordId: vsr || assetId,
        });
        if (!result.sent && result.reason === 'duplicate') {
            console.log(`[VehicleServiceWorkflow] Duplicate suppressed for ${to} (${actionLabel})`);
        }
        return result;
    } catch (e) {
        console.error('[VehicleServiceWorkflow] Email error:', e.message);
        return { sent: false, reason: 'error' };
    }
}

function parseServiceRemark(service, remark = {}) {
    if (remark && typeof remark === 'object' && Object.keys(remark).length) return remark;
    if (service?.remark && typeof service.remark === 'object') return service.remark;
    try {
        const parsed = service?.remark ? JSON.parse(service.remark) : {};
        return parsed && typeof parsed === 'object' ? parsed : {};
    } catch {
        return {};
    }
}

function escapeEmailHtml(value) {
    return String(value ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
}

/** Same visible ERP link used on the initiate-service email. */
export function vehicleServiceEmailOpenLinkHtml(label, link) {
    const href = String(link || '').trim();
    const title = String(label || 'Open Vehicle Service Request').trim() || 'Open Vehicle Service Request';
    if (!href) return `<p><strong>${escapeEmailHtml(title)}:</strong></p>`;
    return `<p><strong>${escapeEmailHtml(title)}:</strong> <a href="${escapeEmailHtml(href)}">${escapeEmailHtml(href)}</a></p>`;
}

export function vehicleServiceEmailName(asset) {
    const brand = String(asset?.vehicleBrand || '').trim();
    const name = String(asset?.name || '').trim();
    if (brand && name && !name.toLowerCase().includes(brand.toLowerCase())) {
        return `${brand} ${name}`;
    }
    return name || brand || 'Vehicle';
}

export function vehicleServiceEmailTypeLabel(serviceType) {
    const type = String(serviceType || '').trim();
    return type === 'Tire Change' ? 'Tyre Change' : type;
}

export function formatVehicleServiceRequestedAt(value) {
    const date = value ? new Date(value) : new Date();
    if (Number.isNaN(date.getTime())) return '';
    return date.toLocaleString('en-GB', {
        timeZone: 'Asia/Dubai',
        day: '2-digit',
        month: 'short',
        year: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
    });
}

export function vehicleServiceCreatedLink(asset, service) {
    const base = String(resolveFrontendBaseUrl() || '').replace(/\/$/, '');
    const path = vehicleServiceDetailsPath(asset?._id, service?._id, service?.serviceType);
    if (path) return `${base}${path}`;
    if (asset?._id) return `${base}/HRM/Asset/Vehicle/details/${asset._id}?tab=service`;
    return base;
}

export function buildVehicleServiceCreatedMail({
    asset,
    service,
    remark = {},
    requesterName = '',
    adminName = '',
    serviceLink = '',
} = {}) {
    const stored = parseServiceRemark(service, remark);
    const vehicle = vehicleServiceEmailName(asset);
    const plate = [asset?.plateEmirate, asset?.plateNumber].filter(Boolean).join(' ').trim();
    const vsr = String(service?.serviceReqNo || '').trim();
    const type = vehicleServiceEmailTypeLabel(service?.serviceType);
    const assetNo = String(asset?.assetId || '').trim();
    const requester = String(requesterName || requesterNameFromService(service) || stored.requestedByName || '').trim();
    const admin = String(adminName || 'Vehicle Admin').trim() || 'Vehicle Admin';
    const requestedAt = formatVehicleServiceRequestedAt(
        stored.initiatedAt || stored.requestedAt || service?.createdAt || service?.date,
    );
    const problem = String(
        stored.problemDescription || stored.serviceIssue || service?.description || '',
    ).trim();
    const link = String(serviceLink || vehicleServiceCreatedLink(asset, service)).trim();
    const subject = `New Vehicle Service Request – ${vehicle} – ${vsr}`;
    const paragraphs = [
        `Dear ${admin},`,
        `You have received a vehicle service request from ${requester}. Please open the request and take the necessary action.`,
        'Vehicle Service Details',
        `Vehicle Name: ${vehicle}`,
        `Vehicle Number: ${plate}`,
        `Service Number: ${vsr}`,
        `Asset Number: ${assetNo}`,
        `Service Type: ${type}`,
        `Requested By: ${requester}`,
        `Requested Date: ${requestedAt}`,
        'Problem Description:',
        problem,
        'Please review the request and submit the necessary information for approval.',
        `Open Vehicle Service Request: ${link}`,
        'Regards,',
        'VERP – Vehicle Management System',
    ];
    const html = `
        <div style="font-family:Segoe UI,sans-serif;color:#1e293b;line-height:1.6;max-width:640px;">
            <p>Dear ${escapeEmailHtml(admin)},</p>
            <p>You have received a vehicle service request from <strong>${escapeEmailHtml(requester)}</strong>. Please open the request and take the necessary action.</p>
            <p><strong>Vehicle Service Details</strong></p>
            <p>
                Vehicle Name: ${escapeEmailHtml(vehicle)}<br/>
                Vehicle Number: ${escapeEmailHtml(plate)}<br/>
                Service Number: ${escapeEmailHtml(vsr)}<br/>
                Asset Number: ${escapeEmailHtml(assetNo)}<br/>
                Service Type: ${escapeEmailHtml(type)}<br/>
                Requested By: ${escapeEmailHtml(requester)}<br/>
                Requested Date: ${escapeEmailHtml(requestedAt)}
            </p>
            <p><strong>Problem Description:</strong><br/>${escapeEmailHtml(problem).replace(/\n/g, '<br/>')}</p>
            <p>Please review the request and submit the necessary information for approval.</p>
            ${vehicleServiceEmailOpenLinkHtml('Open Vehicle Service Request', link)}
            <p>Regards,<br/>VERP – Vehicle Management System</p>
        </div>`;
    return { subject, paragraphs, html, link };
}

export function vehicleServiceCreatedDedupeKey(asset, service, to) {
    return buildEmailDedupeKey([
        'VehicleServiceCreated',
        String(asset?._id || asset?.id || ''),
        String(service?._id || ''),
        String(to || '').trim().toLowerCase(),
    ]);
}

/** Email Vehicle Admin when any user creates a vehicle service of any type. */
export async function sendVehicleServiceCreatedAdminEmail({
    asset,
    service,
    requesterName = '',
} = {}) {
    if (!asset?._id || !service?._id) return;
    const admin = await getDepartmentHOD('admincontroller');
    if (!admin?._id) {
        console.warn('[VehicleService] No Vehicle Admin to email for a new service request');
        return;
    }
    const adminName = employeeDisplayName(admin) || [admin.firstName, admin.lastName].filter(Boolean).join(' ').trim();
    const mail = buildVehicleServiceCreatedMail({
        asset,
        service,
        requesterName,
        adminName,
    });
    const { email: to } = await resolveEmployeeEmailWithReporteeLoaded(admin);
    await sendVehicleServiceWorkflowEmail({
        recipient: admin,
        asset,
        stageLabel: 'Created',
        actionLabel: mail.subject,
        detailLine: mail.paragraphs[1],
        linkPath: vehicleServiceDetailsPath(asset._id, service._id, service.serviceType),
        serviceReqNo: service.serviceReqNo || '',
        subject: mail.subject,
        paragraphs: mail.paragraphs,
        html: mail.html,
        dedupeKey: vehicleServiceCreatedDedupeKey(asset, service, to),
    });
}

function moneyLabel(value) {
    const amount = Number(value);
    if (!Number.isFinite(amount) || String(value ?? '').trim() === '') return '';
    return `AED ${amount.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function textOrDash(value) {
    const text = String(value ?? '').trim();
    return text || '—';
}

export function vehicleServiceQuoteEntries(service, remark = {}) {
    const stored = parseServiceRemark(service, remark);
    const accidentQuotes = Array.isArray(stored.accidentGarageQuotes) ? stored.accidentGarageQuotes : [];
    const accidentQuote = (key) =>
        accidentQuotes.find((row) => String(row?.key || '').toLowerCase() === key) || null;
    return [
        {
            label: 'Quotation 1',
            name: stored.attachmentName || stored.quotation1Name || accidentQuote('q1')?.name || '',
            url: service?.attachment || accidentQuote('q1')?.url || '',
            amount: stored.quotation1Amount ?? stored.quotationAmounts?.q1 ?? accidentQuote('q1')?.amount,
        },
        {
            label: 'Quotation 2',
            name: stored.quotation2Name || accidentQuote('q2')?.name || '',
            url: service?.quotation2 || accidentQuote('q2')?.url || '',
            amount: stored.quotation2Amount ?? stored.quotationAmounts?.q2 ?? accidentQuote('q2')?.amount,
        },
        {
            label: 'Quotation 3',
            name: stored.quotation3Name || accidentQuote('q3')?.name || '',
            url: service?.quotation3 || accidentQuote('q3')?.url || '',
            amount: stored.quotation3Amount ?? stored.quotationAmounts?.q3 ?? accidentQuote('q3')?.amount,
        },
    ].filter((row) => row.name || row.url || (row.amount != null && String(row.amount).trim() !== ''));
}

const APPROVED_QUOTE_LABELS = {
    q1: 'Quotation 1',
    q2: 'Quotation 2',
    q3: 'Quotation 3',
};

/** Accounts letters show only the HR-approved quotation. */
export function vehicleServiceApprovedQuoteEntries(service, remark = {}, quotes = null) {
    const stored = parseServiceRemark(service, remark);
    const list = (Array.isArray(quotes) ? quotes : vehicleServiceQuoteEntries(service, stored)).filter(Boolean);
    if (!list.length) return [];

    const choice = String(stored.approvedQuotationChoice || '').trim().toLowerCase();
    const wantedLabel = APPROVED_QUOTE_LABELS[choice];
    if (wantedLabel) {
        const chosen = list.filter((quote) => String(quote.label || '') === wantedLabel);
        if (chosen.length) return chosen;
    }

    if (list.length === 1) return list;

    const approvedAmount = Number(
        stored.hrReviewApprovedAmount ?? stored.estimatedServiceCost ?? stored.estimatedCost ?? service?.value,
    );
    if (Number.isFinite(approvedAmount) && approvedAmount > 0) {
        const matched = list.filter((quote) => Number(quote.amount) === approvedAmount);
        if (matched.length === 1) return matched;
    }

    return list.slice(0, 1);
}

async function signedQuoteLink(url) {
    const raw = String(url || '').trim();
    if (!raw) return '';
    if (/^https?:\/\//i.test(raw)) return raw;
    try {
        const signed = await signOrKeepAttachmentUrl(raw);
        return String(signed || raw).trim();
    } catch {
        return raw;
    }
}

function quoteFileName(quote) {
    const named = fileNameFromQuoteValue(quote?.name);
    if (named) return named;
    return fileNameFromQuoteValue(quote?.url)
        || fileNameFromQuoteValue(quote?.href)
        || 'Quotation.pdf';
}

function fileNameFromQuoteValue(value) {
    const raw = String(value || '').trim();
    if (!raw) return '';
    let path = raw.split('?')[0];
    if (/^https?:\/\//i.test(raw)) {
        try {
            path = new URL(raw).pathname;
        } catch {
            path = raw.split('?')[0];
        }
    }
    const base = decodeURIComponent((path.split('/').pop() || '').trim());
    if (!base || /^https?:/i.test(base)) return '';
    return base.replace(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}-/i, '') || base;
}

function quotePlainLine(quote) {
    const amount = moneyLabel(quote.amount);
    return `${quote.label}: ${quoteFileName(quote)}${amount ? ` — ${amount}` : ''}`;
}

function quoteHtmlLine(quote) {
    const amount = moneyLabel(quote.amount);
    const href = String(quote.href || '').trim();
    const name = escapeEmailHtml(quoteFileName(quote));
    const fileHtml = href
        ? `<a href="${escapeEmailHtml(href)}">${name}</a>`
        : name;
    return `${escapeEmailHtml(quote.label)}: ${fileHtml}${amount ? ` — ${escapeEmailHtml(amount)}` : ''}`;
}

function employeeAllocationLines(remark = {}) {
    const rows = Array.isArray(remark.hrReviewEmployeeRows) && remark.hrReviewEmployeeRows.length
        ? remark.hrReviewEmployeeRows
        : Array.isArray(remark.employeeLiabilityRows)
          ? remark.employeeLiabilityRows
          : [];
    return rows
        .map((row) => {
            const name = String(row?.employeeName || row?.name || '').trim();
            const amount = moneyLabel(row?.paidAmount ?? row?.amount);
            if (!name && !amount) return '';
            return `${name || 'Employee'}${amount ? `: ${amount}` : ''}`;
        })
        .filter(Boolean);
}

/** HR approval letter used for every vehicle service type after Vehicle Admin submits. */
export async function buildVehicleServiceHrApprovalMail({
    asset,
    service,
    remark = {},
    requesterName = '',
    serviceLink = '',
    quoteLinks = null,
} = {}) {
    const stored = parseServiceRemark(service, remark);
    const vehicle = vehicleServiceEmailName(asset);
    const plate = [asset?.plateEmirate, asset?.plateNumber].filter(Boolean).join(' ').trim();
    const vsr = String(service?.serviceReqNo || '').trim();
    const type = vehicleServiceEmailTypeLabel(service?.serviceType);
    const assetNo = String(asset?.assetId || '').trim();
    const requester = String(requesterName || requesterNameFromService(service) || stored.requestedByName || '').trim();
    const requestedAt = formatVehicleServiceRequestedAt(
        stored.initiatedAt || stored.requestedAt || service?.createdAt || service?.date,
    );
    const problem = String(stored.problemDescription || stored.serviceIssue || service?.description || '').trim();
    const estimated =
        stored.estimatedServiceCost ||
        stored.estimatedCost ||
        stored.hrReviewApprovedAmount ||
        service?.value ||
        stored.quotation1Amount ||
        '';
    const companyShare = stored.companyShare ?? stored.hrReviewCompanyPay ?? stored.companyPayAmount ?? '';
    const employeeShare = stored.employeeShare ?? stored.hrReviewEmployeePay ?? stored.employeePayAmount ?? '';
    const adminRemarks = String(stored.adminReviewRemarks || stored.adminRemarks || '').trim();
    const link = String(serviceLink || vehicleServiceCreatedLink(asset, service)).trim();
    const quotes = Array.isArray(quoteLinks) ? quoteLinks : vehicleServiceQuoteEntries(service, stored);
    const resolvedQuotes = [];
    for (const quote of quotes) {
        resolvedQuotes.push({
            ...quote,
            href: quote.href || (await signedQuoteLink(quote.url)),
        });
    }
    const employeeLines = employeeAllocationLines(stored);
    const subject = `Seeking HR Approval for Vehicle Service – ${vehicle} – ${vsr}`;
    const intro = `A vehicle service request has been received from ${requester} and reviewed by the Vehicle Admin. Kindly review the service information and provide your approval.`;
    const quoteParagraphs = resolvedQuotes.length
        ? resolvedQuotes.map((quote) => quotePlainLine(quote))
        : ['Quotations: —'];
    const paragraphs = [
        'Dear HR,',
        intro,
        'Vehicle Service Details',
        `Vehicle Name: ${vehicle}`,
        `Vehicle Number: ${plate}`,
        `Service Number: ${vsr}`,
        `Asset Number: ${assetNo}`,
        `Service Type: ${type}`,
        `Requested By: ${requester}`,
        `Requested Date: ${requestedAt}`,
        `Vehicle Driven By: ${textOrDash(stored.vehicleDrivenByName)}`,
        'Problem Description:',
        problem || '—',
        `Estimated Service Cost: ${moneyLabel(estimated) || '—'}`,
        `Cost Responsibility: ${textOrDash(stored.costResponsibility || stored.paymentByMode)}`,
        `Company: ${textOrDash(stored.companyName || stored.companyPayPartyName)}`,
        `Company Share: ${moneyLabel(companyShare) || '—'}`,
        `Employee Share: ${moneyLabel(employeeShare) || '—'}`,
        ...(employeeLines.length ? ['Employee Cost Allocation:', ...employeeLines] : []),
        `Payment Method: ${textOrDash(stored.paymentMethod)}`,
        'Quotations:',
        ...quoteParagraphs,
        `Admin Remarks: ${textOrDash(adminRemarks)}`,
        `Open Vehicle Service Request: ${link}`,
        'Regards,',
        'VERP – Vehicle Management System',
    ];
    const quoteHtml = resolvedQuotes.length
        ? resolvedQuotes.map((quote) => quoteHtmlLine(quote)).join('<br/>')
        : '—';
    const employeeHtml = employeeLines.length
        ? `<p><strong>Employee Cost Allocation:</strong><br/>${employeeLines.map((line) => escapeEmailHtml(line)).join('<br/>')}</p>`
        : '';
    const html = `
        <div style="font-family:Segoe UI,sans-serif;color:#1e293b;line-height:1.6;max-width:640px;">
            <p>Dear HR,</p>
            <p>A vehicle service request has been received from <strong>${escapeEmailHtml(requester)}</strong> and reviewed by the Vehicle Admin. Kindly review the service information and provide your approval.</p>
            <p><strong>Vehicle Service Details</strong></p>
            <p>
                Vehicle Name: ${escapeEmailHtml(vehicle)}<br/>
                Vehicle Number: ${escapeEmailHtml(plate)}<br/>
                Service Number: ${escapeEmailHtml(vsr)}<br/>
                Asset Number: ${escapeEmailHtml(assetNo)}<br/>
                Service Type: ${escapeEmailHtml(type)}<br/>
                Requested By: ${escapeEmailHtml(requester)}<br/>
                Requested Date: ${escapeEmailHtml(requestedAt)}<br/>
                Vehicle Driven By: ${escapeEmailHtml(textOrDash(stored.vehicleDrivenByName))}
            </p>
            <p><strong>Problem Description:</strong><br/>${escapeEmailHtml(problem || '—').replace(/\n/g, '<br/>')}</p>
            <p>
                Estimated Service Cost: ${escapeEmailHtml(moneyLabel(estimated) || '—')}<br/>
                Cost Responsibility: ${escapeEmailHtml(textOrDash(stored.costResponsibility || stored.paymentByMode))}<br/>
                Company: ${escapeEmailHtml(textOrDash(stored.companyName || stored.companyPayPartyName))}<br/>
                Company Share: ${escapeEmailHtml(moneyLabel(companyShare) || '—')}<br/>
                Employee Share: ${escapeEmailHtml(moneyLabel(employeeShare) || '—')}<br/>
                Payment Method: ${escapeEmailHtml(textOrDash(stored.paymentMethod))}
            </p>
            ${employeeHtml}
            <p><strong>Quotations:</strong><br/>${quoteHtml}</p>
            <p><strong>Admin Remarks:</strong><br/>${escapeEmailHtml(textOrDash(adminRemarks)).replace(/\n/g, '<br/>')}</p>
            ${vehicleServiceEmailOpenLinkHtml('Open Vehicle Service Request', link)}
            <p>Regards,<br/>VERP – Vehicle Management System</p>
        </div>`;
    return { subject, paragraphs, html, link };
}

/** Letter sent to the Vehicle Admin when HR rejects a service request. */
export function buildVehicleServiceHrRejectionMail({
    asset,
    service,
    remark = {},
    adminName = '',
    serviceLink = '',
} = {}) {
    const stored = parseServiceRemark(service, remark);
    const vehicle = vehicleServiceEmailName(asset);
    const plate = [asset?.plateEmirate, asset?.plateNumber].filter(Boolean).join(' ').trim();
    const vsr = String(service?.serviceReqNo || '').trim();
    const type = vehicleServiceEmailTypeLabel(service?.serviceType);
    const assetNo = String(asset?.assetId || '').trim();
    const requester = String(stored.requestedByName || requesterNameFromService(service) || '').trim();
    const requestedAt = formatVehicleServiceRequestedAt(
        stored.initiatedAt || stored.requestedAt || service?.createdAt || service?.date,
    );
    const problem = String(stored.problemDescription || stored.serviceIssue || service?.description || '').trim();
    const admin = String(adminName || 'Vehicle Admin').trim() || 'Vehicle Admin';
    const rejectedBy = String(stored.workflowRejectedBy || remark.workflowRejectedBy || 'HR').trim() || 'HR';
    const rejectedAt = formatVehicleServiceRequestedAt(stored.workflowRejectedAt || remark.workflowRejectedAt || new Date());
    const reason = String(stored.workflowReturnNote || remark.workflowReturnNote || '').trim();
    const link = String(serviceLink || vehicleServiceCreatedLink(asset, service)).trim();
    const subject = `Vehicle Service Request Rejected by HR – ${vsr}`;
    const paragraphs = [
        `Dear ${admin},`,
        'Your submitted vehicle service request has been rejected by HR.',
        'Vehicle Service Details',
        `Vehicle Name: ${vehicle}`,
        `Vehicle Number: ${plate}`,
        `Service Number: ${vsr}`,
        `Asset Number: ${assetNo}`,
        `Service Type: ${type}`,
        `Requested By: ${requester}`,
        `Requested Date: ${requestedAt}`,
        'Problem Description:',
        problem,
        'Rejection Information',
        `Rejected By: ${rejectedBy}`,
        `Rejected Date: ${rejectedAt}`,
        `Rejection Reason: ${reason}`,
        'Please review the rejection reason, make the necessary corrections and resubmit the service request for HR approval.',
        `Edit and Resubmit Service Request: ${link}`,
        'Regards,',
        'VERP – Vehicle Management System',
    ];
    const html = `
        <div style="font-family:Segoe UI,sans-serif;color:#1e293b;line-height:1.6;max-width:640px;">
            <p>Dear ${escapeEmailHtml(admin)},</p>
            <p>Your submitted vehicle service request has been rejected by HR.</p>
            <p><strong>Vehicle Service Details</strong></p>
            <p>
                Vehicle Name: ${escapeEmailHtml(vehicle)}<br/>
                Vehicle Number: ${escapeEmailHtml(plate)}<br/>
                Service Number: ${escapeEmailHtml(vsr)}<br/>
                Asset Number: ${escapeEmailHtml(assetNo)}<br/>
                Service Type: ${escapeEmailHtml(type)}<br/>
                Requested By: ${escapeEmailHtml(requester)}<br/>
                Requested Date: ${escapeEmailHtml(requestedAt)}
            </p>
            <p><strong>Problem Description:</strong><br/>${escapeEmailHtml(problem).replace(/\n/g, '<br/>')}</p>
            <p><strong>Rejection Information</strong></p>
            <ul>
                <li>Rejected By: ${escapeEmailHtml(rejectedBy)}</li>
                <li>Rejected Date: ${escapeEmailHtml(rejectedAt)}</li>
                <li>Rejection Reason: ${escapeEmailHtml(reason)}</li>
            </ul>
            <p>Please review the rejection reason, make the necessary corrections and resubmit the service request for HR approval.</p>
            ${vehicleServiceEmailOpenLinkHtml('Edit and Resubmit Service Request', link)}
            <p>Regards,<br/>VERP – Vehicle Management System</p>
        </div>`;
    return { subject, paragraphs, html, link };
}

/** Letter sent to the Vehicle Admin when Accounts rejects a service request. */
export function buildVehicleServiceAccountsRejectionMail({
    asset,
    service,
    remark = {},
    adminName = '',
    serviceLink = '',
} = {}) {
    const stored = parseServiceRemark(service, remark);
    const vehicle = vehicleServiceEmailName(asset);
    const plate = [asset?.plateEmirate, asset?.plateNumber].filter(Boolean).join(' ').trim();
    const vsr = String(service?.serviceReqNo || '').trim();
    const type = vehicleServiceEmailTypeLabel(service?.serviceType);
    const assetNo = String(asset?.assetId || '').trim();
    const requester = String(stored.requestedByName || requesterNameFromService(service) || '').trim();
    const requestedAt = formatVehicleServiceRequestedAt(
        stored.initiatedAt || stored.requestedAt || service?.createdAt || service?.date,
    );
    const problem = String(stored.problemDescription || stored.serviceIssue || service?.description || '').trim();
    const admin = String(adminName || 'Vehicle Admin').trim() || 'Vehicle Admin';
    const rejectedBy = String(stored.workflowRejectedBy || remark.workflowRejectedBy || 'Accounts').trim() || 'Accounts';
    const rejectedAtRaw = stored.workflowRejectedAt || remark.workflowRejectedAt;
    const rejectedAt = rejectedAtRaw ? formatVehicleServiceRequestedAt(rejectedAtRaw) : formatVehicleServiceRequestedAt(new Date());
    const estimated = moneyLabel(
        stored.hrReviewApprovedAmount ?? stored.estimatedServiceCost ?? stored.estimatedCost ?? service?.value,
    ) || '—';
    const reason = String(stored.workflowReturnNote || remark.workflowReturnNote || '').trim();
    const link = String(serviceLink || vehicleServiceCreatedLink(asset, service)).trim();
    const subject = `Vehicle Service Request Rejected by Accounts – ${vsr}`;
    const paragraphs = [
        `Dear ${admin},`,
        'The following vehicle service request has been rejected by Accounts.',
        'Vehicle Service Details',
        `Vehicle Name: ${vehicle}`,
        `Vehicle Number: ${plate}`,
        `Service Number: ${vsr}`,
        `Asset Number: ${assetNo}`,
        `Service Type: ${type}`,
        `Requested By: ${requester}`,
        `Requested Date: ${requestedAt}`,
        'Problem Description:',
        problem || '—',
        'Rejection Information',
        `Rejected By: ${rejectedBy}`,
        `Rejected Date: ${rejectedAt}`,
        `Estimated Service Cost: ${estimated}`,
        `Rejection Reason: ${reason}`,
        'Please review the financial information, make the necessary corrections and resubmit the service request through the approval workflow.',
        `Edit and Resubmit Service Request: ${link}`,
        'Regards,',
        'VERP – Vehicle Management System',
    ];
    const html = `
        <div style="font-family:Segoe UI,sans-serif;color:#1e293b;line-height:1.6;max-width:640px;">
            <p>Dear ${escapeEmailHtml(admin)},</p>
            <p>The following vehicle service request has been rejected by Accounts.</p>
            <p><strong>Vehicle Service Details</strong></p>
            <p>
                Vehicle Name: ${escapeEmailHtml(vehicle)}<br/>
                Vehicle Number: ${escapeEmailHtml(plate)}<br/>
                Service Number: ${escapeEmailHtml(vsr)}<br/>
                Asset Number: ${escapeEmailHtml(assetNo)}<br/>
                Service Type: ${escapeEmailHtml(type)}<br/>
                Requested By: ${escapeEmailHtml(requester)}<br/>
                Requested Date: ${escapeEmailHtml(requestedAt)}
            </p>
            <p><strong>Problem Description:</strong><br/>${escapeEmailHtml(problem || '—').replace(/\n/g, '<br/>')}</p>
            <p><strong>Rejection Information</strong></p>
            <ul>
                <li>Rejected By: ${escapeEmailHtml(rejectedBy)}</li>
                <li>Rejected Date: ${escapeEmailHtml(rejectedAt)}</li>
                <li>Estimated Service Cost: ${escapeEmailHtml(estimated)}</li>
                <li>Rejection Reason: ${escapeEmailHtml(reason)}</li>
            </ul>
            <p>Please review the financial information, make the necessary corrections and resubmit the service request through the approval workflow.</p>
            ${vehicleServiceEmailOpenLinkHtml('Edit and Resubmit Service Request', link)}
            <p>Regards,<br/>VERP – Vehicle Management System</p>
        </div>`;
    return { subject, paragraphs, html, link };
}

function quoteAmountValue(value) {
    const amount = Number(value);
    return Number.isFinite(amount) && amount > 0 ? amount : null;
}

function revisedEstimatedCostLabel(stored = {}, service = {}) {
    const direct = stored.hrReviewApprovedAmount ?? stored.estimatedServiceCost ?? stored.estimatedCost ?? service?.value;
    const directLabel = moneyLabel(direct);
    if (directLabel) return directLabel;
    const quotes = vehicleServiceQuoteEntries(service, stored)
        .map((quote) => ({ label: quote.label, amount: quoteAmountValue(quote.amount) }))
        .filter((quote) => quote.amount != null);
    if (quotes.length === 1) return moneyLabel(quotes[0].amount);
    if (quotes.length > 1) {
        return quotes.map((quote) => `${quote.label} ${moneyLabel(quote.amount)}`).join('; ');
    }
    return '—';
}

/** Letter sent when the Vehicle Admin resubmits a previously rejected request. */
async function buildVehicleServiceResubmitMail({
    asset,
    service,
    remark = {},
    recipientName = '',
    adminName = '',
    serviceLink = '',
    quoteLinks = null,
    recipientRole = 'hr',
} = {}) {
    const stored = parseServiceRemark(service, remark);
    const vehicle = vehicleServiceEmailName(asset);
    const plate = [asset?.plateEmirate, asset?.plateNumber].filter(Boolean).join(' ').trim();
    const vsr = String(service?.serviceReqNo || '').trim();
    const type = vehicleServiceEmailTypeLabel(service?.serviceType);
    const assetNo = String(asset?.assetId || '').trim();
    const requester = String(stored.requestedByName || requesterNameFromService(service) || '').trim();
    const requestedAt = formatVehicleServiceRequestedAt(
        stored.initiatedAt || stored.requestedAt || service?.createdAt || service?.date,
    );
    const problem = String(stored.problemDescription || stored.serviceIssue || service?.description || '').trim();
    const toAccounts = recipientRole === 'accounts';
    const recipient = String(recipientName || (toAccounts ? 'Accounts Officer' : 'HR Officer')).trim()
        || (toAccounts ? 'Accounts Officer' : 'HR Officer');
    const admin = String(
        adminName
        || stored.accountsResubmittedByName
        || stored.hrResubmittedByName
        || stored.adminOfficerAcceptedByName
        || 'Vehicle Admin',
    ).trim() || 'Vehicle Admin';
    const previousReason = String(
        stored.previousRejectionReason || stored.workflowReturnNote || remark.previousRejectionReason || remark.workflowReturnNote || '',
    ).trim();
    const corrections = String(
        stored.correctionDetails || stored.adminReviewRemarks || stored.adminRemarks || problem || '',
    ).trim() || (toAccounts
        ? 'The Vehicle Admin updated the service request and resubmitted it for Accounts approval.'
        : 'The Vehicle Admin updated the service request and resubmitted it for HR approval.');
    const estimated = revisedEstimatedCostLabel(stored, service);
    const companyShare = moneyLabel(stored.companyShare ?? stored.hrReviewCompanyPay ?? stored.companyPayAmount) || '—';
    const employeeShare = moneyLabel(stored.employeeShare ?? stored.hrReviewEmployeePay ?? stored.employeePayAmount) || '—';
    const resubmittedAt = formatVehicleServiceRequestedAt(
        (toAccounts ? stored.accountsResubmittedAt : stored.hrResubmittedAt) || stored.hrResubmittedAt || stored.accountsResubmittedAt || new Date(),
    );
    const link = String(serviceLink || vehicleServiceCreatedLink(asset, service)).trim();
    const quotes = toAccounts
        ? vehicleServiceApprovedQuoteEntries(service, stored, Array.isArray(quoteLinks) ? quoteLinks : null)
        : (Array.isArray(quoteLinks) ? quoteLinks : vehicleServiceQuoteEntries(service, stored));
    const resolvedQuotes = [];
    for (const quote of quotes) {
        resolvedQuotes.push({
            ...quote,
            href: quote.href || (await signedQuoteLink(quote.url)),
        });
    }
    const quoteHeading = toAccounts ? 'Approved Quotation' : 'Updated Quotations';
    const quoteParagraphs = resolvedQuotes.length
        ? resolvedQuotes.map((quote) => quotePlainLine(quote))
        : [`${quoteHeading}: —`];
    const subject = toAccounts
        ? `Vehicle Service Request Resubmitted for Accounts Approval – ${vehicle} – ${vsr}`
        : `Vehicle Service Request Resubmitted for HR Approval – ${vehicle} – ${vsr}`;
    const paragraphs = [
        `Dear ${recipient},`,
        `The previously rejected vehicle service request has been corrected and resubmitted by ${admin}.`,
        'Kindly review the updated information and provide your approval.',
        'Vehicle Service Details',
        `Vehicle Name: ${vehicle}`,
        `Vehicle Number: ${plate}`,
        `Service Number: ${vsr}`,
        `Asset Number: ${assetNo}`,
        `Service Type: ${type}`,
        `Requested By: ${requester}`,
        `Requested Date: ${requestedAt}`,
        'Problem Description:',
        problem || '—',
        'Resubmission Information',
        `Previous Rejection Reason: ${previousReason || '—'}`,
        `Corrections Made: ${corrections}`,
        `Revised Estimated Cost: ${estimated}`,
        `Company Liability: ${companyShare}`,
        `Employee Liability: ${employeeShare}`,
        ...(resolvedQuotes.length ? [`${quoteHeading}:`, ...quoteParagraphs] : quoteParagraphs),
        `Resubmitted By: ${admin}`,
        `Resubmitted Date: ${resubmittedAt}`,
        `Review Resubmitted Request: ${link}`,
        'Regards,',
        'VERP – Vehicle Management System',
    ];
    const quoteHtml = resolvedQuotes.length
        ? resolvedQuotes.map((quote) => quoteHtmlLine(quote)).join('<br/>')
        : '—';
    const html = `
        <div style="font-family:Segoe UI,sans-serif;color:#1e293b;line-height:1.6;max-width:640px;">
            <p>Dear ${escapeEmailHtml(recipient)},</p>
            <p>The previously rejected vehicle service request has been corrected and resubmitted by <strong>${escapeEmailHtml(admin)}</strong>.</p>
            <p>Kindly review the updated information and provide your approval.</p>
            <p><strong>Vehicle Service Details</strong></p>
            <p>
                Vehicle Name: ${escapeEmailHtml(vehicle)}<br/>
                Vehicle Number: ${escapeEmailHtml(plate)}<br/>
                Service Number: ${escapeEmailHtml(vsr)}<br/>
                Asset Number: ${escapeEmailHtml(assetNo)}<br/>
                Service Type: ${escapeEmailHtml(type)}<br/>
                Requested By: ${escapeEmailHtml(requester)}<br/>
                Requested Date: ${escapeEmailHtml(requestedAt)}
            </p>
            <p><strong>Problem Description:</strong><br/>${escapeEmailHtml(problem || '—').replace(/\n/g, '<br/>')}</p>
            <p><strong>Resubmission Information</strong></p>
            <ul>
                <li>Previous Rejection Reason: ${escapeEmailHtml(previousReason || '—')}</li>
                <li>Corrections Made: ${escapeEmailHtml(corrections)}</li>
                <li>Revised Estimated Cost: ${escapeEmailHtml(estimated)}</li>
                <li>Company Liability: ${escapeEmailHtml(companyShare)}</li>
                <li>Employee Liability: ${escapeEmailHtml(employeeShare)}</li>
                <li>${quoteHeading}:<br/>${quoteHtml}</li>
                <li>Resubmitted By: ${escapeEmailHtml(admin)}</li>
                <li>Resubmitted Date: ${escapeEmailHtml(resubmittedAt)}</li>
            </ul>
            ${vehicleServiceEmailOpenLinkHtml('Review Resubmitted Request', link)}
            <p>Regards,<br/>VERP – Vehicle Management System</p>
        </div>`;
    return { subject, paragraphs, html, link };
}

/** Letter sent to HR when the Vehicle Admin resubmits a request HR rejected. */
export async function buildVehicleServiceHrResubmitMail({
    asset,
    service,
    remark = {},
    hrName = '',
    adminName = '',
    serviceLink = '',
    quoteLinks = null,
} = {}) {
    return buildVehicleServiceResubmitMail({
        asset,
        service,
        remark,
        recipientName: hrName,
        adminName,
        serviceLink,
        quoteLinks,
        recipientRole: 'hr',
    });
}

/** Letter sent to Accounts after HR approves a vehicle service request. */
export async function buildVehicleServiceAccountsApprovalMail({
    asset,
    service,
    remark = {},
    accountsName = '',
    requesterName = '',
    serviceLink = '',
    quoteLinks = null,
} = {}) {
    const stored = parseServiceRemark(service, remark);
    const vehicle = vehicleServiceEmailName(asset);
    const plate = [asset?.plateEmirate, asset?.plateNumber].filter(Boolean).join(' ').trim();
    const vsr = String(service?.serviceReqNo || '').trim();
    const type = vehicleServiceEmailTypeLabel(service?.serviceType);
    const assetNo = String(asset?.assetId || '').trim();
    const requester = String(requesterName || requesterNameFromService(service) || stored.requestedByName || '').trim();
    const requestedAt = formatVehicleServiceRequestedAt(
        stored.initiatedAt || stored.requestedAt || service?.createdAt || service?.date,
    );
    const problem = String(stored.problemDescription || stored.serviceIssue || service?.description || '').trim();
    const accounts = String(accountsName || 'Accounts Officer').trim() || 'Accounts Officer';
    const estimated = moneyLabel(
        stored.hrReviewApprovedAmount ?? stored.estimatedServiceCost ?? stored.estimatedCost ?? service?.value,
    ) || '—';
    const companyName = textOrDash(stored.companyName || stored.companyPayPartyName);
    const companyShare = moneyLabel(stored.companyShare ?? stored.hrReviewCompanyPay ?? stored.companyPayAmount) || '—';
    const employeeShare = moneyLabel(stored.employeeShare ?? stored.hrReviewEmployeePay ?? stored.employeePayAmount) || '—';
    const responsibleEmployee = responsibleEmployeeLabel(stored);
    const hrHistory = lastWorkflowApproval(asset, service, ['pending_hr', 'hr']);
    const hrBy = textOrDash(
        stored.hrReviewApprovedByName
        || stored.hrApprovedByName
        || stored.hrScheduleApprovedByName
        || stored.hrOnServiceApprovedByName
        || stored.hrPaymentApprovedByName
        || hrHistory?.byName,
    );
    const hrAtRaw = stored.hrReviewApprovedAt
        || stored.hrApprovedAt
        || stored.hrScheduleApprovedAt
        || stored.hrOnServiceApprovedAt
        || stored.hrPaymentApprovedAt
        || hrHistory?.at;
    const hrAt = hrAtRaw ? formatVehicleServiceRequestedAt(hrAtRaw) : '—';
    const hrRemarks = textOrDash(stored.hrRemarks || stored.hrReviewRemarks || hrHistory?.note);
    const link = String(serviceLink || vehicleServiceCreatedLink(asset, service)).trim();
    const quotes = vehicleServiceApprovedQuoteEntries(
        service,
        stored,
        Array.isArray(quoteLinks) ? quoteLinks : null,
    );
    const resolvedQuotes = [];
    for (const quote of quotes) {
        resolvedQuotes.push({
            ...quote,
            href: quote.href || (await signedQuoteLink(quote.url)),
        });
    }
    const quoteParagraphs = resolvedQuotes.length
        ? resolvedQuotes.map((quote) => quotePlainLine(quote))
        : ['Approved Quotation: —'];
    const subject = `Seeking Accounts Approval for Vehicle Service – ${vehicle} – ${vsr}`;
    const paragraphs = [
        `Dear ${accounts},`,
        `The following vehicle service request initiated by ${requester} has been reviewed and approved by HR.`,
        'Please review the service cost, approved quotation and financial responsibility, and provide your approval.',
        'Vehicle Service Details',
        `Vehicle Name: ${vehicle}`,
        `Vehicle Number: ${plate}`,
        `Service Number: ${vsr}`,
        `Asset Number: ${assetNo}`,
        `Service Type: ${type}`,
        `Requested By: ${requester}`,
        `Requested Date: ${requestedAt}`,
        'Problem Description:',
        problem || '—',
        'Service Cost Information',
        `Estimated Cost: ${estimated}`,
        `Company Name: ${companyName}`,
        `Company Liability: ${companyShare}`,
        `Responsible Employee: ${responsibleEmployee}`,
        `Employee Liability: ${employeeShare}`,
        ...(resolvedQuotes.length ? ['Approved Quotation:', ...quoteParagraphs] : quoteParagraphs),
        'HR Approval Information',
        `Approved By: ${hrBy}`,
        `Approved Date: ${hrAt}`,
        `HR Remarks: ${hrRemarks}`,
        `Review and Approve Service: ${link}`,
        'Regards,',
        'VERP – Vehicle Management System',
    ];
    const quoteHtml = resolvedQuotes.length
        ? resolvedQuotes.map((quote) => quoteHtmlLine(quote)).join('<br/>')
        : '—';
    const html = `
        <div style="font-family:Segoe UI,sans-serif;color:#1e293b;line-height:1.6;max-width:640px;">
            <p>Dear ${escapeEmailHtml(accounts)},</p>
            <p>The following vehicle service request initiated by <strong>${escapeEmailHtml(requester)}</strong> has been reviewed and approved by HR.</p>
            <p>Please review the service cost, approved quotation and financial responsibility, and provide your approval.</p>
            <p><strong>Vehicle Service Details</strong></p>
            <p>
                Vehicle Name: ${escapeEmailHtml(vehicle)}<br/>
                Vehicle Number: ${escapeEmailHtml(plate)}<br/>
                Service Number: ${escapeEmailHtml(vsr)}<br/>
                Asset Number: ${escapeEmailHtml(assetNo)}<br/>
                Service Type: ${escapeEmailHtml(type)}<br/>
                Requested By: ${escapeEmailHtml(requester)}<br/>
                Requested Date: ${escapeEmailHtml(requestedAt)}
            </p>
            <p><strong>Problem Description:</strong><br/>${escapeEmailHtml(problem || '—').replace(/\n/g, '<br/>')}</p>
            <p><strong>Service Cost Information</strong></p>
            <ul>
                <li>Estimated Cost: ${escapeEmailHtml(estimated)}</li>
                <li>Company Name: ${escapeEmailHtml(companyName)}</li>
                <li>Company Liability: ${escapeEmailHtml(companyShare)}</li>
                <li>Responsible Employee: ${escapeEmailHtml(responsibleEmployee)}</li>
                <li>Employee Liability: ${escapeEmailHtml(employeeShare)}</li>
                <li>Approved Quotation:<br/>${quoteHtml}</li>
            </ul>
            <p><strong>HR Approval Information</strong></p>
            <ul>
                <li>Approved By: ${escapeEmailHtml(hrBy)}</li>
                <li>Approved Date: ${escapeEmailHtml(hrAt)}</li>
                <li>HR Remarks: ${escapeEmailHtml(hrRemarks)}</li>
            </ul>
            ${vehicleServiceEmailOpenLinkHtml('Review and Approve Service', link)}
            <p>Regards,<br/>VERP – Vehicle Management System</p>
        </div>`;
    return { subject, paragraphs, html, link };
}

/** Letter sent to Accounts when the Vehicle Admin resubmits a request Accounts rejected. */
export async function buildVehicleServiceAccountsResubmitMail({
    asset,
    service,
    remark = {},
    accountsName = '',
    adminName = '',
    serviceLink = '',
    quoteLinks = null,
} = {}) {
    return buildVehicleServiceResubmitMail({
        asset,
        service,
        remark,
        recipientName: accountsName,
        adminName,
        serviceLink,
        quoteLinks,
        recipientRole: 'accounts',
    });
}

function lastWorkflowApproval(asset, service, stages) {
    const wanted = new Set((stages || []).map((stage) => String(stage || '').toLowerCase()));
    const history = [
        ...(Array.isArray(asset?.activeServiceWorkflow?.history) ? asset.activeServiceWorkflow.history : []),
        ...(Array.isArray(service?.workflowSnapshot?.history) ? service.workflowSnapshot.history : []),
    ];
    return [...history].reverse().find((row) => {
        const action = String(row?.action || '').toLowerCase();
        const stage = String(row?.stage || '').toLowerCase();
        return action === 'approve' && wanted.has(stage);
    }) || null;
}

/** Letter sent to the Vehicle Admin after HR and Accounts approve, so Schedule can be created. */
export function buildVehicleServiceScheduleMail({
    asset,
    service,
    remark = {},
    adminName = '',
    serviceLink = '',
} = {}) {
    const stored = parseServiceRemark(service, remark);
    const vehicle = vehicleServiceEmailName(asset);
    const plate = [asset?.plateEmirate, asset?.plateNumber].filter(Boolean).join(' ').trim();
    const vsr = String(service?.serviceReqNo || '').trim();
    const type = vehicleServiceEmailTypeLabel(service?.serviceType);
    const assetNo = String(asset?.assetId || '').trim();
    const requester = String(stored.requestedByName || requesterNameFromService(service) || '').trim();
    const requestedAt = formatVehicleServiceRequestedAt(
        stored.initiatedAt || stored.requestedAt || service?.createdAt || service?.date,
    );
    const problem = String(stored.problemDescription || stored.serviceIssue || service?.description || '').trim();
    const admin = String(adminName || 'Vehicle Admin').trim() || 'Vehicle Admin';
    const hrHistory = lastWorkflowApproval(asset, service, ['pending_hr', 'hr']);
    const accountsHistory = lastWorkflowApproval(asset, service, ['pending_accounts', 'accounts']);
    const approvedCost = moneyLabel(
        stored.hrReviewApprovedAmount ?? stored.estimatedServiceCost ?? stored.estimatedCost ?? service?.value,
    ) || '—';
    const companyName = textOrDash(stored.companyName || stored.companyPayPartyName);
    const companyShare = moneyLabel(stored.companyShare ?? stored.hrReviewCompanyPay ?? stored.companyPayAmount) || '—';
    const employeeShare = moneyLabel(stored.employeeShare ?? stored.hrReviewEmployeePay ?? stored.employeePayAmount) || '—';
    const hrBy = textOrDash(
        stored.hrReviewApprovedByName
        || stored.hrApprovedByName
        || stored.hrScheduleApprovedByName
        || stored.hrOnServiceApprovedByName
        || hrHistory?.byName,
    );
    const hrAtRaw = stored.hrReviewApprovedAt
        || stored.hrApprovedAt
        || stored.hrScheduleApprovedAt
        || stored.hrOnServiceApprovedAt
        || hrHistory?.at;
    const hrAt = hrAtRaw ? formatVehicleServiceRequestedAt(hrAtRaw) : '—';
    const accountsBy = textOrDash(
        stored.accountsApprovedByName
        || stored.accountsQuoteApprovedByName
        || accountsHistory?.byName,
    );
    const accountsAtRaw = stored.accountsApprovedAt
        || stored.accountsQuoteApprovedAt
        || accountsHistory?.at;
    const accountsAt = accountsAtRaw ? formatVehicleServiceRequestedAt(accountsAtRaw) : '—';
    const accountsRemarks = textOrDash(stored.accountsRemarks || stored.accountsReviewDescription);
    const link = String(serviceLink || vehicleServiceCreatedLink(asset, service)).trim();
    const subject = `Vehicle Service Approved – Service Scheduling Required – ${vehicle} – ${vsr}`;
    const paragraphs = [
        `Dear ${admin},`,
        'The following vehicle service request has been successfully approved by HR and Accounts.',
        'Please proceed with scheduling the vehicle service and notify the assigned employee.',
        'Vehicle Service Details',
        `Vehicle Name: ${vehicle}`,
        `Vehicle Number: ${plate}`,
        `Service Number: ${vsr}`,
        `Asset Number: ${assetNo}`,
        `Service Type: ${type}`,
        `Requested By: ${requester}`,
        `Requested Date: ${requestedAt}`,
        'Problem Description:',
        problem || '—',
        'Approved Service Cost',
        `Approved Estimated Cost: ${approvedCost}`,
        `Company Name: ${companyName}`,
        `Company Liability: ${companyShare}`,
        `Employee Liability: ${employeeShare}`,
        'Approval Information',
        `HR Approved By: ${hrBy}`,
        `HR Approved Date: ${hrAt}`,
        `Accounts Approved By: ${accountsBy}`,
        `Accounts Approved Date: ${accountsAt}`,
        `Accounts Remarks: ${accountsRemarks}`,
        'Please update the garage information, service start date, expected completion date and other necessary details.',
        `Create Service Schedule: ${link}`,
        'Regards,',
        'VERP – Vehicle Management System',
    ];
    const html = `
        <div style="font-family:Segoe UI,sans-serif;color:#1e293b;line-height:1.6;max-width:640px;">
            <p>Dear ${escapeEmailHtml(admin)},</p>
            <p>The following vehicle service request has been successfully approved by HR and Accounts.</p>
            <p>Please proceed with scheduling the vehicle service and notify the assigned employee.</p>
            <p><strong>Vehicle Service Details</strong></p>
            <p>
                Vehicle Name: ${escapeEmailHtml(vehicle)}<br/>
                Vehicle Number: ${escapeEmailHtml(plate)}<br/>
                Service Number: ${escapeEmailHtml(vsr)}<br/>
                Asset Number: ${escapeEmailHtml(assetNo)}<br/>
                Service Type: ${escapeEmailHtml(type)}<br/>
                Requested By: ${escapeEmailHtml(requester)}<br/>
                Requested Date: ${escapeEmailHtml(requestedAt)}
            </p>
            <p><strong>Problem Description:</strong><br/>${escapeEmailHtml(problem || '—').replace(/\n/g, '<br/>')}</p>
            <p><strong>Approved Service Cost</strong></p>
            <ul>
                <li>Approved Estimated Cost: ${escapeEmailHtml(approvedCost)}</li>
                <li>Company Name: ${escapeEmailHtml(companyName)}</li>
                <li>Company Liability: ${escapeEmailHtml(companyShare)}</li>
                <li>Employee Liability: ${escapeEmailHtml(employeeShare)}</li>
            </ul>
            <p><strong>Approval Information</strong></p>
            <ul>
                <li>HR Approved By: ${escapeEmailHtml(hrBy)}</li>
                <li>HR Approved Date: ${escapeEmailHtml(hrAt)}</li>
                <li>Accounts Approved By: ${escapeEmailHtml(accountsBy)}</li>
                <li>Accounts Approved Date: ${escapeEmailHtml(accountsAt)}</li>
                <li>Accounts Remarks: ${escapeEmailHtml(accountsRemarks)}</li>
            </ul>
            <p>Please update the garage information, service start date, expected completion date and other necessary details.</p>
            ${vehicleServiceEmailOpenLinkHtml('Create Service Schedule', link)}
            <p>Regards,<br/>VERP – Vehicle Management System</p>
        </div>`;
    return { subject, paragraphs, html, link };
}

function moneyNumber(value) {
    if (value == null || String(value).trim() === '') return null;
    const amount = Number(value);
    return Number.isFinite(amount) ? amount : null;
}

function signedMoneyLabel(value) {
    const amount = moneyNumber(value);
    if (amount == null) return '—';
    const formatted = Math.abs(amount).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    return amount < 0 ? `AED -${formatted}` : `AED ${formatted}`;
}

function responsibleEmployeeLabel(remark = {}) {
    const rows = employeeAllocationLines(remark);
    if (rows.length) return rows.join(', ');
    return textOrDash(
        remark.vehicleDrivenByName
        || remark.carDrivenByName
        || remark.handedOverToName
        || remark.employeePayPartyName,
    );
}

function documentLinkHtml(label, name, url) {
    const href = String(url || '').trim();
    const file = String(name || '').trim();
    if (!href) return `${escapeEmailHtml(label)}: —`;
    const text = documentDisplayName(file, href);
    return `${escapeEmailHtml(label)}: <a href="${escapeEmailHtml(href)}">${escapeEmailHtml(text)}</a>`;
}

function documentDisplayName(name, url) {
    const named = String(name || '').trim();
    if (named && !/^https?:\/\//i.test(named)) return named;
    const source = String(url || named).trim().split('?')[0];
    let path = source;
    if (/^https?:\/\//i.test(source)) {
        try {
            path = new URL(source).pathname;
        } catch {
            path = source;
        }
    }
    const base = decodeURIComponent((path.split('/').pop() || '').trim());
    if (!base || /^https?:/i.test(base)) return 'Document.pdf';
    return base.replace(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}-/i, '') || base;
}

/** Letter sent to the Accounts Officer after Complete Service, when Make Payment is open. */
export async function buildVehicleServicePaymentMail({
    asset,
    service,
    remark = {},
    accountsName = '',
    requesterName = '',
    serviceLink = '',
} = {}) {
    const stored = parseServiceRemark(service, remark);
    const vehicle = vehicleServiceEmailName(asset);
    const plate = [asset?.plateEmirate, asset?.plateNumber].filter(Boolean).join(' ').trim();
    const vsr = String(service?.serviceReqNo || '').trim();
    const type = vehicleServiceEmailTypeLabel(service?.serviceType);
    const assetNo = String(asset?.assetId || '').trim();
    const requester = String(requesterName || stored.requestedByName || requesterNameFromService(service) || '').trim();
    const requestedAt = formatVehicleServiceRequestedAt(
        stored.initiatedAt || stored.requestedAt || service?.createdAt || service?.date,
    );
    const problem = String(stored.problemDescription || stored.serviceIssue || service?.description || '').trim();
    const accounts = String(accountsName || 'Accounts Officer').trim() || 'Accounts Officer';
    const approved = moneyNumber(
        stored.hrReviewApprovedAmount ?? stored.estimatedServiceCost ?? stored.estimatedCost,
    );
    const invoice = moneyNumber(
        stored.actualServiceCost ?? stored.totalServiceCharge ?? stored.garageBillAmount ?? service?.value,
    );
    const variance = approved != null && invoice != null ? invoice - approved : null;
    const companyShare = stored.companyShare ?? stored.hrReviewCompanyPay ?? stored.companyPayAmount;
    const employeeShare = stored.employeeShare ?? stored.hrReviewEmployeePay ?? stored.employeePayAmount ?? stored.employeeLiabilityTotal;
    const insurance = moneyNumber(
        stored.insuranceContribution ?? stored.insuranceAmount ?? stored.insuranceCoverAmount,
    );
    const completedAt = formatVehicleServiceRequestedAt(
        stored.vehicleServiceCompletedAt || stored.oilServiceEndedAt || stored.actualCompletionDate || new Date(),
    );
    const invoiceUrl = await signedQuoteLink(service?.shopInvoice || stored.garageInvoiceUrl || stored.shopInvoiceUrl);
    const reportRaw = service?.serviceCompletionReport || stored.garageReportUrl || '';
    const reportUrl = await signedQuoteLink(
        reportRaw && reportRaw !== (service?.shopInvoice || '') ? reportRaw : '',
    );
    const link = String(serviceLink || vehicleServiceCreatedLink(asset, service)).trim();
    const subject = vsr
        ? `Payment and Accounts Information Required – ${vehicle} – ${vsr}`
        : `Payment and Accounts Information Required – ${vehicle}`;
    const insuranceLabel = insurance != null ? moneyLabel(insurance) : 'Not applicable';
    const paragraphs = [
        `Dear ${accounts},`,
        'The following vehicle service has been completed successfully.',
        'Please proceed with the payment, update the Accounts information and complete the necessary financial procedures.',
        'Vehicle Service Details',
        `Vehicle Name: ${vehicle}`,
        `Vehicle Number: ${plate}`,
        `Service Number: ${vsr}`,
        `Asset Number: ${assetNo}`,
        `Service Type: ${type}`,
        `Requested By: ${requester}`,
        `Requested Date: ${requestedAt}`,
        'Problem Description:',
        problem || '—',
        'Service and Financial Information',
        `Garage / Vendor Name: ${stored.garageName || stored.vendorName || ''}`,
        `Service Completion Date: ${completedAt}`,
        `Approved Estimated Cost: ${moneyLabel(approved) || '—'}`,
        `Actual Invoice Amount: ${moneyLabel(invoice) || '—'}`,
        `Cost Variance: ${signedMoneyLabel(variance)}`,
        `Company Name: ${stored.companyName || stored.companyPayPartyName || ''}`,
        `Company Liability: ${moneyLabel(companyShare) || '—'}`,
        `Responsible Employee: ${responsibleEmployeeLabel(stored)}`,
        `Employee Liability: ${moneyLabel(employeeShare) || '—'}`,
        `Insurance Contribution: ${insuranceLabel}`,
        'Documents',
        `Garage Invoice: ${invoiceUrl ? documentDisplayName(stored.garageInvoiceName || stored.shopInvoiceName, invoiceUrl) : '—'}`,
        ...(reportUrl ? [`Garage Report: ${documentDisplayName(stored.garageReportName || stored.serviceReportName, reportUrl)}`] : []),
        'Action Required',
        'Please update the vendor name, bill number, bill date, company, chart of accounts, invoice amount and payment information.',
        'If employee liability is applicable, please initiate the Vehicle Damage Fine approval procedure.',
        `Open Accounts & Payment Section: ${link}`,
        'Regards,',
        'VERP – Vehicle Management System',
    ];
    const html = `
        <div style="font-family:Segoe UI,sans-serif;color:#1e293b;line-height:1.6;max-width:640px;">
            <p>Dear ${escapeEmailHtml(accounts)},</p>
            <p>The following vehicle service has been completed successfully.</p>
            <p>Please proceed with the payment, update the Accounts information and complete the necessary financial procedures.</p>
            <p><strong>Vehicle Service Details</strong></p>
            <p>
                Vehicle Name: ${escapeEmailHtml(vehicle)}<br/>
                Vehicle Number: ${escapeEmailHtml(plate || '—')}<br/>
                Service Number: ${escapeEmailHtml(vsr || '—')}<br/>
                Asset Number: ${escapeEmailHtml(assetNo || '—')}<br/>
                Service Type: ${escapeEmailHtml(type || '—')}<br/>
                Requested By: ${escapeEmailHtml(requester || '—')}<br/>
                Requested Date: ${escapeEmailHtml(requestedAt || '—')}
            </p>
            <p><strong>Problem Description:</strong><br/>${escapeEmailHtml(problem || '—').replace(/\n/g, '<br/>')}</p>
            <p><strong>Service and Financial Information</strong></p>
            <ul>
                <li>Garage / Vendor Name: ${escapeEmailHtml(textOrDash(stored.garageName || stored.vendorName))}</li>
                <li>Service Completion Date: ${escapeEmailHtml(completedAt || '—')}</li>
                <li>Approved Estimated Cost: ${escapeEmailHtml(moneyLabel(approved) || '—')}</li>
                <li>Actual Invoice Amount: ${escapeEmailHtml(moneyLabel(invoice) || '—')}</li>
                <li>Cost Variance: ${escapeEmailHtml(signedMoneyLabel(variance))}</li>
                <li>Company Name: ${escapeEmailHtml(textOrDash(stored.companyName || stored.companyPayPartyName))}</li>
                <li>Company Liability: ${escapeEmailHtml(moneyLabel(companyShare) || '—')}</li>
                <li>Responsible Employee: ${escapeEmailHtml(responsibleEmployeeLabel(stored))}</li>
                <li>Employee Liability: ${escapeEmailHtml(moneyLabel(employeeShare) || '—')}</li>
                <li>Insurance Contribution: ${escapeEmailHtml(insuranceLabel)}</li>
            </ul>
            <p><strong>Documents</strong></p>
            <ul>
                <li>${documentLinkHtml('Garage Invoice', stored.garageInvoiceName || stored.shopInvoiceName, invoiceUrl)}</li>
                ${reportUrl ? `<li>${documentLinkHtml('Garage Report', stored.garageReportName || stored.serviceReportName, reportUrl)}</li>` : ''}
            </ul>
            <p><strong>Action Required</strong></p>
            <p>Please update the vendor name, bill number, bill date, company, chart of accounts, invoice amount and payment information.</p>
            <p>If employee liability is applicable, please initiate the Vehicle Damage Fine approval procedure.</p>
            ${vehicleServiceEmailOpenLinkHtml('Open Accounts & Payment Section', link)}
            <p>Regards,<br/>VERP – Vehicle Management System</p>
        </div>`;
    return { subject, paragraphs, html, link };
}

function collectDocumentCandidates(service, remark = {}) {
    const rows = [];
    const add = (name, url) => {
        const href = String(url || '').trim();
        if (!href || rows.some((row) => row.url === href)) return;
        rows.push({ name: documentDisplayName(name, href), url: href });
    };
    add(remark.garageInvoiceName || remark.shopInvoiceName || 'Garage Invoice', service?.shopInvoice || remark.garageInvoiceUrl || remark.shopInvoiceUrl);
    add(remark.garageReportName || 'Garage Report', service?.serviceCompletionReport || remark.garageReportUrl);
    add(remark.garageAttachmentName || 'Supporting document', remark.garageAttachmentUrl || remark.garageBillAttachmentUrl);
    const lists = [remark.accidentImages, remark.supportingFiles, remark.returnOtherDocs, service?.accidentImages];
    for (const list of lists) {
        if (!Array.isArray(list)) continue;
        for (const item of list) {
            if (typeof item === 'string') add('Supporting document', item);
            else add(item?.name || item?.fileName || 'Supporting document', item?.url || item?.publicId || item?.path);
        }
    }
    return rows;
}

async function signedDocumentRows(service, remark) {
    const rows = [];
    for (const row of collectDocumentCandidates(service, remark)) {
        const url = await signedQuoteLink(row.url);
        if (url) rows.push({ name: row.name, url });
    }
    return rows;
}

function fineReviewLink(fine) {
    const base = String(resolveFrontendBaseUrl() || '').replace(/\/$/, '');
    const code = String(fine?.fineId || fine?._id || '').trim();
    if (!code) return base;
    return `${base}/HRM/Fine/${encodeURIComponent(code)}?focusCard=pendingApproval`;
}

/** Letter sent to the configured Vehicle Damage Fine approver after Accounts submits the linked fine. */
export async function buildVehicleServiceDamageFineMail({
    asset,
    service,
    remark = {},
    fine = {},
    approverName = '',
    submittedBy = '',
    submittedAt = new Date(),
} = {}) {
    const stored = parseServiceRemark(service, remark);
    const vehicle = vehicleServiceEmailName(asset);
    const plate = [asset?.plateEmirate, asset?.plateNumber].filter(Boolean).join(' ').trim();
    const vsr = String(service?.serviceReqNo || '').trim();
    const type = vehicleServiceEmailTypeLabel(service?.serviceType);
    const assetNo = String(asset?.assetId || '').trim();
    const requester = String(stored.requestedByName || requesterNameFromService(service) || '').trim();
    const requestedAt = formatVehicleServiceRequestedAt(
        stored.initiatedAt || stored.requestedAt || service?.createdAt || service?.date,
    );
    const problem = String(stored.problemDescription || stored.serviceIssue || service?.description || '').trim();
    const approver = String(approverName || 'Fine Approver').trim() || 'Fine Approver';
    const party = Array.isArray(fine.assignedEmployees) ? fine.assignedEmployees[0] || {} : {};
    const employeeName = String(party.employeeName || stored.vehicleDrivenByName || '').trim();
    const employeeId = String(party.employeeId || '').trim();
    const actualCost = moneyLabel(
        stored.invoiceAmount ?? stored.actualServiceCost ?? stored.garageBillAmount ?? service?.value,
    ) || '—';
    const companyShare = moneyLabel(stored.finalCompanyLiability ?? stored.companyShare ?? stored.hrReviewCompanyPay) || '—';
    const employeeShare = moneyLabel(
        fine.employeeAmount ?? fine.fineAmount ?? stored.finalEmployeeLiability ?? stored.employeeShare,
    ) || '—';
    const fineAmount = moneyLabel(fine.fineAmount ?? fine.employeeAmount) || '—';
    const fineNumber = String(fine.fineId || '').trim();
    const reason = String(
        stored.accountsPaymentRemarks
        || stored.paymentRemarks
        || stored.problemDescription
        || stored.serviceIssue
        || fine.remarks
        || fine.description
        || '',
    ).trim();
    const submitted = formatVehicleServiceRequestedAt(submittedAt);
    const documents = await signedDocumentRows(service, stored);
    const link = fineReviewLink(fine);
    const subject = fineNumber
        ? `Vehicle Damage Fine Approval Required – ${vehicle} – ${fineNumber}`
        : `Vehicle Damage Fine Approval Required – ${vehicle}`;
    const documentLines = documents.length
        ? documents.map((row) => row.name)
        : ['—'];
    const paragraphs = [
        `Dear ${approver},`,
        'An employee liability has been identified during the financial processing of the following vehicle service.',
        'Please review the proposed vehicle damage fine and proceed according to the existing fine approval procedure.',
        'Vehicle Service Details',
        `Vehicle Name: ${vehicle}`,
        `Vehicle Number: ${plate}`,
        `Service Number: ${vsr}`,
        `Asset Number: ${assetNo}`,
        `Service Type: ${type}`,
        `Requested By: ${requester}`,
        `Requested Date: ${requestedAt}`,
        'Problem Description:',
        problem || '—',
        'Employee Liability Information',
        `Employee Name: ${employeeName}`,
        `Employee ID: ${employeeId}`,
        `Company Name: ${fine.companyName || stored.companyName || stored.companyPayPartyName || ''}`,
        `Actual Service Cost: ${actualCost}`,
        `Company Liability: ${companyShare}`,
        `Employee Liability: ${employeeShare}`,
        `Proposed Fine Amount: ${fineAmount}`,
        `Fine Reference Number: ${fineNumber}`,
        `Reason for Liability: ${reason}`,
        `Submitted By: ${submittedBy}`,
        `Submitted Date: ${submitted}`,
        'Supporting Documents',
        ...documentLines,
        `Review Vehicle Damage Fine: ${link}`,
        'Regards,',
        'VERP – Vehicle Management System',
    ];
    const documentHtml = documents.length
        ? documents
            .map((row) => `<li><a href="${escapeEmailHtml(row.url)}">${escapeEmailHtml(row.name)}</a></li>`)
            .join('')
        : '<li>—</li>';
    const html = `
        <div style="font-family:Segoe UI,sans-serif;color:#1e293b;line-height:1.6;max-width:640px;">
            <p>Dear ${escapeEmailHtml(approver)},</p>
            <p>An employee liability has been identified during the financial processing of the following vehicle service.</p>
            <p>Please review the proposed vehicle damage fine and proceed according to the existing fine approval procedure.</p>
            <p><strong>Vehicle Service Details</strong></p>
            <p>
                Vehicle Name: ${escapeEmailHtml(vehicle)}<br/>
                Vehicle Number: ${escapeEmailHtml(plate || '—')}<br/>
                Service Number: ${escapeEmailHtml(vsr || '—')}<br/>
                Asset Number: ${escapeEmailHtml(assetNo || '—')}<br/>
                Service Type: ${escapeEmailHtml(type || '—')}<br/>
                Requested By: ${escapeEmailHtml(requester || '—')}<br/>
                Requested Date: ${escapeEmailHtml(requestedAt || '—')}
            </p>
            <p><strong>Problem Description:</strong><br/>${escapeEmailHtml(problem || '—').replace(/\n/g, '<br/>')}</p>
            <p><strong>Employee Liability Information</strong></p>
            <ul>
                <li>Employee Name: ${escapeEmailHtml(textOrDash(employeeName))}</li>
                <li>Employee ID: ${escapeEmailHtml(textOrDash(employeeId))}</li>
                <li>Company Name: ${escapeEmailHtml(textOrDash(fine.companyName || stored.companyName || stored.companyPayPartyName))}</li>
                <li>Actual Service Cost: ${escapeEmailHtml(actualCost)}</li>
                <li>Company Liability: ${escapeEmailHtml(companyShare)}</li>
                <li>Employee Liability: ${escapeEmailHtml(employeeShare)}</li>
                <li>Proposed Fine Amount: ${escapeEmailHtml(fineAmount)}</li>
                <li>Fine Reference Number: ${escapeEmailHtml(textOrDash(fineNumber))}</li>
                <li>Reason for Liability: ${escapeEmailHtml(textOrDash(reason))}</li>
                <li>Submitted By: ${escapeEmailHtml(textOrDash(submittedBy))}</li>
                <li>Submitted Date: ${escapeEmailHtml(submitted || '—')}</li>
            </ul>
            <p><strong>Supporting Documents</strong></p>
            <ul>${documentHtml}</ul>
            ${vehicleServiceEmailOpenLinkHtml('Review Vehicle Damage Fine', link)}
            <p>Regards,<br/>VERP – Vehicle Management System</p>
        </div>`;
    return { subject, paragraphs, html, link };
}

async function resolveFineApprover(fine) {
    const pending = (fine?.workflow || []).find((step) => String(step?.status || '') === 'Pending' && step?.assignedTo);
    const userId = pending?.assignedTo || fine?.submittedTo;
    if (!userId) return null;
    const user = await User.findById(userId).select('employeeId employeeObjectId name').lean();
    if (!user) return null;
    const query = user.employeeObjectId
        ? { _id: user.employeeObjectId }
        : { employeeId: user.employeeId };
    return EmployeeBasic.findOne(query)
        .select('firstName lastName employeeId companyEmail workEmail personalEmail email')
        .lean();
}

async function submittedByName(reqUser) {
    const direct = String(reqUser?.name || `${reqUser?.firstName || ''} ${reqUser?.lastName || ''}`).trim();
    if (direct) return direct;
    const empId = reqUser?.employeeObjectId || reqUser?.employeeId;
    if (!empId) return 'Accounts Officer';
    const emp = mongooseEmployeeQuery(empId);
    const row = await emp;
    return employeeDisplayName(row) || 'Accounts Officer';
}

function mongooseEmployeeQuery(raw) {
    const id = String(raw || '').trim();
    if (/^[a-fA-F0-9]{24}$/.test(id)) {
        return EmployeeBasic.findById(id).select('firstName lastName employeeId').lean();
    }
    return EmployeeBasic.findOne({ employeeId: id }).select('firstName lastName employeeId').lean();
}

/** Email the configured fine approver after Accounts submits the linked vehicle damage fine. */
export async function sendVehicleServiceDamageFineApprovalEmails({
    asset,
    service,
    remark = {},
    fines = [],
    fineIds = [],
    reqUser = null,
} = {}) {
    const stored = parseServiceRemark(service, remark);
    if (stored.vehicleDamageFineApprovalEmailAt) {
        return { ok: true, skipped: true, reason: 'already-sent' };
    }
    const rows = Array.isArray(fines) && fines.length
        ? fines
        : await Fine.find({ fineId: { $in: (fineIds || []).filter(Boolean) } });
    if (!rows.length) return { ok: false, reason: 'no-fines' };

    const emailUser = process.env.EMAIL_USER?.trim();
    const emailPass = process.env.EMAIL_PASS?.trim();
    if (!emailUser || !emailPass) return { ok: false, reason: 'no-credentials' };

    const submittedBy = await submittedByName(reqUser);
    const transporter = nodemailer.createTransport({
        host: 'smtp.office365.com',
        port: 587,
        secure: false,
        auth: { user: emailUser, pass: emailPass },
    });
    let sent = 0;
    for (const fine of rows) {
        const approver = await resolveFineApprover(fine);
        const { email } = approver ? await resolveEmployeeEmailWithReporteeLoaded(approver) : { email: '' };
        if (!email) {
            console.warn('[VehicleDamageFine] No approver email for', fine?.fineId);
            continue;
        }
        const mail = await buildVehicleServiceDamageFineMail({
            asset,
            service,
            remark: stored,
            fine,
            approverName: employeeDisplayName(approver),
            submittedBy,
            submittedAt: new Date(),
        });
        const result = await sendErpEmail({
            transporter,
            from: `"VeRP Portal" <${emailUser}>`,
            to: email,
            subject: mail.subject,
            html: mail.html,
            dedupeKey: buildEmailDedupeKey(['VehicleDamageFineApproval', String(fine?._id || fine?.fineId || ''), email]),
            module: 'VehicleService',
            emailType: 'damage-fine-approval',
            recordId: String(fine?._id || service?._id || ''),
            metadata: { subjectCategory: 'approval' },
        });
        if (result.sent || result.reason === 'duplicate') sent += 1;
    }
    if (!sent) return { ok: false, reason: 'not-sent' };
    stored.vehicleDamageFineApprovalEmailAt = new Date().toISOString();
    if (service) {
        service.remark = JSON.stringify(stored);
    }
    return { ok: true, sent };
}

export function buildVehicleServiceStepMail({
    role,
    asset,
    service,
    remark = {},
    requesterName = '',
    assigneeName = '',
    serviceLink = '',
}) {
    const vehicle = vehicleServiceEmailName(asset);
    const plate = [asset?.plateEmirate, asset?.plateNumber].filter(Boolean).join(' ').trim();
    const vsr = service?.serviceReqNo || '';
    const type = vehicleServiceEmailTypeLabel(service?.serviceType);
    const assetNo = asset?.assetId || '';
    const cost = remark.estimatedServiceCost || remark.estimatedCost || '';
    const from = String(remark.workflowRejectedFrom || '').toLowerCase();
    const regards = 'Regards, VERP – Vehicle Management System';
    if (remark.awaitingResend) {
        const hrReturn = from === 'hr' || from === 'pending_hr';
        if (hrReturn) {
            return buildVehicleServiceHrRejectionMail({
                asset,
                service,
                remark,
                adminName: assigneeName,
            });
        }
        const accountsReturn = from === 'accounts' || from === 'pending_accounts';
        if (accountsReturn) {
            return buildVehicleServiceAccountsRejectionMail({
                asset,
                service,
                remark,
                adminName: assigneeName,
            });
        }
        const returnLink = String(serviceLink || vehicleServiceCreatedLink(asset, service)).trim();
        return {
            subject: `Vehicle Service Returned for Correction – ${vsr}`,
            paragraphs: [
                `Dear ${assigneeName},`,
                `The vehicle service request for ${vehicle} – ${plate} was returned for correction.`,
                `Rejection Reason: ${remark.workflowReturnNote || ''}`,
                'Please review, make the necessary corrections and resubmit the request.',
                `Open Vehicle Service Request: ${returnLink}`,
                regards,
            ],
            html: `
        <div style="font-family:Segoe UI,sans-serif;color:#1e293b;line-height:1.6;max-width:640px;">
            <p>Dear ${escapeEmailHtml(assigneeName)},</p>
            <p>The vehicle service request for ${escapeEmailHtml(vehicle)} – ${escapeEmailHtml(plate)} was returned for correction.</p>
            <p>Rejection Reason: ${escapeEmailHtml(remark.workflowReturnNote || '')}</p>
            <p>Please review, make the necessary corrections and resubmit the request.</p>
            ${vehicleServiceEmailOpenLinkHtml('Open Vehicle Service Request', returnLink)}
            <p>Regards,<br/>VERP – Vehicle Management System</p>
        </div>`,
            link: returnLink,
        };
    }
    if (role === 'hr') {
        const link = String(serviceLink || vehicleServiceCreatedLink(asset, service)).trim();
        return {
            subject: `Seeking HR Approval for Vehicle Service – ${vehicle} – ${vsr}`,
            paragraphs: [
                'Dear HR,',
                `A vehicle service request has been received from ${requesterName} and reviewed by the Vehicle Admin. Kindly review the service information and provide your approval.`,
                `Open Vehicle Service Request: ${link}`,
                regards,
            ],
            html: `
        <div style="font-family:Segoe UI,sans-serif;color:#1e293b;line-height:1.6;max-width:640px;">
            <p>Dear HR,</p>
            <p>A vehicle service request has been received from <strong>${escapeEmailHtml(requesterName)}</strong> and reviewed by the Vehicle Admin. Kindly review the service information and provide your approval.</p>
            ${vehicleServiceEmailOpenLinkHtml('Open Vehicle Service Request', link)}
            <p>Regards,<br/>VERP – Vehicle Management System</p>
        </div>`,
            link,
        };
    }
    if (role === 'accounts') {
        const link = String(serviceLink || vehicleServiceCreatedLink(asset, service)).trim();
        return {
            subject: `Seeking Accounts Approval – Vehicle Service – ${vehicle}`,
            paragraphs: [
                'Dear Accounts,',
                'The following vehicle service request has been approved by HR. Please review the estimated cost and cost responsibility and provide your approval.',
                `Vehicle Name: ${vehicle}`,
                `Vehicle Number: ${plate}`,
                `Service Number: ${vsr}`,
                `Requested By: ${requesterName}`,
                `Estimated Service Cost: AED ${cost}`,
                `HR Remarks: ${remark.hrRemarks || ''}`,
                `Open Vehicle Service Request: ${link}`,
                regards,
            ],
            html: `
        <div style="font-family:Segoe UI,sans-serif;color:#1e293b;line-height:1.6;max-width:640px;">
            <p>Dear Accounts,</p>
            <p>The following vehicle service request has been approved by HR. Please review the estimated cost and cost responsibility and provide your approval.</p>
            <p>
                Vehicle Name: ${escapeEmailHtml(vehicle)}<br/>
                Vehicle Number: ${escapeEmailHtml(plate)}<br/>
                Service Number: ${escapeEmailHtml(vsr)}<br/>
                Requested By: ${escapeEmailHtml(requesterName)}<br/>
                Estimated Service Cost: AED ${escapeEmailHtml(cost)}<br/>
                HR Remarks: ${escapeEmailHtml(remark.hrRemarks || '')}
            </p>
            ${vehicleServiceEmailOpenLinkHtml('Open Vehicle Service Request', link)}
            <p>Regards,<br/>VERP – Vehicle Management System</p>
        </div>`,
            link,
        };
    }
    if (role === 'schedule') {
        return buildVehicleServiceScheduleMail({
            asset,
            service,
            remark,
            adminName: assigneeName,
            serviceLink,
        });
    }
    if (role === 'complete') {
        const link = String(serviceLink || vehicleServiceCreatedLink(asset, service)).trim();
        return {
            subject: `Vehicle Service Approved – Service Scheduling Required – ${vehicle} – ${vsr}`,
            paragraphs: [
                `Dear ${assigneeName},`,
                'Accounts approved this vehicle service. Please create the service schedule.',
                `Vehicle Name: ${vehicle}`,
                `Vehicle Number: ${plate}`,
                `Service Number: ${vsr}`,
                `Approved estimated cost: AED ${cost}`,
                `Open Vehicle Service Request: ${link}`,
                regards,
            ],
            html: `
        <div style="font-family:Segoe UI,sans-serif;color:#1e293b;line-height:1.6;max-width:640px;">
            <p>Dear ${escapeEmailHtml(assigneeName)},</p>
            <p>Accounts approved this vehicle service. Please create the service schedule.</p>
            <p>
                Vehicle Name: ${escapeEmailHtml(vehicle)}<br/>
                Vehicle Number: ${escapeEmailHtml(plate)}<br/>
                Service Number: ${escapeEmailHtml(vsr)}<br/>
                Approved estimated cost: AED ${escapeEmailHtml(cost)}
            </p>
            ${vehicleServiceEmailOpenLinkHtml('Open Vehicle Service Request', link)}
            <p>Regards,<br/>VERP – Vehicle Management System</p>
        </div>`,
            link,
        };
    }
    if (role === 'payment') {
        const link = String(serviceLink || vehicleServiceCreatedLink(asset, service)).trim();
        return {
            subject: `Payment and Accounts Information Required – ${vehicle} – ${vsr}`,
            paragraphs: [
                `Dear ${assigneeName || 'Accounts Officer'},`,
                'The following vehicle service has been completed successfully.',
                'Please proceed with the payment, update the Accounts information and complete the necessary financial procedures.',
                `Open Vehicle Service Request: ${link}`,
                regards,
            ],
            html: `
        <div style="font-family:Segoe UI,sans-serif;color:#1e293b;line-height:1.6;max-width:640px;">
            <p>Dear ${escapeEmailHtml(assigneeName || 'Accounts Officer')},</p>
            <p>The following vehicle service has been completed successfully.</p>
            <p>Please proceed with the payment, update the Accounts information and complete the necessary financial procedures.</p>
            ${vehicleServiceEmailOpenLinkHtml('Open Vehicle Service Request', link)}
            <p>Regards,<br/>VERP – Vehicle Management System</p>
        </div>`,
            link,
        };
    }
    return buildVehicleServiceCreatedMail({
        asset,
        service,
        remark,
        requesterName,
        adminName: assigneeName,
        serviceLink,
    });
}

function billDateLabel(value) {
    const raw = String(value || '').trim();
    if (!raw) return '—';
    if (/^\d{4}-\d{2}-\d{2}/.test(raw)) {
        const date = new Date(`${raw.slice(0, 10)}T00:00:00`);
        if (!Number.isNaN(date.getTime())) {
            return date.toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' });
        }
    }
    return formatVehicleServiceRequestedAt(raw) || raw;
}

/** Letter sent when Accounts finalizes payment and the service is closed. */
export function buildVehicleServiceClosedMail({
    asset,
    service,
    remark = {},
    requesterName = '',
    serviceLink = '',
} = {}) {
    const stored = parseServiceRemark(service, remark);
    const vehicle = vehicleServiceEmailName(asset);
    const plate = [asset?.plateEmirate, asset?.plateNumber].filter(Boolean).join(' ').trim();
    const vsr = String(service?.serviceReqNo || '').trim();
    const type = vehicleServiceEmailTypeLabel(service?.serviceType);
    const assetNo = String(asset?.assetId || '').trim();
    const requester = String(requesterName || stored.requestedByName || requesterNameFromService(service) || '').trim();
    const requestedAt = formatVehicleServiceRequestedAt(
        stored.initiatedAt || stored.requestedAt || service?.createdAt || service?.date,
    );
    const problem = String(stored.problemDescription || stored.serviceIssue || service?.description || '').trim();
    const invoice = moneyLabel(
        stored.invoiceAmount ?? stored.billingTotalAmount ?? stored.actualServiceCost ?? stored.garageBillAmount ?? service?.value,
    ) || '—';
    const companyShare = moneyLabel(stored.finalCompanyLiability ?? stored.companyShare ?? stored.hrReviewCompanyPay) || '—';
    const employeeShare = moneyLabel(stored.finalEmployeeLiability ?? stored.employeeShare ?? stored.hrReviewEmployeePay) || '—';
    const insuranceAmount = moneyNumber(stored.finalThirdParty ?? stored.insuranceContribution ?? stored.insuranceAmount);
    const insurance = insuranceAmount != null ? moneyLabel(insuranceAmount) : 'Not applicable';
    const fineIds = Array.isArray(stored.serviceCompletionVehicleDamageFineIds)
        ? stored.serviceCompletionVehicleDamageFineIds.filter(Boolean)
        : [];
    const fineRef = fineIds.length ? fineIds.join(', ') : 'Not applicable';
    const closedBy = textOrDash(
        stored.accountsPaymentApprovedByName
        || stored.accountsBillingApprovedByName
        || stored.accountsApprovedByName,
    );
    const closedAt = formatVehicleServiceRequestedAt(
        stored.accountsPaymentApprovedAt
        || stored.accountsBillingApprovedAt
        || stored.zohoBillCreatedAt
        || new Date(),
    );
    const link = String(serviceLink || vehicleServiceCreatedLink(asset, service)).trim();
    const subject = vsr
        ? `Vehicle Service Closed – ${vehicle} – ${vsr}`
        : `Vehicle Service Closed – ${vehicle}`;
    const paragraphs = [
        'Dear All,',
        'The following vehicle service has been successfully completed, and all required Accounts procedures have been finalized.',
        'Vehicle Service Details',
        `Vehicle Name: ${vehicle}`,
        `Vehicle Number: ${plate}`,
        `Service Number: ${vsr}`,
        `Asset Number: ${assetNo}`,
        `Service Type: ${type}`,
        `Requested By: ${requester}`,
        `Requested Date: ${requestedAt}`,
        'Problem Description:',
        problem || '—',
        'Final Financial Information',
        `Vendor Name: ${stored.vendorName || stored.garageName || ''}`,
        `Bill Number: ${stored.billNumber || ''}`,
        `Bill Date: ${billDateLabel(stored.billDate)}`,
        `Company Name: ${stored.companyName || stored.companyPayPartyName || ''}`,
        `Chart of Accounts: ${stored.expenseAccountName || stored.payAccountName || stored.garagePayAccountName || ''}`,
        `Total Invoice Amount: ${invoice}`,
        `Company Expense: ${companyShare}`,
        `Employee Liability: ${employeeShare}`,
        `Insurance Contribution: ${insurance}`,
        `Payment Status: ${stored.paymentStatus || ''}`,
        `Payment Reference: ${stored.paymentReference || ''}`,
        `Vehicle Damage Fine Reference: ${fineRef}`,
        `Accounts Completed By: ${closedBy}`,
        `Closure Date: ${closedAt}`,
        'Final Status: Service Closed',
        'The associated Vehicle Service Task Manager record has been closed successfully.',
        `View Complete Service History: ${link}`,
        'Regards,',
        'VERP – Vehicle Management System',
    ];
    const html = `
        <div style="font-family:Segoe UI,sans-serif;color:#1e293b;line-height:1.6;max-width:640px;">
            <p>Dear All,</p>
            <p>The following vehicle service has been successfully completed, and all required Accounts procedures have been finalized.</p>
            <p><strong>Vehicle Service Details</strong></p>
            <p>
                Vehicle Name: ${escapeEmailHtml(vehicle)}<br/>
                Vehicle Number: ${escapeEmailHtml(plate || '—')}<br/>
                Service Number: ${escapeEmailHtml(vsr || '—')}<br/>
                Asset Number: ${escapeEmailHtml(assetNo || '—')}<br/>
                Service Type: ${escapeEmailHtml(type || '—')}<br/>
                Requested By: ${escapeEmailHtml(requester || '—')}<br/>
                Requested Date: ${escapeEmailHtml(requestedAt || '—')}
            </p>
            <p><strong>Problem Description:</strong><br/>${escapeEmailHtml(problem || '—').replace(/\n/g, '<br/>')}</p>
            <p><strong>Final Financial Information</strong></p>
            <ul>
                <li>Vendor Name: ${escapeEmailHtml(textOrDash(stored.vendorName || stored.garageName))}</li>
                <li>Bill Number: ${escapeEmailHtml(textOrDash(stored.billNumber))}</li>
                <li>Bill Date: ${escapeEmailHtml(billDateLabel(stored.billDate))}</li>
                <li>Company Name: ${escapeEmailHtml(textOrDash(stored.companyName || stored.companyPayPartyName))}</li>
                <li>Chart of Accounts: ${escapeEmailHtml(textOrDash(stored.expenseAccountName || stored.payAccountName || stored.garagePayAccountName))}</li>
                <li>Total Invoice Amount: ${escapeEmailHtml(invoice)}</li>
                <li>Company Expense: ${escapeEmailHtml(companyShare)}</li>
                <li>Employee Liability: ${escapeEmailHtml(employeeShare)}</li>
                <li>Insurance Contribution: ${escapeEmailHtml(insurance)}</li>
                <li>Payment Status: ${escapeEmailHtml(textOrDash(stored.paymentStatus))}</li>
                <li>Payment Reference: ${escapeEmailHtml(textOrDash(stored.paymentReference))}</li>
                <li>Vehicle Damage Fine Reference: ${escapeEmailHtml(fineRef)}</li>
                <li>Accounts Completed By: ${escapeEmailHtml(closedBy)}</li>
                <li>Closure Date: ${escapeEmailHtml(closedAt || '—')}</li>
            </ul>
            <p><strong>Final Status:</strong> Service Closed</p>
            <p>The associated Vehicle Service Task Manager record has been closed successfully.</p>
            ${vehicleServiceEmailOpenLinkHtml('View Complete Service History', link)}
            <p>Regards,<br/>VERP – Vehicle Management System</p>
        </div>`;
    return { subject, paragraphs, html, link };
}

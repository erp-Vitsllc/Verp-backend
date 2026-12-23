import nodemailer from 'nodemailer';
import EmployeeBasic from '../models/EmployeeBasic.js';
import { getDepartmentHOD } from './getDepartmentHOD.js';
import { resolveAssetControllerEmployee } from './assetApprovalHelpers.js';
import { isToolsAssetItem } from './sendToolsAssetWhatsAppReport.js';
import { emailFrontendUrl } from './resolveFrontendBaseUrl.js';
import { resolveEmployeeEmail, employeeDisplayName } from './resolveEmployeeEmail.js';
import { normalizePdfAttachments } from './normalizeEmailAttachments.js';
import {
    buildEmailDedupeKey,
    sendErpEmail,
} from './emailDispatch.js';

export const TOOLS_ASSET_EMAIL_MODULE = 'ToolsAsset';

const escapeHtml = (value) =>
    String(value ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');

export function isToolsEmailAsset(asset) {
    if (!asset) return false;
    if (Array.isArray(asset)) return asset.some((row) => isToolsEmailAsset(row));
    if (isToolsAssetItem(asset)) return true;
    return /^VEGA-ASSET-/i.test(String(asset.assetId || ''));
}

export function toolsAssetsOnly(assets) {
    return (Array.isArray(assets) ? assets : [assets]).filter((row) => isToolsEmailAsset(row));
}

export function buildToolsTransactionId({
    action,
    status,
    assets = [],
    extra = '',
} = {}) {
    const ids = toolsAssetsOnly(assets)
        .map((row) => String(row._id || row.id || row.assetId || ''))
        .filter(Boolean)
        .sort()
        .join(',');
    return buildEmailDedupeKey([
        'tools-tx',
        action || 'action',
        status || 'status',
        ids || 'none',
        extra || '',
    ]);
}

function personName(person) {
    if (!person) return '—';
    if (person.name) return String(person.name);
    const named = `${person.firstName || ''} ${person.lastName || ''}`.trim();
    return named || person.employeeId || person.email || '—';
}

function formatDate(value = new Date()) {
    const date = value instanceof Date ? value : new Date(value);
    if (Number.isNaN(date.getTime())) return '—';
    return date.toLocaleString('en-GB', {
        day: '2-digit',
        month: 'short',
        year: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
    });
}

function statusPill(status) {
    const raw = String(status || 'Updated');
    const lower = raw.toLowerCase();
    if (lower.includes('reject') || lower.includes('declin')) {
        return { background: '#fee2e2', color: '#991b1b', label: raw };
    }
    if (lower.includes('approv') || lower.includes('accept') || lower.includes('complet')) {
        return { background: '#dcfce7', color: '#166534', label: raw };
    }
    if (lower.includes('pend')) {
        return { background: '#fef3c7', color: '#92400e', label: raw };
    }
    return { background: '#e0f2fe', color: '#075985', label: raw };
}

function fieldRow(label, value) {
    return `<tr>
      <td style="padding:8px 0;color:#64748b;font-size:13px;width:180px;vertical-align:top;">${escapeHtml(label)}</td>
      <td style="padding:8px 0;color:#111827;font-size:14px;font-weight:600;">${escapeHtml(value || '—')}</td>
    </tr>`;
}

export function buildToolsAssetEmailHtml({
    requestNumber,
    action,
    requester,
    performedBy,
    date,
    status,
    remarks,
    assets = [],
    link,
} = {}) {
    const rows = toolsAssetsOnly(assets);
    const count = rows.length || (Array.isArray(assets) ? assets.length : 0);
    const pill = statusPill(status);
    const tableRows = (rows.length ? rows : assets)
        .map((asset, index) => {
            const holder =
                asset?.assignedTo && typeof asset.assignedTo === 'object'
                    ? personName(asset.assignedTo)
                    : asset?.assignedCompany?.name || asset?.holderName || '—';
            return `<tr>
              <td style="padding:10px;border-bottom:1px solid #e5e7eb;">${index + 1}</td>
              <td style="padding:10px;border-bottom:1px solid #e5e7eb;font-weight:700;">${escapeHtml(asset?.assetId || '—')}</td>
              <td style="padding:10px;border-bottom:1px solid #e5e7eb;">${escapeHtml(asset?.name || '—')}</td>
              <td style="padding:10px;border-bottom:1px solid #e5e7eb;">${escapeHtml(asset?.status || '—')}</td>
              <td style="padding:10px;border-bottom:1px solid #e5e7eb;">${escapeHtml(holder)}</td>
            </tr>`;
        })
        .join('');

    return `<!DOCTYPE html>
<html>
<body style="margin:0;padding:24px 12px;background:#f3f4f6;font-family:Arial,Helvetica,sans-serif;">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:680px;margin:0 auto;background:#ffffff;border:1px solid #e5e7eb;border-radius:12px;overflow:hidden;">
    <tr>
      <td style="background:#1b365d;padding:18px 22px;">
        <div style="color:#ffffff;font-size:20px;font-weight:700;letter-spacing:0.04em;">VEGA DIGITAL</div>
        <div style="color:#d6e0ee;font-size:13px;margin-top:4px;">VERP – Tools Asset Management</div>
      </td>
    </tr>
    <tr>
      <td style="padding:22px 22px 8px;">
        <div style="font-size:22px;font-weight:700;color:#111827;margin:0 0 12px;">${escapeHtml(action || 'Asset action')}</div>
        <span style="display:inline-block;background:${pill.background};color:${pill.color};font-size:12px;font-weight:700;padding:5px 10px;border-radius:999px;">${escapeHtml(pill.label)}</span>
      </td>
    </tr>
    <tr>
      <td style="padding:8px 22px 4px;">
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0">
          ${fieldRow('Request number', requestNumber)}
          ${fieldRow('Action', action)}
          ${fieldRow('Requester', personName(requester))}
          ${fieldRow('Action performed by', personName(performedBy))}
          ${fieldRow('Date', formatDate(date))}
          ${fieldRow('Status', status)}
          ${fieldRow('Remarks', remarks)}
          ${fieldRow('Total assets', String(count || 0))}
        </table>
      </td>
    </tr>
    <tr>
      <td style="padding:12px 22px 8px;">
        <div style="font-size:15px;font-weight:700;color:#111827;margin:0 0 10px;">Asset details</div>
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border:1px solid #e5e7eb;border-radius:8px;overflow:hidden;">
          <tr style="background:#f8fafc;">
            <th align="left" style="padding:10px;font-size:12px;color:#64748b;">#</th>
            <th align="left" style="padding:10px;font-size:12px;color:#64748b;">Asset ID</th>
            <th align="left" style="padding:10px;font-size:12px;color:#64748b;">Name</th>
            <th align="left" style="padding:10px;font-size:12px;color:#64748b;">Status</th>
            <th align="left" style="padding:10px;font-size:12px;color:#64748b;">Holder</th>
          </tr>
          ${tableRows || '<tr><td colspan="5" style="padding:12px;color:#64748b;">No asset rows</td></tr>'}
        </table>
      </td>
    </tr>
    ${
        link
            ? `<tr><td style="padding:16px 22px 18px;"><a href="${escapeHtml(link)}" style="display:block;background:#2563eb;color:#ffffff;text-decoration:none;text-align:center;font-weight:700;font-size:16px;padding:14px 16px;border-radius:8px;">Open in ERP</a></td></tr>`
            : ''
    }
    <tr>
      <td style="padding:8px 22px 20px;border-top:1px solid #e5e7eb;text-align:center;color:#64748b;font-size:13px;line-height:1.5;">
        VEGA Digital IT Solutions LLC<br>Automated ERP Tools Asset Notification
      </td>
    </tr>
  </table>
</body>
</html>`;
}

async function loadEmployee(ref) {
    if (!ref) return null;
    if (typeof ref === 'object' && (ref.companyEmail || ref.workEmail || ref.firstName || ref.email)) {
        if (ref.primaryReportee && typeof ref.primaryReportee === 'object') return ref;
        if (!ref._id) return ref;
    }
    const id = ref._id || ref;
    if (!id) return typeof ref === 'object' ? ref : null;
    return EmployeeBasic.findById(id)
        .select('firstName lastName employeeId companyEmail workEmail email primaryReportee status profileStatus')
        .populate('primaryReportee', 'firstName lastName employeeId companyEmail workEmail status profileStatus')
        .lean()
        .catch(() => null);
}

function emailOf(person) {
    if (!person) return '';
    if (typeof person === 'string' && person.includes('@')) return person.trim();
    return String(resolveEmployeeEmail(person).email || person.companyEmail || person.workEmail || '').trim();
}

export async function collectToolsAssetEmails(people = []) {
    const emails = [];
    const seen = new Set();
    for (const person of people) {
        const loaded = await loadEmployee(person);
        const email = emailOf(loaded || person);
        const key = email.toLowerCase();
        if (!email || seen.has(key)) continue;
        seen.add(key);
        emails.push(email);
    }
    return emails;
}

export async function loadToolsAssetController() {
    const hod = await getDepartmentHOD('assetcontroller').catch(() => null);
    if (!hod) return null;
    return resolveAssetControllerEmployee(hod).catch(() => hod);
}

export async function collectToolsStakeholders(assets = [], extraPeople = []) {
    const people = [...extraPeople];
    const ac = await loadToolsAssetController();
    if (ac) people.push(ac);
    for (const asset of toolsAssetsOnly(assets)) {
        if (asset?.assignedTo) people.push(asset.assignedTo);
        const assignee = await loadEmployee(asset?.assignedTo);
        if (assignee?.primaryReportee) people.push(assignee.primaryReportee);
        if (asset?.assignedBy) people.push(asset.assignedBy);
        if (asset?.actionRequiredBy) people.push(asset.actionRequiredBy);
    }
    return people.filter(Boolean);
}

function createTransporter() {
    const emailUser = process.env.EMAIL_USER?.trim() || process.env.VERP_EMAIL?.trim() || process.env.GMAIL_USER?.trim();
    const emailPass = process.env.EMAIL_PASS?.trim() || process.env.VERP_PASS?.trim() || process.env.GMAIL_PASS?.trim();
    if (!emailUser || !emailPass) return null;
    let smtpHost = process.env.SMTP_HOST || 'smtp.office365.com';
    if (emailUser.includes('@gmail.com')) smtpHost = 'smtp.gmail.com';
    return {
        emailUser,
        transporter: nodemailer.createTransport({
            host: smtpHost,
            port: parseInt(process.env.SMTP_PORT, 10) || 587,
            secure: false,
            auth: { user: emailUser, pass: emailPass },
        }),
    };
}

export function toolsAssetDetailLink(assets = [], fallbackPath = '/HRM/Asset') {
    const rows = toolsAssetsOnly(assets);
    const base = emailFrontendUrl();
    if (rows.length === 1 && (rows[0]._id || rows[0].id)) {
        return `${base}/HRM/Asset/details/${rows[0]._id || rows[0].id}`;
    }
    return `${base}${fallbackPath}`;
}

/**
 * One Tools action → one template → one email (To + CC).
 * Idempotent on transactionId.
 */
export async function sendToolsAssetNotification({
    transactionId,
    action,
    status = 'Completed',
    assets = [],
    requester = null,
    performedBy = null,
    remarks = '',
    to = [],
    cc = [],
    attachments = [],
    link = '',
    eventKey = 'hrm.tools.asset',
    requestNumber = '',
    date = new Date(),
    skipIfNoTools = true,
} = {}) {
    const rows = toolsAssetsOnly(assets);
    if (skipIfNoTools && !rows.length) {
        return { sent: false, reason: 'not_tools' };
    }

    const mail = createTransporter();
    if (!mail) return { sent: false, reason: 'email_not_configured' };

    const toEmails = await collectToolsAssetEmails(to);
    const ccEmails = await collectToolsAssetEmails(cc);
    const finalTo = toEmails.length ? toEmails : ccEmails;
    const finalCc = toEmails.length ? ccEmails.filter((email) => !toEmails.includes(email)) : [];
    if (!finalTo.length) return { sent: false, reason: 'no_recipients' };

    const tx = String(transactionId || buildToolsTransactionId({ action, status, assets: rows })).trim();
    const count = rows.length;
    const subject = `${action || 'Asset action'} — ${count} asset${count === 1 ? '' : 's'} — ${status}`;
    const html = buildToolsAssetEmailHtml({
        requestNumber: requestNumber || tx,
        action,
        requester,
        performedBy,
        date,
        status,
        remarks,
        assets: rows,
        link: link || toolsAssetDetailLink(rows),
    });
    const pdfs = normalizePdfAttachments(attachments).slice(0, 1);

    const result = await sendErpEmail({
        transporter: mail.transporter,
        from: `"VEGA Digital" <${mail.emailUser}>`,
        to: finalTo,
        cc: finalCc,
        subject,
        html,
        attachments: pdfs,
        dedupeKey: buildEmailDedupeKey(['tools-asset', tx]),
        module: TOOLS_ASSET_EMAIL_MODULE,
        emailType: eventKey,
        recordId: tx,
        metadata: { eventKey, action, status, assetCount: count },
    });

    return { ...result, transactionId: tx, to: finalTo, cc: finalCc };
}

export async function notifyToolsAssetAction(options = {}) {
    try {
        const assets = toolsAssetsOnly(options.assets || []);
        if (!assets.length) return { sent: false, reason: 'not_tools' };
        const stakeholders = await collectToolsStakeholders(assets, [
            options.requester,
            options.performedBy,
            ...(options.to || []),
            ...(options.cc || []),
        ]);
        const to = options.to?.length ? options.to : stakeholders.slice(0, 1);
        const cc = options.cc?.length ? options.cc : stakeholders;
        return sendToolsAssetNotification({
            ...options,
            assets,
            to,
            cc,
        });
    } catch (error) {
        console.error('[ToolsAssetNotification]', error?.message || error);
        return { sent: false, reason: error?.message || 'send_failed' };
    }
}

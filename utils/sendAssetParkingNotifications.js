import nodemailer from 'nodemailer';
import { resolveEmployeeEmail } from './resolveEmployeeEmail.js';
import { emailFrontendUrl } from './resolveFrontendBaseUrl.js';
import { isEmployeeActiveForNotifications } from './applyEmployeeLeftUserStatus.js';
import { isToolsEmailAsset, toolsAssetsOnly } from './toolsAssetNotification.js';

const getTransporter = () => {
    const emailUser = process.env.EMAIL_USER || process.env.VERP_EMAIL || process.env.GMAIL_USER;
    const emailPass = process.env.EMAIL_PASS || process.env.VERP_PASS || process.env.GMAIL_PASS;
    if (!emailUser || !emailPass) return null;

    let smtpHost = process.env.SMTP_HOST || 'smtp.office365.com';
    if (emailUser.includes('@gmail.com')) smtpHost = 'smtp.gmail.com';

    return nodemailer.createTransport({
        host: smtpHost,
        port: parseInt(process.env.SMTP_PORT) || 587,
        secure: false,
        auth: { user: emailUser, pass: emailPass }
    });
};

const assetDetailUrl = (asset) => `${emailFrontendUrl()}/HRM/Asset/details/${asset._id}?focusCard=operationalExpiry`;

const sendOperationalExpiryMail = async ({ to, cc, subject, html }) => {
    const transporter = getTransporter();
    if (!transporter || !to) return false;
    const mail = {
        fromName: 'Asset Management',
        to,
        subject,
        html,
    };
    if (cc) mail.cc = cc;
    await transporter.sendMail(mail);
    return true;
};

const escapeHtml = (value) =>
    String(value ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');

const buildLeaveExpiryHtml = ({ asset, recipient, expiresToday }) => {
    const endLabel = asset.onLeaveEndDate
        ? new Date(asset.onLeaveEndDate).toLocaleDateString('en-GB')
        : '—';
    const link = assetDetailUrl(asset);
    const headline = expiresToday
        ? 'Your assigned asset <strong>On Leave</strong> duration ends <strong>today</strong>.'
        : 'Your assigned asset <strong>On Leave</strong> duration has <strong>expired</strong>.';
    const actionLine = expiresToday
        ? 'Please <strong>extend the duration</strong> or <strong>mark the asset On Duty</strong>.'
        : 'Please <strong>extend the duration</strong> or <strong>mark the asset On Duty</strong> as soon as possible.';

    return `
        <p>Hello <strong>${recipient?.firstName || 'there'}</strong>,</p>
        <p>${headline}</p>
        <p><strong>Asset:</strong> ${asset.assetId} — ${asset.name}</p>
        <p><strong>End date:</strong> ${endLabel}</p>
        <p>${actionLine}</p>
        <p><a href="${link}">Open asset in VeRP</a></p>
    `;
};

/** Company email, then work email. Does not fall back to another person. */
const ownBusinessEmail = (person) => {
    if (!person || !isEmployeeActiveForNotifications(person)) return null;
    const company = String(person.companyEmail || '').trim();
    if (company) return company;
    const work = String(person.workEmail || '').trim();
    if (work) return work;
    return null;
};

const uniqueEmails = (people) => {
    const emails = [];
    const seen = new Set();
    for (const person of people) {
        const email = ownBusinessEmail(person);
        if (!email) continue;
        const key = email.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        emails.push(email);
    }
    return emails;
};

/**
 * One email for every on-leave asset of one employee that is 5 days from expiry.
 * To: Asset Controller, the assigned employee, and that employee's primary reportee.
 * Eleven assets produce one email, not eleven.
 */
export const sendParkingReminderEmail = async ({
    assets,
    assignedEmployee,
    assetController,
    hodEmployee,
    daysLeft,
}) => {
    try {
        const list = (Array.isArray(assets) ? assets : [assets]).filter((row) => row && !isToolsEmailAsset(row));
        if (!list.length) return;

        const to = uniqueEmails([assetController, assignedEmployee, hodEmployee]).join(', ');
        if (!to) return;

        const ownerName = `${assignedEmployee?.firstName || ''} ${assignedEmployee?.lastName || ''}`.trim();
        const count = list.length;
        const assetWord = count === 1 ? 'asset is' : 'assets are';
        const rows = list
            .map((asset) => {
                const endLabel = asset.onLeaveEndDate
                    ? new Date(asset.onLeaveEndDate).toLocaleDateString('en-GB')
                    : '—';
                return `<li><strong>${escapeHtml(asset.assetId)}</strong> — ${escapeHtml(asset.name)} — ends ${escapeHtml(endLabel)}. <a href="${assetDetailUrl(asset)}">Open asset</a></li>`;
            })
            .join('');

        await sendOperationalExpiryMail({
            to,
            subject: ownerName
                ? `On Leave: ${count} asset(s), ${daysLeft} days remaining — ${ownerName}`
                : `On Leave: ${count} asset(s), ${daysLeft} days remaining`,
            html: `<p>Hello,</p>
                   <p><strong>${count}</strong> ${assetWord} On Leave${ownerName ? ` for <strong>${escapeHtml(ownerName)}</strong>` : ''} and <strong>${daysLeft} days</strong> remain.</p>
                   <ul>${rows}</ul>
                   <p>Please extend the duration or mark the asset On Duty before expiry. Maximum total leave duration is 40 days.</p>`,
        });
    } catch (e) {
        console.error('[sendParkingReminderEmail] Non-fatal error:', e?.message || e);
    }
};

/** Email AC and assigned owner separately (company email) when leave duration ends today. */
export const sendParkingDurationCompleteEmail = async ({
    asset,
    assignedEmployee,
    assetController,
    expiresToday = true,
}) => {
    if (isToolsEmailAsset(asset)) return;
    try {
        const subject = expiresToday
            ? `On Leave duration ends today: ${asset.assetId}`
            : `On Leave duration expired: ${asset.assetId}`;

        for (const emp of [assignedEmployee, assetController].filter(Boolean)) {
            const { email } = resolveEmployeeEmail(emp);
            if (!email) continue;
            await sendOperationalExpiryMail({
                to: email,
                subject,
                html: buildLeaveExpiryHtml({ asset, recipient: emp, expiresToday }),
            });
        }
    } catch (e) {
        console.error('[sendParkingDurationCompleteEmail] Non-fatal error:', e?.message || e);
    }
};

export const sendLeaveAutoUnassignedEmail = async ({ asset, parties = [], packedRole = null }) => {
    if (isToolsEmailAsset(asset)) return;
    try {
        const seen = new Set();
        const custodyLabel =
            packedRole === 'hod'
                ? 'HOD'
                : packedRole === 'controller'
                  ? 'Asset Controller'
                  : 'custodian';

        for (const emp of parties) {
            const { email } = resolveEmployeeEmail(emp);
            if (!email || seen.has(email)) continue;
            seen.add(email);
            await sendOperationalExpiryMail({
                to: email,
                subject: `On Leave expired — ${asset.assetId} moved to Unassigned`,
                html: `<p>Hello <strong>${emp?.firstName || 'there'}</strong>,</p>
                       <p>The On Leave period for <strong>${asset.assetId} — ${asset.name}</strong> has ended (maximum 40 days total).</p>
                       <p>The packed asset held by the ${custodyLabel} has been automatically marked <strong>Unassigned</strong> and returned to the Asset Controller pool.</p>
                       <p><a href="${assetDetailUrl(asset)}">Open asset in VeRP</a></p>`,
            });
        }
    } catch (e) {
        console.error('[sendLeaveAutoUnassignedEmail] Non-fatal error:', e?.message || e);
    }
};

/** One email to the Asset Controller, 3 days before a parking holding ends. */
export const sendToolsParkingReminderEmail = async ({ assets, assetController, daysLeft }) => {
    try {
        const list = (Array.isArray(assets) ? assets : [assets]).filter(Boolean);
        const { email } = resolveEmployeeEmail(assetController);
        if (!email || !list.length) return;
        const rows = list
            .map((asset) => {
                const endLabel = asset.onLeaveEndDate
                    ? new Date(asset.onLeaveEndDate).toLocaleDateString('en-GB')
                    : '—';
                return `<li><strong>${escapeHtml(asset.assetId)}</strong> — ${escapeHtml(asset.name || '')} — ends ${escapeHtml(endLabel)}. <a href="${assetDetailUrl(asset)}">Open asset</a></li>`;
            })
            .join('');
        const count = list.length;
        await sendOperationalExpiryMail({
            to: email,
            subject: count === 1
                ? `Parking ends in ${daysLeft} days — ${list[0].assetId}`
                : `Parking ends in ${daysLeft} days — ${count} assets`,
            html: `<p>Hello <strong>${escapeHtml(assetController?.firstName || 'there')}</strong>,</p>
                   <p><strong>${count}</strong> parked asset(s) reach the due date in <strong>${daysLeft} days</strong>.</p>
                   <ul>${rows}</ul>
                   <p>Extend the parking, return the asset to the store, or reassign it to another user.</p>`,
        });
    } catch (e) {
        console.error('[sendToolsParkingReminderEmail] Non-fatal error:', e?.message || e);
    }
};

/** Email Asset Controller once a tools asset leave period has ended. */
export const sendToolsLeaveCompleteEmail = async ({ asset, assetController }) => {
    if (isToolsEmailAsset(asset)) return;
    try {
        const { email } = resolveEmployeeEmail(assetController);
        if (!email || !asset) return;
        const toolNo = escapeHtml(asset.assetId || 'Tool');
        const name = escapeHtml(asset.name || '');
        await sendOperationalExpiryMail({
            to: email,
            subject: `On Leave complete — ${asset.assetId || 'Tool'}`,
            html: `<p>Hello <strong>${escapeHtml(assetController?.firstName || 'there')}</strong>,</p>
                   <p>Leave for <strong>${toolNo}${name ? ` — ${name}` : ''}</strong> is complete.</p>
                   <p>This leave <strong>cannot be extended</strong>.</p>
                   <p>You can <strong>reassign</strong> this asset to another employee.</p>
                   <p><a href="${assetDetailUrl(asset)}">Open asset in VeRP</a></p>`,
        });
    } catch (e) {
        console.error('[sendToolsLeaveCompleteEmail] Non-fatal error:', e?.message || e);
    }
};

/** @deprecated Use sendLeaveAutoUnassignedEmail */
export const sendParkingExpiredEmail = async ({ asset, assignedEmployee, assetController }) => {
    if (isToolsEmailAsset(asset)) return;
    try {
        for (const emp of [assignedEmployee, assetController].filter(Boolean)) {
            const { email } = resolveEmployeeEmail(emp);
            if (!email) continue;
            await sendOperationalExpiryMail({
                to: email,
                subject: `Asset Auto-Unassigned: ${asset.assetId}`,
                html: `<p>Parking duration has completed for <strong>${asset.assetId} - ${asset.name}</strong>.</p>
                       <p>The asset has been automatically moved to <strong>Unassigned</strong>.</p>
                       <p><a href="${assetDetailUrl(asset)}">Open asset in VeRP</a></p>`,
            });
        }
    } catch (e) {
        console.error('[sendParkingExpiredEmail] Non-fatal error:', e?.message || e);
    }
};

export const sendParkingExtensionEmail = async ({
    asset,
    assets,
    assignedEmployee,
    previousExpiryDate,
    extensionDays,
    reason
}) => {
    try {
        const list = (Array.isArray(assets) && assets.length ? assets : [asset]).filter(Boolean);
        if (!list.length) return;
        const { email } = resolveEmployeeEmail(assignedEmployee);
        if (!email) return;
        const rows = list
            .map((row) => {
                const endLabel = row.onLeaveEndDate
                    ? new Date(row.onLeaveEndDate).toLocaleDateString('en-GB')
                    : '—';
                return `<li><strong>${escapeHtml(row.assetId)}</strong> — ${escapeHtml(row.name || '')} — new end date ${escapeHtml(endLabel)}. <a href="${assetDetailUrl(row)}">Open asset</a></li>`;
            })
            .join('');
        const count = list.length;
        const first = list[0];
        await sendOperationalExpiryMail({
            to: email,
            subject: count === 1
                ? `On Leave Extension: ${first.assetId} (+${extensionDays} days)`
                : `On Leave Extension: ${count} assets (+${extensionDays} days)`,
            html: `<p>Hello <strong>${escapeHtml(assignedEmployee?.firstName || 'there')}</strong>,</p>
                   <p>Parking duration was extended by <strong>${extensionDays} day(s)</strong>.</p>
                   <p><strong>Previous expiry date:</strong> ${previousExpiryDate ? new Date(previousExpiryDate).toLocaleDateString('en-GB') : 'N/A'}</p>
                   <p><strong>Reason:</strong> ${escapeHtml(reason || 'N/A')}</p>
                   <ul>${rows}</ul>`,
        });
    } catch (e) {
        console.error('[sendParkingExtensionEmail] Non-fatal error:', e?.message || e);
    }
};

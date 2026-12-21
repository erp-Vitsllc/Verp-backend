import nodemailer from 'nodemailer';
import { getDepartmentHOD } from './getDepartmentHOD.js';
import { resolveEmployeeEmailWithReporteeLoaded } from './resolveEmployeeEmail.js';
import { buildEmailDedupeKey, sendErpEmail } from './emailDispatch.js';
import { buildVehicleServiceClosedMail } from './sendVehicleServiceWorkflowEmail.js';
import { creatorEmployeeFromService } from './vehicleServiceFlowTask.js';

function parseRemark(service, remark = {}) {
    if (remark && typeof remark === 'object' && Object.keys(remark).length) return remark;
    if (service?.remark && typeof service.remark === 'object') return { ...service.remark };
    try {
        const parsed = service?.remark ? JSON.parse(service.remark) : {};
        return parsed && typeof parsed === 'object' ? parsed : {};
    } catch {
        return {};
    }
}

async function recipientEmails(asset, service) {
    const emails = [];
    const add = (value) => {
        const email = String(value || '').trim().toLowerCase();
        if (email && !emails.includes(email)) emails.push(email);
    };
    const requester = await creatorEmployeeFromService(service);
    if (requester) {
        const resolved = await resolveEmployeeEmailWithReporteeLoaded(requester);
        add(resolved?.email);
    }
    for (const department of ['admincontroller', 'hr', 'accounts']) {
        const person = await getDepartmentHOD(department);
        if (!person) continue;
        const resolved = await resolveEmployeeEmailWithReporteeLoaded(person);
        add(resolved?.email);
    }
    return emails;
}

/** One closed-service letter to the requester, Vehicle Admin, HR, and Accounts. */
export async function sendVehicleServiceClosedEmail({
    asset,
    service,
    remark = {},
} = {}) {
    const stored = parseRemark(service, remark);
    if (stored.closureNotifiedAt) return { ok: true, skipped: true, reason: 'already-sent' };

    const emailUser = process.env.EMAIL_USER?.trim();
    const emailPass = process.env.EMAIL_PASS?.trim();
    if (!emailUser || !emailPass) {
        console.warn('[VehicleServiceClosed] EMAIL_USER/EMAIL_PASS missing — skip.');
        return { ok: false, reason: 'no-credentials' };
    }

    const recipients = await recipientEmails(asset, service);
    if (!recipients.length) {
        console.warn('[VehicleServiceClosed] No recipient email — skip.');
        return { ok: false, reason: 'no-recipients' };
    }

    const mail = buildVehicleServiceClosedMail({
        asset,
        service,
        remark: stored,
        requesterName: stored.requestedByName || '',
    });
    const transporter = nodemailer.createTransport({
        host: 'smtp.office365.com',
        port: 587,
        secure: false,
        auth: { user: emailUser, pass: emailPass },
    });
    const serviceId = String(service?._id || service?.id || '');
    const result = await sendErpEmail({
        transporter,
        from: `"VeRP Portal" <${emailUser}>`,
        to: recipients,
        subject: mail.subject,
        html: mail.html,
        dedupeKey: buildEmailDedupeKey(['VehicleServiceClosed', String(asset?._id || ''), serviceId]),
        module: 'VehicleService',
        emailType: 'closed',
        recordId: serviceId || String(asset?._id || ''),
        metadata: { subjectCategory: 'completed' },
    });
    if (!result.sent && result.reason !== 'duplicate') {
        return { ok: false, reason: result.reason || 'not-sent' };
    }

    stored.closureNotifiedAt = new Date().toISOString();
    if (service) service.remark = JSON.stringify(stored);
    if (asset?.markModified) asset.markModified('services');
    if (typeof asset?.save === 'function') {
        await asset.save().catch((error) => {
            console.error('[VehicleServiceClosed] Could not store mail stamp:', error?.message || error);
        });
    }
    console.log(`[VehicleServiceClosed] Sent TO: ${recipients.join(', ')}`);
    return { ok: true, to: recipients };
}

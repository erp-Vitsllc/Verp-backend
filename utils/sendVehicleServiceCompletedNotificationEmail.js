import nodemailer from 'nodemailer';
import mongoose from 'mongoose';
import EmployeeBasic from '../models/EmployeeBasic.js';
import Company from '../models/Company.js';
import { getDepartmentHOD } from './getDepartmentHOD.js';
import {
    resolveEmployeeEmailWithReporteeLoaded,
    pickEffectiveEmail,
} from './resolveEmployeeEmail.js';
import { employeeHasActivePortalUser } from './vehicleHandoverApprovalFlow.js';
import {
    buildVehicleServiceCompletedEmailHtml,
    vehicleServiceCompletedSubject,
} from './buildVehicleServiceCompletedEmailHtml.js';
import { withFrontendPath, resolveFrontendBaseUrl } from './resolveFrontendBaseUrl.js';
import { vehicleServiceDetailsPath } from './vehicleServiceAdminOfficerNotification.js';
import { buildEmailDedupeKey, sendErpEmail } from './emailDispatch.js';
import { signOrKeepAttachmentUrl } from './s3Upload.js';
import { vehicleServiceEmailName, vehicleServiceEmailTypeLabel } from './sendVehicleServiceWorkflowEmail.js';
import { creatorEmployeeFromService } from './vehicleServiceFlowTask.js';

const EMP_SELECT =
    'firstName lastName employeeId companyEmail workEmail personalEmail email company mobileNumber phoneNumber contactNumber phone mobile primaryReportee enablePortalAccess';

function parseRemark(service, remark = {}) {
    if (remark && typeof remark === 'object' && Object.keys(remark).length) return remark;
    if (service?.remark && typeof service.remark === 'object') return service.remark;
    try {
        const parsed = service?.remark ? JSON.parse(service.remark) : {};
        return parsed && typeof parsed === 'object' ? parsed : {};
    } catch {
        return {};
    }
}

function firstFinite(...candidates) {
    for (const raw of candidates) {
        if (raw == null || raw === '') continue;
        const n = Number(raw);
        if (Number.isFinite(n)) return n;
    }
    return null;
}

function moneyLabel(value) {
    const n = firstFinite(value);
    if (n == null) return 'AED 0.00';
    return `AED ${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function dubaiParts(value) {
    if (!value) return null;
    const date = value instanceof Date ? value : new Date(value);
    if (Number.isNaN(date.getTime())) return null;
    const parts = new Intl.DateTimeFormat('en-GB', {
        timeZone: 'Asia/Dubai',
        day: '2-digit',
        month: 'short',
        year: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
        hour12: true,
    }).formatToParts(date);
    const pick = (type) => parts.find((part) => part.type === type)?.value || '';
    return {
        day: pick('day'),
        month: pick('month'),
        year: pick('year'),
        hour: pick('hour'),
        minute: pick('minute'),
        dayPeriod: String(pick('dayPeriod') || '').toUpperCase(),
    };
}

function dateTimeLabel(value) {
    const parts = dubaiParts(value);
    if (!parts) return '';
    return `${parts.day} ${parts.month} ${parts.year}, ${parts.hour}:${parts.minute} ${parts.dayPeriod}`;
}

function historyWhen(value) {
    const parts = dubaiParts(value);
    if (!parts) return '';
    return `${parts.day} ${parts.month} · ${parts.hour}:${parts.minute} ${parts.dayPeriod}`;
}

function combineDateAndTime(dateValue, timeValue) {
    const day = String(dateValue || '').trim().slice(0, 10);
    const time = String(timeValue || '').trim();
    if (day && time) return `${day}T${time.length === 5 ? `${time}:00` : time}`;
    return dateValue || '';
}

function historyDetail(name, at) {
    const who = String(name || '').trim();
    const when = historyWhen(at);
    if (who && when) return `${who} — ${when}`;
    return who || when || '';
}

function completedHistory(remark = {}, service = null) {
    const rows = [
        {
            label: 'Service Initiated',
            name: remark.requestedByName || remark.createdByName || remark.initiatedByName,
            at: remark.initiatedAt || remark.oilServiceInitiatedAt || remark.assignmentSubmittedAt || service?.createdAt,
        },
        {
            label: 'Admin Review Completed',
            name: remark.adminOfficerAcceptedByName || remark.detailsEnteredByName,
            at: remark.adminOfficerAcceptedAt,
        },
        {
            label: 'HR Approved',
            name: remark.hrReviewApprovedByName || remark.hrApprovedByName || remark.hrScheduleApprovedByName,
            at: remark.hrReviewApprovedAt || remark.hrApprovedAt || remark.hrScheduleApprovedAt,
        },
        {
            label: 'Accounts Approved',
            name: remark.accountsQuoteApprovedByName || remark.accountsGarageApprovedByName || remark.accountsApprovedByName,
            at: remark.accountsQuoteApprovedAt || remark.accountsGarageApprovedAt || remark.accountsApprovedAt,
        },
        {
            label: 'Service Scheduled',
            name: remark.garageSubmittedByName,
            at: remark.garageSubmittedAt || remark.oilServiceScheduledAt || remark.serviceScheduleCompletedAt,
        },
        {
            label: 'Service Completed',
            name: remark.serviceCompletedByName,
            at: remark.vehicleServiceCompletedAt || remark.oilServiceEndedAt,
        },
    ];
    return rows
        .filter((row) => row.at || row.name)
        .map((row) => ({ label: row.label, detail: historyDetail(row.name, row.at) }));
}

function currentStatus(remark = {}) {
    const billing = String(remark.billingStatus || '').toLowerCase();
    const stage = String(remark.workflowStage || '').toLowerCase();
    if (billing === 'not_required' || String(remark.amountMode || '').toLowerCase() === 'warranty') {
        return 'Completed';
    }
    if (['pending_accounts', 'pending_billing'].includes(stage) || billing === 'pending' || !billing) {
        return 'Payment Pending';
    }
    return 'Completed';
}

function fileNameFromDocument(name, url, fallback) {
    const named = cleanDocumentFileName(name);
    if (named && !isGenericDocumentName(named)) return named;
    return cleanDocumentFileName(url) || named || fallback;
}

function isGenericDocumentName(name) {
    return /^(garage invoice|garage report|garage service report|invoice|document)(\.pdf)?$/i.test(String(name || '').trim());
}

function cleanDocumentFileName(value) {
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

async function signedDocument(name, url, fallback) {
    const href = String(url || '').trim();
    if (!href) return null;
    let signed = href;
    try {
        signed = String((await signOrKeepAttachmentUrl(href)) || href).trim();
    } catch {
        signed = href;
    }
    return { name: fileNameFromDocument(name, href, fallback), url: signed };
}

async function completionDocuments(service, remark = {}) {
    const invoiceUrl = service?.shopInvoice || remark.garageInvoiceUrl || remark.shopInvoiceUrl;
    const invoice = await signedDocument(
        remark.garageInvoiceName || remark.shopInvoiceName,
        invoiceUrl,
        'Garage Invoice.pdf',
    );
    const reportUrl = service?.serviceCompletionReport || remark.garageReportUrl || '';
    const report = await signedDocument(
        remark.garageReportName || remark.serviceReportName,
        reportUrl && reportUrl !== (service?.shopInvoice || '') ? reportUrl : '',
        'Garage Service Report.pdf',
    );
    return [invoice, report].filter(Boolean);
}

function serviceDetailsUrl(asset, service, serviceType) {
    const assetId = asset?._id;
    const serviceId = service?._id || service?.id;
    const type = String(serviceType || service?.serviceType || '').trim();
    const path = vehicleServiceDetailsPath(assetId, serviceId, type);
    if (path) return withFrontendPath(path);
    if (assetId) return withFrontendPath(`/HRM/Asset/Vehicle/details/${assetId}?tab=service`);
    return resolveFrontendBaseUrl();
}

async function loadEmployee(raw) {
    if (!raw) return null;
    if (typeof raw === 'object' && raw._id && (raw.companyEmail || raw.workEmail || raw.email || raw.firstName)) {
        return raw;
    }
    const id = raw._id || raw;
    if (!id || !mongoose.Types.ObjectId.isValid(String(id))) return null;
    return EmployeeBasic.findById(id).select(EMP_SELECT).populate('primaryReportee', EMP_SELECT).lean();
}

async function employeeEmail(emp) {
    const person = await loadEmployee(emp);
    if (!person) return '';
    const hasUser = await employeeHasActivePortalUser(person);
    if (hasUser) {
        const { email } = await resolveEmployeeEmailWithReporteeLoaded(person);
        return String(email || '').trim();
    }
    const { email } = await resolveEmployeeEmailWithReporteeLoaded(person);
    if (email) return String(email).trim();
    return String(pickEffectiveEmail(person.primaryReportee) || '').trim();
}

async function ownerEmail(asset) {
    if (asset?.assignedToType === 'Company' && asset?.assignedCompany) {
        const companyId = asset.assignedCompany._id || asset.assignedCompany;
        const company =
            typeof asset.assignedCompany === 'object' && asset.assignedCompany.email !== undefined
                ? asset.assignedCompany
                : await Company.findById(companyId).select('name nickName email').lean();
        return String(company?.email || '').trim();
    }
    return employeeEmail(asset?.assignedTo);
}

function escapeRegex(value) {
    return String(value || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

async function employeeByExactName(name) {
    const cleaned = String(name || '').replace(/\s*\([^)]*\)\s*$/, '').trim();
    if (!cleaned) return null;
    const parts = cleaned.split(/\s+/).filter(Boolean);
    const query = parts.length === 1
        ? { firstName: new RegExp(`^${escapeRegex(parts[0])}$`, 'i') }
        : {
            firstName: new RegExp(`^${escapeRegex(parts[0])}$`, 'i'),
            lastName: new RegExp(`^${escapeRegex(parts.slice(1).join(' '))}$`, 'i'),
        };
    const matches = await EmployeeBasic.find(query).select(EMP_SELECT).limit(2).lean();
    return matches.length === 1 ? matches[0] : null;
}

async function collectRecipientEmails(asset, service, remark) {
    const emails = [];
    const add = (value) => {
        const email = String(value || '').trim().toLowerCase();
        if (email && !emails.includes(email)) emails.push(email);
    };

    const requester = await creatorEmployeeFromService(service);
    add(await employeeEmail(requester));
    add(await ownerEmail(asset));

    for (const department of ['admincontroller', 'hr', 'accounts']) {
        add(await employeeEmail(await getDepartmentHOD(department)));
    }

    const named = [
        remark.adminOfficerAcceptedByName,
        remark.hrReviewApprovedByName || remark.hrApprovedByName,
        remark.accountsQuoteApprovedByName || remark.accountsApprovedByName,
        remark.garageSubmittedByName,
        remark.serviceCompletedByName,
        remark.vehicleDrivenByName,
        remark.handedOverToName,
    ];
    for (const name of named) {
        add(await employeeEmail(await employeeByExactName(name)));
    }

    add(await employeeEmail(remark.carDrivenByEmployeeId || remark.vehicleDrivenById));
    add(await employeeEmail(remark.handedOverToId));
    return emails;
}

/**
 * After Complete Service — card email to everyone involved in the workflow.
 * One send per completed service (deduped).
 */
export async function sendVehicleServiceCompletedNotificationEmail({
    asset,
    remark = {},
    service = null,
    serviceTypeLabel = '',
    toOverride = null,
} = {}) {
    try {
        const emailUser = process.env.EMAIL_USER?.trim();
        const emailPass = process.env.EMAIL_PASS?.trim();
        if (!emailUser || !emailPass) {
            console.warn('[VehicleServiceCompleted] EMAIL_USER/EMAIL_PASS missing — skip.');
            return { ok: false, reason: 'no-credentials' };
        }

        const stored = parseRemark(service, remark);
        const serviceType = vehicleServiceEmailTypeLabel(
            String(serviceTypeLabel || service?.serviceType || stored.serviceType || 'Service').trim() || 'Service',
        );
        const vehicleName = vehicleServiceEmailName(asset);
        const vsr = String(service?.serviceReqNo || stored.serviceReqNo || '').trim();
        const actualCost = moneyLabel(
            firstFinite(stored.actualServiceCost, stored.totalServiceCharge, stored.garageBillAmount, service?.value),
        );
        const serviceStart = dateTimeLabel(
            combineDateAndTime(stored.serviceStartDate || stored.scheduledServiceDate, stored.serviceStartTime),
        ) || dateTimeLabel(stored.serviceStartDate || stored.scheduledServiceDate);
        const serviceCompleted = dateTimeLabel(
            stored.vehicleServiceCompletedAt || stored.oilServiceEndedAt || stored.actualCompletionDate,
        );
        const documents = await completionDocuments(service, stored);
        const html = buildVehicleServiceCompletedEmailHtml({
            vehicleName,
            serviceType,
            serviceNumber: vsr,
            actualCost,
            currentStatus: currentStatus(stored),
            serviceStart,
            serviceCompleted,
            history: completedHistory(stored, service),
            documents,
            detailsUrl: serviceDetailsUrl(asset, service, serviceTypeLabel || service?.serviceType),
        });

        const recipients = toOverride
            ? [String(toOverride).trim()].filter(Boolean)
            : await collectRecipientEmails(asset, service, stored);
        if (!recipients.length) {
            console.warn('[VehicleServiceCompleted] No workflow recipient email — skip.');
            return { ok: false, reason: 'no-recipients' };
        }

        const completedKey = String(stored.vehicleServiceCompletedAt || stored.oilServiceEndedAt || '').trim();
        const serviceId = String(service?._id || service?.id || '');
        const assetId = String(asset?._id || asset?.id || '');
        const dedupeKey = buildEmailDedupeKey([
            'VehicleServiceCompleted',
            assetId,
            serviceId,
            completedKey,
        ]);

        const transporter = nodemailer.createTransport({
            host: 'smtp.office365.com',
            port: 587,
            secure: false,
            auth: { user: emailUser, pass: emailPass },
        });

        const result = await sendErpEmail({
            transporter,
            from: `"VeRP Portal" <${emailUser}>`,
            to: recipients,
            subject: vehicleServiceCompletedSubject(vehicleName, vsr),
            html,
            dedupeKey,
            module: 'VehicleService',
            emailType: 'completed',
            recordId: serviceId || assetId,
            metadata: { subjectCategory: 'completed' },
        });

        if (!result.sent) {
            if (result.reason === 'duplicate') {
                console.log('[VehicleServiceCompleted] Duplicate completion notification suppressed.');
            }
            return { ok: false, reason: result.reason || 'not-sent' };
        }

        console.log(`[VehicleServiceCompleted] Sent TO: ${recipients.join(', ')}`);
        return { ok: true, to: recipients };
    } catch (err) {
        console.error('[VehicleServiceCompleted] Email error:', err.message);
        return { ok: false, reason: err.message };
    }
}

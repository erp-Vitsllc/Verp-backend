import EmailNotificationLog from '../models/EmailNotificationLog.js';
import { emailFrontendUrl } from './resolveFrontendBaseUrl.js';
import { employeeDisplayName } from './resolveEmployeeEmail.js';

const ONE_DAY_MS = 24 * 60 * 60 * 1000;

export const ERP_SUBJECT_TAGS = {
    action: '[Action Required]',
    completed: '[Completed]',
    reminder: '[Reminder]',
    information: '[Information]',
};

export function normalizeEmailAddress(raw) {
    return String(raw || '').trim().toLowerCase();
}

export function normalizeRecipientList(input) {
    const list = Array.isArray(input) ? input : input ? [input] : [];
    const seen = new Set();
    const out = [];
    for (const entry of list) {
        const email = normalizeEmailAddress(entry);
        if (!email || seen.has(email)) continue;
        seen.add(email);
        out.push(email);
    }
    return out;
}

/**
 * Merge TO + CC, dedupe across lists, optionally exclude actor / self emails.
 */
export function normalizeErpRecipients({
    to = [],
    cc = [],
    excludeEmails = [],
} = {}) {
    const exclude = new Set(normalizeRecipientList(excludeEmails));
    const toList = normalizeRecipientList(to).filter((e) => !exclude.has(e));
    const toSet = new Set(toList);
    const ccList = normalizeRecipientList(cc).filter((e) => !exclude.has(e) && !toSet.has(e));
    return { to: toList, cc: ccList };
}

export function buildErpSubject({ category, baseSubject }) {
    const tag = ERP_SUBJECT_TAGS[category] || '';
    const subject = String(baseSubject || '').trim();
    if (!tag) return subject;
    if (subject.startsWith(tag)) return subject;
    return `${tag} ${subject}`;
}

export function buildEmailDedupeKey(parts = []) {
    return parts
        .map((p) => String(p ?? '').trim())
        .filter(Boolean)
        .join('|');
}

/**
 * Returns false when the same dedupeKey was sent within reminderWindowMs (default 24h).
 * Permanent dedupe uses reminderWindowMs = 0 (any prior send blocks).
 */
export async function shouldSendErpEmail(dedupeKey, { reminderWindowMs = 0 } = {}) {
    const key = String(dedupeKey || '').trim();
    if (!key) return true;

    const existing = await EmailNotificationLog.findOne({ dedupeKey: key })
        .select('sentAt')
        .lean();
    if (!existing) return true;

    if (!reminderWindowMs) return false;

    const sentAt = existing.sentAt ? new Date(existing.sentAt).getTime() : 0;
    if (!sentAt) return true;
    return Date.now() - sentAt >= reminderWindowMs;
}

const STORED_HTML_LIMIT = 100000;

export function clipStoredEmailHtml(html) {
    const text = String(html || '');
    if (text.length <= STORED_HTML_LIMIT) return text;
    return `${text.slice(0, STORED_HTML_LIMIT)}<!-- truncated -->`;
}

export async function recordErpEmailSent({
    dedupeKey,
    module = '',
    emailType = '',
    recordId = '',
    from = '',
    to = [],
    cc = [],
    subject = '',
    html = '',
    metadata = {},
}) {
    const key = String(dedupeKey || '').trim();
    if (!key) return;

    try {
        await EmailNotificationLog.findOneAndUpdate(
            { dedupeKey: key },
            {
                $set: {
                    module,
                    emailType,
                    recordId: String(recordId || ''),
                    from: String(from || ''),
                    to: normalizeRecipientList(to),
                    cc: normalizeRecipientList(cc),
                    subject: String(subject || ''),
                    html: clipStoredEmailHtml(html),
                    sentAt: new Date(),
                    metadata,
                },
            },
            { upsert: true, new: true },
        );
    } catch (err) {
        if (err?.code === 11000) return;
        console.warn('[emailDispatch] record failed:', err?.message || err);
        return;
    }

    if (!metadata?.taskLinkedCopy) {
        await linkSentEmailToTasks({
            dedupeKey: key,
            module,
            emailType,
            recordId,
            from,
            to,
            cc,
            subject,
            html,
            metadata,
        });
    }
}

function readActionMeta(extra3) {
    if (!extra3) return {};
    if (typeof extra3 === 'object') return extra3;
    try {
        const parsed = JSON.parse(String(extra3));
        return parsed && typeof parsed === 'object' ? parsed : {};
    } catch {
        return {};
    }
}

function vsrFromActionText(action) {
    const text = `${action?.extra1 || ''} ${action?.extra2 || ''} ${action?.extra3 || ''}`;
    const match = text.match(/\bVSR-\d+\b/i);
    return match ? match[0].toUpperCase() : '';
}

async function vehicleServiceScopeForAction(action, scope = {}) {
    const meta = readActionMeta(action?.extra3);
    const next = {
        serviceRecordId: String(scope.serviceRecordId || meta.serviceRecordId || '').trim(),
        serviceReqNo: String(scope.serviceReqNo || meta.serviceReqNo || vsrFromActionText(action) || '').trim(),
        serviceType: String(scope.serviceType || meta.serviceType || '').trim(),
        assetId: String(scope.assetId || action?.requestId || meta.vehicleId || '').trim(),
        assetCode: String(scope.assetCode || '').trim(),
        plate: String(scope.plate || '').trim(),
        vehicleName: String(scope.vehicleName || '').trim(),
        activeServiceRecordId: String(scope.activeServiceRecordId || '').trim(),
    };
    if (String(action?.requestType || '') !== 'Vehicle Service Request') return next;
    if (!/^[a-f0-9]{24}$/i.test(next.assetId)) return next;
    if (next.assetCode && next.vehicleName && next.serviceReqNo && next.activeServiceRecordId) return next;

    const AssetItem = (await import('../models/AssetItem.js')).default;
    const asset = await AssetItem.findById(next.assetId)
        .select('assetId name plateEmirate plateNumber activeServiceWorkflow.serviceRecordId services._id services.serviceReqNo services.serviceType')
        .lean()
        .catch(() => null);
    if (!asset) return next;
    next.assetCode = next.assetCode || String(asset.assetId || '').trim();
    next.vehicleName = next.vehicleName || String(asset.name || '').trim();
    next.plate = next.plate || [asset.plateEmirate, asset.plateNumber].filter(Boolean).join(' ').trim();
    next.activeServiceRecordId = next.activeServiceRecordId || String(asset.activeServiceWorkflow?.serviceRecordId || '').trim();
    const service = (asset.services || []).find((row) => String(row?._id || '') === next.serviceRecordId);
    if (service) {
        next.serviceReqNo = next.serviceReqNo || String(service.serviceReqNo || '').trim();
        next.serviceType = next.serviceType || String(service.serviceType || '').trim();
    }
    return next;
}

/** True when this dashboard action is the task the email was sent for. */
export function actionOwnsEmail(action, email, actions = [], scope = {}) {
    const recordId = String(email?.recordId || '').trim();
    if (!recordId) return false;
    const actionId = String(action?._id || '');
    const requestType = String(action?.requestType || '');
    const meta = readActionMeta(action?.extra3);

    if (requestType === 'Vehicle Service Request') {
        return emailBelongsToVehicleService(email, {
            serviceRecordId: scope.serviceRecordId || meta.serviceRecordId || '',
            serviceReqNo: scope.serviceReqNo || meta.serviceReqNo || vsrFromActionText(action),
            serviceType: scope.serviceType || meta.serviceType || '',
            assetId: scope.assetId || action?.requestId || meta.vehicleId || '',
            assetCode: scope.assetCode || '',
            plate: scope.plate || '',
            vehicleName: scope.vehicleName || '',
        });
    }

    if (actionId && actionId === recordId) return true;

    const serviceRecordId = String(meta.serviceRecordId || '').trim();
    const serviceReqNo = String(meta.serviceReqNo || '').trim();
    const hay = `${email?.subject || ''} ${email?.html || ''} ${email?.emailType || ''} ${recordId}`.toLowerCase();
    if (serviceRecordId && (recordId === serviceRecordId || hay.includes(serviceRecordId.toLowerCase()))) return true;
    if (serviceReqNo && (recordId.toLowerCase() === serviceReqNo.toLowerCase() || hay.includes(serviceReqNo.toLowerCase()))) return true;

    const requestId = String(action?.requestId || '');
    if (requestId && requestId === recordId) {
        const docType = String(meta.vehicleDocType || meta.docType || '').trim().toLowerCase();
        if (docType) return hay.includes(docType) || recordId.toLowerCase().includes(docType);
        const title = String(action?.extra1 || '').trim().toLowerCase();
        if (title.length > 12 && hay.includes(title.slice(0, 80))) return true;
        const sameRecord = actions.filter((row) => String(row?.requestId || '') === requestId);
        if (actions.length > 1 && sameRecord.length === 1) return true;
        return false;
    }

    const extra = JSON.stringify(action?.extra3 || '');
    if (extra.includes(recordId)) {
        if (requestType === 'Vehicle Service Request') {
            return serviceRecordId === recordId || serviceReqNo.toLowerCase() === recordId.toLowerCase();
        }
        return true;
    }
    return false;
}

/** Older sends were stored on the business record. Copy them onto this task when it is opened. */
export async function attachStoredEmailsToAction(action, scope = {}) {
    const actionId = String(action?._id || '').trim();
    if (!/^[a-f0-9]{24}$/i.test(actionId)) return;
    const meta = readActionMeta(action?.extra3);
    const mailScope = await vehicleServiceScopeForAction(action, scope);
    const ids = [action.requestId, mailScope.serviceRecordId, mailScope.serviceReqNo, meta.attendanceId, meta.leaveRequestGroupId, meta.groupId]
        .map((value) => String(value || '').trim())
        .filter((value) => value && value !== actionId);
    if (!ids.length) return;

    const rows = await EmailNotificationLog.find({
        recordId: { $in: ids },
        'metadata.taskLinkedCopy': { $ne: true },
    })
        .sort({ sentAt: -1 })
        .limit(80)
        .select('dedupeKey module emailType recordId from to cc subject html metadata')
        .lean()
        .catch(() => []);

    for (const row of rows) {
        if (!actionOwnsEmail(action, row, [action], mailScope)) continue;
        await recordErpEmailSent({
            dedupeKey: buildEmailDedupeKey(['task-link', actionId, row.dedupeKey || row.subject, normalizeRecipientList(row.to).join(',')]),
            module: row.module,
            emailType: row.emailType,
            recordId: actionId,
            from: row.from,
            to: row.to,
            cc: row.cc,
            subject: row.subject,
            html: row.html,
            metadata: { ...(row.metadata || {}), taskLinkedCopy: true, sourceRecordId: row.recordId },
        });
    }
}

/** Copy the sent message onto the task id the task page already loads. */
async function linkSentEmailToTasks(email) {
    const recordId = String(email?.recordId || '').trim();
    if (recordId.length < 3) return;

    const DashboardAction = (await import('../models/DashboardAction.js')).default;
    const clauses = [];
    if (/^[a-f0-9]{24}$/i.test(recordId)) {
        clauses.push({ _id: recordId }, { requestId: recordId });
    }
    clauses.push({ extra3: new RegExp(escapeEmailId(recordId)) });

    const actions = await DashboardAction.find({ $or: clauses })
        .select('_id requestId requestType extra1 extra3')
        .limit(40)
        .lean()
        .catch(() => []);

    for (const action of actions) {
        const actionId = String(action?._id || '');
        const mailScope = action?.requestType === 'Vehicle Service Request'
            ? await vehicleServiceScopeForAction(action)
            : {};
        if (!actionId || actionId === recordId || !actionOwnsEmail(action, email, actions, mailScope)) continue;
        await recordErpEmailSent({
            dedupeKey: buildEmailDedupeKey(['task-link', actionId, email.dedupeKey || email.subject, normalizeRecipientList(email.to).join(',')]),
            module: email.module,
            emailType: email.emailType,
            recordId: actionId,
            from: email.from,
            to: email.to,
            cc: email.cc,
            subject: email.subject,
            html: email.html,
            metadata: { ...(email.metadata || {}), taskLinkedCopy: true, sourceRecordId: recordId },
        });
    }
}

/** Keep a reward email on the reward id the task page already loads. */
export async function rememberRewardEmail(rewardId, mail = {}) {
    const id = String(rewardId || '').trim();
    if (!id || !mail?.subject) return;
    const split = (value) => (Array.isArray(value)
        ? value
        : String(value || '').split(','))
        .map((item) => String(item || '').trim())
        .filter(Boolean);
    await rememberSentEmail({
        from: mail.from || '',
        to: split(mail.to),
        cc: split(mail.cc),
        subject: mail.subject,
        html: mail.html || '',
        recordId: id,
        module: 'Reward',
        emailType: 'Reward',
    });
}

/** Keep a copy of an email that was already sent, so the task page can show it. */
export async function rememberSentEmail({
    from = '',
    to = [],
    cc = [],
    subject = '',
    html = '',
    recordId = '',
    module = '',
    emailType = '',
} = {}) {
    const key = buildEmailDedupeKey([
        'task-mail',
        module || emailType || 'mail',
        recordId,
        subject,
        normalizeRecipientList(to).join(','),
        Date.now(),
    ]);
    await recordErpEmailSent({
        dedupeKey: key,
        module,
        emailType: emailType || module,
        recordId,
        from,
        to,
        cc,
        subject,
        html,
        metadata: { shownOnTask: true },
    });
}

function escapeEmailId(value) {
    return String(value || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const VEHICLE_SERVICE_TYPES = [
    'Accident Repair',
    'Mechanical Work',
    'Tire Change',
    'Body Work',
    'Oil Service',
    'Car Wash',
    'Taxi Charge',
];

export function serviceTypeFromTaskText(value) {
    const text = String(value || '').toLowerCase();
    return VEHICLE_SERVICE_TYPES.find((type) => text.includes(type.toLowerCase())) || '';
}

function emailIdentityText(row) {
    return `${row?.subject || ''} ${row?.emailType || ''} ${row?.module || ''}`.toLowerCase();
}

function plainEmailText(row) {
    return `${row?.subject || ''} ${row?.emailType || ''} ${row?.module || ''} ${row?.recordId || ''} ${String(row?.html || '').replace(/<[^>]+>/g, ' ')}`
        .replace(/\s+/g, ' ')
        .trim();
}

function vsrTokensIn(text) {
    return [...String(text || '').matchAll(/\bVSR-\d+\b/gi)].map((match) => match[0].toUpperCase());
}

function assetCodesIn(text) {
    return [...String(text || '').matchAll(/\bVEGA-[A-Z]+-\d+\b/gi)].map((match) => match[0].toUpperCase());
}

function servicePathIds(text) {
    const assetIds = [];
    const serviceIds = [];
    const source = String(text || '');
    const re = /\/HRM\/Asset\/Vehicle\/details\/([a-f0-9]{24})\/[a-z0-9-]+\/([a-f0-9]{24})/gi;
    let match = re.exec(source);
    while (match) {
        assetIds.push(match[1].toLowerCase());
        serviceIds.push(match[2].toLowerCase());
        match = re.exec(source);
    }
    return { assetIds, serviceIds };
}

function emailNamesThisVehicle(hay, { plate = '', vehicleName = '', assetCode = '' } = {}) {
    const plateNumber = String(plate || '').match(/\d{3,}/);
    if (plateNumber && hay.includes(plateNumber[0])) return true;
    const code = String(assetCode || '').trim().toLowerCase();
    if (code && hay.includes(code)) return true;
    const skip = new Set(['toyota', 'nissan', 'vehicle', 'service', 'dubai']);
    const tokens = String(vehicleName || '').toLowerCase().split(/[^a-z0-9]+/).filter((token) => token.length >= 4 && !skip.has(token));
    if (!tokens.length) return false;
    const hits = tokens.filter((token) => hay.includes(token));
    return hits.length >= Math.min(2, tokens.length);
}

function vehicleLabelConflicts(subject, { vehicleName = '', plate = '', assetCode = '' } = {}) {
    const labeled = String(subject || '').match(/[–-]\s*([^–\n-]{2,80}?)\s*[–-]\s*VSR-\d+/i);
    if (!labeled) return false;
    const label = labeled[1].trim();
    const scope = `${vehicleName} ${plate} ${assetCode}`.toLowerCase();
    if (!scope.trim()) return false;
    if (/^VEGA-[A-Z]+-\d+$/i.test(label)) {
        return Boolean(assetCode) && label.toUpperCase() !== String(assetCode).trim().toUpperCase();
    }
    const skip = new Set(['toyota', 'nissan', 'the', 'and', 'for', 'vehicle', 'service']);
    const tokens = label.toLowerCase().split(/[^a-z0-9]+/).filter((token) => token.length >= 3 && !skip.has(token));
    if (!tokens.length) return false;
    return !tokens.some((token) => scope.includes(token));
}

/** Task reassignment, update, and comment mail belongs to the task itself. */
export function isTaskActivityEmail(row) {
    const type = String(row?.emailType || '');
    const subject = String(row?.subject || '');
    const moduleName = String(row?.module || '');
    return /^task\b/i.test(type) || /^task\b/i.test(subject) || /^task manager$/i.test(moduleName);
}

/**
 * A vehicle-service task must not list every email for the vehicle.
 * Workflow mail is often stored on the asset id, so tire change, oil service,
 * and document expiry would otherwise appear on the same task.
 */
export function emailBelongsToVehicleService(row, {
    serviceRecordId = '',
    serviceReqNo = '',
    serviceType = '',
    assetId = '',
    assetCode = '',
    plate = '',
    vehicleName = '',
    activeServiceRecordId = '',
} = {}) {
    if (isTaskActivityEmail(row)) return false;

    const recordId = String(row?.recordId || '').trim();
    const identity = emailIdentityText(row);
    if (/document expiry|expiry reminder|expiry follow-up/.test(identity)) return false;

    const text = plainEmailText(row);
    const hay = text.toLowerCase();
    const serviceId = String(serviceRecordId || '').trim().toLowerCase();
    const asset = String(assetId || '').trim().toLowerCase();
    const code = String(assetCode || '').trim().toUpperCase();
    const reqNo = String(serviceReqNo || '').trim().toUpperCase();
    const paths = servicePathIds(`${row?.html || ''} ${row?.subject || ''}`);

    if (serviceId && paths.serviceIds.length && !paths.serviceIds.includes(serviceId)) return false;
    if (asset && paths.assetIds.length && !paths.assetIds.includes(asset)) return false;

    const codes = assetCodesIn(text);
    if (code && codes.length && !codes.includes(code)) return false;

    const vsrs = vsrTokensIn(text);
    if (reqNo && vsrs.length && !vsrs.includes(reqNo)) return false;
    if (vehicleLabelConflicts(row?.subject || '', { vehicleName, plate, assetCode: code })) return false;

    const plateNumber = String(plate || '').match(/\d{3,}/);
    const emailPlate = hay.match(/vehicle number:\s*([a-z0-9 ]{3,40})/i);
    if (plateNumber && emailPlate && !emailPlate[1].includes(plateNumber[0])) return false;

    if (serviceId && (recordId.toLowerCase() === serviceId || paths.serviceIds.includes(serviceId) || hay.includes(serviceId))) {
        return true;
    }
    if (reqNo && (recordId.toUpperCase() === reqNo || vsrs.includes(reqNo))) return true;

    const type = String(serviceType || '').trim().toLowerCase();
    const mentionedTypes = VEHICLE_SERVICE_TYPES.filter((name) => hay.includes(name.toLowerCase()));
    if (type && mentionedTypes.length && !mentionedTypes.some((name) => name.toLowerCase() === type)) return false;
    if (emailNamesThisVehicle(hay, { plate, vehicleName, assetCode: code })) {
        if (type && hay.includes(type)) return true;
        const unidentified = !mentionedTypes.length && !vsrs.length && !paths.serviceIds.length;
        const activeId = String(activeServiceRecordId || '').trim().toLowerCase();
        if (unidentified && activeId && activeId === serviceId) return true;
    }
    if (!type || !hay.includes(type)) return false;
    const mine = hay.indexOf(type);
    const otherFirst = VEHICLE_SERVICE_TYPES.some((name) => {
        const key = name.toLowerCase();
        if (key === type) return false;
        const at = hay.indexOf(key);
        return at >= 0 && at < mine;
    });
    if (otherFirst) return false;
    return !recordId
        || recordId.toLowerCase() === asset
        || recordId.toLowerCase() === serviceId
        || (code && recordId.toUpperCase() === code)
        || (reqNo && recordId.toUpperCase() === reqNo);
}

/** Vehicle-service tasks keep this service's mail, plus task activity stored on the task. */
export function emailShownOnVehicleServiceTask(row, scope = {}, allowedMailIds = []) {
    const allowed = allowedMailIds instanceof Set
        ? allowedMailIds
        : new Set((allowedMailIds || []).map((id) => String(id || '')).filter(Boolean));
    if (isTaskActivityEmail(row)) {
        const recordId = String(row?.recordId || '').trim();
        return Boolean(recordId && allowed.has(recordId));
    }
    return emailBelongsToVehicleService(row, scope);
}

const EXPIRY_RECORD_TYPES = [
    'registration',
    'insurance',
    'warranty',
    'permit',
    'petrol',
    'toll',
    'mortgage',
    'passport',
    'visa',
    'emirates-id',
    'labour-card',
    'medical-insurance',
    'driving-license',
    'trade-license',
];

/** "Mulkia (Registration) (Exp: 16/10/2026)" → "Mulkia (Registration)". */
export function documentLabelFromExpiryText(value) {
    const raw = String(value || '').trim();
    const match = raw.match(/expiry follow-up required:\s*(.+)$/i);
    if (!match) return '';
    return match[1]
        .replace(/\s*[([\{]\s*exp:\s*[^)\]\}]+[)\]\}]\s*$/i, '')
        .replace(/\s+expiry reminder$/i, '')
        .trim();
}

export function docTypeFromLabel(label) {
    const text = String(label || '').toLowerCase();
    if (!text) return '';
    if (text.includes('mulkia') || text.includes('registration')) return 'registration';
    if (text.includes('insurance')) return 'insurance';
    if (text.includes('warranty')) return 'warranty';
    if (text.includes('permit')) return 'permit';
    if (text.includes('petrol')) return 'petrol';
    if (text.includes('toll')) return 'toll';
    if (text.includes('mortgage')) return 'mortgage';
    if (text.includes('passport')) return 'passport';
    if (text.includes('emirates')) return 'emirates-id';
    if (text.includes('labour')) return 'labour-card';
    if (text.includes('medical')) return 'medical-insurance';
    if (text.includes('driving')) return 'driving-license';
    if (text.includes('trade license')) return 'trade-license';
    if (text.includes('visa')) return 'visa';
    return '';
}

function recordHasDocType(recordId, docType) {
    const type = String(docType || '').trim().toLowerCase();
    if (!type) return false;
    const parts = String(recordId || '').toLowerCase().split(':').filter(Boolean);
    if (parts.includes(type)) return true;
    return parts.join(':').includes(type);
}

/**
 * Expiry mail is stored on the vehicle, employee, or company id.
 * Keep the document this task is about. Service, assignment, and transfer mail stays out.
 */
export function emailBelongsToDocumentExpiry(row, { docLabel = '', docType = '' } = {}) {
    const recordId = String(row?.recordId || '');
    const identity = emailIdentityText(row);
    const html = String(row?.html || '').toLowerCase();
    const expiryMail = /document expiry|expiry reminder|expiry follow-up|documentexpiry/.test(identity)
        || /document expiry|expiry reminder|expiry follow-up/.test(html);
    if (!expiryMail) return false;

    const label = String(docLabel || '').trim().toLowerCase();
    const hay = `${identity} ${recordId.toLowerCase()} ${html}`;
    // The document name in the sent message decides the task. A shorter type
    // inside a longer key (medical-insurance vs insurance) must not hide it.
    if (label && hay.includes(label)) return true;

    const type = String(docType || '').trim().toLowerCase();
    const segment = EXPIRY_RECORD_TYPES.find((name) => recordHasDocType(recordId, name)) || '';
    if (type && segment && segment !== type && !segment.startsWith(`${type}:`) && !type.startsWith(`${segment}:`)) {
        return false;
    }
    if (type && recordHasDocType(recordId, type)) return true;
    if (!segment && type === 'registration' && /\bmulkia\b|\bregistration\b/.test(hay)) return true;
    return false;
}

/** Emails already sent for this task's record. Expiry tasks keep only the matching document. */
export async function findEmailsForTask({ ids = [], prefixes = [], focus = '', requireFocus = false, onlyExpiry = false } = {}) {
    const exact = [...new Set(ids.map((value) => String(value || '').trim()).filter(Boolean))];
    const starts = [...new Set(prefixes.map((value) => String(value || '').trim()).filter(Boolean))];
    const needle = String(focus || '').trim().toLowerCase();
    if (requireFocus && !needle) return [];
    if (!exact.length && !starts.length) return [];

    const or = [];
    if (exact.length) or.push({ recordId: { $in: exact } });
    for (const prefix of starts) {
        or.push({ recordId: new RegExp(`^${escapeEmailId(prefix)}:`, 'i') });
    }

    const recordMatch = { $or: or };
    const query = onlyExpiry
        ? {
            $and: [
                recordMatch,
                {
                    $or: [
                        { emailType: /expiry/i },
                        { module: /expiry/i },
                        { subject: /document expiry|expiry reminder|expiry follow-up/i },
                    ],
                },
            ],
        }
        : recordMatch;

    let rows = await EmailNotificationLog.find(query)
        .sort({ sentAt: -1 })
        .limit(200)
        .select('from to cc subject html sentAt emailType module recordId')
        .lean();

    if (needle) {
        const slug = needle.replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
        const narrowed = rows.filter((row) => {
            const hay = `${row.subject || ''} ${row.recordId || ''} ${row.emailType || ''} ${row.html || ''}`.toLowerCase();
            return hay.includes(needle) || (slug.length > 2 && hay.includes(slug));
        });
        if (narrowed.length) rows = narrowed;
        else if (requireFocus) rows = [];
        else if (starts.length) rows = rows.filter((row) => exact.includes(String(row.recordId || '')));
    }

    const restored = await restoreUnsavedEmailCopies(rows);

    return restored.map((row) => ({
        id: String(row._id),
        from: row.from || '',
        to: Array.isArray(row.to) ? row.to : [],
        cc: Array.isArray(row.cc) ? row.cc : [],
        subject: row.subject || row.emailType || 'Email',
        html: row.html || '',
        sentAt: row.sentAt || row.createdAt || null,
        emailType: row.emailType || row.module || '',
        recordId: row.recordId || '',
    }));
}

function escapeHtmlText(value) {
    return String(value || '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
}

function stripErpSubjectTag(subject) {
    return String(subject || '').replace(/^\[(Action Required|Completed|Reminder|Information)\]\s*/i, '').trim();
}

function parseAssignmentSubject(subject) {
    const text = stripErpSubjectTag(subject);
    const single = [
        { re: /^Asset Assignment Notification for (.+): (.+) \(([^)]+)\)$/i, self: false, transfer: false, company: false },
        { re: /^New Asset Assigned to You: (.+) \(([^)]+)\)$/i, self: true, transfer: false, company: false, nameFirst: false },
        { re: /^Asset Allocated to (.+): (.+) \(([^)]+)\)$/i, self: false, transfer: false, company: true },
        { re: /^Asset transferred to you: (.+) \(([^)]+)\)$/i, self: true, transfer: true, company: false, nameFirst: false },
        { re: /^Asset transferred to (.+): (.+) \(([^)]+)\)$/i, self: false, transfer: true, company: false },
    ];
    for (const pattern of single) {
        const match = text.match(pattern.re);
        if (!match) continue;
        if (pattern.nameFirst === false) {
            return {
                self: pattern.self,
                transfer: pattern.transfer,
                company: pattern.company,
                bulk: false,
                employeeName: '',
                assetName: match[1].trim(),
                assetCode: match[2].trim(),
            };
        }
        return {
            self: pattern.self,
            transfer: pattern.transfer,
            company: pattern.company,
            bulk: false,
            employeeName: match[1].trim(),
            assetName: match[2].trim(),
            assetCode: match[3].trim(),
        };
    }
    const bulk = [
        { re: /^New Batch Asset Assignment for (.+): (\d+) Items$/i, self: false, transfer: false, company: false },
        { re: /^New Batch Asset Assignment: (\d+) Items Assigned to You$/i, self: true, transfer: false, company: false, countOnly: true },
        { re: /^Asset Allocation for (.+): (\d+) Items$/i, self: false, transfer: false, company: true },
        { re: /^Asset transfer: (\d+) items assigned to you$/i, self: true, transfer: true, company: false, countOnly: true },
        { re: /^Asset transfer: (\d+) items for (.+)$/i, self: false, transfer: true, company: false, countFirst: true },
    ];
    for (const pattern of bulk) {
        const match = text.match(pattern.re);
        if (!match) continue;
        if (pattern.countOnly) {
            return { self: pattern.self, transfer: pattern.transfer, company: pattern.company, bulk: true, employeeName: '', assetCount: match[1] };
        }
        if (pattern.countFirst) {
            return { self: pattern.self, transfer: pattern.transfer, company: pattern.company, bulk: true, employeeName: match[2].trim(), assetCount: match[1] };
        }
        return { self: pattern.self, transfer: pattern.transfer, company: pattern.company, bulk: true, employeeName: match[1].trim(), assetCount: match[2] };
    }
    return null;
}

function assignmentEmailHtml({ parsed, recipientName, category, buttonUrl, pending }) {
    const employeeName = escapeHtmlText(parsed.employeeName);
    const hello = escapeHtmlText(recipientName || 'Employee');
    const assetName = escapeHtmlText(parsed.assetName);
    const assetCode = escapeHtmlText(parsed.assetCode);
    const categoryName = escapeHtmlText(category || 'Asset');
    const who = parsed.self ? 'you' : `<strong>${employeeName}</strong>`;
    const heading = parsed.transfer ? 'Transfer' : parsed.company ? 'Allocation' : 'Assignment';
    const lead = parsed.transfer
        ? `An ${parsed.bulk ? 'asset batch has' : 'asset has'} been <strong>transferred</strong> to ${parsed.self ? 'you' : `<strong>${employeeName}</strong>`}.`
        : `A new ${parsed.bulk ? 'batch of assets has' : 'asset has'} been ${parsed.company ? 'allocated' : 'assigned'} to ${who}.`;
    const table = parsed.bulk
        ? `<tr>
            <td style="padding: 8px 0; color: #64748b; font-size: 13px; text-transform: uppercase; font-weight: bold;">Batch Size</td>
            <td style="padding: 8px 0; font-weight: bold;">${escapeHtmlText(parsed.assetCount)} Items</td>
        </tr>`
        : `<tr>
            <td style="padding: 8px 0; color: #64748b; font-size: 13px; text-transform: uppercase; font-weight: bold;">Asset ID</td>
            <td style="padding: 8px 0; font-weight: bold;">${assetCode}</td>
        </tr>
        <tr>
            <td style="padding: 8px 0; color: #64748b; font-size: 13px; text-transform: uppercase; font-weight: bold;">Asset Name</td>
            <td style="padding: 8px 0; font-weight: bold;">${assetName}</td>
        </tr>
        <tr>
            <td style="padding: 8px 0; color: #64748b; font-size: 13px; text-transform: uppercase; font-weight: bold;">Category</td>
            <td style="padding: 8px 0; font-weight: bold;">${categoryName}</td>
        </tr>`;
    const nextStep = pending
        ? 'Open the asset page in ERP to review the assignment and complete your response after signing in.'
        : 'Open the asset page in ERP to view details and download any handover documents when needed.';
    const safeUrl = escapeHtmlText(buttonUrl);
    return `
        <div style="font-family: 'Segoe UI', Tahoma, Geneva, Verdana, sans-serif; color: #1e293b; line-height: 1.6; max-width: 600px; margin: 0 auto; border: 1px solid #e2e8f0; border-radius: 12px; overflow: hidden; background-color: #ffffff;">
            <div style="background-color: #2563eb; color: white; padding: 30px; text-align: center;">
                <h1 style="margin: 0; font-size: 24px;">Asset ${heading}</h1>
            </div>
            <div style="padding: 40px;">
                <p style="font-size: 16px;">Hello ${hello},</p>
                <p>${lead}</p>
                <div style="background-color: #f8fafc; padding: 25px; border-radius: 8px; margin: 25px 0; border: 1px solid #e2e8f0;">
                    <table style="width: 100%; border-collapse: collapse;">${table}</table>
                </div>
                <p style="font-size: 13px; color: #64748b; margin-bottom: 12px;">The handover form (if applicable) is available on the asset page in ERP.</p>
                <p style="font-size: 14px; color: #64748b; margin-bottom: 30px;">${nextStep}</p>
                <div style="text-align: center; margin-top: 30px; margin-bottom: 20px;">
                    <a href="${safeUrl}" style="background-color: #2563eb; color: #ffffff; padding: 16px 36px; text-decoration: none; border-radius: 10px; font-weight: bold; display: inline-block; font-size: 15px;">View in ERP</a>
                </div>
            </div>
            <div style="background-color: #f8fafc; padding: 20px; text-align: center; font-size: 12px; color: #64748b; border-top: 1px solid #e2e8f0;">
                <p style="margin: 0;">This is an automated notification from the VeRP Asset Management System.</p>
            </div>
        </div>
    `;
}

function parseVehicleServiceSubject(subject) {
    const text = String(subject || '').replace(/^\[VeRP\]\s*/i, '').trim();
    const match = text.match(/^Vehicle service\s+[—–-]\s+(.+?):\s*(.+)$/i);
    if (!match) return null;
    const actionLabel = match[1].trim();
    const tail = match[2].trim();
    const assetCode = tail.split(/\s*[·|]\s*/)[0].trim();
    const serviceType = actionLabel.split(/\s+pending with\s+/i)[0].trim() || 'service';
    const stageLabel = actionLabel.includes('—')
        ? actionLabel.split('—').pop().trim()
        : actionLabel;
    return { actionLabel, assetCode, serviceType, stageLabel };
}

function vehicleServiceEmailHtml({ parsed, recipientName, asset, link }) {
    const esc = (value) => escapeHtmlText(value);
    const plate = [asset?.plateEmirate, asset?.plateNumber].filter(Boolean).join(' ').trim();
    const assetLine = `${parsed.assetCode || asset?.assetId || ''}${asset?.name ? ` — ${asset.name}` : ''}`.trim();
    const rows = [
        ['Asset', assetLine],
        plate ? ['Plate', plate] : null,
    ].filter(Boolean);
    const table = rows
        .map(([label, value]) => `<tr><td style="padding:10px 14px;font-size:12px;color:#64748b;vertical-align:top;white-space:nowrap;">${esc(label)}</td><td style="padding:10px 14px;font-weight:600;color:#0f172a;">${esc(value)}</td></tr>`)
        .join('');
    const hello = esc(recipientName || 'there');
    const detail = `You have ${parsed.stageLabel} pending. Please complete it to continue this ${parsed.serviceType}.`;
    return `
        <div style="font-family:Segoe UI,sans-serif;color:#1e293b;line-height:1.6;max-width:600px;margin:0 auto;border:1px solid #e2e8f0;border-radius:12px;overflow:hidden;">
            <div style="background:#0d9488;color:#fff;padding:18px 24px;">
                <h1 style="margin:0;font-size:18px;">${esc(parsed.actionLabel)}</h1>
                <p style="margin:8px 0 0;font-size:13px;opacity:.95;">${esc(parsed.stageLabel)}</p>
            </div>
            <div style="padding:24px;">
                <p>Hello <strong>${hello}</strong>,</p>
                <p style="color:#475569;">${esc(detail)}</p>
                <table style="width:100%;margin:16px 0;background:#f8fafc;border-radius:8px;border:1px solid #e2e8f0;border-collapse:collapse;">${table}</table>
                <p style="text-align:center;margin:28px 0;">
                    <a href="${esc(link)}" style="background:#0d9488;color:#fff;padding:12px 24px;text-decoration:none;border-radius:8px;font-weight:700;display:inline-block;">Open service</a>
                </p>
            </div>
        </div>`;
}

/** Older logs stored the subject only. Rebuild the message for the task email view. */
async function restoreUnsavedEmailCopies(rows) {
    const missing = rows.filter((row) => !String(row.html || '').trim() && parseAssignmentSubject(row.subject));
    if (!missing.length) return rows;

    const AssetItem = (await import('../models/AssetItem.js')).default;
    await import('../models/AssetCategory.js');
    const EmployeeBasic = (await import('../models/EmployeeBasic.js')).default;
    const Employee = (await import('../models/Employee.js')).default;
    const frontendUrl = emailFrontendUrl();

    for (const row of missing) {
        const parsed = parseAssignmentSubject(row.subject);
        if (!parsed) continue;
        let category = 'Asset';
        let detailsId = /^[a-f0-9]{24}$/i.test(String(row.recordId || '')) ? String(row.recordId) : '';
        if (!parsed.bulk && parsed.assetCode) {
            const asset = await AssetItem.findOne({
                $or: [
                    ...(detailsId ? [{ _id: detailsId }] : []),
                    { assetId: parsed.assetCode },
                ],
            }).populate('categoryId', 'name').select('assetId name category categoryId').lean().catch(() => null);
            if (asset) {
                detailsId = String(asset._id);
                category = asset.categoryId?.name || asset.category || 'Asset';
            }
        }
        const recipientEmail = normalizeEmailAddress(Array.isArray(row.to) ? row.to[0] : '');
        const personQuery = recipientEmail
            ? { $or: [{ companyEmail: recipientEmail }, { workEmail: recipientEmail }] }
            : null;
        const person = personQuery
            ? await EmployeeBasic.findOne(personQuery).select('firstName lastName employeeId').lean().catch(() => null)
                || await Employee.findOne(personQuery).select('firstName lastName employeeId').lean().catch(() => null)
            : null;
        const pending = String(row.emailType || '') === 'assignment_pending'
            || /^\[Action Required\]/i.test(String(row.subject || ''));
        const buttonUrl = parsed.bulk || !detailsId
            ? `${frontendUrl}/HRM/Asset`
            : pending
              ? `${frontendUrl}/HRM/Asset/details/${detailsId}?tab=document&focusCard=pendingAssignment`
              : `${frontendUrl}/HRM/Asset/details/${detailsId}?tab=document`;
        row.html = assignmentEmailHtml({
            parsed,
            recipientName: employeeDisplayName(person),
            category,
            buttonUrl,
            pending,
        });
    }

    const serviceMails = rows.filter((row) => !String(row.html || '').trim() && parseVehicleServiceSubject(row.subject));
    if (serviceMails.length) {
        const AssetItem = (await import('../models/AssetItem.js')).default;
        const EmployeeBasic = (await import('../models/EmployeeBasic.js')).default;
        const frontendUrl = emailFrontendUrl();
        for (const row of serviceMails) {
            const parsed = parseVehicleServiceSubject(row.subject);
            if (!parsed?.assetCode) continue;
            const asset = await AssetItem.findOne({ assetId: parsed.assetCode })
                .select('assetId name plateEmirate plateNumber services._id services.serviceType activeServiceWorkflow.serviceRecordId activeServiceWorkflow.serviceTypeLabel')
                .lean()
                .catch(() => null);
            const recipientEmail = normalizeEmailAddress(Array.isArray(row.to) ? row.to[0] : '');
            const person = recipientEmail
                ? await EmployeeBasic.findOne({
                    $or: [{ companyEmail: recipientEmail }, { workEmail: recipientEmail }],
                }).select('firstName lastName').lean().catch(() => null)
                : null;
            const first = String(person?.firstName || '').trim();
            const { vehicleServiceDetailsPath } = await import('./vehicleServiceAdminOfficerNotification.js');
            const wanted = String(parsed.serviceType || '').trim().toLowerCase();
            const workflow = asset?.activeServiceWorkflow || {};
            const listed = Array.isArray(asset?.services) ? asset.services : [];
            const typed = [...listed].reverse().find((row) => String(row?.serviceType || '').trim().toLowerCase() === wanted);
            const serviceId = typed?._id || workflow.serviceRecordId || '';
            const serviceType = typed?.serviceType || workflow.serviceTypeLabel || parsed.serviceType;
            const servicePath = vehicleServiceDetailsPath(asset?._id, serviceId, serviceType);
            row.html = vehicleServiceEmailHtml({
                parsed,
                recipientName: first || employeeDisplayName(person),
                asset,
                link: servicePath
                    ? `${frontendUrl}${servicePath}`
                    : asset?._id
                      ? `${frontendUrl}/HRM/Asset/Vehicle/details/${asset._id}?tab=service`
                      : `${frontendUrl}/HRM/Asset/Vehicle`,
            });
        }
    }
    return rows;
}

/**
 * Central ERP email send: recipient normalization, optional dedupe, nodemailer dispatch.
 */
export async function sendErpEmail({
    transporter,
    from,
    to,
    cc = [],
    subject,
    html,
    attachments,
    dedupeKey = '',
    dedupeReminderWindowMs = 0,
    actorEmail = '',
    module = '',
    emailType = '',
    recordId = '',
    metadata = {},
}) {
    if (!transporter) return { sent: false, reason: 'no_transporter' };

    const { to: toList, cc: ccList } = normalizeErpRecipients({
        to,
        cc,
        excludeEmails: actorEmail ? [actorEmail] : [],
    });

    if (!toList.length) return { sent: false, reason: 'no_recipients' };

    const key = String(dedupeKey || '').trim();
    if (key) {
        const allowed = await shouldSendErpEmail(key, {
            reminderWindowMs: dedupeReminderWindowMs,
        });
        if (!allowed) return { sent: false, reason: 'duplicate' };
    }

    try {
        const { isEmailEnabledForEvent } = await import('./notificationEmailPermission.js');
        const eventKey = String(metadata?.eventKey || '').trim();
        const emailOk = await isEmailEnabledForEvent(eventKey, emailType);
        if (!emailOk) return { sent: false, reason: 'email_channel_off' };
    } catch (err) {
        console.warn('[emailDispatch] permission check skipped:', err?.message || err);
    }

    const finalSubject = buildErpSubject({
        category: metadata?.subjectCategory,
        baseSubject: subject,
    });

    await transporter.sendMail({
        from,
        to: toList.join(', '),
        cc: ccList.length ? ccList.join(', ') : undefined,
        subject: finalSubject,
        html,
        ...(attachments?.length ? { attachments } : {}),
    });

    await recordErpEmailSent({
        dedupeKey: key || buildEmailDedupeKey([
            'sent',
            module || emailType || 'mail',
            recordId,
            finalSubject,
            toList.join(','),
            Date.now(),
        ]),
        module,
        emailType,
        recordId,
        from,
        to: toList,
        cc: ccList,
        subject: finalSubject,
        html,
        metadata,
    });

    return { sent: true, to: toList, cc: ccList };
}

export { ONE_DAY_MS };

import nodemailer from 'nodemailer';
import AssetItem from '../models/AssetItem.js';
import AssetHistory from '../models/AssetHistory.js';
import DashboardAction from '../models/DashboardAction.js';
import EmployeeBasic from '../models/EmployeeBasic.js';
import EmployeeContact from '../models/EmployeeContact.js';
import { getResolvedAssetControllerEmployee, isFleetVehicleAsset } from './assetApprovalHelpers.js';
import { isUserInFlowchart } from './getDepartmentHOD.js';
import { applyAcceptedAssignmentState } from './assetOperationalFlags.js';
import { closeCompletedAssignmentNotificationsForAssets } from './closeCompletedAssignmentNotifications.js';
import { sendErpEmail } from './emailDispatch.js';
import { emailFrontendUrl } from './resolveFrontendBaseUrl.js';
import { isValidWhatsAppPhone, normalizeWhatsAppPhone } from './normalizeWhatsAppPhone.js';
import { AUTOMATED_WHATSAPP, sendAutomatedWhatsApp } from './whatsappAutomation.js';

export const TOOLS_ACK_ESCALATION_DAYS = 3;
export const TOOLS_ACK_AUTO_ASSIGN_HOURS = 24;
export const TOOLS_ACK_ESCALATION_TYPE = 'Asset Assignment Escalation';
export const TOOLS_ACK_ESCALATION_MESSAGE =
    'This user is not responding. You can force assign him or return the assignment.';
export const TOOLS_ACK_AUTO_ASSIGN_MESSAGE =
    'Your asset was auto assigned because you did not take action. Please check your assets.';

const refId = (value) => {
    if (!value) return null;
    if (typeof value === 'object') return value._id || value.id || null;
    return value;
};

export function wholeDaysSince(dateValue, now = new Date()) {
    const start = new Date(dateValue);
    if (Number.isNaN(start.getTime())) return -1;
    const startUtc = Date.UTC(start.getFullYear(), start.getMonth(), start.getDate());
    const nowUtc = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate());
    return Math.floor((nowUtc - startUtc) / 86400000);
}

export function hoursSince(dateValue, now = new Date()) {
    const start = new Date(dateValue);
    if (Number.isNaN(start.getTime())) return -1;
    return (now.getTime() - start.getTime()) / 3600000;
}

export function isToolsAckAutoAssignDue(requestedAt, now = new Date()) {
    return hoursSince(requestedAt, now) >= TOOLS_ACK_AUTO_ASSIGN_HOURS;
}

export function captureToolsAssignmentPrior(item) {
    if (!item) return null;
    return {
        status: item.status || 'Unassigned',
        acceptanceStatus: item.acceptanceStatus || null,
        assignedTo: refId(item.assignedTo),
        assignedToType: item.assignedToType || null,
        assignedCompany: refId(item.assignedCompany),
        assignedBy: refId(item.assignedBy),
        assignmentType: item.assignmentType || null,
        assignedDays: item.assignedDays ?? null,
        assignedDate: item.assignedDate || null,
        temporaryEndDate: item.temporaryEndDate || null,
        temporaryReminderSentAt: item.temporaryReminderSentAt || null,
        temporaryExpiredSentAt: item.temporaryExpiredSentAt || null,
        ownership: item.ownership || null,
        acceptedBy: refId(item.acceptedBy),
        onLeaveActive: item.onLeaveActive === true,
        onServiceActive: item.onServiceActive === true,
    };
}

export function buildToolsAssignmentAckRecord(prior, requestedAt = new Date(), meta = {}) {
    return {
        requestedAt,
        escalationActive: false,
        escalationNotifiedAt: null,
        prior: prior || null,
        requestedBy: meta.requestedBy || null,
        requestedByRole: meta.requestedByRole || null,
    };
}

export function attachToolsAssignmentAck(item, prior, requestedAt = new Date(), meta = {}) {
    if (!item) return;
    const existing =
        item.pendingActionDetails && typeof item.pendingActionDetails === 'object'
            ? { ...item.pendingActionDetails }
            : {};
    existing.toolsAssignmentAck = buildToolsAssignmentAckRecord(prior, requestedAt, meta);
    item.pendingActionDetails = existing;
    item.markModified?.('pendingActionDetails');
}

export function isOwnerRequestedToolsAssignment(item) {
    const ack = item?.pendingActionDetails?.toolsAssignmentAck;
    if (ack?.requestedByRole === 'owner') return true;
    if (ack?.requestedByRole === 'controller') return false;
    const requestedBy = String(refId(ack?.requestedBy) || refId(item?.assignedBy) || '');
    const priorOwner = String(refId(ack?.prior?.assignedTo) || '');
    return !!requestedBy && !!priorOwner && requestedBy === priorOwner;
}

export function restoreToolsAssignmentPrior(item) {
    if (!item) return false;
    const prior = item.pendingActionDetails?.toolsAssignmentAck?.prior;
    if (!prior?.assignedTo && !prior?.status) return false;
    applyPrior(item, prior);
    clearAckMeta(item);
    return true;
}

export function restoreOwnerRequestedToolsAssignment(item) {
    if (!isOwnerRequestedToolsAssignment(item)) return false;
    return restoreToolsAssignmentPrior(item);
}

function isToolsEmployeeAckPending(item) {
    if (!item) return false;
    if (item.pendingAction) return false;
    if (String(item.acceptanceStatus || '') !== 'Pending') return false;
    const status = String(item.status || '');
    if (status !== 'Pending' && status !== 'Assigned') return false;
    if (String(item.assignedToType || '') === 'Company') return false;
    if (!item.assignedTo) return false;
    if (item.pendingActionDetails?.vehicleHandoverFlow) return false;
    if (isFleetVehicleAsset(item)) return false;
    return true;
}

async function resolveRequestedAt(item) {
    const stored = item?.pendingActionDetails?.toolsAssignmentAck?.requestedAt;
    if (stored) return new Date(stored);
    const assigneeId = refId(item?.assignedTo);
    const history = await AssetHistory.findOne({
        assetId: item._id,
        action: 'Assigned',
        ...(assigneeId ? { assignedTo: assigneeId } : {}),
    })
        .sort({ date: -1, createdAt: -1 })
        .select('date createdAt')
        .lean();
    return history?.date || history?.createdAt || null;
}

async function inferPriorFromHistory(item) {
    const assigneeId = String(refId(item?.assignedTo) || '');
    const rows = await AssetHistory.find({ assetId: item._id })
        .sort({ date: -1, createdAt: -1 })
        .limit(8)
        .select('action date assignedTo assignedToType details')
        .lean();
    const previous = rows.find((row) => {
        if (row.action !== 'Accepted' && row.action !== 'Assigned') return false;
        const to = String(refId(row.assignedTo) || refId(row.details?.assignedTo) || '');
        return to && to !== assigneeId;
    });
    if (!previous) return null;
    const details = previous.details && typeof previous.details === 'object' ? previous.details : {};
    return {
        status: 'Assigned',
        acceptanceStatus: 'Accepted',
        assignedTo: refId(previous.assignedTo) || refId(details.assignedTo),
        assignedToType: previous.assignedToType || details.assignedToType || 'Employee',
        assignedCompany: refId(details.assignedCompany),
        assignedBy: refId(details.assignedBy),
        assignmentType: details.assignmentType || null,
        assignedDays: details.assignedDays ?? null,
        assignedDate: details.assignedDate || previous.date || null,
        temporaryEndDate: details.temporaryEndDate || null,
        temporaryReminderSentAt: null,
        temporaryExpiredSentAt: null,
        ownership: details.ownership || null,
        acceptedBy: refId(details.acceptedBy),
        onLeaveActive: details.onLeaveActive === true,
        onServiceActive: details.onServiceActive === true,
    };
}

function mailer() {
    const emailUser = process.env.EMAIL_USER?.trim();
    const emailPass = process.env.EMAIL_PASS?.trim();
    if (!emailUser || !emailPass) return null;
    return {
        emailUser,
        transporter: nodemailer.createTransport({
            host: 'smtp.office365.com',
            port: 587,
            secure: false,
            auth: { user: emailUser, pass: emailPass },
        }),
    };
}

async function emailAssetController(controller, asset, assignee) {
    const to = String(controller?.companyEmail || '').trim();
    if (!to) {
        console.warn(
            `[ToolsAckEscalation] Asset controller ${controller?.employeeId || controller?._id} has no company email.`,
        );
        return false;
    }
    const transport = mailer();
    if (!transport) {
        console.error('[ToolsAckEscalation] Email credentials are not configured.');
        return false;
    }
    const assetName = asset?.name || 'Asset';
    const assetCode = asset?.assetId || '';
    const person =
        `${assignee?.firstName || ''} ${assignee?.lastName || ''}`.trim() ||
        assignee?.employeeId ||
        'The employee';
    const link = `${emailFrontendUrl().replace(/\/+$/, '')}/HRM/Asset/details/${asset._id}`;
    const subject = `Asset assigned: ${assetName}${assetCode ? ` (${assetCode})` : ''}`;
    const html = `
        <p>${person} has been assigned <strong>${assetName}</strong>${assetCode ? ` (${assetCode})` : ''}.</p>
        <p>You can force assign this asset now. You do not need to wait.</p>
        <p><a href="${link}">Open the asset</a></p>
    `;
    const { notifyToolsAssetAction, buildToolsTransactionId } = await import('./toolsAssetNotification.js');
    const result = await notifyToolsAssetAction({
        transactionId: buildToolsTransactionId({
            action: 'Assignment Acknowledgement Escalation',
            status: 'Pending',
            assets: [asset],
            extra: String(asset._id),
        }),
        action: 'Assignment Acknowledgement Escalation',
        status: 'Pending',
        assets: [asset],
        requester: assignee,
        performedBy: controller,
        remarks: `${person} has not responded. The asset can be force assigned or returned.`,
        to: [controller],
    });
    return result?.sent === true || result?.reason === 'duplicate';
}

async function upsertEscalationBell(controller, asset, assignee) {
    if (!controller?._id) return;
    const person =
        `${assignee?.firstName || ''} ${assignee?.lastName || ''}`.trim() ||
        assignee?.employeeId ||
        'Employee';
    await DashboardAction.findOneAndUpdate(
        {
            requestId: asset._id,
            requestType: TOOLS_ACK_ESCALATION_TYPE,
            status: 'Pending',
        },
        {
            $set: {
                assignedTo: controller._id,
                assignedToEmpId: controller.employeeId || '',
                requestId: asset._id,
                requestType: TOOLS_ACK_ESCALATION_TYPE,
                status: 'Pending',
                subjectEmployeeId: assignee?.employeeId || '',
                subjectName: person,
                requestedByName: 'Asset system',
                extra1: `${asset.assetId || ''} — ${asset.name || ''}`.trim(),
                extra2: TOOLS_ACK_ESCALATION_MESSAGE,
            },
        },
        { upsert: true, new: true, setDefaultsOnInsert: true },
    );
}

export async function closeToolsAssignmentEscalation(assetId, actionedBy = null, comment = 'Closed') {
    if (!assetId) return;
    await DashboardAction.updateMany(
        {
            requestId: assetId,
            requestType: TOOLS_ACK_ESCALATION_TYPE,
            status: 'Pending',
        },
        {
            $set: {
                status: 'Approved',
                actionedDate: new Date(),
                comment,
                ...(actionedBy ? { actionedBy } : {}),
            },
        },
    ).catch(() => null);
}

export async function userIsToolsAssetController(req) {
    if (!req?.user) return false;
    const inFlow = await isUserInFlowchart(req.user, 'assetcontroller').catch(() => false);
    if (inFlow) return true;
    const controller = await getResolvedAssetControllerEmployee();
    const currentId = req.user?.employeeObjectId ? String(req.user.employeeObjectId) : '';
    if (controller?._id && currentId && String(controller._id) === currentId) return true;
    const norm = (value) => String(value || '').toLowerCase().replace(/\s+/g, '');
    if (controller?.employeeId && req.user?.employeeId && norm(controller.employeeId) === norm(req.user.employeeId)) {
        return true;
    }
    return false;
}

function assertToolsAckPending(item) {
    if (!isToolsEmployeeAckPending(item)) {
        return { ok: false, message: 'This asset is not waiting on an employee assignment response.' };
    }
    return { ok: true };
}

async function assertEscalationReady(item) {
    const pending = assertToolsAckPending(item);
    if (!pending.ok) return pending;
    const requestedAt = await resolveRequestedAt(item);
    return { ok: true, requestedAt, elapsed: requestedAt ? wholeDaysSince(requestedAt) : 0 };
}

function clearAckMeta(item) {
    const details =
        item.pendingActionDetails && typeof item.pendingActionDetails === 'object'
            ? { ...item.pendingActionDetails }
            : {};
    delete details.toolsAssignmentAck;
    delete details.serviceReassignContext;
    delete details.parkingReassignContext;
    item.pendingActionDetails = Object.keys(details).length ? details : null;
    item.markModified('pendingActionDetails');
}

async function completedHandoverAttachments(rows) {
    try {
        const { buildCompletedToolsHandoverAttachments } = await import('./buildCompletedToolsHandoverAttachments.js');
        return await buildCompletedToolsHandoverAttachments(
            rows.map((row) => row?._id).filter(Boolean),
            rows.length > 1 ? 'tools-handover-bulk' : `tools-handover-${rows[0]?.assetId || 'asset'}`,
        );
    } catch (error) {
        console.error('[ToolsAckEscalation] Handover PDF failed:', error?.message || error);
        return [];
    }
}

export async function notifyForceAssignedEmployee(asset, { auto = false, assets = null } = {}) {
    const rows = Array.isArray(assets) && assets.length ? assets : [asset].filter(Boolean);
    const assignee = rows[0]?.assignedTo || asset?.assignedTo;
    const assetName = rows[0]?.name || asset?.name || 'This asset';
    const assetLabels = rows
        .map((row) => `${row?.assetId || ''} ${row?.name || ''}`.trim())
        .filter(Boolean);
    const text = auto
        ? `${TOOLS_ACK_AUTO_ASSIGN_MESSAGE}${assetLabels.length ? ` ${assetLabels.join(', ')}.` : ''}`
        : `${assetName} is assigned to you forcefully, for further details contact asset controller`;
    const action = auto ? 'Auto Assign' : 'Force Assign';
    const attachments = await completedHandoverAttachments(rows);
    const companyEmail = String(assignee?.companyEmail || '').trim();
    if (companyEmail) {
        const transport = mailer();
        if (!transport) return { channel: 'email', sent: false, reason: 'email_not_configured' };
        const { notifyToolsAssetAction, buildToolsTransactionId } = await import('./toolsAssetNotification.js');
        const result = await notifyToolsAssetAction({
            transactionId: buildToolsTransactionId({
                action,
                status: 'Assigned',
                assets: rows,
                extra: String(assignee?._id || assignee?.employeeId || ''),
            }),
            action,
            status: 'Assigned',
            assets: rows,
            requester: assignee,
            performedBy: { name: auto ? 'System' : 'Asset Controller' },
            remarks: text,
            to: [assignee],
            attachments,
        });
        return { channel: 'email', sent: result?.sent !== false, reason: result?.reason || '' };
    }

    if (attachments[0]?.content) {
        try {
            const { sendToolsHandoverReportWhatsApp } = await import('./sendToolsAssetWhatsAppReport.js');
            await sendToolsHandoverReportWhatsApp({
                employee: assignee,
                pdfBuffer: attachments[0].content,
                filename: attachments[0].filename || 'tools-handover.pdf',
                caption: `Tools handover report — ${assetLabels.join(', ') || assetName}`,
            });
        } catch (error) {
            console.error('[ToolsAckEscalation] Force-assign WhatsApp PDF failed:', error?.message || error);
        }
    }

    const contact = assignee?.employeeId
        ? await EmployeeContact.findOne({ employeeId: String(assignee.employeeId).trim() })
              .select('whatsappNumber')
              .lean()
        : null;
    const phone = normalizeWhatsAppPhone(contact?.whatsappNumber || '');
    if (!isValidWhatsAppPhone(phone)) {
        return { channel: 'whatsapp', sent: false, reason: 'no_company_email_or_whatsapp' };
    }
    const result = await sendAutomatedWhatsApp({
        phone,
        templateName: AUTOMATED_WHATSAPP.assetForce,
        bodyParams: [auto ? assetLabels.join(', ') || assetName : assetName],
        extras: {
            source: 'auto',
            employeeId: assignee.employeeId,
            contactName: `${assignee.firstName || ''} ${assignee.lastName || ''}`.trim(),
            logBody: text,
        },
        session: { text },
    });
    return { channel: 'whatsapp', sent: result?.success !== false && !result?.error, reason: result?.error || '' };
}

export async function forceAssignPendingToolsAsset({
    assetId,
    actorEmployeeId,
    auto = false,
    skipNotify = false,
} = {}) {
    const item = await AssetItem.findById(assetId)
        .populate('typeId', 'name')
        .populate('assignedTo', 'firstName lastName employeeId companyEmail');
    if (!item) return { status: 404, message: 'Asset not found' };

    const gate = assertToolsAckPending(item);
    if (!gate.ok) return { status: 400, message: gate.message };

    const assigneeId = refId(item.assignedTo);
    applyAcceptedAssignmentState(item, actorEmployeeId || assigneeId, {
        preserveService: item.onServiceActive === true,
        preserveParking: item.onLeaveActive === true,
    });
    if (actorEmployeeId) item.acceptedBy = actorEmployeeId;
    else if (assigneeId) item.acceptedBy = assigneeId;
    item.actionRequiredBy = null;
    item.pendingAction = null;
    const holderName = `${item.assignedTo?.firstName || ''} ${item.assignedTo?.lastName || ''}`.trim();
    if (holderName) item.ownership = holderName;
    clearAckMeta(item);
    await item.save();

    await AssetHistory.create({
        assetId: item._id,
        action: 'Accepted',
        assignedTo: assigneeId,
        assignedToType: 'Employee',
        performedBy: actorEmployeeId || undefined,
        comments: auto
            ? 'Auto assigned after 24 hours because the employee did not take action.'
            : 'Force assigned by the asset controller because the employee did not respond.',
        date: new Date(),
    });

    await closeToolsAssignmentEscalation(item._id, actorEmployeeId, auto ? 'Auto assigned' : 'Force assigned');
    await closeCompletedAssignmentNotificationsForAssets([item._id], actorEmployeeId).catch(() => null);

    let notify = { channel: 'none', sent: false };
    if (!skipNotify) {
        try {
            notify = await notifyForceAssignedEmployee(item, { auto });
        } catch (error) {
            console.error('[ToolsAckEscalation] Force-assign notice failed:', error?.message || error);
        }
    }

    return {
        status: 200,
        message: auto
            ? 'Asset auto assigned because the employee did not take action.'
            : notify.sent
                ? 'Asset force assigned. The employee has been notified.'
                : 'Asset force assigned. The employee has no company email or WhatsApp number on file.',
        notify,
        asset: item,
    };
}

function applyPrior(item, prior) {
    const status = prior?.status || 'Unassigned';
    const backToPool = !prior?.assignedTo || status === 'Unassigned' || status === 'Returned';
    item.status = status;
    item.acceptanceStatus = prior?.acceptanceStatus || (backToPool ? 'Pending' : 'Accepted');
    item.assignedTo = backToPool ? null : prior.assignedTo;
    item.assignedToType = backToPool ? null : prior.assignedToType || 'Employee';
    item.assignedCompany = backToPool ? null : prior.assignedCompany || null;
    item.assignedBy = backToPool ? null : prior.assignedBy || null;
    item.assignmentType = backToPool ? null : prior.assignmentType || null;
    item.assignedDays = backToPool ? null : prior.assignedDays ?? null;
    item.assignedDate = backToPool ? null : prior.assignedDate || null;
    item.temporaryEndDate = backToPool ? null : prior.temporaryEndDate || null;
    item.temporaryReminderSentAt = backToPool ? null : prior.temporaryReminderSentAt || null;
    item.temporaryExpiredSentAt = backToPool ? null : prior.temporaryExpiredSentAt || null;
    item.ownership = prior?.ownership || (backToPool ? 'Unassigned' : item.ownership);
    item.acceptedBy = backToPool ? null : prior.acceptedBy || null;
    item.onLeaveActive = prior?.onLeaveActive === true;
    item.onServiceActive = prior?.onServiceActive === true;
    item.actionRequiredBy = null;
    item.pendingAction = null;
    item.negotiationHistory = [];
}

export async function revertPendingToolsAssignment({
    assetId,
    actorEmployeeId,
    autoTimeout = false,
} = {}) {
    const item = await AssetItem.findById(assetId).populate('typeId', 'name');
    if (!item) return { status: 404, message: 'Asset not found' };

    const gate = await assertEscalationReady(item);
    if (!gate.ok) return { status: 400, message: gate.message };

    const ack = item.pendingActionDetails?.toolsAssignmentAck || null;
    const ownerRequested = isOwnerRequestedToolsAssignment(item);
    let prior = ack?.prior || null;
    if (!prior?.status && !prior?.assignedTo) {
        prior = (await inferPriorFromHistory(item)) || {
            status: 'Unassigned',
            acceptanceStatus: 'Pending',
            assignedTo: null,
            ownership: 'Unassigned',
        };
    }
    applyPrior(item, prior);
    clearAckMeta(item);
    await item.save();

    const returnedToOwner = ownerRequested && !!refId(item.assignedTo);
    await AssetHistory.create({
        assetId: item._id,
        action: 'Update',
        assignedTo: refId(item.assignedTo) || undefined,
        assignedToType: item.assignedToType || undefined,
        performedBy: actorEmployeeId || undefined,
        comments: autoTimeout
            ? returnedToOwner
                ? 'Assignment returned to the requesting owner after 24 hours without acceptance.'
                : `Assignment returned to the previous status (${item.status}) after 24 hours without acceptance.`
            : `Assignment returned to the previous status (${item.status}) by the asset controller.`,
        date: new Date(),
    });

    await closeToolsAssignmentEscalation(item._id, actorEmployeeId, 'Assignment returned to previous status');
    await closeCompletedAssignmentNotificationsForAssets([item._id], actorEmployeeId).catch(() => null);

    try {
        const { notifyToolsAssetAction, buildToolsTransactionId } = await import('./toolsAssetNotification.js');
        const ownerId = refId(item.assignedTo) || refId(ack?.requestedBy) || refId(prior?.assignedTo);
        const notifyOwnerOnly = autoTimeout && returnedToOwner && ownerId;
        await notifyToolsAssetAction({
            transactionId: buildToolsTransactionId({
                action: 'Assignment Returned',
                status: item.status || 'Returned',
                assets: [item],
                extra: String(item.updatedAt || item._id),
            }),
            action: 'Assignment Returned',
            status: item.status || 'Returned',
            assets: [item],
            performedBy: { name: autoTimeout ? 'System' : 'Asset Controller' },
            remarks: autoTimeout
                ? returnedToOwner
                    ? 'The employee did not accept within 24 hours. The asset was returned to you.'
                    : `Assignment returned to ${item.status} after 24 hours without acceptance.`
                : `Assignment returned to ${item.status}.`,
            ...(notifyOwnerOnly ? { to: [ownerId], cc: [ownerId] } : {}),
        });
    } catch (error) {
        console.error('[ToolsAckEscalation] Return notice failed:', error?.message || error);
    }

    return {
        status: 200,
        message: `Assignment returned to ${item.status}.`,
        asset: item,
    };
}

export async function ensureAckRecord(item, requestedAt) {
    const existing = item.pendingActionDetails?.toolsAssignmentAck;
    if (existing?.requestedAt && existing?.prior) return;
    const prior = existing?.prior || (await inferPriorFromHistory(item));
    const details =
        item.pendingActionDetails && typeof item.pendingActionDetails === 'object'
            ? { ...item.pendingActionDetails }
            : {};
    details.toolsAssignmentAck = {
        ...(existing || {}),
        requestedAt: existing?.requestedAt || requestedAt || new Date(),
        escalationActive: existing?.escalationActive === true,
        escalationNotifiedAt: existing?.escalationNotifiedAt || null,
        prior: prior || existing?.prior || null,
    };
    item.pendingActionDetails = details;
    item.markModified('pendingActionDetails');
}

export async function openToolsForceAssignForController(item, controller = null, { sendEmail = true } = {}) {
    if (!isToolsEmployeeAckPending(item)) return;
    const requestedAt = (await resolveRequestedAt(item)) || new Date();
    await ensureAckRecord(item, requestedAt);
    const ack = item.pendingActionDetails.toolsAssignmentAck;
    const alreadyNotified = !!ack.escalationNotifiedAt;
    ack.escalationActive = true;
    item.markModified('pendingActionDetails');
    await item.save();

    const assetController = controller?._id ? controller : await getResolvedAssetControllerEmployee();
    if (!assetController?._id) {
        console.warn('[ToolsAckEscalation] No asset controller is configured.');
        return;
    }

    await upsertEscalationBell(assetController, item, item.assignedTo);
    if (alreadyNotified) return;

    let emailed = false;
    if (sendEmail) {
        try {
            emailed = await emailAssetController(assetController, item, item.assignedTo);
        } catch (error) {
            console.error(
                `[ToolsAckEscalation] Email failed for ${item.assetId || item._id}:`,
                error?.message || error,
            );
        }
    } else {
        emailed = true;
    }
    const hasCompanyEmail = !!String(assetController?.companyEmail || '').trim();
    if (emailed || !hasCompanyEmail) {
        ack.escalationNotifiedAt = new Date();
        item.markModified('pendingActionDetails');
        await item.save();
    }
}

export async function processToolsAssignmentAckEscalation() {
    try {
        const openBells = await DashboardAction.find({
            requestType: TOOLS_ACK_ESCALATION_TYPE,
            status: 'Pending',
        })
            .select('_id requestId')
            .lean();
        if (openBells.length) {
            const ids = openBells.map((row) => row.requestId).filter(Boolean);
            const stillPending = await AssetItem.find({
                _id: { $in: ids },
                status: 'Pending',
                acceptanceStatus: 'Pending',
                assignedTo: { $ne: null },
            })
                .select('_id pendingAction pendingActionDetails plateNumber typeId assignedToType')
                .populate('typeId', 'name')
                .lean();
            const stillIds = new Set(
                stillPending.filter((row) => isToolsEmployeeAckPending(row)).map((row) => String(row._id)),
            );
            const stale = openBells.filter((row) => !stillIds.has(String(row.requestId)));
            if (stale.length) {
                await DashboardAction.updateMany(
                    { _id: { $in: stale.map((row) => row._id) } },
                    {
                        $set: {
                            status: 'Approved',
                            actionedDate: new Date(),
                            comment: 'Auto-closed: assignment is no longer waiting for a response.',
                        },
                    },
                );
            }
        }

        const candidates = await AssetItem.find({
            status: 'Pending',
            acceptanceStatus: 'Pending',
            assignedToType: 'Employee',
            assignedTo: { $ne: null },
            $or: [{ pendingAction: null }, { pendingAction: '' }, { pendingAction: { $exists: false } }],
        })
            .populate('typeId', 'name')
            .populate('assignedTo', 'firstName lastName employeeId companyEmail')
            .limit(300);

        const autoAssignedByEmployee = new Map();
        const waitingForController = [];
        for (const item of candidates) {
            if (!isToolsEmployeeAckPending(item)) continue;
            const requestedAt = await resolveRequestedAt(item);
            if (requestedAt && isToolsAckAutoAssignDue(requestedAt)) {
                await ensureAckRecord(item, requestedAt);
                await item.save();
                if (isOwnerRequestedToolsAssignment(item)) {
                    await revertPendingToolsAssignment({
                        assetId: item._id,
                        autoTimeout: true,
                    });
                    continue;
                }
                const result = await forceAssignPendingToolsAsset({
                    assetId: item._id,
                    auto: true,
                    skipNotify: true,
                });
                if (result.status === 200 && result.asset) {
                    const employeeKey = String(refId(result.asset.assignedTo) || '');
                    if (!employeeKey) continue;
                    const group = autoAssignedByEmployee.get(employeeKey) || [];
                    group.push(result.asset);
                    autoAssignedByEmployee.set(employeeKey, group);
                }
                continue;
            }
            waitingForController.push(item);
        }

        for (const assets of autoAssignedByEmployee.values()) {
            try {
                await notifyForceAssignedEmployee(assets[0], { auto: true, assets });
            } catch (error) {
                console.error('[ToolsAckEscalation] Auto-assign notice failed:', error?.message || error);
            }
        }

        const controller = await getResolvedAssetControllerEmployee();
        if (!controller?._id) {
            console.warn('[ToolsAckEscalation] No asset controller is configured.');
            return;
        }

        const newlyDue = [];
        for (const item of waitingForController) {
            if (!isToolsEmployeeAckPending(item)) continue;
            const already = !!item.pendingActionDetails?.toolsAssignmentAck?.escalationNotifiedAt;
            await openToolsForceAssignForController(item, controller, { sendEmail: false });
            if (!already) newlyDue.push(item);
        }
        if (newlyDue.length) {
            const { notifyToolsAssetAction, buildToolsTransactionId } = await import('./toolsAssetNotification.js');
            const dayKey = new Date().toISOString().slice(0, 10);
            await notifyToolsAssetAction({
                transactionId: buildToolsTransactionId({
                    action: 'Assignment Acknowledgement Escalation',
                    status: 'Pending',
                    assets: newlyDue,
                    extra: dayKey,
                }),
                action: 'Assignment Acknowledgement Escalation',
                status: 'Pending',
                assets: newlyDue,
                performedBy: controller,
                remarks: 'These assignments have not been acknowledged. They can be force assigned or returned.',
                to: [controller],
            }).catch(() => null);
        }
    } catch (error) {
        console.error('[ToolsAckEscalation] Non-fatal error:', error?.message || error);
    }
}

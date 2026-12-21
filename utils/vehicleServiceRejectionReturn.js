import mongoose from 'mongoose';
import EmployeeBasic from '../models/EmployeeBasic.js';
import DashboardAction from '../models/DashboardAction.js';
import { getDepartmentHOD } from './getDepartmentHOD.js';
import { syncDashboardAction } from './syncDashboard.js';
import { sendVehicleServiceWorkflowEmail, buildVehicleServiceHrResubmitMail } from './sendVehicleServiceWorkflowEmail.js';
import { applyVehicleServiceNotificationCopy } from './vehicleServiceNotificationCopy.js';
import { vehicleServiceDetailsPath } from './vehicleServiceAdminOfficerNotification.js';
import { finishWorkflowTasksForActions } from './employeeWorkflowTask.js';

const EMPLOYEE_FIELDS = '_id firstName lastName employeeId companyEmail workEmail primaryReportee';
const REPORTEE_FIELDS = 'firstName lastName employeeId companyEmail workEmail';
const RECENT_REJECTION_MS = 14 * 24 * 60 * 60 * 1000;

const STAGE_LABELS = {
    pending_hr: 'HR Approval',
    pending_accounts: 'Accounts Approve',
    pending_billing: 'Make Payment',
    pending_admin: 'On Service',
    pending_admin_officer: 'Schedule',
    pending_admin_return: 'Complete Service',
    scheduled: 'Scheduled service',
    scheduled_service: 'Scheduled service',
};

function parseRemark(service) {
    if (!service?.remark) return {};
    if (typeof service.remark === 'object') return service.remark;
    try {
        const parsed = JSON.parse(service.remark);
        return parsed && typeof parsed === 'object' ? parsed : {};
    } catch {
        return {};
    }
}

function escapeRegex(value) {
    return String(value || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function lastRejectionFromHistory(history = []) {
    return [...(Array.isArray(history) ? history : [])]
        .reverse()
        .find((row) => String(row?.action || '').toLowerCase() === 'reject') || null;
}

export function rejectionIsRecent(history = [], now = Date.now()) {
    const last = lastRejectionFromHistory(history);
    if (!last?.at) return true;
    const at = new Date(last.at).getTime();
    if (!Number.isFinite(at)) return true;
    return now - at <= RECENT_REJECTION_MS;
}

/** Inbox and email text when a service is sent back to the previous step. */
export function rejectionNoticeCopy({
    serviceType = 'Service',
    stageLabel = 'HR Approval',
    comment = '',
} = {}) {
    const type = String(serviceType || 'Service').trim() || 'Service';
    const where = String(stageLabel || 'approval').trim() || 'approval';
    const reason = String(comment || '').trim();
    const detailLine = reason
        ? `Rejected at ${where}. ${reason} Update it and submit it again.`
        : `Rejected at ${where}. Update this request and submit it again.`;
    return {
        extra1: `${type} rejected — update and resubmit`,
        extra2: detailLine,
        stageLabel: 'Service request rejected',
        actionLabel: `${type} rejected`,
        detailLine,
    };
}

export function vehicleServiceOpenMeta(asset, serviceRecordId, serviceType) {
    const path = vehicleServiceDetailsPath(asset?._id, serviceRecordId, serviceType);
    return JSON.stringify({
        vehicleId: asset?._id ? String(asset._id) : '',
        serviceRecordId: serviceRecordId ? String(serviceRecordId) : '',
        serviceType: String(serviceType || ''),
        detailsPath: path || '',
    });
}

export function vehicleServiceRejectionReturnMeta(asset, serviceRecordId, serviceType) {
    const base = JSON.parse(vehicleServiceOpenMeta(asset, serviceRecordId, serviceType));
    return JSON.stringify({ ...base, serviceRejectionReturn: true });
}

async function loadEmployee(id) {
    const raw = id && typeof id === 'object' ? id._id || id : id;
    if (!raw || !mongoose.Types.ObjectId.isValid(String(raw))) return null;
    return EmployeeBasic.findById(raw)
        .select(EMPLOYEE_FIELDS)
        .populate('primaryReportee', REPORTEE_FIELDS)
        .lean();
}

async function findUniqueEmployeeByName(name) {
    const text = String(name || '').trim().replace(/\s+/g, ' ');
    if (!text || text.toLowerCase() === 'system') return null;
    const parts = text.split(' ');
    const first = parts[0];
    const last = parts.slice(1).join(' ');
    if (!first) return null;
    const query = { firstName: new RegExp(`^${escapeRegex(first)}$`, 'i') };
    if (last) query.lastName = new RegExp(`^${escapeRegex(last)}$`, 'i');
    const rows = await EmployeeBasic.find(query).select('_id').limit(2).lean();
    if (rows.length !== 1) return null;
    return loadEmployee(rows[0]._id);
}

async function resolveRejectionReturnRecipients(service, historyStage) {
    const remark = parseRemark(service);
    const recipients = [];
    const push = (emp) => {
        if (!emp?._id) return;
        if (recipients.some((row) => String(row._id) === String(emp._id))) return;
        recipients.push(emp);
    };

    const requestedBy = service?.requestedBy?._id || service?.requestedBy;
    push(await loadEmployee(requestedBy));
    if (!requestedBy) {
        push(await findUniqueEmployeeByName(remark.requestedByName || remark.createdByName));
    }
    push(await findUniqueEmployeeByName(remark.garageSubmittedByName));

    const stage = String(historyStage || '').toLowerCase();
    if (stage === 'pending_accounts' || stage === 'pending_billing') {
        push(await loadEmployee((await getDepartmentHOD('hr'))?._id));
    }
    // Schedule is the step before HR. The Admin Officer can edit it after a rejection.
    push(await loadEmployee((await getDepartmentHOD('admincontroller'))?._id));
    return recipients;
}

/**
 * Email and open a task for the previous step when a vehicle service is rejected.
 * A missing requester id used to skip both. Schedule's Admin Officer is included
 * so the person who can update the request still hears about it.
 */
export async function notifyVehicleServiceRejectionReturn(asset, {
    actorName = 'System',
    comment = '',
    stageLabel = '',
    sendEmail = true,
    onlyRecent = false,
    emailOnExisting = false,
} = {}) {
    const wf = asset?.activeServiceWorkflow;
    const serviceId = wf?.serviceRecordId;
    const service = serviceId && asset?.services?.id ? asset.services.id(serviceId) : null;
    const stage = String(wf?.stage || service?.workflowSnapshot?.stage || '').toLowerCase();
    if (!asset?._id || !serviceId || stage !== 'rejected') return;

    const history = Array.isArray(wf?.history) ? wf.history : [];
    const lastReject = lastRejectionFromHistory(history);
    const historyStage = String(lastReject?.stage || '').toLowerCase();
    const where = String(stageLabel || '').trim() || STAGE_LABELS[historyStage] || 'HR Approval';
    const serviceType = String(wf?.serviceTypeLabel || service?.serviceType || 'Service').trim() || 'Service';
    const copy = rejectionNoticeCopy({
        serviceType,
        stageLabel: where,
        comment: comment || lastReject?.note || '',
    });
    const extra3 = vehicleServiceRejectionReturnMeta(asset, serviceId, serviceType);
    const allowEmail = sendEmail && (!onlyRecent || rejectionIsRecent(history));
    const subjectEmp = asset?.assignedTo && typeof asset.assignedTo === 'object' ? asset.assignedTo : null;
    const recipients = await resolveRejectionReturnRecipients(service, historyStage);

    if (!recipients.length) {
        console.warn(
            `[VehicleServiceWorkflow] Rejection for ${asset.assetId || asset._id} had nobody to notify`,
        );
        return;
    }

    for (const recipient of recipients) {
        try {
            const existing = await DashboardAction.findOne({
                requestId: asset._id,
                requestType: 'Vehicle Service Request',
                assignedTo: recipient._id,
                status: 'Pending',
                extra3,
            })
                .select('_id')
                .lean();
            await syncDashboardAction({
                requestId: asset._id,
                requestType: 'Vehicle Service Request',
                status: 'Pending',
                assignedTo: recipient._id,
                subjectEmployee: subjectEmp,
                requestedByName: actorName || 'System',
                extra1: copy.extra1,
                extra2: copy.extra2,
                extra3,
            });
            if (allowEmail && (!existing || emailOnExisting)) {
                await sendVehicleServiceWorkflowEmail({
                    recipient,
                    asset,
                    stageLabel: copy.stageLabel,
                    actionLabel: copy.actionLabel,
                    detailLine: copy.detailLine,
                    linkPath: vehicleServiceDetailsPath(asset._id, serviceId, serviceType),
                });
            }
        } catch (error) {
            console.error(
                '[VehicleServiceWorkflow] rejection return notify failed:',
                error?.message || error,
            );
        }
    }
}

export async function closeVehicleServiceRejectionReturnTasks(assetId, serviceRecordId) {
    if (!assetId || !serviceRecordId) return;
    const target = String(serviceRecordId);
    const rows = await DashboardAction.find({
        requestId: assetId,
        requestType: 'Vehicle Service Request',
        status: 'Pending',
        extra3: { $regex: '"serviceRejectionReturn"\\s*:\\s*true', $options: 'i' },
    })
        .select('_id extra3')
        .lean();
    const ids = rows
        .filter((row) => {
            try {
                const meta = JSON.parse(row.extra3 || '{}');
                return String(meta?.serviceRecordId || '') === target;
            } catch {
                return false;
            }
        })
        .map((row) => row._id);
    if (!ids.length) return;
    await DashboardAction.updateMany(
        { _id: { $in: ids } },
        {
            $set: {
                status: 'Approved',
                actionedDate: new Date(),
                comment: 'Resubmitted after rejection',
            },
        },
    );
    await finishWorkflowTasksForActions(ids, {
        taskStatus: 'Completed',
        event: 'Completed',
        detail: 'The service was updated and sent back for approval.',
    });
}

/** Put a rejected shop/oil workflow back on HR after the previous step resubmits. */
export function returnShopWorkflowToHr(wf, actorName) {
    if (!wf) return;
    wf.stage = 'pending_hr';
    if (!Array.isArray(wf.history)) wf.history = [];
    wf.history.push({
        stage: 'pending_hr',
        action: 'resubmit',
        note: 'Updated after rejection and sent back to HR',
        byName: actorName || '',
        at: new Date(),
    });
}

export async function notifyHrServiceResubmitted(asset, {
    serviceRecordId,
    serviceType,
    actorName = 'Admin',
} = {}) {
    if (!asset?._id || !serviceRecordId) return;
    await closeVehicleServiceRejectionReturnTasks(asset._id, serviceRecordId);
    const hr = await loadEmployee((await getDepartmentHOD('hr'))?._id);
    if (!hr?._id) return;
    const type = String(serviceType || 'Service').trim() || 'Service';
    const copy = await applyVehicleServiceNotificationCopy({
        recipient: hr,
        serviceType: type,
        pendingStage: 'HR Approval',
    });
    const who = String(actorName || 'Admin').trim() || 'Admin';
    const subjectEmp = asset?.assignedTo && typeof asset.assignedTo === 'object' ? asset.assignedTo : null;
    await syncDashboardAction({
        requestId: asset._id,
        requestType: 'Vehicle Service Request',
        status: 'Pending',
        assignedTo: hr._id,
        subjectEmployee: subjectEmp,
        requestedByName: who,
        extra1: copy.extra1,
        extra2: `${who} updated this ${type} after rejection and sent it back for HR approval.`,
        extra3: vehicleServiceOpenMeta(asset, serviceRecordId, type),
    });
    const service = asset.services?.id?.(serviceRecordId) || (Array.isArray(asset.services)
        ? asset.services.find((row) => String(row?._id) === String(serviceRecordId))
        : null);
    const remark = parseRemark(service);
    if (!String(remark.previousRejectionReason || '').trim() && String(remark.workflowReturnNote || '').trim()) {
        remark.previousRejectionReason = String(remark.workflowReturnNote).trim();
    }
    remark.hrResubmittedByName = who;
    remark.hrResubmittedAt = remark.hrResubmittedAt || new Date().toISOString();
    const hrName = [hr.firstName, hr.lastName].filter(Boolean).join(' ').trim() || 'HR Officer';
    const mail = await buildVehicleServiceHrResubmitMail({
        asset,
        service: service || { _id: serviceRecordId, serviceType: type },
        remark,
        hrName,
        adminName: who,
    });
    await sendVehicleServiceWorkflowEmail({
        recipient: hr,
        asset,
        stageLabel: 'HR Approval',
        actionLabel: mail.subject,
        detailLine: mail.paragraphs[1],
        linkPath: vehicleServiceDetailsPath(asset._id, serviceRecordId, type),
        serviceReqNo: service?.serviceReqNo || '',
        subject: mail.subject,
        paragraphs: mail.paragraphs,
        html: mail.html,
    });
    try {
        const { syncVehicleServiceFlowFromAsset } = await import('./vehicleServiceFlowTask.js');
        await syncVehicleServiceFlowFromAsset(asset, serviceRecordId, { email: false });
    } catch (flowErr) {
        console.error('[VehicleService] HR resubmit task handoff failed:', flowErr?.message || flowErr);
    }
}

import mongoose from 'mongoose';
import DashboardAction from '../models/DashboardAction.js';
import EmployeeBasic from '../models/EmployeeBasic.js';
import TaskManagerTask from '../models/TaskManagerTask.js';
import { getDepartmentHOD } from './getDepartmentHOD.js';
import { syncDashboardAction } from './syncDashboard.js';
import { sendVehicleServiceWorkflowEmail } from './sendVehicleServiceWorkflowEmail.js';
import { finishWorkflowTasksForActions } from './employeeWorkflowTask.js';
import {
    closeAdminOfficerServiceTrackNotification,
    notifyAdminOfficerOnVehicleServiceCreated,
    vehicleServiceDetailsPath,
} from './vehicleServiceAdminOfficerNotification.js';
import { vehicleServicePendingCopy, requesterNameFromService } from './vehicleServiceNotificationCopy.js';
import { getWorkflowContextForService } from './vehicleServiceWorkflowResolve.js';
import { serviceSkipsHrAccounts } from './vehicleServiceScheduleOrder.js';
import { rejectionWorkUpdateText } from './taskManagerModule.js';

const EMP_FIELDS = 'employeeId firstName lastName companyEmail workEmail personalEmail email';

function parseRemark(service) {
    if (!service?.remark) return {};
    if (typeof service.remark === 'object') return { ...service.remark };
    try {
        const parsed = JSON.parse(service.remark);
        return parsed && typeof parsed === 'object' ? parsed : {};
    } catch {
        return {};
    }
}

function personName(emp) {
    return [emp?.firstName, emp?.lastName].filter(Boolean).join(' ').trim();
}

export function flowTaskExtra3(asset, service) {
    const serviceType = String(service?.serviceType || '').trim();
    return JSON.stringify({
        serviceFlowTask: true,
        serviceRecordId: service?._id ? String(service._id) : '',
        vehicleId: asset?._id ? String(asset._id) : '',
        serviceType,
        detailsPath: vehicleServiceDetailsPath(asset?._id, service?._id, serviceType) || '',
    });
}

async function loadEmployee(id) {
    if (!id || !mongoose.Types.ObjectId.isValid(String(id))) return null;
    return EmployeeBasic.findById(id).select(EMP_FIELDS).lean();
}

/** The employee who created the service row. */
export async function creatorEmployeeFromService(service, reqUser = null) {
    const remark = parseRemark(service);
    const fromRemark = await loadEmployee(remark.requestedByEmployeeId);
    if (fromRemark?._id) return fromRemark;
    const requestedBy = service?.requestedBy;
    const requestedById = requestedBy && typeof requestedBy === 'object' ? requestedBy._id || requestedBy.id : requestedBy;
    const fromService = await loadEmployee(requestedById);
    if (fromService?._id) return fromService;
    const userId = remark.requestedByUserId || reqUser?.id || reqUser?._id;
    if (!userId || !mongoose.Types.ObjectId.isValid(String(userId))) return null;
    const User = (await import('../models/User.js')).default;
    const user = await User.findById(userId).select('employeeObjectId employeeId').lean();
    if (user?.employeeObjectId) return loadEmployee(user.employeeObjectId);
    if (user?.employeeId) {
        return EmployeeBasic.findOne({ employeeId: user.employeeId }).select(EMP_FIELDS).lean();
    }
    return null;
}

function workIsFinished(remark) {
    return String(remark.vehicleServiceCompleted || '').toLowerCase() === 'live'
        || Boolean(String(remark.vehicleServiceCompletedAt || remark.oilServiceEndedAt || '').trim());
}

function garageSubmitted(remark) {
    return Boolean(
        String(remark.garageSubmittedByName || '').trim()
        || remark.garageSubmittedAt
        || remark.scheduleSubmitStatus
        || remark.oilServiceScheduledAt,
    );
}

/**
 * Who holds the one workflow task for this service.
 * Draft: the person who started it. Later steps move that same task.
 */
export async function resolveVehicleServiceFlowHolder(asset, service) {
    const remark = parseRemark(service);
    const ctx = service?._id ? getWorkflowContextForService(asset, service._id) : { wf: asset?.activeServiceWorkflow };
    const wf = ctx?.wf || {};
    const stage = String(remark.workflowStage || wf.stage || '').toLowerCase();
    const status = String(remark.requestStatus || '').toLowerCase();
    const initiated = status === 'submitted'
        || Boolean(String(remark.oilServiceInitiatedAt || remark.assignmentSubmittedAt || '').trim());
    const resendStep = remark.awaitingResend ? String(remark.awaitingResendStep || '').trim() : '';
    const serviceType = String(service?.serviceType || wf.serviceTypeLabel || 'Service').trim();
    const finished = ['billed', 'complete', 'rejected'].includes(stage)
        && !remark.awaitingResend
        && (stage !== 'rejected');

    if (stage === 'billed' || (stage === 'complete' && !remark.awaitingResend)) {
        return { assignee: null, role: 'done', stageLabel: 'Complete', serviceType, remark };
    }

    if (!initiated || resendStep === 'initiate' || (!stage && (status === 'pending' || status === 'draft'))) {
        return {
            assignee: await creatorEmployeeFromService(service),
            role: 'initiate',
            stageLabel: 'Initiate Service',
            serviceType,
            remark,
        };
    }
    if (resendStep === 'admin' || stage === 'pending_admin_officer') {
        return {
            assignee: await getDepartmentHOD('admincontroller'),
            role: 'admin',
            stageLabel: 'Admin Officer Approval',
            serviceType,
            remark,
        };
    }
    if (resendStep === 'hr' || stage === 'pending_hr') {
        return {
            assignee: await getDepartmentHOD('hr'),
            role: 'hr',
            stageLabel: 'HR Approval',
            serviceType,
            remark,
        };
    }
    if (resendStep === 'accounts' || ((stage === 'pending_accounts') && !workIsFinished(remark))) {
        return {
            assignee: await getDepartmentHOD('accounts'),
            role: 'accounts',
            stageLabel: 'Accounts Approve',
            serviceType,
            remark,
        };
    }
    if (resendStep === 'schedule' || (stage === 'scheduled_service' && !garageSubmitted(remark) && resendStep !== 'complete')) {
        return {
            assignee: await getDepartmentHOD('admincontroller'),
            role: 'schedule',
            stageLabel: 'Schedule',
            serviceType,
            remark,
        };
    }
    if (resendStep === 'complete' || stage === 'pending_admin_return' || stage === 'scheduled_service') {
        return {
            assignee: await getDepartmentHOD('admincontroller'),
            role: 'complete',
            stageLabel: 'Complete Service',
            serviceType,
            remark,
        };
    }
    if (initiated && serviceSkipsHrAccounts(remark) && ['', 'pending', 'scheduled_service', 'pending_admin_return'].includes(stage)) {
        const scheduleDone = garageSubmitted(remark) && resendStep !== 'schedule';
        if (resendStep === 'schedule' || !scheduleDone) {
            return {
                assignee: await getDepartmentHOD('admincontroller'),
                role: 'schedule',
                stageLabel: 'Schedule',
                serviceType,
                remark,
            };
        }
        return {
            assignee: await getDepartmentHOD('admincontroller'),
            role: 'complete',
            stageLabel: 'Complete Service',
            serviceType,
            remark,
        };
    }
    if (resendStep === 'payment' || stage === 'pending_billing' || (stage === 'pending_accounts' && workIsFinished(remark))) {
        return {
            assignee: await getDepartmentHOD('accounts'),
            role: 'payment',
            stageLabel: 'Make Payment',
            serviceType,
            remark,
        };
    }
    if (finished) {
        return { assignee: null, role: 'done', stageLabel: 'Complete', serviceType, remark };
    }
    return {
        assignee: await creatorEmployeeFromService(service),
        role: 'initiate',
        stageLabel: 'Initiate Service',
        serviceType,
        remark,
    };
}

async function closeSiblingServiceNotices(assetId, serviceId, keepExtra3) {
    const rows = await DashboardAction.find({
        requestId: assetId,
        requestType: 'Vehicle Service Request',
        status: 'Pending',
    }).select('_id extra3').lean();
    const watchIds = [];
    const ids = rows
        .filter((row) => {
            if (String(row.extra3 || '') === String(keepExtra3 || '')) return false;
            let meta = null;
            try {
                meta = row.extra3 ? JSON.parse(String(row.extra3)) : null;
            } catch {
                meta = null;
            }
            if (meta?.serviceFlowTask) return false;
            if (String(meta?.serviceRecordId || '') !== String(serviceId)) return false;
            if (meta?.adminOfficerServiceTrack) {
                watchIds.push(row._id);
                return false;
            }
            return true;
        })
        .map((row) => row._id);
    if (watchIds.length) {
        await finishWorkflowTasksForActions(watchIds, {
            taskStatus: 'Completed',
            event: 'Completed',
            detail: 'The workflow task stays with the current step. This notice remains with Admin Officer.',
            actorName: 'Workflow',
        });
    }
    if (!ids.length) return;
    await DashboardAction.updateMany(
        { _id: { $in: ids } },
        {
            status: 'Approved',
            actionedDate: new Date(),
            comment: 'Moved to the next step',
        },
    );
    await finishWorkflowTasksForActions(ids, {
        taskStatus: 'Completed',
        event: 'Completed',
        detail: 'This step was handed to the next person.',
        actorName: 'Workflow',
    });
}

async function noteAssignmentChange(asset, service, holder, extra3) {
    const action = await DashboardAction.findOne({
        requestId: asset._id,
        requestType: 'Vehicle Service Request',
        status: 'Pending',
        extra3,
    }).select('_id').lean();
    if (!action?._id) return;
    const task = await TaskManagerTask.findOne({
        sourceDashboardActionId: action._id,
        status: { $in: ['Pending', 'In Progress'] },
    });
    if (!task) return;
    const nextId = String(holder?.assignee?._id || '');
    const prevId = String(task.assignee || '');
    if (!prevId || prevId === nextId) return;
    const nextName = personName(holder.assignee) || 'the next person';
    const text = `Task assigned to ${nextName} for ${holder.stageLabel}.`;
    const now = new Date();
    task.updates = task.updates || [];
    task.updates.push({
        authorName: 'Workflow',
        authorRole: '',
        kind: 'Update',
        badge: holder.stageLabel || 'Assigned',
        text,
        createdAt: now,
        assigneeName: nextName,
        requesterName: task.requestedByName || '',
    });
    task.history = task.history || [];
    task.history.push({
        event: 'Assignee changed',
        detail: text,
        actorName: 'Workflow',
        createdAt: now,
    });
    task.markModified('updates');
    task.markModified('history');
    await task.save();
}

async function closeFlowTask(asset, service) {
    const extra3 = flowTaskExtra3(asset, service);
    const rows = await DashboardAction.find({
        requestId: asset._id,
        requestType: 'Vehicle Service Request',
        status: 'Pending',
        extra3,
    }).select('_id').lean();
    const ids = rows.map((row) => row._id);
    if (!ids.length) return;
    await DashboardAction.updateMany(
        { _id: { $in: ids } },
        {
            status: 'Approved',
            actionedDate: new Date(),
            comment: 'Service finished',
            extra2: 'Completed',
        },
    );
    await finishWorkflowTasksForActions(ids, {
        taskStatus: 'Completed',
        event: 'Completed',
        detail: 'The service workflow is finished.',
        actorName: 'Workflow',
    });
}

/**
 * One Task Manager workflow task per service.
 * Requester stays the employee who started it. Assignee moves with the step.
 * Admin Officer keeps a notification until Zoho payment is completed. Car Wash is unchanged.
 */
export async function syncVehicleServiceFlowFromAsset(asset, serviceId, { email = true } = {}) {
    if (!asset?._id || !serviceId) return;
    const service = asset.services?.id?.(serviceId) || (Array.isArray(asset.services)
        ? asset.services.find((row) => String(row?._id) === String(serviceId))
        : null);
    if (!service) return;
    const holder = await resolveVehicleServiceFlowHolder(asset, service);
    if (!holder?.assignee?._id || holder.role === 'done') {
        if (holder?.role === 'done') {
            await closeFlowTask(asset, service);
            if (holder.serviceType !== 'Car Wash') {
                await closeAdminOfficerServiceTrackNotification({
                    assetId: asset._id,
                    serviceRecordId: service._id,
                    comment: 'Service workflow completed',
                }).catch((error) => {
                    console.error('[VehicleService] Admin notice close failed:', error?.message || error);
                });
            }
        }
        return;
    }

    const requesterName = requesterNameFromService(service)
        || personName(await creatorEmployeeFromService(service))
        || personName(holder.assignee);
    const extra3 = flowTaskExtra3(asset, service);
    const copy = vehicleServicePendingCopy(
        holder.serviceType,
        personName(holder.assignee) || 'you',
        holder.stageLabel,
    );
    if (holder.role === 'initiate') {
        copy.extra2 = 'Complete the service details and submit the request.';
        copy.detailLine = copy.extra2;
    }
    await noteAssignmentChange(asset, service, holder, extra3);
    const subjectEmp = asset.assignedTo && typeof asset.assignedTo === 'object' ? asset.assignedTo : null;
    await syncDashboardAction({
        requestId: asset._id,
        requestType: 'Vehicle Service Request',
        status: 'Pending',
        assignedTo: holder.assignee._id,
        subjectEmployee: subjectEmp,
        requestedByName: requesterName,
        extra1: copy.extra1,
        extra2: copy.extra2,
        extra3,
    });
    await closeSiblingServiceNotices(asset._id, service._id, extra3);
    if (holder.serviceType !== 'Car Wash') {
        await notifyAdminOfficerOnVehicleServiceCreated({
            asset,
            serviceRecordId: service._id,
            serviceType: holder.serviceType,
            requestedByName: requesterName,
            sendEmail: false,
            pendingStage: holder.stageLabel,
            event: 'initiated',
            serviceReqNo: service.serviceReqNo || '',
            createTask: false,
        }).catch((error) => {
            console.error('[VehicleService] Admin notice failed:', error?.message || error);
        });
    }

    if (!email) return;
    const linkPath = vehicleServiceDetailsPath(asset._id, service._id, holder.serviceType);
    const detailRows = serviceEmailRows(holder, service);
    const admin = holder.serviceType === 'Car Wash' ? null : await getDepartmentHOD('admincontroller');
    let cc = [];
    const adminIsAssignee = admin?._id && String(admin._id) === String(holder.assignee._id);
    if (admin?._id && !adminIsAssignee) {
        const { resolveEmployeeEmailWithReporteeLoaded } = await import('./resolveEmployeeEmail.js');
        const resolved = await resolveEmployeeEmailWithReporteeLoaded(admin);
        if (resolved?.email) cc = [resolved.email];
    }
    await sendVehicleServiceWorkflowEmail({
            recipient: holder.assignee,
            asset,
            stageLabel: copy.stageLabel,
            actionLabel: copy.actionLabel,
            detailLine: copy.detailLine,
            detailRows,
            linkPath,
            serviceReqNo: service.serviceReqNo || '',
            cc,
        }).catch((error) => {
            console.error('[VehicleService] Flow task email failed:', error?.message || error);
        });
}

function serviceEmailRows(holder, service) {
    const remark = holder?.remark || {};
    const rows = [
        { label: 'Service type', value: holder?.serviceType || service?.serviceType || '' },
        { label: 'Current status', value: holder?.stageLabel || '' },
        { label: 'Requester name', value: requesterNameFromService(service) },
        { label: 'Current responsible employee', value: personName(holder?.assignee) || '' },
        { label: 'Required action', value: holder?.stageLabel || '' },
    ];
    if (remark.awaitingResend && remark.workflowReturnNote) {
        rows.push({ label: 'Rejected by', value: remark.workflowRejectedBy || '' });
        rows.push({ label: 'Rejection reason', value: remark.workflowReturnNote || '' });
    }
    return rows.filter((row) => row.label && row.value);
}

function serviceIdFromDashboardExtra3(extra3) {
    let value = extra3;
    for (let i = 0; i < 2; i += 1) {
        if (value && typeof value === 'object') return String(value.serviceRecordId || '').trim();
        const raw = String(value || '').trim();
        if (!raw) return '';
        try {
            value = JSON.parse(raw);
        } catch {
            const match = raw.match(/"serviceRecordId"\s*:\s*"([a-fA-F0-9]{24})"/);
            return match ? match[1] : '';
        }
    }
    if (value && typeof value === 'object') return String(value.serviceRecordId || '').trim();
    return '';
}

/** Store the rejection reason on the Task Manager work update for this service. */
export async function recordServiceRejectionWorkUpdate({ asset, service, actorName, reason }) {
    const text = String(reason || '').trim();
    if (!asset?._id || !service?._id || !text) return;
    const serviceId = String(service._id);
    const rows = await DashboardAction.find({
        requestId: asset._id,
        requestType: 'Vehicle Service Request',
    }).select('_id extra3').lean();
    const actionIds = rows
        .filter((row) => serviceIdFromDashboardExtra3(row.extra3) === serviceId)
        .map((row) => row._id);
    if (!actionIds.length) {
        console.error('[VehicleService] Rejection work update found no notification for', serviceId);
        return;
    }
    const tasks = await TaskManagerTask.find({
        sourceDashboardActionId: { $in: actionIds },
        status: { $nin: ['Cancelled'] },
    });
    const recentCutoff = Date.now() - 2 * 60 * 1000;
    const targets = tasks.filter((task) => {
        const status = String(task.status || '');
        if (['Pending', 'In Progress'].includes(status)) return true;
        return new Date(task.updatedAt || 0).getTime() >= recentCutoff;
    });
    if (!targets.length) {
        console.error('[VehicleService] Rejection work update found no task for', serviceId);
        return;
    }
    const author = String(actorName || '').trim() || 'Employee';
    const note = rejectionWorkUpdateText({ reason: text });
    const now = new Date();
    for (const task of targets) {
        task.updates = task.updates || [];
        task.updates.push({
            authorName: author,
            authorRole: '',
            kind: 'Rejected',
            badge: 'Rejected',
            text: note,
            createdAt: now,
            assigneeName: task.assigneeName || '',
            requesterName: task.requestedByName || '',
        });
        task.history = task.history || [];
        task.history.push({
            event: 'Work Update',
            detail: note,
            actorName: author,
            createdAt: now,
        });
        task.markModified('updates');
        task.markModified('history');
        await task.save();
    }
}

import mongoose from 'mongoose';
import DashboardAction from '../models/DashboardAction.js';
import EmployeeBasic from '../models/EmployeeBasic.js';
import TaskManagerTask from '../models/TaskManagerTask.js';
import { getDepartmentHOD } from './getDepartmentHOD.js';
import { sendVehicleServiceWorkflowEmail, buildVehicleServiceStepMail, buildVehicleServiceHrApprovalMail, buildVehicleServiceHrRejectionMail, buildVehicleServiceAccountsRejectionMail, buildVehicleServiceHrResubmitMail, buildVehicleServiceAccountsApprovalMail, buildVehicleServiceAccountsResubmitMail, buildVehicleServicePaymentMail, buildVehicleServiceScheduleMail, sendVehicleServiceCreatedAdminEmail } from './sendVehicleServiceWorkflowEmail.js';
import { buildEmailDedupeKey } from './emailDispatch.js';
import { finishWorkflowTasksForActions, pushTaskHistory, createdHistoryEntry } from './employeeWorkflowTask.js';
import {
    closeAdminOfficerServiceTrackNotification,
    notifyAdminOfficerOnVehicleServiceCreated,
    vehicleServiceDetailsPath,
} from './vehicleServiceAdminOfficerNotification.js';
import { vehicleServicePendingCopy, requesterNameFromService, personRequesterName, originalVehicleServiceRequester } from './vehicleServiceNotificationCopy.js';
import { getWorkflowContextForService } from './vehicleServiceWorkflowResolve.js';
import { canonicalTaskNumber, parseTaskNumber } from './taskNumber.js';
import { isWarrantyServicePayment, serviceSkipsHrAccounts } from './vehicleServiceScheduleOrder.js';
import { adminEnteredTheServiceDetails } from './vehicleServiceActors.js';
import { rejectionWorkUpdateText } from './taskManagerModule.js';
import { activityLane } from './taskDuplicateKey.js';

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

function hrApprovedForSchedule(remark = {}) {
    return Boolean(
        String(
            remark.hrScheduleApprovedAt
            || remark.hrApprovedAt
            || remark.hrPaymentApprovedAt
            || remark.hrReviewApprovedAt
            || remark.hrOnServiceApprovedAt
            || '',
        ).trim(),
    );
}

function accountsApprovedForSchedule(remark = {}) {
    if (isWarrantyServicePayment(remark)) return hrApprovedForSchedule(remark);
    return Boolean(
        String(
            remark.accountsQuoteApprovedAt
            || remark.accountsApprovedAt
            || remark.accountsGarageApprovedAt
            || '',
        ).trim(),
    );
}

function adminScheduleStillOpen(remark = {}) {
    return !String(remark.garageSubmittedByName || '').trim()
        && !String(remark.serviceScheduleCompletedAt || '').trim();
}

/**
 * Which step holds the one workflow task.
 * A live workflow stage wins over a stale remark. A resend target wins over both.
 * Initiate is held by the Admin Officer. The employee who started it stays the requester.
 * A rejection sent back to initiate returns to that employee so they can correct it.
 */
export function decideVehicleServiceFlowRole(remark = {}, wf = {}) {
    const remarkStage = String(remark.workflowStage || '').toLowerCase().trim();
    const wfStage = String(wf?.stage || '').toLowerCase().trim();
    const stage = wfStage || remarkStage;
    const status = String(remark.requestStatus || '').toLowerCase();
    const initiated = status === 'submitted'
        || Boolean(String(remark.oilServiceInitiatedAt || remark.assignmentSubmittedAt || '').trim());
    const resendStep = remark.awaitingResend ? String(remark.awaitingResendStep || '').trim() : '';
    const step = resendStep || stage;

    if ((stage === 'billed' || stage === 'complete' || stage === 'rejected') && !remark.awaitingResend) {
        return 'done';
    }
    if (step === 'hr' || step === 'pending_hr') return 'hr';
    if ((step === 'admin' || step === 'pending_admin_officer') && adminEnteredTheServiceDetails(remark)) return 'hr';
    if (step === 'admin' || step === 'pending_admin_officer') return 'admin';
    if (step === 'payment' || step === 'pending_billing') return 'payment';
    if (isWarrantyServicePayment(remark) && (step === 'accounts' || step === 'pending_accounts')) {
        if (workIsFinished(remark)) return 'done';
        return garageSubmitted(remark) ? 'complete' : 'schedule';
    }
    if (step === 'accounts' || (step === 'pending_accounts' && !workIsFinished(remark))) return 'accounts';
    if (step === 'pending_accounts' && workIsFinished(remark)) return 'payment';
    if (step === 'schedule' || (stage === 'scheduled_service' && !garageSubmitted(remark) && resendStep !== 'complete')) {
        return 'schedule';
    }
    if (step === 'complete' || stage === 'pending_admin_return' || (stage === 'scheduled_service' && garageSubmitted(remark))) {
        return 'complete';
    }
    if (initiated && serviceSkipsHrAccounts(remark) && ['', 'pending', 'scheduled_service', 'pending_admin_return'].includes(stage)) {
        const scheduleDone = garageSubmitted(remark) && resendStep !== 'schedule';
        return scheduleDone ? 'complete' : 'schedule';
    }
    if (resendStep === 'initiate') return 'initiate';
    if (!initiated || !stage || stage === 'pending' || stage === 'draft' || stage === 'initiate') return 'admin';
    return 'admin';
}

/** The department of the current step, not the department of the person who created the service. */
export function vehicleServiceStepDepartment(stage) {
    const value = String(stage || '').toLowerCase().trim();
    if (value === 'pending_hr' || value === 'hr') return 'HR';
    if (value === 'pending_accounts' || value === 'accounts' || value === 'pending_billing' || value === 'payment') {
        return 'Accounts';
    }
    if (
        value === 'pending_admin_officer'
        || value === 'scheduled_service'
        || value === 'pending_admin_return'
        || value === 'admin'
        || value === 'schedule'
        || value === 'complete'
    ) {
        return 'Admin';
    }
    return '';
}

const FLOW_ROLE_LABEL = {
    initiate: 'Initiate Service',
    admin: 'Vehicle Admin Review',
    hr: 'HR Approval',
    accounts: 'Accounts Approve',
    schedule: 'Schedule',
    complete: 'Service Scheduled',
    payment: 'Make Payment',
    done: 'Complete',
};

async function employeeForFlowRole(role, service) {
    if (role === 'done') return null;
    if (role === 'initiate') return creatorEmployeeFromService(service);
    if (role === 'hr') return getDepartmentHOD('hr');
    if (role === 'accounts' || role === 'payment') return getDepartmentHOD('accounts');
    if (role === 'admin' || role === 'schedule' || role === 'complete') return getDepartmentHOD('admincontroller');
    return creatorEmployeeFromService(service);
}

/**
 * Who holds the one workflow task for this service.
 * Initiate: the Admin Officer. The requester stays the employee who started it.
 */
export async function resolveVehicleServiceFlowHolder(asset, service) {
    const remark = parseRemark(service);
    const ctx = service?._id ? getWorkflowContextForService(asset, service._id) : { wf: asset?.activeServiceWorkflow, bindActive: false };
    const wf = ctx?.wf || {};
    const serviceType = String(service?.serviceType || wf.serviceTypeLabel || 'Service').trim();
    const role = decideVehicleServiceFlowRole(remark, wf);
    return {
        assignee: await employeeForFlowRole(role, service),
        role,
        stageLabel: FLOW_ROLE_LABEL[role] || 'Initiate Service',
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

async function actionsForService(assetId, serviceId) {
    const rows = await DashboardAction.find({
        requestId: assetId,
        requestType: 'Vehicle Service Request',
    }).select('_id extra3 status assignedTo assignedToEmpId requestedByName updatedAt taskNumber').lean();
    const serviceKey = String(serviceId);
    return rows.filter((row) => serviceIdFromDashboardExtra3(row.extra3) === serviceKey);
}

function actionableRow(row) {
    const meta = readActionMeta(row?.extra3);
    if (meta.adminOfficerServiceTrack) return false;
    return true;
}

async function dismissRows(ids, comment, extra = {}) {
    const clean = (ids || []).filter(Boolean);
    if (!clean.length) return;
    await DashboardAction.updateMany(
        { _id: { $in: clean } },
        {
            $set: {
                status: 'Approved',
                actionedDate: new Date(),
                comment,
                ...extra,
            },
        },
    );
}

async function emailPeopleOnce(asset, service, remark, { stampKey, subject, paragraphs, detailRows = [] }) {
    if (!stampKey || remark?.[stampKey]) return;
    const people = [];
    for (const department of ['hr', 'accounts', 'admincontroller']) {
        const person = await getDepartmentHOD(department);
        if (person?._id) people.push(person);
    }
    const requester = await creatorEmployeeFromService(service);
    if (requester?._id) people.push(requester);
    const seen = new Set();
    const linkPath = vehicleServiceDetailsPath(asset._id, service._id, service.serviceType);
    for (const person of people) {
        const id = String(person._id);
        if (seen.has(id)) continue;
        seen.add(id);
        await sendVehicleServiceWorkflowEmail({
            recipient: person,
            asset,
            stageLabel: subject,
            actionLabel: subject,
            detailLine: paragraphs?.[1] || subject,
            detailRows,
            linkPath,
            serviceReqNo: service?.serviceReqNo || '',
            subject,
            paragraphs,
        });
    }
    const stored = parseRemark(service);
    stored[stampKey] = new Date().toISOString();
    if (remark) remark[stampKey] = stored[stampKey];
    service.remark = JSON.stringify(stored);
    asset.markModified?.('services');
    if (typeof asset.save === 'function') {
        await asset.save().catch((error) => {
            console.error('[VehicleService] Could not store mail stamp:', error?.message || error);
        });
    }
}

/**
 * One Task Manager workflow task per service.
 * Requester and task number stay. The assignee, the actionable notification,
 * and the work update move with the stage. Admin Officer keeps a separate
 * tracking notification until completion, unless that same person is the assignee.
 * Car Wash does not use the Admin Officer track.
 */
/** When the admin entered the initiate details, that send is the approval. Move the task to HR. */
export function promoteAdminEnteredService(asset, service) {
    if (!asset || !service) return false;
    const remark = parseRemark(service);
    const wf = asset.activeServiceWorkflow || {};
    const same = wf.serviceRecordId && String(wf.serviceRecordId) === String(service._id);
    const stage = String(
        (same && wf.stage) || remark.workflowStage || service.workflowSnapshot?.stage || '',
    ).toLowerCase();
    if (stage !== 'pending_admin_officer' && stage !== 'admin') return false;
    if (!adminEnteredTheServiceDetails(remark)) return false;
    remark.workflowStage = 'pending_hr';
    if (!String(remark.adminOfficerAcceptedAt || '').trim()) {
        remark.adminOfficerAcceptedAt = new Date().toISOString();
        remark.adminOfficerAcceptedByName = String(
            remark.detailsEnteredByName || remark.submittedByName || remark.createdByName || '',
        ).trim();
    }
    service.remark = JSON.stringify(remark);
    if (same) {
        asset.activeServiceWorkflow.stage = 'pending_hr';
        asset.markModified('activeServiceWorkflow');
    }
    const snapshot = service.workflowSnapshot && typeof service.workflowSnapshot === 'object'
        ? service.workflowSnapshot
        : {};
    service.workflowSnapshot = {
        ...snapshot,
        stage: 'pending_hr',
        serviceRecordId: snapshot.serviceRecordId || service._id,
        serviceTypeLabel: snapshot.serviceTypeLabel || service.serviceType || '',
    };
    asset.markModified('services');
    return true;
}

const APPROVAL_EMAIL_RETRY_MS = 45 * 24 * 60 * 60 * 1000;

function recentWorkflowStamp(...values) {
    return values.some((value) => {
        const at = Date.parse(String(value || ''));
        return Number.isFinite(at) && Date.now() - at <= APPROVAL_EMAIL_RETRY_MS;
    });
}

/** Retry a missed HR, Accounts, or Schedule letter for a request that is still waiting on that step. */
export function focusedServiceNeedsApprovalEmailRetry(asset, service) {
    if (!asset || !service) return false;
    const remark = parseRemark(service);
    const ctx = getWorkflowContextForService(asset, service._id);
    const role = decideVehicleServiceFlowRole(remark, ctx?.wf || {});
    if (role === 'hr' && remark.hrResubmitEmailPending) {
        return recentWorkflowStamp(remark.hrResubmittedAt, remark.adminOfficerAcceptedAt, remark.assignmentSubmittedAt);
    }
    if (role === 'accounts' && remark.accountsResubmitEmailPending) {
        return recentWorkflowStamp(remark.accountsResubmittedAt, remark.hrApprovedAt, remark.hrScheduleApprovedAt);
    }
    if (
        role === 'hr'
        && !remark.awaitingResend
        && !String(remark.hrApprovalEmailAt || '').trim()
    ) {
        return recentWorkflowStamp(
            remark.adminOfficerAcceptedAt,
            remark.assignmentSubmittedAt,
            remark.oilServiceInitiatedAt,
            remark.hrResubmittedAt,
        );
    }
    if (
        role === 'accounts'
        && !remark.awaitingResend
        && !String(remark.accountsApprovalEmailAt || '').trim()
        && !String(remark.accountsApprovedAt || '').trim()
    ) {
        return recentWorkflowStamp(
            remark.hrApprovedAt,
            remark.hrScheduleApprovedAt,
            remark.hrOnServiceApprovedAt,
            remark.accountsOpenedAt,
            remark.accountsResubmittedAt,
        );
    }
    if (
        role === 'schedule'
        && !remark.awaitingResend
        && accountsApprovedForSchedule(remark)
        && adminScheduleStillOpen(remark)
        && !String(remark.scheduleEmailAt || '').trim()
    ) {
        return recentWorkflowStamp(
            remark.accountsQuoteApprovedAt,
            remark.accountsApprovedAt,
            remark.accountsGarageApprovedAt,
            remark.hrScheduleApprovedAt,
            remark.hrApprovedAt,
            remark.hrPaymentApprovedAt,
        );
    }
    if (
        role === 'complete'
        && !remark.awaitingResend
        && !String(remark.scheduledOwnerEmailAt || '').trim()
    ) {
        return recentWorkflowStamp(
            remark.serviceScheduleCompletedAt,
            remark.garageSubmittedAt,
            remark.scheduleSubmittedAt,
            remark.oilServiceScheduledAt,
        );
    }
    return false;
}

async function sendCompleteServiceOwnerScheduleMail(asset, service) {
    const AssetItem = (await import('../models/AssetItem.js')).default;
    const populated = await AssetItem.findById(asset._id)
        .populate({
            path: 'assignedTo',
            select: 'firstName lastName employeeId companyEmail workEmail personalEmail email company',
            populate: [
                { path: 'primaryReportee', select: 'firstName lastName employeeId companyEmail workEmail' },
                { path: 'company', select: 'name nickName email' },
            ],
        })
        .lean();
    const liveService = (populated?.services || []).find((row) => String(row?._id) === String(service._id)) || service;
    const { sendVehicleServiceScheduledNotificationEmail } = await import('./sendVehicleServiceScheduledNotificationEmail.js');
    return sendVehicleServiceScheduledNotificationEmail({
        asset: populated || asset,
        remark: parseRemark(liveService),
        service: liveService,
        serviceTypeLabel: liveService?.serviceType || '',
    });
}

export async function syncVehicleServiceFlowFromAsset(asset, serviceId, { email = true } = {}) {
    if (!asset?._id || !serviceId) return { ok: false, reason: 'missing' };
    const service = asset.services?.id?.(serviceId) || (Array.isArray(asset.services)
        ? asset.services.find((row) => String(row?._id) === String(serviceId))
        : null);
    if (!service) return { ok: false, reason: 'no-service' };
    if (promoteAdminEnteredService(asset, service) && typeof asset.save === 'function') {
        await asset.save();
    }
    const holder = await resolveVehicleServiceFlowHolder(asset, service);
    const serviceKey = String(service._id);

    if (!holder?.assignee?._id || holder.role === 'done') {
        if (holder?.role === 'done') {
            const cancelled = ['cancelled', 'canceled'].includes(String(holder.remark?.requestStatus || '').toLowerCase());
            const rows = await actionsForService(asset._id, serviceKey);
            const openIds = rows
                .filter((row) => ['Pending', 'On Hold'].includes(String(row.status || '')))
                .map((row) => row._id);
            await dismissRows(openIds, cancelled ? 'Service cancelled' : 'Service finished', {
                extra2: cancelled ? 'Cancelled' : 'Completed',
            });
            if (holder.serviceType !== 'Car Wash') {
                await closeAdminOfficerServiceTrackNotification({
                    assetId: asset._id,
                    serviceRecordId: service._id,
                    comment: 'Service workflow completed',
                }).catch((error) => {
                    console.error('[VehicleService] Admin notice close failed:', error?.message || error);
                });
            }
            const ids = rows.map((row) => row._id);
            await finishWorkflowTasksForActions(ids, {
                taskStatus: cancelled ? 'Cancelled' : 'Completed',
                event: cancelled ? 'Cancelled' : 'Completed',
                detail: cancelled ? 'The service was cancelled.' : 'The service workflow is finished.',
                actorName: 'Workflow',
            });
            const finishedTasks = ids.length
                ? await TaskManagerTask.find({ sourceDashboardActionId: { $in: ids } }).sort({ createdAt: 1 })
                : [];
            const primary = finishedTasks[0] || null;
            if (primary && !['Completed', 'Cancelled', 'Rejected'].includes(String(primary.status || ''))) {
                primary.status = cancelled ? 'Cancelled' : 'Completed';
                pushTaskHistory(primary, {
                    event: cancelled ? 'Cancelled' : 'Completed',
                    detail: cancelled ? 'The service was cancelled.' : 'The service workflow is finished.',
                    actorName: 'Workflow',
                    createdAt: new Date(),
                });
                await primary.save();
            }
            if (email && openIds.length && !cancelled) {
                const { sendVehicleServiceClosedEmail } = await import('./sendVehicleServiceClosedEmail.js');
                await sendVehicleServiceClosedEmail({
                    asset,
                    service,
                    remark: holder.remark || {},
                }).catch((error) => {
                    console.error('[VehicleService] Closed email failed:', error?.message || error);
                });
            }
        } else {
            console.warn(`[VehicleService] No employee for ${holder?.role || 'unknown'} on service ${serviceKey}`);
        }
        return { ok: holder?.role === 'done', role: holder?.role || '' };
    }

    const creator = await creatorEmployeeFromService(service);
    let requesterName = requesterNameFromService(service) || personName(creator);
    const extra3 = flowTaskExtra3(asset, service);
    const copy = vehicleServicePendingCopy(
        holder.serviceType,
        personName(holder.assignee) || 'you',
        holder.stageLabel,
    );
    const vehicleTitle = String(asset?.name || asset?.assetId || 'Vehicle').trim();
    const serviceNo = String(service?.serviceReqNo || '').trim();
    const taskTitle = [vehicleTitle, holder.serviceType, serviceNo].filter(Boolean).join(' – ');
    copy.extra1 = taskTitle;
    if (holder.role === 'initiate') {
        copy.extra2 = 'Complete the service details and submit the request.';
        copy.detailLine = copy.extra2;
    }

    const subjectEmp = asset.assignedTo && typeof asset.assignedTo === 'object' ? asset.assignedTo : null;
    const subjectName = subjectEmp
        ? `${subjectEmp.firstName || ''} ${subjectEmp.lastName || ''}`.trim()
        : (asset.name || asset.assetId || '');
    const actions = await actionsForService(asset._id, serviceKey);
    const flowRows = actions.filter((row) => readActionMeta(row.extra3).serviceFlowTask);
    const keptFlow = flowRows.find((row) => row.status === 'Pending') || flowRows[0] || null;
    const updateDoc = {
        assignedTo: holder.assignee._id,
        assignedToEmpId: holder.assignee.employeeId || '',
        requestId: asset._id,
        requestType: 'Vehicle Service Request',
        status: 'Pending',
        subjectEmployeeId: subjectEmp?.employeeId || '',
        subjectName,
        requestedByName: requesterName || personRequesterName(keptFlow?.requestedByName),
        extra1: copy.extra1,
        extra2: copy.extra2,
        extra3,
    };
    const savedNumber = canonicalTaskNumber(...actions.map((row) => row.taskNumber));
    if (savedNumber) updateDoc.taskNumber = savedNumber;
    let flow = keptFlow?._id
        ? await DashboardAction.findByIdAndUpdate(keptFlow._id, { $set: updateDoc }, { new: true })
        : await DashboardAction.create({ ...updateDoc, requestedDate: new Date() });
    if (!flow?._id) return { ok: false, reason: 'no-notice' };

    const duplicateFlowIds = flowRows
        .filter((row) => String(row._id) !== String(flow._id) && ['Pending', 'On Hold'].includes(String(row.status || '')))
        .map((row) => row._id);
    await dismissRows(duplicateFlowIds, 'Closed: this activity already has one task');

    const actionIds = actions.map((row) => row._id);
    if (!actionIds.some((id) => String(id) === String(flow._id))) actionIds.push(flow._id);
    const tasks = await TaskManagerTask.find({ sourceDashboardActionId: { $in: actionIds } }).sort({ createdAt: 1 });
    const flowId = String(flow._id);
    const keep = tasks[0] || null;
    const assigneeName = personName(holder.assignee);
    const previousName = String(keep?.assigneeName || '').trim();
    const previousAssigneeId = String(keep?.assignee || keptFlow?.assignedTo || '');
    const assigneeChanged = String(previousAssigneeId) !== String(holder.assignee._id);
    const wasClosed = keep && ['Completed', 'Cancelled', 'Rejected'].includes(String(keep.status || ''));
    let task = keep;
    if (!task) {
        task = await TaskManagerTask.create({
            sourceDashboardActionId: flow._id,
            taskType: 'Workflow Task',
            priority: 'Medium',
            taskName: taskTitle || copy.extra1 || 'Vehicle Service Request',
            description: taskDescription(asset, service, holder),
            assignee: holder.assignee._id,
            assigneeEmpId: holder.assignee.employeeId || '',
            assigneeName,
            completionDate: new Date(),
            requestedByName: requesterName,
            ...(savedNumber ? { taskNumber: savedNumber } : {}),
            status: 'Pending',
            history: [createdHistoryEntry(requesterName, assigneeName)],
        });
    } else {
        task.sourceDashboardActionId = flow._id;
        task.assignee = holder.assignee._id;
        task.assigneeEmpId = holder.assignee.employeeId || task.assigneeEmpId || '';
        if (assigneeName) task.assigneeName = assigneeName;
        task.status = 'Pending';
        task.taskType = 'Workflow Task';
        task.taskName = taskTitle || task.taskName;
        task.description = taskDescription(asset, service, holder);
        const originalRequester = requesterNameFromService(service);
        const lockedRequester = originalVehicleServiceRequester(task, originalRequester || requesterName);
        if (lockedRequester) {
            task.requestedByName = lockedRequester;
            requesterName = lockedRequester;
            if (flow && personRequesterName(flow.requestedByName) !== lockedRequester) {
                flow.requestedByName = lockedRequester;
                await DashboardAction.updateOne({ _id: flow._id }, { $set: { requestedByName: lockedRequester } });
            }
        } else if (originalRequester) task.requestedByName = originalRequester;
        else if (!task.requestedByName && requesterName) task.requestedByName = requesterName;
        const carriedNumber = parseTaskNumber(task.taskNumber)
            ? String(task.taskNumber).trim()
            : savedNumber;
        if (carriedNumber && !parseTaskNumber(task.taskNumber)) task.taskNumber = carriedNumber;
        if (carriedNumber && String(flow.taskNumber || '') !== carriedNumber) {
            flow.taskNumber = carriedNumber;
            await DashboardAction.updateOne({ _id: flow._id }, { $set: { taskNumber: carriedNumber } });
        }
        if (assigneeChanged || wasClosed) {
            const nextName = assigneeName || previousName;
            const rejectedReturn = Boolean(holder?.remark?.awaitingResend);
            if (!rejectedReturn && nextName && previousName !== nextName) {
                pushTaskHistory(task, {
                    event: 'Assigned',
                    detail: `Assigned to ${nextName}.`,
                    actorName: previousName || nextName,
                    personName: nextName,
                    createdAt: new Date(),
                });
                task.markModified('history');
            }
            task.updates = task.updates || [];
            task.updates.push({
                authorName: 'Workflow',
                authorRole: '',
                kind: 'Work Update',
                badge: holder.stageLabel || 'Assigned',
                text: `Task assigned to ${nextName || 'the next person'} for ${holder.stageLabel}.`,
                createdAt: new Date(),
                assigneeName: nextName || '',
                requesterName: task.requestedByName || '',
            });
            task.markModified('updates');
        }
        await task.save();
    }

    const extraTaskIds = tasks
        .filter((row) => String(row._id) !== String(task._id) && !['Completed', 'Cancelled', 'Rejected'].includes(String(row.status || '')))
        .map((row) => row._id);
    if (extraTaskIds.length) {
        await TaskManagerTask.updateMany(
            { _id: { $in: extraTaskIds } },
            { $set: { status: 'Cancelled' } },
        );
    }

    const siblingIds = actions
        .filter((row) => actionableRow(row) && String(row._id) !== flowId && ['Pending', 'On Hold'].includes(String(row.status || '')))
        .map((row) => row._id);
    await dismissRows(siblingIds, 'Moved to the next step');

    const admin = holder.serviceType === 'Car Wash' ? null : await getDepartmentHOD('admincontroller');
    const holderIsAdmin = Boolean(admin?._id && String(admin._id) === String(holder.assignee._id));
    const started = holder.role !== 'initiate'
        || Boolean(holder.remark?.awaitingResend)
        || String(holder.remark?.requestStatus || '').toLowerCase() === 'submitted'
        || Boolean(String(holder.remark?.oilServiceInitiatedAt || holder.remark?.assignmentSubmittedAt || '').trim());
    if (admin?._id && !started) {
        const earlyTrackIds = actions
            .filter((row) => readActionMeta(row.extra3).adminOfficerServiceTrack && ['Pending', 'On Hold'].includes(String(row.status || '')))
            .map((row) => row._id);
        await dismissRows(earlyTrackIds, 'Tracking starts when the service is initiated');
    }
    if (admin?._id && started) {
        const adminIsDoingTheWork = holderIsAdmin && holder.role !== 'admin';
        if (adminIsDoingTheWork) {
            const trackIds = actions
                .filter((row) => readActionMeta(row.extra3).adminOfficerServiceTrack && ['Pending', 'On Hold'].includes(String(row.status || '')))
                .map((row) => row._id);
            await dismissRows(trackIds, 'Shown on the workflow task while Admin Officer is the assignee');
        } else {
            await notifyAdminOfficerOnVehicleServiceCreated({
                asset,
                serviceRecordId: service._id,
                serviceType: holder.serviceType,
                requestedByName: requesterName,
                sendEmail: false,
                notifyAssignee: false,
                pendingStage: holder.role === 'admin' ? 'Admin Officer Approval' : holder.stageLabel,
                event: 'initiated',
                serviceReqNo: service.serviceReqNo || '',
                createTask: false,
            }).catch((error) => {
                console.error('[VehicleService] Admin notice failed:', error?.message || error);
            });
            const tracks = (await actionsForService(asset._id, serviceKey))
                .filter((row) => readActionMeta(row.extra3).adminOfficerServiceTrack && ['Pending', 'On Hold'].includes(String(row.status || '')))
                .sort((a, b) => new Date(b.updatedAt || 0) - new Date(a.updatedAt || 0));
            await dismissRows(tracks.slice(1).map((row) => row._id), 'One Admin Officer tracking notification');
        }
    }

    const sendHrResubmitMail = holder.role === 'hr' && Boolean(holder.remark?.hrResubmitEmailPending);
    const sendAccountsResubmitMail = holder.role === 'accounts' && Boolean(holder.remark?.accountsResubmitEmailPending);
    const sendHrApprovalMail = holder.role === 'hr' && !holder.remark?.awaitingResend && !holder.remark?.hrApprovalEmailAt && !sendHrResubmitMail;
    const sendAccountsApprovalMail = holder.role === 'accounts'
        && !holder.remark?.awaitingResend
        && !holder.remark?.accountsApprovalEmailAt
        && !sendAccountsResubmitMail;
    const sendPaymentMail = holder.role === 'payment'
        && !holder.remark?.awaitingResend
        && !holder.remark?.paymentEmailAt;
    const sendScheduleMail = holder.role === 'schedule'
        && !holder.remark?.awaitingResend
        && accountsApprovedForSchedule(holder.remark)
        && adminScheduleStillOpen(holder.remark)
        && !holder.remark?.scheduleEmailAt;
    const completeOwnerMailMissing = holder.role === 'complete'
        && !holder.remark?.awaitingResend
        && !String(holder.remark?.scheduledOwnerEmailAt || '').trim();
    const sendCompleteOwnerMail = completeOwnerMailMissing && (
        email
        || recentWorkflowStamp(
            holder.remark?.serviceScheduleCompletedAt,
            holder.remark?.garageSubmittedAt,
            holder.remark?.scheduleSubmittedAt,
            holder.remark?.oilServiceScheduledAt,
        )
    );
    if (sendCompleteOwnerMail) {
        const ownerMail = await sendCompleteServiceOwnerScheduleMail(asset, service).catch((error) => {
            console.error('[VehicleService] Complete Service owner schedule email failed:', error?.message || error);
            return { ok: false, reason: 'error' };
        });
        if (ownerMail?.ok || ownerMail?.reason === 'duplicate') {
            const stored = parseRemark(service);
            stored.scheduledOwnerEmailAt = stored.scheduledOwnerEmailAt || new Date().toISOString();
            service.remark = JSON.stringify(stored);
            if (holder.remark) holder.remark.scheduledOwnerEmailAt = stored.scheduledOwnerEmailAt;
            asset.markModified?.('services');
            if (typeof asset.save === 'function') {
                await asset.save().catch((error) => {
                    console.error('[VehicleService] Could not store owner schedule mail stamp:', error?.message || error);
                });
            }
        }
    }
    const rejectedFrom = String(holder.remark?.workflowRejectedFrom || '').toLowerCase();
    const sendHrRejectionMail = holder.role === 'admin'
        && Boolean(holder.remark?.awaitingResend)
        && (rejectedFrom === 'hr' || rejectedFrom === 'pending_hr');
    const sendAccountsRejectionMail = holder.role === 'admin'
        && Boolean(holder.remark?.awaitingResend)
        && (rejectedFrom === 'accounts' || rejectedFrom === 'pending_accounts');
    if (email && holder.role !== 'complete' && (assigneeChanged || !keep || sendHrApprovalMail || sendAccountsApprovalMail || sendPaymentMail || sendScheduleMail || sendHrRejectionMail || sendAccountsRejectionMail || sendHrResubmitMail || sendAccountsResubmitMail)) {
        const linkPath = vehicleServiceDetailsPath(asset._id, service._id, holder.serviceType);
        const detailRows = serviceEmailRows(holder, service);
        const sendCreatedMail = holder.role === 'admin' && !holder.remark?.awaitingResend;
        if (sendCreatedMail) {
            await sendVehicleServiceCreatedAdminEmail({
                asset,
                service,
                requesterName,
            }).catch((error) => {
                console.error('[VehicleService] Create email failed:', error?.message || error);
            });
        } else {
            let mail = null;
            try {
                mail = sendHrResubmitMail
                    ? await buildVehicleServiceHrResubmitMail({
                        asset,
                        service,
                        remark: holder.remark || {},
                        hrName: assigneeName,
                        adminName: holder.remark?.hrResubmittedByName || '',
                    })
                    : sendAccountsResubmitMail
                    ? await buildVehicleServiceAccountsResubmitMail({
                        asset,
                        service,
                        remark: holder.remark || {},
                        accountsName: assigneeName,
                        adminName: holder.remark?.accountsResubmittedByName || '',
                    })
                    : sendHrApprovalMail
                    ? await buildVehicleServiceHrApprovalMail({
                        asset,
                        service,
                        remark: holder.remark || {},
                        requesterName,
                    })
                    : sendAccountsApprovalMail
                    ? await buildVehicleServiceAccountsApprovalMail({
                        asset,
                        service,
                        remark: holder.remark || {},
                        accountsName: assigneeName,
                        requesterName,
                    })
                    : sendHrRejectionMail
                      ? buildVehicleServiceHrRejectionMail({
                          asset,
                          service,
                          remark: holder.remark || {},
                          adminName: assigneeName,
                      })
                    : sendAccountsRejectionMail
                      ? buildVehicleServiceAccountsRejectionMail({
                          asset,
                          service,
                          remark: holder.remark || {},
                          adminName: assigneeName,
                      })
                    : sendPaymentMail || holder.role === 'payment'
                      ? await buildVehicleServicePaymentMail({
                          asset,
                          service,
                          remark: holder.remark || {},
                          accountsName: assigneeName,
                          requesterName,
                      })
                    : sendScheduleMail
                      ? buildVehicleServiceScheduleMail({
                          asset,
                          service,
                          remark: holder.remark || {},
                          adminName: assigneeName,
                      })
                    : buildVehicleServiceStepMail({
                          role: holder.role,
                          asset,
                          service,
                          remark: holder.remark || {},
                          requesterName,
                          assigneeName,
                      });
            } catch (error) {
                console.error('[VehicleService] Flow task mail build failed:', error?.message || error);
            }
            const mailResult = mail
                ? await sendVehicleServiceWorkflowEmail({
                    recipient: holder.assignee,
                    asset,
                    stageLabel: copy.stageLabel,
                    actionLabel: mail.subject,
                    detailLine: copy.detailLine,
                    detailRows,
                    linkPath,
                    serviceReqNo: service.serviceReqNo || '',
                    subject: mail.subject,
                    paragraphs: mail.paragraphs,
                    html: mail.html || '',
                    dedupeKey: sendAccountsRejectionMail
                        ? buildEmailDedupeKey([
                            'VehicleServiceAccountsRejection',
                            String(asset._id || ''),
                            String(service._id || ''),
                            String(holder.remark?.workflowRejectedAt || ''),
                        ])
                        : sendAccountsResubmitMail
                        ? buildEmailDedupeKey([
                            'VehicleServiceAccountsResubmit',
                            String(asset._id || ''),
                            String(service._id || ''),
                            String(holder.remark?.accountsResubmittedAt || ''),
                        ])
                        : sendPaymentMail
                        ? buildEmailDedupeKey([
                            'VehicleServicePayment',
                            String(asset._id || ''),
                            String(service._id || ''),
                            String(holder.remark?.vehicleServiceCompletedAt || holder.remark?.oilServiceEndedAt || ''),
                        ])
                        : sendScheduleMail
                        ? buildEmailDedupeKey([
                            'VehicleServiceSchedule',
                            String(asset._id || ''),
                            String(service._id || ''),
                            String(holder.remark?.accountsQuoteApprovedAt || holder.remark?.accountsApprovedAt || holder.remark?.accountsGarageApprovedAt || holder.remark?.hrScheduleApprovedAt || holder.remark?.hrApprovedAt || ''),
                        ])
                        : '',
                }).catch((error) => {
                    console.error('[VehicleService] Flow task email failed:', error?.message || error);
                    return { sent: false, reason: 'error' };
                })
                : { sent: false, reason: 'build_failed' };
            const mailDelivered = Boolean(mailResult?.sent || mailResult?.reason === 'duplicate');
            if (mailDelivered && (sendHrApprovalMail || sendHrResubmitMail || sendAccountsApprovalMail || sendAccountsResubmitMail || sendPaymentMail || sendScheduleMail)) {
                const stored = parseRemark(service);
                if (sendHrApprovalMail || sendHrResubmitMail) {
                    stored.hrApprovalEmailAt = stored.hrApprovalEmailAt || new Date().toISOString();
                }
                if (sendHrResubmitMail) {
                    stored.hrResubmitEmailPending = false;
                    stored.hrResubmitEmailAt = new Date().toISOString();
                }
                if (sendAccountsApprovalMail) {
                    stored.accountsApprovalEmailAt = stored.accountsApprovalEmailAt || new Date().toISOString();
                }
                if (sendPaymentMail) {
                    stored.paymentEmailAt = stored.paymentEmailAt || new Date().toISOString();
                }
                if (sendScheduleMail) {
                    stored.scheduleEmailAt = stored.scheduleEmailAt || new Date().toISOString();
                }
                if (sendAccountsResubmitMail) {
                    stored.accountsResubmitEmailPending = false;
                    stored.accountsResubmitEmailAt = new Date().toISOString();
                }
                service.remark = JSON.stringify(stored);
                if (holder.remark) {
                    if (sendHrApprovalMail || sendHrResubmitMail) {
                        holder.remark.hrApprovalEmailAt = stored.hrApprovalEmailAt;
                    }
                    if (sendHrResubmitMail) {
                        holder.remark.hrResubmitEmailPending = false;
                        holder.remark.hrResubmitEmailAt = stored.hrResubmitEmailAt;
                    }
                    if (sendAccountsApprovalMail) {
                        holder.remark.accountsApprovalEmailAt = stored.accountsApprovalEmailAt;
                    }
                    if (sendPaymentMail) {
                        holder.remark.paymentEmailAt = stored.paymentEmailAt;
                    }
                    if (sendScheduleMail) {
                        holder.remark.scheduleEmailAt = stored.scheduleEmailAt;
                    }
                    if (sendAccountsResubmitMail) {
                        holder.remark.accountsResubmitEmailPending = false;
                        holder.remark.accountsResubmitEmailAt = stored.accountsResubmitEmailAt;
                    }
                }
                asset.markModified?.('services');
                if (typeof asset.save === 'function') {
                    await asset.save().catch((error) => {
                        console.error('[VehicleService] Could not store HR mail stamp:', error?.message || error);
                    });
                }
            }
        }
    }

    return {
        ok: true,
        role: holder.role,
        taskId: task?._id || null,
        taskNumber: task?.taskNumber || '',
        assigneeId: String(holder.assignee._id),
        assigneeName,
        assigneeChanged: assigneeChanged || !keep,
    };
}

function serviceStillNeedsAssignee(asset, service) {
    const remark = parseRemark(service);
    const ctx = service?._id ? getWorkflowContextForService(asset, service._id) : { wf: null };
    const stage = String(ctx?.wf?.stage || remark.workflowStage || service?.workflowSnapshot?.stage || '').toLowerCase();
    const billingStatus = String(remark.billingStatus || '').toLowerCase();
    const paid = ['paid', 'billed'].includes(billingStatus)
        || String(remark.zohoPaymentStatus || '').toLowerCase() === 'paid'
        || String(remark.zohoBillStatus || '').toLowerCase() === 'paid';
    if (paid || ['billed', 'complete', 'completed', 'rejected', 'cancelled', 'canceled'].includes(stage)) return false;
    if (stage === 'pending_billing') return true;
    return true;
}

const DUPLICATE_CLOSE_COMMENTS = [
    'Closed: duplicate task',
    'Closed: this activity already has one task',
];

function serviceIdFromLane(lane) {
    const value = String(lane || '');
    if (value.startsWith('admin-track:')) return value.slice('admin-track:'.length);
    if (value.startsWith('service:')) return value.slice('service:'.length).replace(/:return$/, '');
    return '';
}

/**
 * The task list used to treat every service on one vehicle as the same activity.
 * The newest stayed open and the others were cancelled. Put each still-open service back.
 * No email and no new task.
 */
export async function restoreVehicleServicesClosedAsDuplicates() {
    const dismissed = await DashboardAction.find({
        requestType: 'Vehicle Service Request',
        status: 'Dismissed',
        comment: { $in: DUPLICATE_CLOSE_COMMENTS },
    }).select('_id requestId extra3 requestedDate createdAt updatedAt').lean();
    if (!dismissed.length) return 0;

    const grouped = new Map();
    for (const row of dismissed) {
        const lane = activityLane('Vehicle Service Request', row.extra3);
        const assetId = String(row.requestId || '').trim();
        const serviceId = serviceIdFromLane(lane);
        if (!assetId || !serviceId || !mongoose.Types.ObjectId.isValid(serviceId)) continue;
        const key = `${assetId}|${lane}`;
        const list = grouped.get(key) || [];
        list.push(row);
        grouped.set(key, list);
    }
    if (!grouped.size) return 0;

    const assetIds = [...new Set([...grouped.keys()].map((key) => key.split('|')[0]))];
    const pending = await DashboardAction.find({
        requestId: { $in: assetIds },
        requestType: 'Vehicle Service Request',
        status: { $in: ['Pending', 'On Hold'] },
    }).select('_id requestId extra3').lean();
    const liveLanes = new Set();
    for (const row of pending) {
        const lane = activityLane('Vehicle Service Request', row.extra3);
        if (!lane || !row.requestId) continue;
        liveLanes.add(`${row.requestId}|${lane}`);
    }

    const AssetItem = (await import('../models/AssetItem.js')).default;
    const { isPendingVehicleService } = await import('./vehicleServicePendingStatus.js');
    const assets = await AssetItem.find({ _id: { $in: assetIds } })
        .select('services activeServiceWorkflow')
        .lean();
    const assetById = new Map(assets.map((asset) => [String(asset._id), asset]));

    let restored = 0;
    for (const [key, rows] of grouped) {
        if (liveLanes.has(key)) continue;
        const splitAt = key.indexOf('|');
        const assetId = key.slice(0, splitAt);
        const lane = key.slice(splitAt + 1);
        if (lane.startsWith('admin-track:')) {
            const flowLane = `service:${lane.slice('admin-track:'.length)}`;
            if (liveLanes.has(`${assetId}|${flowLane}`) || grouped.has(`${assetId}|${flowLane}`)) continue;
        }
        const asset = assetById.get(assetId);
        const serviceId = serviceIdFromLane(lane);
        const service = (asset?.services || []).find((row) => String(row?._id) === serviceId);
        if (!service) continue;
        const remark = parseRemark(service);
        const stage = String(
            getWorkflowContextForService(asset, service._id)?.wf?.stage
            || remark.workflowStage
            || service?.workflowSnapshot?.stage
            || '',
        ).toLowerCase();
        const stillOpen = isPendingVehicleService(asset, service) || stage === 'pending_billing';
        if (!stillOpen) continue;

        rows.sort((a, b) => {
            const time = new Date(b.updatedAt || b.requestedDate || b.createdAt || 0).getTime()
                - new Date(a.updatedAt || a.requestedDate || a.createdAt || 0).getTime();
            if (time) return time;
            return String(b._id).localeCompare(String(a._id));
        });
        const chosen = rows.find((row) => readActionMeta(row.extra3).serviceFlowTask) || rows[0];
        const reopened = await DashboardAction.updateOne(
            { _id: chosen._id, status: 'Dismissed', comment: { $in: DUPLICATE_CLOSE_COMMENTS } },
            { $set: { status: 'Pending', comment: '' }, $unset: { actionedDate: '' } },
        );
        if (!reopened.modifiedCount) continue;

        const tasks = await TaskManagerTask.find({
            sourceDashboardActionId: { $in: rows.map((row) => row._id) },
            status: 'Cancelled',
        }).sort({ createdAt: 1 }).select('_id').lean();
        if (tasks[0]?._id) {
            await TaskManagerTask.updateOne(
                { _id: tasks[0]._id, status: 'Cancelled' },
                {
                    $set: { status: 'Pending', sourceDashboardActionId: chosen._id },
                    $push: {
                        history: {
                            event: 'Reopened',
                            detail: 'This service keeps its own task. It had been closed as a duplicate of another service on the same vehicle.',
                            actorName: 'System',
                            createdAt: new Date(),
                        },
                    },
                },
            );
        }
        liveLanes.add(key);
        restored += 1;
    }
    return restored;
}

/**
 * The service moved to the next step, but this task was left with the previous person.
 * Move that same task. No email.
 */
export async function realignVehicleServiceTask(action) {
    const serviceId = serviceIdFromDashboardExtra3(action?.extra3);
    const assetId = action?.requestId;
    if (String(action?.requestType || '') !== 'Vehicle Service Request' || !serviceId || !assetId) return false;
    const AssetItem = (await import('../models/AssetItem.js')).default;
    const asset = await AssetItem.findById(assetId);
    const service = asset?.services?.id?.(serviceId) || null;
    if (!service) return false;
    const holder = await resolveVehicleServiceFlowHolder(asset, service);
    if (!holder?.assignee?._id || holder.role === 'done') return false;
    const tasks = await TaskManagerTask.find({ sourceDashboardActionId: action._id })
        .select('assignee status')
        .lean();
    const open = tasks.find((row) => ['Pending', 'In Progress'].includes(String(row.status || ''))) || null;
    const assigned = String(open?.assignee || action.assignedTo || '');
    const holderId = String(holder.assignee._id);
    const noticeOpen = ['Pending', 'On Hold'].includes(String(action.status || ''));
    if (assigned === holderId && String(action.assignedTo || '') === holderId && noticeOpen) return false;
    await syncVehicleServiceFlowFromAsset(asset, serviceId, { email: false });
    return true;
}

let realignAt = 0;
let realignRun = null;

/** Open vehicle-service tasks whose assignee is not the person who has the current step. No emails. */
export async function realignMismatchedVehicleServiceTasks() {
    const now = Date.now();
    if (realignRun) return realignRun;
    if (now - realignAt < 60 * 1000) return 0;
    realignAt = now;
    realignRun = realignMismatchedVehicleServiceTasksNow()
        .catch((error) => {
            realignAt = 0;
            throw error;
        })
        .finally(() => {
            realignRun = null;
        });
    return realignRun;
}

async function realignMismatchedVehicleServiceTasksNow() {
    const rows = await DashboardAction.find({
        requestType: 'Vehicle Service Request',
        status: { $in: ['Pending', 'On Hold'] },
    }).select('_id requestId extra3 assignedTo status').lean();
    const pending = rows.filter((row) => serviceIdFromDashboardExtra3(row.extra3));
    if (!pending.length) return 0;
    const AssetItem = (await import('../models/AssetItem.js')).default;
    const assetIds = [...new Set(pending.map((row) => String(row.requestId || '')).filter(Boolean))];
    const assets = await AssetItem.find({ _id: { $in: assetIds } });
    const assetById = new Map(assets.map((asset) => [String(asset._id), asset]));
    const hodByRole = new Map();
    const creatorByKey = new Map();
    const assigneeForRole = async (role, service) => {
        if (role === 'done') return null;
        if (role === 'hr' || role === 'accounts' || role === 'payment' || role === 'admin' || role === 'schedule' || role === 'complete') {
            if (!hodByRole.has(role)) hodByRole.set(role, employeeForFlowRole(role, service));
            return hodByRole.get(role);
        }
        const remark = parseRemark(service);
        const requestedBy = service?.requestedBy;
        const requestedById = requestedBy && typeof requestedBy === 'object' ? requestedBy._id || requestedBy.id : requestedBy;
        const key = String(remark.requestedByEmployeeId || requestedById || remark.requestedByUserId || service?._id || '');
        if (key && creatorByKey.has(key)) return creatorByKey.get(key);
        const person = await employeeForFlowRole(role, service);
        if (key) creatorByKey.set(key, person);
        return person;
    };
    let moved = 0;
    const seen = new Set();
    for (const row of pending) {
        const asset = assetById.get(String(row.requestId || ''));
        const serviceId = serviceIdFromDashboardExtra3(row.extra3);
        const key = `${row.requestId}:${serviceId}`;
        if (seen.has(key)) continue;
        const service = asset?.services?.id?.(serviceId) || null;
        if (!service) continue;
        const remark = parseRemark(service);
        const ctx = service?._id ? getWorkflowContextForService(asset, service._id) : { wf: asset?.activeServiceWorkflow, bindActive: false };
        const role = decideVehicleServiceFlowRole(remark, ctx?.wf || {});
        const assignee = await assigneeForRole(role, service);
        if (!assignee?._id || role === 'done') continue;
        if (String(row.assignedTo || '') === String(assignee._id)) continue;
        seen.add(key);
        await syncVehicleServiceFlowFromAsset(asset, serviceId, { email: false }).catch((error) => {
            console.error('[VehicleService] Assignee realign failed:', error?.message || error);
        });
        moved += 1;
    }
    return moved;
}

/** Every open service, including Make Payment. No emails and no second task. */
export async function repairOpenVehicleServiceFlowTasks() {
    const AssetItem = (await import('../models/AssetItem.js')).default;
    const { isPendingVehicleService } = await import('./vehicleServicePendingStatus.js');
    const assets = await AssetItem.find({
        plateNumber: { $exists: true, $nin: [null, ''] },
        'services.0': { $exists: true },
    });
    const admin = await getDepartmentHOD('admincontroller');
    let repaired = 0;
    for (const asset of assets) {
        for (const service of asset.services || []) {
            if (!service?._id) continue;
            const pending = isPendingVehicleService(asset, service);
            const billingOpen = !pending && serviceStillNeedsAssignee(asset, service)
                && String(getWorkflowContextForService(asset, service._id)?.wf?.stage || parseRemark(service).workflowStage || service?.workflowSnapshot?.stage || '').toLowerCase() === 'pending_billing';
            if (!pending && !billingOpen) continue;
            if (!serviceStillNeedsAssignee(asset, service) && !pending) continue;
            const holder = await resolveVehicleServiceFlowHolder(asset, service);
            if (!holder?.assignee?._id || holder.role === 'done') continue;
            const actions = await actionsForService(asset._id, service._id);
            const openRows = actions.filter((row) => ['Pending', 'On Hold'].includes(String(row.status || '')));
            const flowRows = openRows.filter((row) => readActionMeta(row.extra3).serviceFlowTask);
            const trackRows = openRows.filter((row) => readActionMeta(row.extra3).adminOfficerServiceTrack);
            const otherRows = openRows.filter((row) => actionableRow(row) && !readActionMeta(row.extra3).serviceFlowTask);
            const actionIds = actions.map((row) => row._id);
            const tasks = actionIds.length
                ? await TaskManagerTask.find({ sourceDashboardActionId: { $in: actionIds } }).select('status assignee sourceDashboardActionId createdAt').sort({ createdAt: 1 }).lean()
                : [];
            const openTasks = tasks.filter((task) => ['Pending', 'In Progress'].includes(String(task.status || '')));
            const holderIsAdmin = Boolean(admin?._id && String(admin._id) === String(holder.assignee._id));
            const carWash = holder.serviceType === 'Car Wash';
            const started = holder.role !== 'initiate'
                || Boolean(holder.remark?.awaitingResend)
                || String(holder.remark?.requestStatus || '').toLowerCase() === 'submitted'
                || Boolean(String(holder.remark?.oilServiceInitiatedAt || holder.remark?.assignmentSubmittedAt || '').trim());
            const flow = flowRows[0] || null;
            const primary = tasks[0] || null;
            const flowOk = flowRows.length === 1 && String(flow?.assignedTo || '') === String(holder.assignee._id);
            const taskOk = openTasks.length === 1
                && primary
                && String(primary._id) === String(openTasks[0]._id)
                && String(primary.assignee || '') === String(holder.assignee._id)
                && String(primary.sourceDashboardActionId || '') === String(flow?._id || '')
                && ['Pending', 'In Progress'].includes(String(primary.status || ''));
            const trackOk = carWash || (!started
                ? trackRows.length === 0
                : (holderIsAdmin && holder.role !== 'admin' ? trackRows.length === 0 : trackRows.length === 1));
            if (flowOk && taskOk && trackOk && otherRows.length === 0) continue;
            await syncVehicleServiceFlowFromAsset(asset, service._id, { email: false }).catch((error) => {
                console.error('[VehicleService] Repair failed:', error?.message || error);
            });
            repaired += 1;
        }
    }
    return repaired;
}

function taskDescription(asset, service, holder) {
    const remark = holder?.remark || {};
    const plate = [asset?.plateEmirate, asset?.plateNumber].filter(Boolean).join(' ').trim();
    const problem = String(remark.problemDescription || remark.serviceIssue || service?.description || '').trim();
    return [
        `Stage: ${holder?.stageLabel || ''}`,
        service?.serviceReqNo ? `Service number: ${service.serviceReqNo}` : '',
        asset?.assetId ? `Asset number: ${asset.assetId}` : '',
        plate ? `Vehicle number: ${plate}` : '',
        problem ? `Problem: ${problem}` : '',
    ].filter(Boolean).join('\n');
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
        pushTaskHistory(task, {
            event: 'Rejected',
            detail: `${author} rejected this task. ${text}`,
            actorName: author,
            createdAt: now,
        });
        task.markModified('updates');
        task.markModified('history');
        await task.save();
    }
}

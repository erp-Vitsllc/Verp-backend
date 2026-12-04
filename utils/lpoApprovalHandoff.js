import DashboardAction from '../models/DashboardAction.js';
import TaskManagerTask from '../models/TaskManagerTask.js';
import { finishWorkflowTasksForActions } from './employeeWorkflowTask.js';
import { syncDashboardAction } from './syncDashboard.js';
import { workOrderDetailsPath } from './workOrderPath.js';

export const LPO_APPROVAL_TYPE = 'Work Order LPO Approval';
export const LPO_TASK_TYPES = ['Work Order LPO', 'Work Order LPO Attachment'];

const OPEN = new Set(['Pending', 'On Hold']);
const FOLLOW_UP_TYPE = {
    salesperson: 'Work Order LPO',
    accounts: 'Work Order LPO Attachment',
};

function actionMeta(extra3) {
    if (!extra3) return {};
    if (typeof extra3 === 'object') return { ...extra3 };
    try {
        const parsed = JSON.parse(String(extra3));
        return parsed && typeof parsed === 'object' ? parsed : {};
    } catch {
        return {};
    }
}

function newest(rows) {
    return [...rows].sort((left, right) => {
        const gap = (Date.parse(right?.updatedAt || right?.createdAt || 0) || 0)
            - (Date.parse(left?.updatedAt || left?.createdAt || 0) || 0);
        if (gap) return gap;
        return String(right?._id || '').localeCompare(String(left?._id || ''));
    })[0] || null;
}

function lpoTasks(actions) {
    return (actions || []).filter((row) => LPO_TASK_TYPES.includes(String(row?.requestType || '')));
}

function pickLpoTask(rows, followUp) {
    const preferred = FOLLOW_UP_TYPE[String(followUp || '')];
    if (preferred) {
        const match = newest(rows.filter((row) => row.requestType === preferred));
        if (match) return match;
    }
    return newest(rows);
}

/** The LPO task that should move to the approver. An open one wins. Otherwise the latest finished one is reused. */
export function chooseLpoTaskForApproval(actions, followUp = '') {
    const tasks = lpoTasks(actions);
    const open = tasks.filter((row) => OPEN.has(String(row?.status || '')));
    const picked = pickLpoTask(open, followUp);
    if (picked) return picked;
    const finished = tasks.filter((row) => ['Approved', 'Completed', 'Dismissed'].includes(String(row?.status || '')));
    return pickLpoTask(finished, followUp);
}

/**
 * Remember who had the task, then mark it as waiting on the approver.
 * A second send keeps the original person, not the approver.
 */
export function lpoApprovalHoldMeta(action, approverId) {
    const meta = actionMeta(action?.extra3);
    const current = String(action?.assignedTo || '');
    const approver = String(approverId || '');
    const alreadyHeld = Boolean(meta.lpoApprovalHold);
    const returnAssigneeId = alreadyHeld
        ? String(meta.lpoReturnAssigneeId || '')
        : (current && current !== approver ? current : String(meta.lpoReturnAssigneeId || ''));
    return {
        ...meta,
        lpoApprovalHold: true,
        lpoReturnAssigneeId: returnAssigneeId,
        lpoReturnExtra1: alreadyHeld ? (meta.lpoReturnExtra1 || action?.extra1 || '') : (action?.extra1 || ''),
        lpoReturnExtra2: alreadyHeld ? (meta.lpoReturnExtra2 || action?.extra2 || '') : (action?.extra2 || ''),
    };
}

/** Put the task back with the person who sent it. */
export function lpoApprovalRelease(action) {
    const meta = actionMeta(action?.extra3);
    const assigneeId = String(meta.lpoReturnAssigneeId || '');
    const extra1 = meta.lpoReturnExtra1 || action?.extra1 || '';
    const extra2 = meta.lpoReturnExtra2 || action?.extra2 || '';
    delete meta.lpoApprovalHold;
    delete meta.lpoReturnAssigneeId;
    delete meta.lpoReturnExtra1;
    delete meta.lpoReturnExtra2;
    return { meta, assigneeId, extra1, extra2 };
}

/** Drop a separate LPO approval row so the work stays on the task that was already open. */
export async function removePendingLpoApprovalTasks(orderId) {
    if (!orderId) return;
    const rows = await DashboardAction.find({
        requestId: orderId,
        requestType: LPO_APPROVAL_TYPE,
        status: 'Pending',
    }).select('_id').lean();
    const ids = rows.map((row) => row._id);
    if (!ids.length) return;
    await TaskManagerTask.deleteMany({ sourceDashboardActionId: { $in: ids } });
    await DashboardAction.deleteMany({ _id: { $in: ids } });
}

async function moveLpoTaskToApprover(order, target, approverId, actorName) {
    const meta = lpoApprovalHoldMeta(target, approverId);
    if (target?._id && !OPEN.has(String(target.status || ''))) {
        await DashboardAction.findByIdAndUpdate(target._id, { $set: { status: 'Pending' } });
    }
    await syncDashboardAction({
        requestId: order._id,
        requestType: target.requestType,
        assignedTo: approverId,
        status: 'Pending',
        subjectName: order.customer || target.subjectName || '',
        requestedByName: target.requestedByName || actorName || '',
        extra1: target.extra1 || '',
        extra2: `${actorName || 'An employee'} sent this LPO for your approval.`,
        extra3: JSON.stringify({
            ...meta,
            path: meta.path || workOrderDetailsPath(order._id, 'lpo'),
        }),
    });
}

/** LPO approval uses the task already open for this work order. It does not open another one. */
export async function handLpoApprovalToExistingTask(order, manager, actorName) {
    if (!order?._id || !manager?._id) return false;
    const actions = await DashboardAction.find({
        requestId: order._id,
        requestType: { $in: [...LPO_TASK_TYPES, LPO_APPROVAL_TYPE] },
    }).lean();
    const target = chooseLpoTaskForApproval(actions, order.lpoFollowUp);
    const approvals = actions.filter((row) => (
        row.requestType === LPO_APPROVAL_TYPE && row.status === 'Pending'
    ));
    if (!target) return false;
    await moveLpoTaskToApprover(order, target, manager._id, actorName);
    if (approvals.length) await removePendingLpoApprovalTasks(order._id);
    return true;
}

/** No LPO task exists yet, so the approver gets this one. It is not a second approval row. */
export async function openLpoApprovalTask(order, manager, actorName) {
    if (!order?._id || !manager?._id) return false;
    const number = order.workOrderNo || 'this work order';
    await syncDashboardAction({
        requestId: order._id,
        requestType: 'Work Order LPO',
        assignedTo: manager._id,
        status: 'Pending',
        subjectName: order.customer || '',
        requestedByName: actorName || '',
        extra1: `Approve the LPO on ${number}`,
        extra2: `${actorName || 'An employee'} sent this LPO for your approval.`,
        extra3: JSON.stringify({
            path: workOrderDetailsPath(order._id, 'lpo'),
            lpoApprovalHold: true,
        }),
    });
    return true;
}

/** A rejection with nobody to hand the task back to closes the approval task. */
export async function closeHeldLpoApprovalTask(order, actorName) {
    if (!order?._id) return;
    const actions = await DashboardAction.find({
        requestId: order._id,
        requestType: { $in: LPO_TASK_TYPES },
        status: { $in: ['Pending', 'On Hold'] },
    }).select('_id extra3').lean();
    const ids = actions.filter((row) => {
        const meta = actionMeta(row.extra3);
        return meta.lpoApprovalHold && !meta.lpoReturnAssigneeId;
    }).map((row) => row._id);
    if (!ids.length) return;
    await DashboardAction.updateMany(
        { _id: { $in: ids } },
        { $set: { status: 'Rejected', actionedDate: new Date(), comment: 'LPO approval rejected' } },
    );
    await finishWorkflowTasksForActions(ids, {
        taskStatus: 'Rejected',
        event: 'Rejected',
        detail: 'The LPO was rejected.',
        actorName: actorName || '',
    });
}

/** Rejection sends the same task back to the person who submitted it. */
export async function returnLpoTaskAfterRejection(order, actorName) {
    if (!order?._id) return false;
    const actions = await DashboardAction.find({
        requestId: order._id,
        requestType: { $in: LPO_TASK_TYPES },
        status: { $in: ['Pending', 'On Hold'] },
    }).lean();
    const target = actions.find((row) => {
        const meta = actionMeta(row.extra3);
        return meta.lpoApprovalHold && meta.lpoReturnAssigneeId;
    });
    if (!target) return false;
    const released = lpoApprovalRelease(target);
    if (!released.assigneeId) return false;
    await syncDashboardAction({
        requestId: order._id,
        requestType: target.requestType,
        assignedTo: released.assigneeId,
        status: 'Pending',
        subjectName: order.customer || target.subjectName || '',
        requestedByName: target.requestedByName || actorName || '',
        extra1: released.extra1,
        extra2: released.extra2,
        extra3: JSON.stringify({
            ...released.meta,
            path: released.meta.path || workOrderDetailsPath(order._id, 'lpo'),
        }),
    });
    return true;
}

/**
 * An approval row that is still open moves onto the LPO task and then closes.
 * An approval with no open LPO task is left, so the approver still has the work.
 */
export async function foldOpenLpoApprovalTasks() {
    const approvals = await DashboardAction.find({
        requestType: LPO_APPROVAL_TYPE,
        status: 'Pending',
    }).select('_id requestId assignedTo requestedByName updatedAt createdAt').lean();
    const byOrder = new Map();
    for (const row of approvals) {
        const key = String(row.requestId || '');
        if (!key || !row.assignedTo) continue;
        const list = byOrder.get(key) || [];
        list.push(row);
        byOrder.set(key, list);
    }
    for (const [orderId, rows] of byOrder) {
        const latest = newest(rows);
        const tasks = await DashboardAction.find({
            requestId: orderId,
            requestType: { $in: LPO_TASK_TYPES },
        }).lean();
        const target = chooseLpoTaskForApproval(tasks, '');
        if (!target || !latest?.assignedTo) continue;
        await moveLpoTaskToApprover(
            { _id: orderId, customer: target.subjectName || '' },
            target,
            latest.assignedTo,
            latest.requestedByName || 'Employee',
        );
        await removePendingLpoApprovalTasks(orderId);
    }
}

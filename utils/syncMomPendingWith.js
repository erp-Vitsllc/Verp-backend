import DashboardAction from '../models/DashboardAction.js';
import TaskManagerTask from '../models/TaskManagerTask.js';
import WorkOrder from '../models/WorkOrder.js';
import { momRowIdOf } from './momRow.js';
import { reassignmentAssignees } from './taskManagerModule.js';
import { taskIsFinished } from './workOrderProjectCompletion.js';

function personName(person) {
    return [person?.firstName, person?.lastName].filter(Boolean).join(' ').trim();
}

/** A Task Manager reassignment of a MOM row task updates that row's pending with. */
export async function syncMomPendingWithAssignee(action, assignee) {
    const rowId = momRowIdOf(action);
    if (String(action?.requestType || '') !== 'Work Order MOM' || !rowId || !action?.requestId || !assignee?._id) return;
    const order = await WorkOrder.findById(action.requestId);
    if (!order?.mom?.length) return;
    const name = personName(assignee) || String(assignee.employeeId || '').trim();
    let changed = false;
    for (const row of order.mom) {
        if (String(row?.id || '') !== rowId || row.taskStatus !== 'pending') continue;
        if (String(row.pendingWithId || '') === String(assignee._id) && String(row.pendingWithName || '') === name) return;
        row.pendingWithId = String(assignee._id);
        row.pendingWithName = name;
        changed = true;
    }
    if (!changed) return;
    order.markModified('mom');
    await order.save();
}

/** The current task-manager reassignee, when this MOM task was reassigned. */
export function reassigneeNameFromTask(task) {
    if (!task) return '';
    const status = String(task.status || '');
    const closed = status === 'Completed' || status === 'Rejected' || status === 'Cancelled';
    const pair = reassignmentAssignees({
        assigneeName: task.assigneeName,
        originalAssigneeName: task.closeRequest?.originalAssigneeName,
        closed: closed || Boolean(task.closeRequest?.reassignmentReleased),
    });
    return pair.reassignedAssigneeName || '';
}

function newestTask(tasks) {
    return [...(tasks || [])].sort((left, right) => (
        (Date.parse(right?.updatedAt || 0) || 0) - (Date.parse(left?.updatedAt || 0) || 0)
    ))[0] || null;
}

function stampMomRowCompleted(row) {
    if (!row || String(row.taskStatus || '') === 'completed') return false;
    row.taskStatus = 'completed';
    row.pendingWithId = '';
    row.pendingWithName = 'Completed';
    row.rejectReason = '';
    return true;
}

/**
 * A finished assignee task completes that MOM row and leaves the work-order bell.
 * Completed rows stay completed.
 */
export async function syncFinishedMomRows(order) {
    if (!order?._id || !Array.isArray(order.mom) || !order.mom.length) return order;
    const actions = await DashboardAction.find({
        requestId: order._id,
        requestType: 'Work Order MOM',
    }).select('_id extra3 status').lean();
    const rowActions = actions.filter((action) => momRowIdOf(action));
    if (!rowActions.length) return order;
    const tasks = await TaskManagerTask.find({
        sourceDashboardActionId: { $in: rowActions.map((action) => action._id) },
        status: { $nin: ['Cancelled'] },
    }).select('sourceDashboardActionId status closeRequest.closedAt closeRequest.reviewPending updatedAt').lean();
    const byAction = new Map();
    for (const task of tasks) {
        const key = String(task.sourceDashboardActionId || '');
        const list = byAction.get(key) || [];
        list.push(task);
        byAction.set(key, list);
    }
    const finishedIds = new Set();
    const finishedActionIds = [];
    for (const action of rowActions) {
        const linked = byAction.get(String(action._id)) || [];
        if (!linked.length || !linked.every((task) => taskIsFinished(task))) continue;
        finishedIds.add(momRowIdOf(action));
        if (action.status === 'Pending' || action.status === 'On Hold') finishedActionIds.push(action._id);
    }
    if (!finishedIds.size) return order;
    let changed = false;
    for (const row of order.mom) {
        if (finishedIds.has(String(row?.id || ''))) changed = stampMomRowCompleted(row) || changed;
    }
    if (Array.isArray(order.momPublished)) {
        for (const row of order.momPublished) {
            if (finishedIds.has(String(row?.id || ''))) changed = stampMomRowCompleted(row) || changed;
        }
    }
    if (Array.isArray(order.momRevisions)) {
        for (const revision of order.momRevisions) {
            for (const row of revision?.rows || []) {
                if (finishedIds.has(String(row?.id || ''))) changed = stampMomRowCompleted(row) || changed;
            }
        }
    }
    if (changed) {
        order.markModified('mom');
        if (order.momPublishedReady) order.markModified('momPublished');
        if (Array.isArray(order.momRevisions)) order.markModified('momRevisions');
        await order.save();
    }
    if (finishedActionIds.length) {
        await DashboardAction.updateMany(
            { _id: { $in: finishedActionIds } },
            { $set: { status: 'Approved', actionedDate: new Date(), comment: 'MOM task completed' } },
        );
    }
    return order;
}

/** Pending with on the MOM page: reassignee when the task was reassigned. */
export async function applyMomReassignees(orderId, presented) {
    if (!orderId || !presented) return presented;
    const actions = await DashboardAction.find({
        requestId: orderId,
        requestType: 'Work Order MOM',
    }).select('_id extra3').lean();
    const rowActions = actions.filter((action) => momRowIdOf(action));
    if (!rowActions.length) return presented;
    const tasks = await TaskManagerTask.find({
        sourceDashboardActionId: { $in: rowActions.map((action) => action._id) },
        status: { $nin: ['Cancelled'] },
    }).select('sourceDashboardActionId assigneeName status closeRequest.originalAssigneeName closeRequest.reassignmentReleased updatedAt').lean();
    const byAction = new Map();
    for (const task of tasks) {
        const key = String(task.sourceDashboardActionId || '');
        const list = byAction.get(key) || [];
        list.push(task);
        byAction.set(key, list);
    }
    const names = new Map();
    for (const action of rowActions) {
        const rowId = momRowIdOf(action);
        const linked = byAction.get(String(action._id)) || [];
        const open = linked.filter((task) => !['Completed', 'Rejected'].includes(String(task.status || '')));
        const name = reassigneeNameFromTask(newestTask(open.length ? open : linked));
        if (name) names.set(rowId, name);
    }
    const stamp = (rows) => {
        if (!Array.isArray(rows)) return;
        for (const row of rows) {
            const name = names.get(String(row?.id || ''));
            if (name) row.reassignedAssigneeName = name;
        }
    };
    stamp(presented.mom);
    stamp(presented.momPublished);
    return presented;
}

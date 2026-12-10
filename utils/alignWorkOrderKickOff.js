import DashboardAction from '../models/DashboardAction.js';
import EmployeeBasic from '../models/EmployeeBasic.js';
import Flowchart from '../models/Flowchart.js';
import { ensureEmployeeWorkflowTask, finishWorkflowTasksForActions } from './employeeWorkflowTask.js';
import { workOrderDetailsPath } from './workOrderPath.js';

const CHECKLIST_REQUEST = 'Work Order Checklist';
const OPEN = new Set(['Pending', 'On Hold']);
const KICK_OFF = 'Kick off';

function checklistMeta(action) {
    try {
        const parsed = JSON.parse(action?.extra3 || '{}');
        return parsed && typeof parsed === 'object' ? parsed : {};
    } catch {
        return {};
    }
}

function checklistId(action) {
    return String(checklistMeta(action).checklistId || '').trim();
}

function kickOffAwaitingApproval(action) {
    return checklistMeta(action).kickOffApproval === 'pending';
}

/** sales / kick off is the step created with the work order. completion is the old checklist row that should become that step. */
export function kickOffChecklistKind(action) {
    const label = String(action?.extra1 || '').trim();
    const id = checklistId(action);
    if (id === 'sales' || label === KICK_OFF || label === 'Sales kick off') return 'kickoff';
    if (id === 'completion' || label === 'Completion') return 'completion';
    return '';
}

/**
 * One open kick-off row per work order.
 * A leftover Completion row becomes that kick off when kick off was never opened.
 * Completion is closed once kick off already exists or is already finished.
 */
export function chooseKickOffRow(rows) {
    const kickoff = [];
    const completion = [];
    for (const row of rows || []) {
        const kind = kickOffChecklistKind(row);
        if (kind === 'kickoff') kickoff.push(row);
        else if (kind === 'completion') completion.push(row);
    }
    const openKick = kickoff.find((row) => OPEN.has(String(row.status || '')));
    const finishedKick = kickoff.some((row) => !OPEN.has(String(row.status || '')));
    const openCompletion = completion.filter((row) => OPEN.has(String(row.status || '')));
    if (openKick) {
        return {
            keepId: String(openKick._id),
            dismissIds: [
                ...kickoff.filter((row) => OPEN.has(String(row.status || '')) && String(row._id) !== String(openKick._id)),
                ...openCompletion,
            ].map((row) => String(row._id)),
        };
    }
    if (finishedKick) {
        return { keepId: '', dismissIds: openCompletion.map((row) => String(row._id)) };
    }
    if (openCompletion.length) {
        return {
            keepId: String(openCompletion[0]._id),
            dismissIds: openCompletion.slice(1).map((row) => String(row._id)),
        };
    }
    return { keepId: '', dismissIds: [] };
}

async function projectCoordinator() {
    const row = await Flowchart.findOne({ category: 'projectcoordinator', status: 'Active' })
        .sort({ updatedAt: -1 })
        .select('empObjectId employeeId')
        .lean();
    if (!row) return null;
    if (row.empObjectId) {
        const byId = await EmployeeBasic.findById(row.empObjectId)
            .select('firstName lastName employeeId')
            .lean();
        if (byId) return byId;
    }
    if (!row.employeeId) return null;
    return EmployeeBasic.findOne({ employeeId: row.employeeId })
        .select('firstName lastName employeeId')
        .lean();
}

/**
 * Open checklist rows named Completion were created with the work order by the old checklist.
 * Those become Kick off, pending with the project coordinator.
 * Pass a work order id to repair one order. With no id, every open work-order checklist is checked.
 */
export async function alignOpenWorkOrderKickOffTasks(orderId) {
    const coordinator = await projectCoordinator();
    if (!coordinator?._id) return;
    const rows = await DashboardAction.find({
        requestType: CHECKLIST_REQUEST,
        ...(orderId ? { requestId: orderId } : {}),
        $or: [
            { extra1: { $in: [KICK_OFF, 'Sales kick off', 'Completion'] } },
            { extra3: { $regex: '"checklistId"\\s*:\\s*"(sales|completion)"' } },
        ],
    }).select('_id requestId status extra1 extra2 extra3 assignedTo requestedByName');

    const byOrder = new Map();
    for (const row of rows) {
        const key = String(row.requestId || '');
        if (!key || !kickOffChecklistKind(row)) continue;
        const list = byOrder.get(key) || [];
        list.push(row);
        byOrder.set(key, list);
    }

    const coordinatorName = [coordinator.firstName, coordinator.lastName].filter(Boolean).join(' ').trim();
    for (const [requestId, list] of byOrder) {
        const plan = chooseKickOffRow(list);
        if (plan.keepId) {
            const keep = list.find((row) => String(row._id) === plan.keepId);
            const extra3 = JSON.stringify({
                checklistId: 'sales',
                path: workOrderDetailsPath(requestId, 'workflow'),
            });
            const already = kickOffAwaitingApproval(keep)
                || (
                    keep
                    && String(keep.extra1 || '').trim() === KICK_OFF
                    && String(keep.assignedTo || '') === String(coordinator._id)
                    && checklistId(keep) === 'sales'
                );
            if (!already) {
                await DashboardAction.updateOne(
                    { _id: plan.keepId },
                    {
                        $set: {
                            assignedTo: coordinator._id,
                            assignedToEmpId: coordinator.employeeId || '',
                            extra1: KICK_OFF,
                            extra3,
                            status: 'Pending',
                        },
                    },
                );
                const fresh = await DashboardAction.findById(plan.keepId);
                if (fresh) {
                    await ensureEmployeeWorkflowTask(fresh, coordinator, fresh.requestedByName || coordinatorName);
                }
            }
        }
        if (!plan.dismissIds.length) continue;
        await DashboardAction.updateMany(
            { _id: { $in: plan.dismissIds }, status: { $in: ['Pending', 'On Hold'] } },
            {
                $set: {
                    status: 'Dismissed',
                    actionedDate: new Date(),
                    comment: 'Closed: kick off is the work-order step',
                },
            },
        );
        await finishWorkflowTasksForActions(plan.dismissIds, {
            taskStatus: 'Cancelled',
            event: 'Cancelled',
            detail: 'This step was replaced by kick off.',
            actorName: coordinatorName,
        });
    }
}

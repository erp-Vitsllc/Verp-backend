import DashboardAction from '../models/DashboardAction.js';
import EmployeeBasic from '../models/EmployeeBasic.js';
import PurchaseApproval from '../models/inventory/PurchaseApproval.js';
import TaskManagerTask from '../models/TaskManagerTask.js';
import { findPurchaseOfficer } from '../controllers/inventory/stockApproval.js';
import { ensureEmployeeWorkflowTask } from './employeeWorkflowTask.js';
import { syncDashboardAction } from './syncDashboard.js';
import { backfillCatalogApprovalTasks } from './catalogRecordApproval.js';
import {
    PURCHASE_APPROVAL_TYPE,
    purchaseApprovalLabel,
    purchaseApprovalPath,
} from './purchaseApprovalKinds.js';

const OPEN_TASK = { $nin: ['Completed', 'Cancelled', 'Rejected'] };
const ACTION_TYPES = ['Inventory Bill Draft', 'Stock Approval', 'Delivery Approval'];

async function openTasksFor(actions) {
    const rows = Array.isArray(actions) ? actions.filter((row) => row?._id && row.assignedTo) : [];
    if (!rows.length) return;
    const open = await TaskManagerTask.find({
        sourceDashboardActionId: { $in: rows.map((row) => row._id) },
        status: OPEN_TASK,
    }).select('sourceDashboardActionId').lean();
    const covered = new Set(open.map((row) => String(row.sourceDashboardActionId)));
    const missing = rows.filter((row) => !covered.has(String(row._id)));
    if (!missing.length) return;
    const people = await EmployeeBasic.find({
        _id: { $in: missing.map((row) => row.assignedTo) },
    }).select('employeeId firstName lastName');
    const byId = new Map(people.map((person) => [String(person._id), person]));
    for (const action of missing) {
        const assignee = byId.get(String(action.assignedTo));
        if (!assignee) continue;
        await ensureEmployeeWorkflowTask(action, assignee, action.requestedByName, {
            forceWorkflow: true,
            lockRequester: true,
        });
    }
}

async function ensureHeldPurchaseTasks() {
    const held = await PurchaseApproval.find({ status: 'pending' }).limit(200).lean();
    if (!held.length) return;
    const actions = await DashboardAction.find({
        requestId: { $in: held.map((row) => row._id) },
        requestType: PURCHASE_APPROVAL_TYPE,
        status: 'Pending',
    }).lean();
    await openTasksFor(actions);
    const covered = new Set(actions.map((row) => String(row.requestId)));
    const missing = held.filter((row) => !covered.has(String(row._id)));
    if (!missing.length) return;
    const officer = await findPurchaseOfficer();
    if (!officer?.empObjectId) return;
    for (const row of missing) {
        const label = purchaseApprovalLabel(row.kind);
        const title = row.title || label;
        const path = purchaseApprovalPath(row.kind, { parentId: row.parentId, approvalId: row._id });
        await syncDashboardAction({
            requestId: row._id,
            requestType: PURCHASE_APPROVAL_TYPE,
            assignedTo: officer.empObjectId,
            status: 'Pending',
            requestedByName: row.requestedByName || '',
            subjectName: title,
            extra1: `${label}: ${title}`,
            extra2: `${row.requestedByName || 'An employee'} added ${label.toLowerCase()} "${title}" and it is waiting for your approval.`,
            extra3: JSON.stringify({ path, approvalId: String(row._id) }),
        });
    }
}

async function ensurePendingActionTasks() {
    const actions = await DashboardAction.find({
        requestType: { $in: ACTION_TYPES },
        status: 'Pending',
    }).limit(200).lean();
    await openTasksFor(actions);
}

export async function ensureOpenPurchaserTasks() {
    await ensureHeldPurchaseTasks();
    await backfillCatalogApprovalTasks();
    await ensurePendingActionTasks();
}

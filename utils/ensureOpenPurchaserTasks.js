import DashboardAction from '../models/DashboardAction.js';
import EmployeeBasic from '../models/EmployeeBasic.js';
import PurchaseApproval from '../models/inventory/PurchaseApproval.js';
import TaskManagerTask from '../models/TaskManagerTask.js';
import { DRAFT_BILL_MESSAGE, findPurchaseOfficer } from '../controllers/inventory/stockApproval.js';
import { ensureEmployeeWorkflowTask } from './employeeWorkflowTask.js';
import { syncDashboardAction } from './syncDashboard.js';
import { backfillCatalogApprovalTasks } from './catalogRecordApproval.js';
import {
    PURCHASE_APPROVAL_TYPE,
    purchaseApprovalLabel,
    purchaseApprovalPath,
    purchaseApprovalWaitingText,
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
            extra2: purchaseApprovalWaitingText(row),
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

async function ensureCatalogPurchaseTasks() {
    const actions = await DashboardAction.find({
        requestType: PURCHASE_APPROVAL_TYPE,
        status: 'Pending',
    }).limit(200).lean();
    await openTasksFor(actions);
}

const OFFICER_TASK_TYPES = ['Purchase Approval', 'Stock Approval', 'Delivery Approval', 'Inventory Bill Draft'];

function officerDisplayName(person, officer) {
    const named = [person?.firstName, person?.lastName].filter(Boolean).join(' ').trim();
    return named || String(officer?.employeeName || '').trim() || 'Purchase Officer';
}

/** Approval tasks stay with the purchase officer. A draft reminder stays with the person who saved it. */
async function pinTasksToPurchaseOfficer() {
    const officer = await findPurchaseOfficer();
    if (!officer?.empObjectId) return;
    const person = await EmployeeBasic.findById(officer.empObjectId).select('employeeId firstName lastName');
    if (!person) return;
    const officerName = officerDisplayName(person, officer);
    const actions = await DashboardAction.find({
        requestType: { $in: OFFICER_TASK_TYPES },
        status: 'Pending',
    }).limit(300).lean();
    for (const action of actions) {
        if (action.requestType === 'Inventory Bill Draft' && String(action.extra2 || '') === DRAFT_BILL_MESSAGE) continue;
        if (String(action.assignedTo || '') !== String(person._id)) {
            await DashboardAction.updateOne(
                { _id: action._id },
                { $set: { assignedTo: person._id, assignedToEmpId: person.employeeId || officer.employeeId || '' } },
            );
            action.assignedTo = person._id;
            action.assignedToEmpId = person.employeeId || officer.employeeId || '';
        }
        const task = await ensureEmployeeWorkflowTask(action, person, action.requestedByName, {
            forceWorkflow: true,
            lockRequester: true,
        });
        if (!task) continue;
        if (String(task.assignee || '') === String(person._id) && task.assigneeName === officerName) continue;
        task.assignee = person._id;
        task.assigneeEmpId = person.employeeId || officer.employeeId || task.assigneeEmpId || '';
        task.assigneeName = officerName;
        await task.save();
    }
}

export async function ensureOpenPurchaserTasks() {
    await ensureHeldPurchaseTasks();
    await backfillCatalogApprovalTasks();
    await pinTasksToPurchaseOfficer();
    await ensureCatalogPurchaseTasks();
    await ensurePendingActionTasks();
}

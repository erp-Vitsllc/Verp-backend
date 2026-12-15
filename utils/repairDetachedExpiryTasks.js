import AssetItem from "../models/AssetItem.js";
import Company from "../models/Company.js";
import DashboardAction from "../models/DashboardAction.js";
import EmployeeBasic from "../models/EmployeeBasic.js";
import TaskManagerTask from "../models/TaskManagerTask.js";
import {
    detachedExpiryShouldClose,
    documentHeldForNotRenew,
    pendingNotRenewDocumentLabels,
} from "./expiryFollowUpClose.js";
import { completeExpiryTasks } from "./finishVehicleExpiryTasks.js";
import { evaluateSourceTaskCompletion } from "./sourceTaskCompletion.js";
import { documentTaskLabel } from "./taskDuplicateKey.js";

const EXPIRY_NAME = /^Expiry follow-up required:/i;
const OPEN_TASK = ["Pending", "In Progress"];
const LIVE_NOTICE = ["Pending", "On Hold"];
const EXPIRY_TYPES = [
    "Employee Document Expiry Reminder",
    "Document Expiry Reminder",
    "Vehicle Document Expiry Reminder",
];

function recordCode(description) {
    const match = String(description || "").match(/\(([^)]+)\)\s*$/);
    return String(match?.[1] || "").trim();
}

async function sourceForTask(task) {
    const code = recordCode(task?.description);
    const label = documentTaskLabel(task?.taskName);
    if (!code || !label) return null;

    const employee = await EmployeeBasic.findOne({ employeeId: code })
        .select("_id pendingNotRenewRequests")
        .lean();
    if (employee) {
        return {
            requestType: "Employee Document Expiry Reminder",
            requestId: employee._id,
            held: documentHeldForNotRenew(
                label,
                pendingNotRenewDocumentLabels(employee.pendingNotRenewRequests),
            ),
        };
    }

    const company = await Company.findOne({ companyId: code }).select("_id").lean();
    if (company) {
        const CompanyWorkflow = (await import("../models/CompanyWorkflow.js")).default;
        const workflow = await CompanyWorkflow.findOne({ company: company._id })
            .select("pendingNotRenewRequests")
            .lean();
        return {
            requestType: "Document Expiry Reminder",
            requestId: company._id,
            held: documentHeldForNotRenew(
                label,
                pendingNotRenewDocumentLabels(workflow?.pendingNotRenewRequests),
            ),
        };
    }

    const asset = await AssetItem.findOne({ assetId: code }).select("_id").lean();
    if (!asset) return null;
    return {
        requestType: "Vehicle Document Expiry Reminder",
        requestId: asset._id,
        held: false,
    };
}

/**
 * An expiry task whose notification was removed stays open as a plain task and
 * keeps the old name. Close it when that document was renewed or not renewed.
 */
export async function repairDetachedExpiryFollowUps({ task = null } = {}) {
    const query = {
        status: { $in: OPEN_TASK },
        taskName: EXPIRY_NAME,
    };
    if (task?._id) query._id = task._id;
    const tasks = await TaskManagerTask.find(query)
        .select("_id sourceDashboardActionId taskName description taskType closeRequest.reassignmentNotices")
        .limit(task?._id ? 1 : 30)
        .lean();
    if (!tasks.length) return 0;

    const sourceIds = tasks.map((row) => row.sourceDashboardActionId).filter(Boolean);
    const live = sourceIds.length
        ? await DashboardAction.find({
            _id: { $in: sourceIds },
            status: { $in: LIVE_NOTICE },
            requestType: { $in: EXPIRY_TYPES },
        }).select("_id").lean()
        : [];
    const liveIds = new Set(live.map((row) => String(row._id)));
    const detached = tasks.filter((row) => !liveIds.has(String(row.sourceDashboardActionId || "")));
    const closing = [];
    for (const row of detached) {
        const source = await sourceForTask(row);
        if (!source) continue;
        if (detachedExpiryShouldClose({ heldForNotRenew: source.held })) {
            closing.push(row);
            continue;
        }
        const action = {
            requestType: source.requestType,
            requestId: source.requestId,
            extra1: row.taskName,
            extra2: row.description,
            status: "Pending",
        };
        const gate = await evaluateSourceTaskCompletion(
            { task: { ...row, taskType: row.taskType || "System Task" }, action },
            { category: "System Task", action },
        );
        if (detachedExpiryShouldClose({ followUpStatus: gate.status })) closing.push(row);
    }
    if (!closing.length) return 0;
    await completeExpiryTasks(closing);
    return closing.length;
}

async function repairQuietly() {
    try {
        await repairDetachedExpiryFollowUps();
    } catch (error) {
        console.error("[expiry task] repair detached follow-ups:", error?.message || error);
    }
}

export async function syncEmployeeExpiryTasks(employeeMongoId) {
    if (!employeeMongoId) return;
    try {
        const { reconcileEmployeeDocumentExpiryDashboard } = await import("./processDocumentExpiryReminders.js");
        await reconcileEmployeeDocumentExpiryDashboard(employeeMongoId);
    } catch (error) {
        console.error("[expiry task] employee reconcile:", error?.message || error);
    }
    await repairQuietly();
}

export async function syncCompanyExpiryTasks(companyMongoId) {
    if (!companyMongoId) return;
    try {
        const { reconcileCompanyDocumentExpiryDashboard } = await import("./processDocumentExpiryReminders.js");
        await reconcileCompanyDocumentExpiryDashboard(companyMongoId);
    } catch (error) {
        console.error("[expiry task] company reconcile:", error?.message || error);
    }
    await repairQuietly();
}

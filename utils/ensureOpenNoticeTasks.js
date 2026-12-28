/**
 * A pending notification is one open task.
 * Expiry and other reminders are system tasks. Approvals are workflow tasks.
 * A notice the user already deleted is not opened again.
 */

import EmployeeBasic from "../models/EmployeeBasic.js";
import TaskManagerTask from "../models/TaskManagerTask.js";
import { listDeletedNoticeKeys, noticeKeysForRecord } from "./deletedTaskNotice.js";
import { isGeneralHubRequestType } from "./employeeHubRequestTypes.js";
import { isModuleBarShare } from "./moduleBarShare.js";
import { noticeSkipsTaskManager } from "./taskManagerExcludedNotices.js";

const OPEN_TASK = new Set(["Pending", "In Progress"]);

function personName(person) {
    return `${person?.firstName || ""} ${person?.lastName || ""}`.trim();
}

function wasDeleted(record, deletedKeys) {
    if (!deletedKeys?.size) return false;
    return noticeKeysForRecord(record).some((key) => deletedKeys.has(key));
}

/** Board a pending bell row belongs on. */
export function taskTypeForOpenNotice(action = {}) {
    const type = String(action.requestType || "").trim();
    const extra2 = String(action.extra2 || "").trim().toLowerCase();
    if (isGeneralHubRequestType(type)) return "Workflow Task";
    if (type.startsWith("Work Order ")) return "Project Task";
    if (type === "Salary Enrollment" && extra2 === "pending for enrollment") return "System Task";
    if (type === "Salary Month Open") return "System Task";
    if (/expiry|not renew|card deleted|value missing|asset overdue|profile incomplete|payment reminder|fuel reminder|excess fuel|off day km|images missing|submit reminder/i.test(type)) {
        return "System Task";
    }
    return "Workflow Task";
}

function noticeIsOpen(action) {
    const status = String(action?.status || "");
    return status === "Pending" || status === "On Hold";
}

/**
 * Create the task for each open notification that does not already have one.
 * @param {Array} actions dashboard rows
 */
export async function ensureOpenNoticeTasks(actions = []) {
    const pending = (actions || []).filter((action) => {
        if (!action?._id || !action.assignedTo) return false;
        if (!noticeIsOpen(action)) return false;
        if (isModuleBarShare(action)) return false;
        if (noticeSkipsTaskManager(action.requestType)) return false;
        return true;
    });
    if (!pending.length) return { created: 0, reopened: 0 };

    const deletedKeys = new Set(await listDeletedNoticeKeys());
    const live = pending.filter((action) => !wasDeleted(action, deletedKeys));
    if (!live.length) return { created: 0, reopened: 0 };

    const ids = live.map((action) => action._id);
    const existing = await TaskManagerTask.find({
        sourceDashboardActionId: { $in: ids },
    }).select("_id sourceDashboardActionId status").lean();

    const byAction = new Map();
    for (const row of existing) {
        const key = String(row.sourceDashboardActionId || "");
        const list = byAction.get(key) || [];
        list.push(row);
        byAction.set(key, list);
    }

    const missing = [];
    for (const action of live) {
        const rows = byAction.get(String(action._id)) || [];
        if (rows.some((row) => OPEN_TASK.has(String(row.status || "")))) continue;
        if (rows.length) continue;
        missing.push(action);
    }

    if (!missing.length) return { created: 0, reopened: 0 };

    let created = 0;
    for (let index = 0; index < missing.length; index += 200) {
        const batch = missing.slice(index, index + 200);
        const people = await EmployeeBasic.find({
            _id: { $in: batch.map((action) => action.assignedTo) },
        }).select("firstName lastName employeeId").lean();
        const names = new Map(people.map((person) => [String(person._id), personName(person)]));
        const docs = batch.map((action) => {
            const taskType = taskTypeForOpenNotice(action);
            const assigneeName = names.get(String(action.assignedTo)) || "";
            const requester = String(action.requestedByName || "").trim() || "System";
            return {
                sourceDashboardActionId: action._id,
                taskType,
                priority: taskType === "System Task" ? "High" : "Medium",
                taskName: String(action.extra1 || action.requestType || "Task").trim() || "Task",
                description: String(action.extra2 || "").trim(),
                assignee: action.assignedTo,
                assigneeEmpId: action.assignedToEmpId || "",
                assigneeName,
                completionDate: action.requestedDate || new Date(),
                requestedByName: requester,
                status: "Pending",
                history: [{
                    event: "Created",
                    detail: "Opened from the pending notification.",
                    actorName: requester,
                    createdAt: new Date(),
                }],
            };
        });
        const inserted = await TaskManagerTask.insertMany(docs, { ordered: false });
        created += inserted.length;
    }
    return { created, reopened: 0 };
}

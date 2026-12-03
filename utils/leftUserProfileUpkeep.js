/**
 * Profile upkeep for someone who has left: incomplete profile, document expiry,
 * not-renew, probation, and the same reminders. Those stay off Task Manager.
 * Work that is not profile upkeep (a loan, an asset return, a Left User approval)
 * is left alone.
 */

import DashboardAction from "../models/DashboardAction.js";
import EmployeeBasic from "../models/EmployeeBasic.js";
import TaskManagerTask from "../models/TaskManagerTask.js";

export const LEFT_USER_STATUS = "Left User";

export const LEFT_USER_PROFILE_UPKEEP_TYPES = new Set([
    "Profile Incomplete",
    "Profile HR Submit Reminder",
    "Profile Activation",
    "Employee Document Expiry Reminder",
    "Document Expiry Reminder",
    "Employee Document Not Renew",
    "Probation Change",
]);

const UPKEEP_TEXT = /profile incomplete|expiry follow-up|document expiry|not renew|probation|birthday|hr approval not added|profile activation|mandatory cards|mandatory profile/i;

const CLOSED_DETAIL = "Closed: employee is a Left User, so profile reminders are not required.";
const CLOSE_TTL_MS = 60 * 1000;

let closedAt = 0;
let closeFlight = null;

export function isLeftUserProfileUpkeepType(requestType) {
    return LEFT_USER_PROFILE_UPKEEP_TYPES.has(String(requestType || "").trim());
}

function mentionsLeftUser(record, sets) {
    const ids = sets?.ids || new Set();
    const codes = sets?.codes || new Set();
    const requestId = String(record?.requestId || "").trim();
    const subject = String(record?.subjectEmployeeId || "").trim();
    if (requestId && (ids.has(requestId) || codes.has(requestId.toUpperCase()))) return true;
    if (subject && (ids.has(subject) || codes.has(subject.toUpperCase()))) return true;
    const blob = `${record?.extra1 || ""} ${record?.extra2 || ""} ${record?.subjectName || ""} ${record?.taskName || ""} ${record?.description || ""}`.toUpperCase();
    for (const code of codes) {
        if (code.length >= 4 && blob.includes(code)) return true;
    }
    return false;
}

/** True when this notification is profile upkeep about a Left User. */
export function actionIsLeftUserProfileUpkeep(action, sets) {
    if (!action || !isLeftUserProfileUpkeepType(action.requestType)) return false;
    return mentionsLeftUser(action, sets);
}

/** True when a saved task row is a profile reminder that names a Left User. */
export function taskTextIsLeftUserProfileUpkeep(task, sets) {
    const type = String(task?.taskType || "").trim();
    if (type === "General Task" || type === "Project Task") return false;
    const blob = `${task?.taskName || ""} ${task?.description || ""}`;
    if (!UPKEEP_TEXT.test(blob)) return false;
    return mentionsLeftUser(task, sets);
}

export async function completeTasksForSourceActions(actionIds, detail = CLOSED_DETAIL) {
    const ids = (actionIds || []).filter(Boolean);
    if (!ids.length) return 0;
    const result = await TaskManagerTask.updateMany(
        {
            sourceDashboardActionId: { $in: ids },
            status: { $nin: ["Completed", "Cancelled", "Rejected"] },
        },
        {
            $set: { status: "Completed" },
            $push: {
                history: {
                    event: "Completed",
                    detail,
                    actorName: "System",
                    createdAt: new Date(),
                },
            },
        },
    );
    return Number(result?.modifiedCount) || 0;
}

function escapeRegex(value) {
    return String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

async function loadLeftPeople(employeeIds) {
    const query = { status: LEFT_USER_STATUS };
    if (employeeIds?.length) {
        const ids = [];
        const codes = [];
        for (const value of employeeIds) {
            const text = String(value || "").trim();
            if (!text) continue;
            if (/^[0-9a-fA-F]{24}$/.test(text)) ids.push(text);
            else codes.push(text);
        }
        const or = [];
        if (ids.length) or.push({ _id: { $in: ids } });
        if (codes.length) or.push({ employeeId: { $in: codes } });
        if (!or.length) return [];
        query.$or = or;
    }
    return EmployeeBasic.find(query).select("_id employeeId").lean();
}

async function closeOpenUpkeep(people) {
    const ids = people.map((person) => person._id).filter(Boolean);
    const idStrings = ids.map((id) => String(id));
    const codes = [...new Set(
        people.map((person) => String(person.employeeId || "").trim()).filter((code) => code.length >= 4),
    )];
    if (!ids.length && !codes.length) return { actions: 0, tasks: 0 };

    const subjectKeys = [...codes, ...idStrings];
    const or = [];
    if (ids.length) or.push({ requestId: { $in: ids } });
    if (subjectKeys.length) or.push({ subjectEmployeeId: { $in: subjectKeys } });
    if (!or.length) return { actions: 0, tasks: 0 };

    const actions = await DashboardAction.find({
        status: { $in: ["Pending", "On Hold"] },
        requestType: { $in: [...LEFT_USER_PROFILE_UPKEEP_TYPES] },
        $or: or,
    })
        .select("_id")
        .lean();

    const actionIds = actions.map((row) => row._id);
    const now = new Date();
    if (actionIds.length) {
        await DashboardAction.updateMany(
            { _id: { $in: actionIds }, status: { $in: ["Pending", "On Hold"] } },
            {
                $set: {
                    status: "Dismissed",
                    actionedDate: now,
                    comment: CLOSED_DETAIL,
                },
            },
        );
    }
    const linked = await completeTasksForSourceActions(actionIds);

    const sets = {
        ids: new Set(idStrings),
        codes: new Set(codes.map((code) => code.toUpperCase())),
    };
    let orphans = 0;
    const chunkSize = 40;
    for (let index = 0; index < codes.length; index += chunkSize) {
        const chunk = codes.slice(index, index + chunkSize);
        const pattern = chunk.map(escapeRegex).join("|");
        if (!pattern) continue;
        const rows = await TaskManagerTask.find({
            status: { $in: ["Pending", "In Progress"] },
            taskType: { $in: ["System Task", "Workflow Task", "Work Flow Task"] },
            $or: [
                { taskName: { $regex: pattern, $options: "i" } },
                { description: { $regex: pattern, $options: "i" } },
            ],
        })
            .select("_id taskName description")
            .lean();
        const matched = rows.filter((row) => taskTextIsLeftUserProfileUpkeep(row, sets)).map((row) => row._id);
        if (!matched.length) continue;
        const result = await TaskManagerTask.updateMany(
            { _id: { $in: matched }, status: { $nin: ["Completed", "Cancelled", "Rejected"] } },
            {
                $set: { status: "Completed" },
                $push: {
                    history: {
                        event: "Completed",
                        detail: CLOSED_DETAIL,
                        actorName: "System",
                        createdAt: now,
                    },
                },
            },
        );
        orphans += Number(result?.modifiedCount) || 0;
    }

    const tasks = linked + orphans;
    if (actionIds.length || tasks) {
        console.log(`[LeftUser] Closed ${actionIds.length} profile reminders and ${tasks} tasks.`);
    }
    return { actions: actionIds.length, tasks };
}

/**
 * Dismiss open profile reminders for Left Users and complete the linked tasks.
 * Pass employeeIds to limit the pass to one person (used when they are marked Left User).
 */
export async function closeLeftUserProfileUpkeep({ employeeIds = null, force = false } = {}) {
    const targeted = Array.isArray(employeeIds) && employeeIds.length > 0;
    if (!targeted) {
        if (closeFlight) return closeFlight;
        if (!force && Date.now() - closedAt < CLOSE_TTL_MS) return { actions: 0, tasks: 0, skipped: true };
        closeFlight = runClose(null)
            .finally(() => {
                closeFlight = null;
            });
        return closeFlight;
    }
    return runClose(employeeIds);
}

async function runClose(employeeIds) {
    try {
        const people = await loadLeftPeople(employeeIds);
        const result = await closeOpenUpkeep(people);
        if (!employeeIds) closedAt = Date.now();
        return result;
    } catch (error) {
        console.error("[LeftUser] Profile reminder cleanup failed:", error?.message || error);
        return { actions: 0, tasks: 0, error: error?.message || String(error) };
    }
}

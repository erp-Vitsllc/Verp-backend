import nodemailer from "nodemailer";
import DashboardAction from "../models/DashboardAction.js";
import EmailNotificationLog from "../models/EmailNotificationLog.js";
import EmployeeBasic from "../models/EmployeeBasic.js";
import TaskManagerTask from "../models/TaskManagerTask.js";
import User from "../models/User.js";
import { taskCategory, taskTitleAndDescription } from "../controllers/stats/getTaskManagerNotifications.js";
import { isEmployeeActiveForNotifications } from "./applyEmployeeLeftUserStatus.js";
import { activityTaskKey } from "./taskDuplicateKey.js";
import { noticeSkipsTaskManager } from "./taskManagerExcludedNotices.js";
import { dailyTaskSummaryEmail } from "./dailyTaskSummaryEmail.js";
import {
    classifyPendingTask,
    dubaiDateKey,
    dubaiDisplayDate,
    dubaiShortDate,
    overdueDays,
    reportingWeek,
} from "./dailyTaskSummaryDates.js";
import { emailFrontendUrl } from "./resolveFrontendBaseUrl.js";
import { zonedWallTimeToUtc } from "./scheduleDailyAtMidnight.js";
import { displayTaskType, personName, taskOpenPath } from "./taskManagerModule.js";
import { firstStoredTaskNumber } from "./taskNumber.js";

const OPEN_MANUAL = new Set(["Pending", "In Progress"]);
const OPEN_DASHBOARD = new Set(["Pending", "On Hold"]);
const CLOSED_MANUAL = new Set(["Completed", "Cancelled", "Rejected"]);

export function dailyTaskSummarySendEnabled() {
    return String(process.env.DAILY_TASK_SUMMARY_SEND || "").trim().toLowerCase() === "true";
}

export function dailySummaryDedupeKey(employeeObjectId, dateKey) {
    return `daily-task-summary|${String(employeeObjectId || "").trim()}|${String(dateKey || "").trim()}`;
}

export function companyMailAddress(employee, user) {
    const employeeMail = String(employee?.companyEmail || "").trim().toLowerCase();
    if (employeeMail.includes("@")) return employeeMail;
    const userMail = String(user?.companyEmail || "").trim().toLowerCase();
    if (userMail.includes("@")) return userMail;
    return "";
}

export function recipientIsEligible({ employee, user }) {
    if (!employee || !user) return false;
    if (!isEmployeeActiveForNotifications(employee)) return false;
    if (String(user.status || "") !== "Active") return false;
    if (user.enablePortalAccess === false) return false;
    return Boolean(companyMailAddress(employee, user));
}

function mailTransport() {
    const emailUser = process.env.EMAIL_USER || process.env.VERP_EMAIL || process.env.GMAIL_USER;
    const emailPass = process.env.EMAIL_PASS || process.env.VERP_PASS || process.env.GMAIL_PASS;
    if (!emailUser || !emailPass) return null;
    const host =
        emailUser.includes("@gmail.com") || process.env.GMAIL_USER ? "smtp.gmail.com" : "smtp.office365.com";
    return {
        from: emailUser,
        transporter: nodemailer.createTransport({
            host,
            port: 587,
            secure: false,
            auth: { user: emailUser, pass: emailPass },
        }),
    };
}

function dubaiMidnight(dateKey) {
    const [year, month, day] = String(dateKey || "").split("-").map(Number);
    return zonedWallTimeToUtc({ year, month, day, hour: 0, minute: 0, second: 0 }, "Asia/Dubai");
}

function asId(value) {
    return String(value || "").trim();
}

function isSystemAssigneeName(name) {
    const text = String(name || "").trim().toLowerCase();
    return text === "system" || text.startsWith("super user");
}

function actionMeta(extra3) {
    if (!extra3) return null;
    if (typeof extra3 === "object") return extra3;
    try {
        const parsed = JSON.parse(String(extra3));
        return parsed && typeof parsed === "object" ? parsed : null;
    } catch {
        return null;
    }
}

function adminServiceBell(action) {
    return String(action?.requestType || "") === "Vehicle Service Request"
        && Boolean(actionMeta(action.extra3)?.adminOfficerServiceTrack);
}

function dedupeSummaryActions(actions) {
    const kept = new Map();
    const dropped = new Set();
    for (const action of actions) {
        if (noticeSkipsTaskManager(action.requestType) || adminServiceBell(action)) {
            dropped.add(String(action._id));
            continue;
        }
        const key = activityTaskKey(action, { system: taskCategory(action.requestType) === "System Task" }) || String(action._id);
        const previous = kept.get(key);
        if (!previous) {
            kept.set(key, action);
            continue;
        }
        const previousTime = new Date(previous.actionedDate || previous.requestedDate || previous.createdAt || 0).getTime();
        const nextTime = new Date(action.actionedDate || action.requestedDate || action.createdAt || 0).getTime();
        const previousOpen = OPEN_DASHBOARD.has(String(previous.status || ""));
        const nextOpen = OPEN_DASHBOARD.has(String(action.status || ""));
        const nextWins = (nextOpen && !previousOpen) || (nextOpen === previousOpen && nextTime >= previousTime);
        if (nextWins) {
            dropped.add(String(previous._id));
            kept.set(key, action);
        } else {
            dropped.add(String(action._id));
        }
    }
    return { actions: [...kept.values()], dropped };
}

function manualIsClosed(row) {
    const status = String(row?.status || "");
    if (CLOSED_MANUAL.has(status)) return true;
    const saved = row?.closeRequest || {};
    return Boolean(saved.closedAt) && !saved.reviewPending;
}

function completedAt(row, action) {
    return row?.closeRequest?.closedAt
        || row?.closeRequest?.completionConfirmedAt
        || action?.actionedDate
        || row?.updatedAt
        || null;
}

function inCompletedWeek(value, weekStart, generatedAt) {
    if (!value) return false;
    const time = new Date(value).getTime();
    return time >= weekStart.getTime() && time <= generatedAt.getTime();
}

function taskLink(base, taskKey) {
    return `${base}${taskOpenPath(taskKey)}`;
}

export function buildEmployeeSummary(tasks, { todayKey, generatedAt, weekStart, baseUrl }) {
    const sections = {
        overdue: [],
        dueToday: [],
        dueTomorrow: [],
        remainingWeek: [],
        completedWeek: [],
    };
    let totalPending = 0;

    for (const task of tasks) {
        if (task.completed) {
            if (inCompletedWeek(task.completedAt, weekStart, generatedAt)) {
                sections.completedWeek.push({
                    ...task,
                    completed: true,
                    completedLabel: dubaiShortDate(task.completedAt),
                    link: taskLink(baseUrl, task.taskKey),
                });
            }
            continue;
        }
        totalPending += 1;
        const bucket = classifyPendingTask(task.dueKey, todayKey);
        if (!bucket) continue;
        sections[bucket].push({
            ...task,
            dueLabel: dubaiShortDate(task.dueDate),
            overdueDays: bucket === "overdue" ? overdueDays(task.dueKey, todayKey) : 0,
            link: taskLink(baseUrl, task.taskKey),
        });
    }

    sections.overdue.sort((left, right) => right.overdueDays - left.overdueDays || String(left.taskNumber).localeCompare(String(right.taskNumber)));
    for (const key of ["dueToday", "dueTomorrow", "remainingWeek"]) {
        sections[key].sort((left, right) => String(left.dueKey).localeCompare(String(right.dueKey)) || String(left.taskNumber).localeCompare(String(right.taskNumber)));
    }
    sections.completedWeek.sort((left, right) => new Date(right.completedAt) - new Date(left.completedAt));

    return {
        counts: {
            overdue: sections.overdue.length,
            dueToday: sections.dueToday.length,
            dueTomorrow: sections.dueTomorrow.length,
            remainingWeek: sections.remainingWeek.length,
            totalPending,
            completedWeek: sections.completedWeek.length,
        },
        sections,
    };
}

function fromManual(row, action) {
    const sourceType = String(action?.requestType || "").trim();
    const category = String(row.parentTaskKey || "").trim()
        ? "General Task"
        : (sourceType && sourceType !== "Task Manager"
            ? taskCategory(sourceType, action?.extra2 || "")
            : displayTaskType(row.taskType));
    const copy = taskTitleAndDescription({
        requestType: sourceType || row.taskType,
        extra1: action?.extra1,
        extra2: action?.extra2,
        extra3: action?.extra3,
        subjectName: action?.subjectName,
        subjectEmployeeId: action?.subjectEmployeeId,
        comment: action?.comment,
        taskName: row.taskName,
        description: row.description,
        manual: true,
    });
    const dueDate = row.completionDate || action?.requestedDate || null;
    const closed = manualIsClosed(row);
    return {
        taskKey: row.sourceDashboardActionId ? String(row.sourceDashboardActionId) : `manual-${row._id}`,
        taskNumber: firstStoredTaskNumber(action?.taskNumber, row.taskNumber),
        taskName: copy.taskName || row.taskName || "Task",
        taskType: category || "Task",
        priority: category === "System Task" ? "High" : (row.priority || "Medium"),
        dueDate,
        dueKey: dubaiDateKey(dueDate),
        completed: closed,
        completedAt: closed ? completedAt(row, action) : null,
        assigneeId: asId(row.closeRequest?.returnAssigneeId || row.assignee || action?.assignedTo),
        assigneeName: row.assigneeName || "",
        cancelled: String(row.status || "") === "Cancelled" || String(row.status || "") === "Rejected",
    };
}

function fromAction(action, overlay) {
    const category = taskCategory(action.requestType, action.extra2 || "");
    const copy = taskTitleAndDescription({
        requestType: action.requestType,
        extra1: action.extra1,
        extra2: action.extra2,
        extra3: action.extra3,
        subjectName: action.subjectName,
        subjectEmployeeId: action.subjectEmployeeId,
        comment: action.comment,
        taskName: overlay?.taskName,
        description: overlay?.description,
    });
    const dueDate = overlay?.completionDate || action.requestedDate || action.createdAt || null;
    const dashboardOpen = OPEN_DASHBOARD.has(String(action.status || ""));
    const serviceStillOpen = String(action.requestType || "") === "Vehicle Service Request" && dashboardOpen;
    const closed = serviceStillOpen ? false : (overlay ? manualIsClosed(overlay) : !dashboardOpen);
    return {
        taskKey: String(action._id),
        taskNumber: firstStoredTaskNumber(action.taskNumber, overlay?.taskNumber),
        taskName: copy.taskName || action.requestType || "Task",
        taskType: category,
        priority: category === "System Task" ? "High" : (overlay?.priority || "Medium"),
        dueDate,
        dueKey: dubaiDateKey(dueDate),
        completed: closed && String(action.status || "") !== "Rejected" && String(action.status || "") !== "Dismissed",
        completedAt: closed ? completedAt(overlay, action) : null,
        assigneeId: asId(overlay?.closeRequest?.returnAssigneeId || overlay?.assignee || action.assignedTo),
        assigneeName: overlay?.assigneeName || "",
        cancelled: String(overlay?.status || "") === "Cancelled" || String(action.status || "") === "Rejected" || String(action.status || "") === "Dismissed",
    };
}

async function loadSummaryTasks(generatedAt, weekStart) {
    const manuals = await TaskManagerTask.find({
        $or: [
            { status: { $in: [...OPEN_MANUAL] } },
            { status: "Completed", updatedAt: { $gte: weekStart } },
            { "closeRequest.closedAt": { $gte: weekStart } },
        ],
    })
        .select("taskType priority taskName description assignee assigneeEmpId assigneeName completionDate status sourceDashboardActionId closeRequest taskNumber parentTaskKey updatedAt")
        .lean();

    const actions = await DashboardAction.find({
        $or: [
            { status: { $in: [...OPEN_DASHBOARD] } },
            { status: "Approved", actionedDate: { $gte: weekStart } },
        ],
    })
        .select("assignedTo assignedToEmpId requestId requestType status subjectEmployeeId subjectName requestedDate requestedByName actionedDate extra1 extra2 extra3 createdAt taskNumber comment")
        .lean();

    const actionById = new Map(actions.map((action) => [String(action._id), action]));
    const missingSourceIds = manuals
        .map((row) => asId(row.sourceDashboardActionId))
        .filter((id) => id && !actionById.has(id));
    if (missingSourceIds.length) {
        const extra = await DashboardAction.find({ _id: { $in: missingSourceIds } })
            .select("assignedTo assignedToEmpId requestId requestType status subjectEmployeeId subjectName requestedDate requestedByName actionedDate extra1 extra2 extra3 createdAt taskNumber comment")
            .lean();
        for (const action of extra) actionById.set(String(action._id), action);
    }

    const deduped = dedupeSummaryActions([...actionById.values()]);
    const keptActionIds = new Set(deduped.actions.map((action) => String(action._id)));

    const overlayByAction = new Map();
    const coveredActions = new Set();
    const coveredManualIds = new Set();
    const tasks = [];

    for (const row of manuals) {
        const sourceId = asId(row.sourceDashboardActionId);
        const action = sourceId ? actionById.get(sourceId) : null;
        if (sourceId && (deduped.dropped.has(sourceId) || !keptActionIds.has(sourceId))) continue;
        if (sourceId) {
            overlayByAction.set(sourceId, row);
            coveredActions.add(sourceId);
        }
        coveredManualIds.add(String(row._id));
        const task = fromManual(row, action);
        if (task.cancelled) continue;
        if (!task.completed && !OPEN_MANUAL.has(String(row.status || "")) && !(row.closeRequest?.reviewPending)) continue;
        if (task.completed && !inCompletedWeek(task.completedAt, weekStart, generatedAt)) continue;
        tasks.push(task);
    }

    for (const action of deduped.actions) {
        const actionId = String(action._id);
        if (coveredActions.has(actionId)) continue;
        if (String(action.requestType || "") === "Task Manager" && coveredManualIds.has(String(action.requestId || ""))) continue;
        const overlay = overlayByAction.get(actionId) || null;
        const task = fromAction(action, overlay);
        if (task.cancelled) continue;
        if (task.completed && !inCompletedWeek(task.completedAt, weekStart, generatedAt)) continue;
        tasks.push(task);
    }

    return tasks;
}

async function loadRecipients(assigneeIds) {
    const employees = await EmployeeBasic.find({ _id: { $in: assigneeIds } })
        .select("firstName lastName employeeId companyEmail status profileStatus")
        .lean();
    const codes = employees.map((row) => String(row.employeeId || "").trim()).filter(Boolean);
    const users = codes.length
        ? await User.find({ employeeId: { $in: codes } }).select("employeeId status enablePortalAccess companyEmail name").lean()
        : [];
    const userByCode = new Map(users.map((user) => [String(user.employeeId || "").trim(), user]));
    const recipients = new Map();
    for (const employee of employees) {
        const user = userByCode.get(String(employee.employeeId || "").trim());
        if (!recipientIsEligible({ employee, user })) continue;
        recipients.set(String(employee._id), {
            employee,
            user,
            email: companyMailAddress(employee, user),
            name: personName(employee) || user?.name || "there",
        });
    }
    return recipients;
}

async function reserveSend(dedupeKey, recordId) {
    try {
        await EmailNotificationLog.create({
            dedupeKey,
            module: "Task Manager",
            emailType: "Daily Task Summary",
            recordId,
            metadata: { status: "reserved" },
        });
        return true;
    } catch (error) {
        if (error?.code === 11000) return false;
        throw error;
    }
}

async function releaseReservation(dedupeKey) {
    await EmailNotificationLog.deleteOne({ dedupeKey, "metadata.status": "reserved" });
}

export async function processDailyTaskSummary({ send = false, now = new Date() } = {}) {
    const generatedAt = now instanceof Date ? now : new Date(now);
    const todayKey = dubaiDateKey(generatedAt);
    const week = reportingWeek(todayKey);
    const weekStart = dubaiMidnight(week.monday);
    const baseUrl = emailFrontendUrl();
    const dateLabel = dubaiDisplayDate(generatedAt);
    const weekLabel = `${dubaiShortDate(dubaiMidnight(week.monday))} – ${dubaiShortDate(dubaiMidnight(week.saturday))}`;
    const tasks = await loadSummaryTasks(generatedAt, weekStart);
    const byAssignee = new Map();

    for (const task of tasks) {
        if (!task.assigneeId || isSystemAssigneeName(task.assigneeName)) continue;
        if (!byAssignee.has(task.assigneeId)) byAssignee.set(task.assigneeId, []);
        byAssignee.get(task.assigneeId).push(task);
    }

    const recipients = await loadRecipients([...byAssignee.keys()]);
    const mail = send ? mailTransport() : null;
    const results = [];

    for (const [assigneeId, assigneeTasks] of byAssignee.entries()) {
        const recipient = recipients.get(assigneeId);
        if (!recipient) {
            results.push({ assigneeId, skipped: "not_user_or_company_mail", taskCount: assigneeTasks.length });
            continue;
        }
        const summary = buildEmployeeSummary(assigneeTasks, { todayKey, generatedAt, weekStart, baseUrl });
        if (!summary.counts.totalPending && !summary.counts.completedWeek) {
            results.push({ assigneeId, skipped: "no_tasks", email: recipient.email });
            continue;
        }
        const card = dailyTaskSummaryEmail({
            employeeName: recipient.name,
            dateLabel,
            weekLabel,
            counts: summary.counts,
            sections: summary.sections,
            dashboardLink: `${baseUrl}/task-manager`,
        });
        const dedupeKey = dailySummaryDedupeKey(assigneeId, todayKey);
        if (!send) {
            results.push({
                assigneeId,
                name: recipient.name,
                email: recipient.email,
                subject: card.subject,
                counts: summary.counts,
                dryRun: true,
                html: card.html,
            });
            continue;
        }
        if (!mail) {
            results.push({ assigneeId, skipped: "no_mail_transport", email: recipient.email });
            continue;
        }
        const reserved = await reserveSend(dedupeKey, assigneeId);
        if (!reserved) {
            results.push({ assigneeId, skipped: "duplicate", email: recipient.email });
            continue;
        }
        try {
            await mail.transporter.sendMail({
                from: mail.from,
                to: recipient.email,
                subject: card.subject,
                html: card.html,
            });
            await EmailNotificationLog.updateOne(
                { dedupeKey },
                {
                    $set: {
                        from: mail.from,
                        to: [recipient.email],
                        subject: card.subject,
                        html: card.html,
                        sentAt: new Date(),
                        metadata: { status: "sent", dateKey: todayKey, counts: summary.counts },
                    },
                },
            );
            results.push({ assigneeId, sent: true, email: recipient.email, subject: card.subject, counts: summary.counts });
        } catch (error) {
            await releaseReservation(dedupeKey);
            results.push({ assigneeId, sent: false, email: recipient.email, error: error?.message || String(error) });
        }
    }

    const sent = results.filter((row) => row.sent).length;
    const dryRun = results.filter((row) => row.dryRun).length;
    const skipped = results.filter((row) => row.skipped).length;
    console.log(`[DailyTaskSummary] ${todayKey} send=${Boolean(send)} prepared=${dryRun} sent=${sent} skipped=${skipped}`);
    return { todayKey, week, results, sent, dryRun, skipped };
}

export async function runScheduledDailyTaskSummary() {
    const send = dailyTaskSummarySendEnabled();
    return processDailyTaskSummary({ send });
}

import Company from "../../models/Company.js";
import DashboardAction from "../../models/DashboardAction.js";
import EmailNotificationLog from "../../models/EmailNotificationLog.js";
import Payment from "../../models/Payment.js";
import AssetHistory from "../../models/AssetHistory.js";
import AssetItem from "../../models/AssetItem.js";
import Attendance from "../../models/Attendance.js";
import AttendanceChangeRequest from "../../models/AttendanceChangeRequest.js";
import { attendanceFactsByActionId } from "../../utils/loadAttendanceTaskFacts.js";
import { billItemsByRequestId } from "../inventory/stockApproval.js";
import { activeProjectCoordinator, isWorkOrderRequestType } from "../../utils/employeeWorkflowTask.js";
import { syncExcessKmReviewFromTask } from "../../utils/vehicleExcessKmReview.js";
import { projectTaskCompletionMessage } from "../../utils/workOrderProjectCompletion.js";
import { workOrderNoInText } from "../../utils/workOrderNumber.js";
import { workOrderLabels } from "../../utils/workOrderProjectNames.js";
import { isAttendanceTaskType } from "../../utils/attendanceTaskCopy.js";
import { isLeaveAttendanceTaskType } from "../../utils/ensureRequestTask.js";
import { alignOpenLeaveAttendanceAssignees } from "../../utils/ensureOpenLeaveAttendanceTasks.js";
import EmployeeBasic from "../../models/EmployeeBasic.js";
import User from "../../models/User.js";
import EmployeeHubRequest from "../../models/EmployeeHubRequest.js";
import Fine from "../../models/Fine.js";
import Loan from "../../models/Loan.js";
import Reward from "../../models/Reward.js";
import TaskManagerTask from "../../models/TaskManagerTask.js";
import { deleteDashboardActionsForVehicleService } from "../../utils/cleanupAssetDashboardActions.js";
import { evaluateSourceTaskCompletion } from "../../utils/sourceTaskCompletion.js";
import { firstStoredTaskNumber } from "../../utils/taskNumber.js";
import { rememberFinishedPeople } from "../../utils/taskActionTracks.js";
import { claimFreshTaskNumber, oneTaskNumber } from "../../utils/taskNumberStore.js";
import { TASK_MANAGER_ASSIGNEE_MESSAGE, isTaskManagerWebEmployee } from "../../utils/taskManagerEmployee.js";
import { releaseCompletedTaskFromNotificationBars } from "../../utils/completeFinishedSystemWorkflowTasks.js";
import { alignDecidedGeneralHubTasks, applyHubDecisionToTask } from "../../utils/alignDecidedGeneralHubTasks.js";
import { withdrawPendingSalaryEnrollment } from "../../utils/salaryEnrollmentApprovalNotify.js";
import { getDepartmentHOD } from "../../utils/getDepartmentHOD.js";
import { realignVehicleServiceTask, vehicleServiceStepDepartment } from "../../utils/vehicleServiceFlowTask.js";
import { getSignedFileUrl, uploadDocumentToS3 } from "../../utils/s3Upload.js";
import { emailFrontendUrl } from "../../utils/resolveFrontendBaseUrl.js";
import { AUTOMATED_WHATSAPP, sendAutomatedWhatsApp } from "../../utils/whatsappAutomation.js";
import { resolveEmployeeWhatsAppPhone } from "../../utils/sendToolsAssetWhatsAppReport.js";
import {
    docTypeFromLabel,
    documentLabelFromExpiryText,
    emailBelongsToDocumentExpiry,
    emailBelongsToVehicleService,
    emailShownOnVehicleServiceTask,
    attachStoredEmailsToAction,
    findEmailsForTask,
    serviceTypeFromTaskText,
} from "../../utils/emailDispatch.js";
import { resolveEmployeeEmailWithReporteeLoaded } from "../../utils/resolveEmployeeEmail.js";
import {
    alignOpenFineDashboardRows,
    statusShownOnList,
    taskCategory as categoryFromRequestType,
    displayRequesterName,
    preferRequesterName,
    sourceRequesterNameMap,
    taskTitleAndDescription,
    vehicleDisplayById,
    vehicleDisplayFor,
    viewerMaySeeAllNotifications,
    collapseOpenDuplicatesOf,
} from "./getTaskManagerNotifications.js";
import { dismissModuleBarShares, shareReassignedModuleNotifications } from "../../utils/moduleBarShare.js";
import {
    accessPathFor,
    canonicalTaskType,
    isManualTaskType,
    contactCard,
    displayTaskType,
    isObjectId,
    loadPeopleDetails,
    moduleForExpiryOwner,
    moduleForRequestType,
    moduleForText,
    peopleIndex,
    personName,
    isGeneralHubRequestType,
    resolveTaskViewer,
    closeReassignmentNotices,
    deleteReassignmentNotices,
    promoteDueTaskCompletions,
    publishReassignmentNotices,
    sendTaskActivityEmail,
    sendTaskReassignedEmail,
    reassignmentAssignees,
    syncManualTaskNotification,
    completionAwaitingApproval,
    presentRejectionUpdate,
    rejectionWorkUpdateText,
    taskEditAndReassignAccess,
    taskOpenPath,
    upsertTaskNotice,
    viewerCanReassign,
} from "../../utils/taskManagerModule.js";
import { assigneeBlocksDelete, recordIsFinishedForDelete, requesterMayDeleteCategory } from "../../utils/taskDeleteAccess.js";
import { taskAllowsDateChange, taskAllowsManualClose, taskAllowsManualReassign } from "../../utils/taskPolicy.js";
import { adminDeletedTaskEmail } from "../../utils/adminDeletedTaskEmail.js";
import { taskAssignmentEmail } from "../../utils/taskAssignmentEmail.js";
import { isSystemOrWorkflowTask, superUserRejectsImmediately } from "../../utils/taskRejectAccess.js";
import { canDecideDateChange, dateChangeActorRole, dateChangeMailTargets } from "../../utils/taskDateChange.js";
import { purgePendingCopiesOf } from "../../utils/deletedTaskNotice.js";
import { attachHoldSteps } from "../../utils/taskWaitingSteps.js";
import { buildActionTracks, markReassignmentEmails, parseReassignment, reassignmentWorkText } from "../../utils/taskActionTracks.js";
import { serviceIdFromExtra3, vehicleServiceAssignmentEvents, vehicleServiceHistorySources } from "../../utils/vehicleServiceTaskHistory.js";
import { originalVehicleServiceRequester } from "../../utils/vehicleServiceNotificationCopy.js";

const DUBAI_DATE = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Dubai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
});

function dubaiDateKey(value) {
    const date = value instanceof Date ? value : new Date(value);
    if (!value || Number.isNaN(date.getTime())) return "";
    return DUBAI_DATE.format(date);
}

function isGeneralTask(task, action = null) {
    if (String(task?.parentTaskKey || "").trim()) return true;
    if (String(task?.taskType || "").trim() === "Project Task") return false;
    if (isManualTaskType(task?.taskType)) return true;
    if (String(task?.taskType || "").trim() === "General Task") return true;
    if (action && categoryFromRequestType(action.requestType, action.extra2 || "") === "General Task") return true;
    return Boolean(task && !action && !task.sourceDashboardActionId && !String(task.taskType || "").trim());
}

function detailDisplayStatus(task, action, manual) {
    const requested = manual ? task?.createdAt : (action?.requestedDate || action?.createdAt || task?.createdAt);
    return statusShownOnList({
        dashboardStatus: manual ? task?.status : action?.status,
        requestType: manual ? "" : action?.requestType,
        requestedKey: dubaiDateKey(requested),
        todayKey: dubaiDateKey(new Date()),
        dueDate: task?.completionDate || action?.requestedDate || requested,
        taskType: task?.taskType,
        category: isGeneralTask(task, action) ? "General Task" : "",
        closeRequest: task?.closeRequest,
        storedStatus: task?.status,
        manual: Boolean(manual),
        generalReview: Boolean(manual) && (isManualTaskType(task?.taskType) || isGeneralTask(task, action)),
    });
}

const PRIORITIES = new Set(["High", "Medium", "Low"]);
const STATUSES = new Set(["Pending", "In Progress", "Completed", "Cancelled", "Rejected"]);

function parseCompletionDate(value) {
    const text = String(value || "").trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) return null;
    const date = new Date(`${text}T12:00:00+04:00`);
    return Number.isNaN(date.getTime()) ? null : date;
}

const READABLE_DATE = new Intl.DateTimeFormat("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
    timeZone: "Asia/Dubai",
});

function readableDate(value) {
    const date = value instanceof Date ? value : new Date(value);
    if (!value || Number.isNaN(date.getTime())) return "";
    return READABLE_DATE.format(date);
}

function shownCompletionDate(task, action) {
    if (task && !task.isNew && task.completionDate) return task.completionDate;
    return action?.actionedDate || action?.requestedDate || task?.completionDate || null;
}

/** The first completion date stays put. Later dates replace the active completion date. */
function applyChangedCompletionDate(task, nextDate, shownDate) {
    const current = shownDate || task?.completionDate || null;
    const nextKey = dubaiDateKey(nextDate);
    const currentKey = dubaiDateKey(current);
    if (!nextKey || nextKey === currentKey) {
        if (task?.isNew && current) task.completionDate = current;
        return { changed: false };
    }
    if (!task.originalCompletionDate && current) {
        task.originalCompletionDate = current instanceof Date ? current : new Date(current);
    }
    const originalKey = dubaiDateKey(task.originalCompletionDate);
    if (originalKey && originalKey === nextKey) {
        task.completionDate = task.originalCompletionDate;
        task.originalCompletionDate = null;
    } else {
        task.completionDate = nextDate;
    }
    return {
        changed: true,
        fromLabel: readableDate(current),
        toLabel: readableDate(nextDate),
    };
}

function historyEntry(event, detail, actorName) {
    return { event, detail, actorName, createdAt: new Date() };
}

const RELATED_LABELS = {
    leave: "Leave Management",
    attendance: "Attendance",
    fine: "Fine Management",
    loan: "Loan and Advance",
    salary: "Salary",
    reward: "Reward",
    vehicle: "Vehicle",
    utility: "Utility Bills",
    tools: "Tools Asset",
    payment: "Payments",
    company: "Company",
    employees: "Employees",
    general: "Task Manager",
};

function relatedLabel(moduleName, fallback) {
    return RELATED_LABELS[moduleName] || fallback || "Task Manager";
}

function escapeHtml(value) {
    return String(value || "")
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;");
}

function taskActionMail({
    hello,
    lines = [],
    taskName,
    description,
    link,
    taskNumber = "",
    taskType = "",
    taskOwner = "",
    assignedBy = "",
    assignedTo = "",
    dueDate = "",
    status = "Pending",
    action = "",
    actorName = "",
    recipientName = "",
    priority = "",
    createdBy = "",
    items = [],
    subject = "",
    eventDescription = "",
} = {}) {
    const eventText = String(eventDescription || "").trim() || lines.filter(Boolean).join("\n");
    const creationMail = !String(action || "").trim() || action === "newTask" || action === "newSubTask";
    return taskAssignmentEmail({
        action,
        heading: "Task Notification",
        taskNumber,
        status,
        taskName,
        description: creationMail ? description : eventText,
        taskType,
        taskOwner,
        createdBy: createdBy || taskOwner,
        assignedBy: assignedBy || actorName || hello,
        assignedTo: assignedTo || recipientName,
        actorName: actorName || assignedBy || hello,
        recipientName: recipientName || assignedTo || hello,
        dueDate,
        priority,
        remarks: creationMail ? "" : eventText,
        items,
        link,
        requiredAction: creationMail
            ? (eventText || "Open the task in the ERP and take the required action.")
            : eventText,
        subject,
    });
}

function taskActionHtml(options) {
    return taskActionMail(options).html;
}

function readDescription(body) {
    const text = String(body?.description || body?.reason || "").trim();
    if (!text) return { error: "Description is required." };
    if (text.length > 500) return { error: "Description must be 500 characters or less." };
    return { text };
}

async function storeTaskAttachments(files) {
    const storedFiles = [];
    const attachments = Array.isArray(files) ? files : [];
    for (const file of attachments) {
        const data = String(file?.data || "");
        const name = String(file?.name || "attachment").trim() || "attachment";
        if (!data) continue;
        const uploaded = await uploadDocumentToS3(data, "task-manager", name, "raw");
        storedFiles.push({ fileName: name, key: uploaded.publicId || "", url: uploaded.url || "" });
    }
    return storedFiles;
}

async function mailEmployee(emp, { subject, html, recordId, emailType }) {
    if (!emp) return { sent: false };
    const resolved = await resolveEmployeeEmailWithReporteeLoaded(emp);
    const to = String(resolved?.email || "").trim();
    if (!to) return { sent: false };
    return sendTaskActivityEmail({ to: [to], subject, html, recordId, emailType });
}

async function businessEmail(emp) {
    if (!emp) return "";
    const resolved = await resolveEmployeeEmailWithReporteeLoaded(emp);
    return String(resolved?.email || "").trim();
}

/** Assignee and requester both get every task email. Mentioned people are added. */
async function taskRecipientEmails(task, extraPeople = []) {
    const assignee = isObjectId(task?.assignee) ? await findAssignee(String(task.assignee)) : null;
    const requester = await resolveTaskRequesterEmployee(task);
    const emails = [];
    for (const person of [assignee, requester, ...extraPeople]) {
        const email = await businessEmail(person);
        if (email) emails.push(email);
    }
    return {
        to: [...new Set(emails)],
        assignee,
        requester,
        assigneeName: task?.assigneeName || personName(assignee),
        requesterName: task?.requestedByName || personName(requester),
    };
}

async function emailTaskHistory(task, { event, detail, actorName }) {
    const audience = await taskRecipientEmails(task);
    if (!audience.to.length) return { sent: false };
    const taskKey = task?.sourceDashboardActionId ? String(task.sourceDashboardActionId) : `manual-${task?._id || ""}`;
    const link = `${emailFrontendUrl()}/task-manager/${encodeURIComponent(taskKey)}`;
    const action = String(task?.status || "") === "Cancelled" ? "cancelled" : "edited";
    const card = taskActionMail({
        action,
        actorName,
        recipientName: audience.assigneeName || audience.requesterName,
        lines: [`${actorName || "Someone"} — ${detail || event}`],
        taskName: task?.taskName,
        taskNumber: task?.taskNumber,
        description: task?.description,
        taskType: task?.taskType,
        priority: task?.priority,
        dueDate: task?.completionDate,
        assignedTo: task?.assigneeName,
        assignedBy: task?.requestedByName,
        createdBy: task?.requestedByName,
        status: task?.status,
        link,
    });
    try {
        return await sendTaskActivityEmail({
            to: audience.to,
            subject: card.subject,
            html: card.html,
            recordId: String(task?.sourceDashboardActionId || task?._id || ""),
            emailType: `Task ${event}`,
        });
    } catch (error) {
        console.error("Task history email failed:", error);
        return { sent: false };
    }
}

function sanitizeComment(value) {
    return String(value || "")
        .replace(/<(?!\/?(b|strong|i|em|br)\b)[^>]*>/gi, "")
        .replace(/javascript:/gi, "")
        .trim();
}

function plainText(value) {
    return String(value || "")
        .replace(/<br\s*\/?>/gi, " ")
        .replace(/<[^>]+>/g, "")
        .trim();
}

async function authorRoleFor(viewer) {
    if (!isObjectId(viewer?.employeeObjectId)) return "";
    const emp = await EmployeeBasic.findById(viewer.employeeObjectId).select("designation").lean();
    return emp?.designation || "";
}

async function notifyParties(task, { notifyKind, subject, html }) {
    const settings = task?.notifications || {};
    const enabled = notifyKind === "comment" ? settings.comment !== false : settings.workUpdate !== false;
    const result = {
        emailSent: false,
        assigneeNotified: false,
        requesterNotified: false,
        assigneeName: task?.assigneeName || "",
        requesterName: task?.requestedByName || "",
    };
    if (!enabled) return result;
    const audience = await taskRecipientEmails(task);
    if (!result.assigneeName) result.assigneeName = audience.assigneeName;
    if (!result.requesterName) result.requesterName = audience.requesterName;
    const to = audience.to;
    if (!to.length) return result;
    try {
        const sent = await sendTaskActivityEmail({
            to,
            subject,
            html,
            recordId: String(task?.sourceDashboardActionId || task?._id || ""),
            emailType: notifyKind === "comment" ? "Task comment" : "Task update",
        });
        result.emailSent = Boolean(sent.sent);
        if (result.emailSent) {
            result.assigneeNotified = Boolean(audience.assignee);
            result.requesterNotified = Boolean(audience.requester);
        }
    } catch (error) {
        console.error("Task activity email failed:", error);
    }
    return result;
}

async function pushWorkUpdate(task, entry, preparedMail = null) {
    const updateCard = taskActionMail({
        action: String(task?.status || "") === "Cancelled" ? "cancelled" : "workUpdate",
        actorName: entry.authorName,
        recipientName: task?.assigneeName || task?.requestedByName,
        lines: [entry.text],
        eventDescription: entry.text,
        items: (entry.attachments || []).map((file) => file.fileName).filter(Boolean),
        taskName: task.taskName,
        taskNumber: task.taskNumber,
        description: task.description,
        taskType: task.taskType,
        priority: task.priority,
        dueDate: task.completionDate,
        assignedTo: task.assigneeName,
        assignedBy: task.requestedByName,
        createdBy: task.requestedByName,
        status: task.status,
    });
    const mail = preparedMail || await notifyParties(task, {
        notifyKind: "workUpdate",
        subject: updateCard.subject,
        html: updateCard.html,
    });
    task.updates = task.updates || [];
    task.updates.push({ ...entry, ...mail, createdAt: new Date() });
}

async function notifyWorkUpdateAudience(task, { text, authorName, mentionIds, accessPath, items = [] }) {
    const settings = task?.notifications || {};
    const result = {
        emailSent: false,
        assigneeNotified: false,
        requesterNotified: false,
        assigneeName: task?.assigneeName || "",
        requesterName: task?.requestedByName || "",
    };
    if (settings.workUpdate === false) return result;
    const ids = [...new Set((Array.isArray(mentionIds) ? mentionIds : []).map((id) => String(id || "")).filter(isObjectId))];
    const mentioned = ids.length
        ? await EmployeeBasic.find({ _id: { $in: ids }, status: { $ne: "Left User" } })
            .select("firstName lastName companyEmail workEmail primaryReportee status")
            .lean()
        : [];
    const audience = await taskRecipientEmails(task, mentioned);
    if (!result.assigneeName) result.assigneeName = audience.assigneeName;
    if (!result.requesterName) result.requesterName = audience.requesterName;
    const to = audience.to;
    if (!to.length) return result;
    const taskKey = task?.sourceDashboardActionId ? String(task.sourceDashboardActionId) : `manual-${task?._id || ""}`;
    const taskLink = `${emailFrontendUrl()}/task-manager/${encodeURIComponent(taskKey)}`;
    const card = taskActionMail({
        action: "workUpdate",
        actorName: authorName,
        recipientName: audience.requesterName || audience.assigneeName,
        lines: [`${authorName || "Someone"} added a work update.`, text],
        eventDescription: text,
        items,
        taskName: task.taskName,
        taskNumber: task.taskNumber,
        description: task.description,
        taskType: task.taskType,
        priority: task.priority,
        dueDate: task.completionDate,
        assignedTo: task.assigneeName,
        assignedBy: task.requestedByName,
        createdBy: task.requestedByName,
        status: task.status,
        link: taskLink,
    });
    try {
        const sent = await sendTaskActivityEmail({
            to,
            subject: card.subject,
            recordId: String(task?.sourceDashboardActionId || task?._id || ""),
            emailType: "Work update",
            html: card.html,
        });
        result.emailSent = Boolean(sent.sent);
        result.assigneeNotified = Boolean(result.emailSent && audience.assignee);
        result.requesterNotified = Boolean(result.emailSent && audience.requester);
    } catch (error) {
        console.error("Task work update email failed:", error);
    }
    return result;
}

async function denyUnlessViewer(req, res) {
    if (await viewerMaySeeAllNotifications(req)) return true;
    res.status(403).json({ message: "Access denied. HRM view permission is required." });
    return false;
}

async function targetFromTask(task, preferredAction = null) {
    if (!task) return null;
    let source = preferredAction && preferredAction.requestType !== "Task Manager" ? preferredAction : null;
    if (!source && isObjectId(task.sourceDashboardActionId)) {
        const found = await DashboardAction.findById(task.sourceDashboardActionId);
        if (found && found.requestType !== "Task Manager") source = found;
    }
    if (source) return { kind: "dashboard", task, action: source };
    return { kind: "manual", task, action: null };
}

async function taskByStoredKey(taskKey) {
    const raw = decodeURIComponent(String(taskKey || "")).trim();
    if (!raw) return null;
    const manualId = raw.startsWith("manual-") ? raw.slice("manual-".length) : "";
    if (manualId && isObjectId(manualId)) return TaskManagerTask.findById(manualId);
    if (!isObjectId(raw)) return null;
    return (
        (await TaskManagerTask.findOne({ sourceDashboardActionId: raw }))
        || (await TaskManagerTask.findById(raw))
        || (await TaskManagerTask.findOne({ "closeRequest.reassignmentNotices.requestId": raw }))
    );
}

async function taskFromReassignmentNotice(raw) {
    const key = String(raw || "").trim();
    if (!key) return null;
    const clauses = [];
    if (isObjectId(key)) {
        clauses.push({ _id: key }, { requestId: key });
    }
    const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    clauses.push({ extra3: new RegExp(`"(?:taskKey|taskManagerId)":"${escaped}"`) });
    const notice = await DashboardAction.findOne({
        requestType: "Task Manager",
        $or: clauses,
    }).select("extra3").lean();
    if (!notice) return null;
    const meta = readMeta(notice.extra3);
    const candidates = [meta.taskManagerId, meta.taskKey]
        .map((value) => String(value || "").trim())
        .filter((value) => value && value !== key);
    for (const candidate of candidates) {
        const task = await taskByStoredKey(candidate);
        if (task) return task;
    }
    return null;
}

async function loadTarget(taskKey) {
    const raw = decodeURIComponent(String(taskKey || ""));
    const manualId = raw.startsWith("manual-") ? raw.slice("manual-".length) : "";
    if (manualId && isObjectId(manualId)) {
        return targetFromTask(await TaskManagerTask.findById(manualId));
    }
    if (!isObjectId(raw)) return null;
    const action = await DashboardAction.findById(raw);
    if (action?.requestType === "Task Manager" && action.requestId) {
        const linked = await TaskManagerTask.findById(action.requestId);
        if (linked && !linked.sourceDashboardActionId) return { kind: "manual", task: linked, action };
    }
    if (action?.requestType === "Task Manager") {
        const meta = readMeta(action.extra3);
        const storedKey = String(meta.taskKey || "").trim();
        const linked = await taskByStoredKey(meta.taskManagerId || (storedKey && storedKey !== raw ? storedKey : ""));
        if (linked) return targetFromTask(linked);
        if (isObjectId(action.requestId)) {
            const byRequest = await TaskManagerTask.findById(action.requestId);
            if (byRequest) return targetFromTask(byRequest);
        }
        const recovered = await taskFromReassignmentNotice(raw);
        if (recovered) return targetFromTask(recovered);
        return null;
    }
    const overlay = await TaskManagerTask.findOne({ sourceDashboardActionId: raw });
    if (overlay) return targetFromTask(overlay, action);
    const byNotice = await TaskManagerTask.findOne({ "closeRequest.reassignmentNotices.requestId": raw });
    if (byNotice) return targetFromTask(byNotice);
    if (action) return { kind: "dashboard", task: null, action };
    const byId = await TaskManagerTask.findById(raw);
    if (byId) return targetFromTask(byId);
    const recovered = await taskFromReassignmentNotice(raw);
    if (recovered) return targetFromTask(recovered);
    return null;
}

function viewerIsCurrentAssignee(viewer, current) {
    const assigneeId = String(current?.assigneeId || "");
    if (assigneeId && viewer?.employeeObjectId && assigneeId === String(viewer.employeeObjectId)) return true;
    if (assigneeId && viewer?.userId && assigneeId === String(viewer.userId)) return true;
    const code = String(current?.assigneeEmpId || "").trim().toLowerCase();
    if (code && viewer?.employeeId && code === String(viewer.employeeId).trim().toLowerCase()) return true;
    const viewerName = personBaseName(viewer?.name).toLowerCase();
    const assigneeName = personBaseName(current?.assigneeName).toLowerCase();
    return Boolean(viewerName && assigneeName && viewerName === assigneeName);
}

async function nameOfAssignee(current, fallback = "") {
    const person = isObjectId(current?.assigneeId) ? await findAssignee(current.assigneeId) : null;
    return personName(person) || String(fallback || "").trim();
}

const SILENT_MAIL = {
    emailSent: false,
    assigneeNotified: false,
    requesterNotified: false,
    assigneeName: "",
    requesterName: "",
};

function closeSnapshot(task) {
    const saved = task?.closeRequest?.toObject ? task.closeRequest.toObject() : (task?.closeRequest || {});
    return { ...saved };
}

function rememberOriginalAssignee(task, current, previousName) {
    if (!task) return;
    const saved = closeSnapshot(task);
    if (saved.originalAssigneeId || saved.originalAssigneeName) {
        if (saved.reassignmentReleased) {
            task.closeRequest = { ...saved, reassignmentReleased: false };
            task.markModified("closeRequest");
        }
        return;
    }
    task.closeRequest = {
        ...saved,
        originalAssigneeId: isObjectId(current?.assigneeId) ? current.assigneeId : null,
        originalAssigneeEmpId: current?.assigneeEmpId || "",
        originalAssigneeName: previousName || "",
    };
    task.markModified("closeRequest");
}

function clearPendingCompletion(task) {
    if (!task?.closeRequest?.completionRequestedAt && !task?.closeRequest?.completionNote && !task?.closeRequest?.completesAt) return;
    const saved = closeSnapshot(task);
    task.closeRequest = {
        ...saved,
        completionRequestedAt: null,
        completionRequestedById: null,
        completionRequestedByName: "",
        completionNote: "",
        completionConfirmedAt: null,
        completesAt: null,
    };
    task.markModified("closeRequest");
}

/** Reassignment takes the task off the requester's review and puts it on the selected employee. */
function giveTaskToAssignee(task) {
    if (!task) return;
    const saved = closeSnapshot(task);
    task.closeRequest = {
        ...saved,
        assigneeCleared: false,
        reassignmentReleased: false,
        reviewPending: false,
        reviewReturned: false,
        reviewAccepted: false,
        reviewNote: "",
        completionRequestedAt: null,
        completionRequestedById: null,
        completionRequestedByName: "",
        completionNote: "",
        completionConfirmedAt: null,
        completesAt: null,
        returnAssigneeId: null,
        returnAssigneeEmpId: "",
        returnAssigneeName: "",
    };
    task.markModified("closeRequest");
}

/**
 * Older reassignments emailed the employee but left reviewPending set,
 * so the page still said "Waiting for" the requester and hid the assignee.
 */
async function releaseReviewLeftByReassignment(task) {
    if (!task?.save || !task.closeRequest?.reviewPending) return false;
    if (["Completed", "Cancelled", "Rejected"].includes(String(task.status || ""))) return false;
    const reviewAt = new Date(task.closeRequest.completionRequestedAt || 0).getTime();
    if (!reviewAt) return false;
    const later = [...(task.history || []), ...(task.updates || [])].some((item) => {
        const kind = String(item?.event || item?.kind || item?.badge || "");
        if (kind !== "Reassigned") return false;
        const at = new Date(item.createdAt || 0).getTime();
        return at >= reviewAt;
    });
    if (!later) return false;
    if (!task.assignee && !String(task.assigneeName || "").trim()) return false;
    giveTaskToAssignee(task);
    await task.save();
    return true;
}

/** Super-user reject on a system or workflow task. The status becomes Rejected. */
function applyFinalRejection(task) {
    const saved = closeSnapshot(task);
    task.status = "Rejected";
    task.closeRequest = {
        ...saved,
        reviewPending: false,
        reviewReturned: false,
        completionRequestedAt: null,
        completionRequestedById: null,
        completionRequestedByName: "",
        completionNote: "",
        completionConfirmedAt: null,
        completesAt: null,
    };
    task.markModified("closeRequest");
}

function taskWasReassigned(task) {
    if (task?.closeRequest?.originalAssigneeName || task?.closeRequest?.originalAssigneeId) return true;
    return (task?.history || []).some((item) => item?.event === "Reassigned");
}

function captureStageBeforeClose(task) {
    const saved = closeSnapshot(task);
    return {
        status: String(task?.status || "Pending"),
        assigneeId: task?.assignee || null,
        assigneeEmpId: task?.assigneeEmpId || "",
        assigneeName: task?.assigneeName || "",
        completionRequestedAt: saved.completionRequestedAt || null,
        completionRequestedById: saved.completionRequestedById || null,
        completionRequestedByName: saved.completionRequestedByName || "",
        completionNote: saved.completionNote || "",
        reassignmentReleased: Boolean(saved.reassignmentReleased),
        reviewPending: Boolean(saved.reviewPending),
        reviewReturned: Boolean(saved.reviewReturned),
        returnAssigneeId: saved.returnAssigneeId || null,
        returnAssigneeEmpId: saved.returnAssigneeEmpId || "",
        returnAssigneeName: saved.returnAssigneeName || "",
    };
}

function emptyStageBeforeClose() {
    return {
        status: "",
        assigneeId: null,
        assigneeEmpId: "",
        assigneeName: "",
        completionRequestedAt: null,
        completionRequestedById: null,
        completionRequestedByName: "",
        completionNote: "",
        reassignmentReleased: false,
        reviewPending: false,
        reviewReturned: false,
        returnAssigneeId: null,
        returnAssigneeEmpId: "",
        returnAssigneeName: "",
    };
}

function taskCountsAsGeneral(task, action = null) {
    return isGeneralTask(task, action);
}

function stageWasSaved(stage) {
    return Boolean(stage && (stage.assigneeId || String(stage.assigneeName || "").trim()));
}

/** A closed reassigned task belongs to the original assignee alone. */
async function giveTaskBackToOriginalAssignee(task, target, actorName = "") {
    if (!task || !taskWasReassigned(task)) return false;
    const original = await resolveOriginalAssignee(task);
    const originalName = personName(original) || String(task.closeRequest?.originalAssigneeName || "").trim();
    if (!originalName) return false;
    const sameName = personBaseName(task.assigneeName).toLowerCase() === personBaseName(originalName).toLowerCase();
    const sameId = !original?._id || String(task.assignee || "") === String(original._id);
    if (original?._id) {
        task.assignee = original._id;
        task.assigneeEmpId = original.employeeId || task.closeRequest?.originalAssigneeEmpId || "";
    }
    task.assigneeName = originalName;
    if (!sameName || !sameId) {
        task.history = task.history || [];
        task.history.push(historyEntry(
            "Returned",
            `This task is closed. ${originalName} is the assignee.`,
            actorName || "Task Manager",
        ));
    }
    if (target && target.kind !== "manual" && target.action && original?._id) {
        target.action.assignedTo = original._id;
        target.action.assignedToEmpId = original.employeeId || "";
        if (typeof target.action.save === "function") await target.action.save();
    }
    return true;
}

function originalAssigneeNameFromHistory(task) {
    const first = (task?.history || []).find((item) => item?.event === "Reassigned");
    if (!first) return "";
    return parseReassignment(first.detail, first.actorName).from || "";
}

function viewerMatchesEmployee(viewer, employee) {
    if (!employee) return false;
    const id = String(employee._id || "");
    if (id && viewer?.employeeObjectId && id === String(viewer.employeeObjectId)) return true;
    if (id && viewer?.userId && id === String(viewer.userId)) return true;
    const code = String(employee.employeeId || "").trim().toLowerCase();
    if (code && viewer?.employeeId && code === String(viewer.employeeId).trim().toLowerCase()) return true;
    const viewerName = personBaseName(viewer?.name).toLowerCase();
    const employeeName = personName(employee).toLowerCase();
    return Boolean(viewerName && employeeName && viewerName === employeeName);
}

async function signedProfilePhoto(raw) {
    const text = String(raw || "").trim().replace(/^\/+/, "");
    if (!text) return "";
    if (text.startsWith("http")) {
        try {
            const signed = await getSignedFileUrl(text);
            if (signed && String(signed).startsWith("http")) return signed;
        } catch {
            return text;
        }
        return text;
    }
    try {
        const signed = await getSignedFileUrl(text);
        return signed && String(signed).startsWith("http") ? signed : "";
    } catch {
        return "";
    }
}

async function employeeById(id) {
    if (!isObjectId(id)) return null;
    return EmployeeBasic.findById(id)
        .select("firstName lastName employeeId designation companyEmail workEmail profilePicture")
        .lean();
}

async function resolveOriginalAssignee(task) {
    const savedId = task?.closeRequest?.originalAssigneeId;
    if (isObjectId(savedId)) {
        const person = await employeeById(savedId);
        if (person) return person;
    }
    const name = personBaseName(task?.closeRequest?.originalAssigneeName) || originalAssigneeNameFromHistory(task);
    if (!name) return null;
    return findEmployeeByName(name);
}

function taskRecordKey(target, task) {
    if (target?.kind === "manual") return `manual-${task?._id || target?.task?._id || ""}`;
    return String(target?.action?._id || task?._id || "");
}

function taskDetailLink(target) {
    return `${emailFrontendUrl()}${taskOpenPath(taskRecordKey(target, target?.task))}`;
}

function absoluteAppLink(path) {
    const text = String(path || "").trim();
    if (!text) return "";
    if (/^https?:\/\//i.test(text)) return text;
    const base = String(emailFrontendUrl() || "").replace(/\/$/, "");
    return `${base}${text.startsWith("/") ? text : `/${text}`}`;
}

function sourceCategoryOf(target) {
    if (target?.action && String(target.action.requestType || "") !== "Task Manager") {
        return categoryFromRequestType(target.action.requestType, target.action.extra2 || "");
    }
    return String(target?.task?.taskType || "").trim();
}

async function sourceGateFor(target, action = null) {
    return evaluateSourceTaskCompletion(target, {
        category: sourceCategoryOf(target),
        action,
    });
}

async function blockUntilSourceFinished(res, target, action = null) {
    const gate = await sourceGateFor(target, action);
    if (!gate.pending) return false;
    res.status(400).json({
        message: gate.message,
        sourcePending: true,
        sourceStatus: "Pending",
        sourceLink: gate.link || "",
    });
    return true;
}

async function blockOpenWorkOrderProject(res, action) {
    const message = await projectTaskCompletionMessage(action);
    if (!message) return false;
    res.status(400).json({ message });
    return true;
}

const FINISHED_SUBTASK_STATUSES = ["Completed", "Cancelled", "Rejected", "Closed"];

async function unfinishedSubtaskCount(task, action = null) {
    if (String(task?.parentTaskKey || "").trim()) return 0;
    const keys = [];
    if (task?._id && !task?.sourceDashboardActionId) keys.push(`manual-${task._id}`);
    if (action?._id) keys.push(String(action._id));
    if (task?.sourceDashboardActionId) keys.push(String(task.sourceDashboardActionId));
    const unique = [...new Set(keys.filter(Boolean))];
    if (!unique.length) return 0;
    const rows = await TaskManagerTask.find({ parentTaskKey: { $in: unique } }).select("status").lean();
    return rows.filter((row) => !FINISHED_SUBTASK_STATUSES.includes(String(row.status || ""))).length;
}

async function blockUntilSubtasksFinished(res, target) {
    const openCount = await unfinishedSubtaskCount(target?.task, target?.action);
    if (!openCount) return false;
    res.status(400).json({
        message: "Close every subtask before closing this main task.",
    });
    return true;
}

async function keepReassignmentVisible(task, target, { previous, newAssignee, reassigneeName, taskName, moduleName, noticeText = "" }) {
    if (!task) return;
    const watchers = [];
    if (isObjectId(previous?.assigneeId)) {
        watchers.push({
            employeeId: previous.assigneeId,
            empId: previous.assigneeEmpId || "",
        });
    }
    const originalId = task.closeRequest?.originalAssigneeId;
    if (isObjectId(originalId)) {
        watchers.push({
            employeeId: originalId,
            empId: task.closeRequest?.originalAssigneeEmpId || "",
        });
    }
    const newAssigneeId = newAssignee?._id || newAssignee;
    if (isObjectId(newAssigneeId)) {
        watchers.push({
            employeeId: newAssigneeId,
            empId: newAssignee?.employeeId || "",
        });
    }
    await publishReassignmentNotices(task, {
        watchers,
        reassigneeName,
        newAssigneeId: newAssignee?._id || newAssignee,
        taskName,
        moduleName,
        taskKey: taskRecordKey(target, task),
        noticeText,
    });
}

const CLOSE_HOLD_MS = 2 * 24 * 60 * 60 * 1000;

function isSystemRequester(name) {
    const base = personBaseName(name).toLowerCase();
    return !base || base === "system";
}

function completionWindowOpen(task) {
    if (!task || task.status === "Completed" || task.status === "Cancelled" || task.status === "Rejected") return false;
    const at = task.closeRequest?.completesAt ? new Date(task.closeRequest.completesAt).getTime() : 0;
    return Boolean(at) && at > Date.now();
}

function scheduleCompletion(from = new Date()) {
    return new Date(from.getTime() + CLOSE_HOLD_MS);
}

async function parentAssigneeForSubtask(task) {
    const key = String(task?.parentTaskKey || "").trim();
    if (!key) return null;
    let assigneeId = "";
    let assigneeName = "";
    if (key.startsWith("manual-")) {
        const id = key.slice("manual-".length);
        if (!isObjectId(id)) return null;
        const parent = await TaskManagerTask.findById(id).select("assignee assigneeEmpId assigneeName closeRequest").lean();
        if (!parent) return null;
        assigneeId = String(parent.closeRequest?.returnAssigneeId || parent.assignee || "");
        assigneeName = String(parent.closeRequest?.returnAssigneeName || parent.assigneeName || "").trim();
    } else if (isObjectId(key)) {
        const overlay = await TaskManagerTask.findOne({ sourceDashboardActionId: key }).select("assignee assigneeEmpId assigneeName closeRequest").lean();
        const action = overlay?.assignee || overlay?.assigneeName ? null : await DashboardAction.findById(key).select("assignedTo").lean();
        assigneeId = String(overlay?.closeRequest?.returnAssigneeId || overlay?.assignee || action?.assignedTo || "");
        assigneeName = String(overlay?.closeRequest?.returnAssigneeName || overlay?.assigneeName || "").trim();
    } else {
        return null;
    }
    if (isObjectId(assigneeId)) {
        const byId = await findAssignee(assigneeId);
        if (byId) return byId;
    }
    if (!assigneeName) return null;
    return findEmployeeByName(assigneeName);
}

async function viewerIsTaskRequester(task, viewer, action = null) {
    if (!task && !action) return false;
    if (String(task?.parentTaskKey || "").trim()) {
        const parentAssignee = await parentAssigneeForSubtask(task);
        if (parentAssignee) return viewerMatchesEmployee(viewer, parentAssignee);
    }
    if (task?.requestedByUserId && viewer?.userId && String(task.requestedByUserId) === String(viewer.userId)) return true;
    const hubRequesterId = String(readActionMeta(action?.extra3)?.requesterMongoId || "").trim();
    if (hubRequesterId && (
        hubRequesterId === String(viewer?.employeeObjectId || "")
        || hubRequesterId === String(viewer?.userId || "")
    )) return true;
    const requestedByName = preferRequesterName(task?.requestedByName, action?.requestedByName);
    if (isSystemRequester(requestedByName)) return Boolean(viewer?.superUser);
    const requesterName = personBaseName(requestedByName);
    const requester = await findEmployeeByName(requesterName);
    if (viewerMatchesEmployee(viewer, requester)) return true;
    const viewerName = personBaseName(viewer?.name).toLowerCase();
    return Boolean(viewerName && viewerName === requesterName.toLowerCase());
}

function generalTaskClosed(task) {
    if (!task) return false;
    const reviewable = isGeneralTask(task) || String(task.taskType || "") === "System Task";
    if (!reviewable || task.status !== "Completed") return false;
    const saved = closeSnapshot(task);
    return Boolean(saved.closedAt) && !saved.reviewPending;
}

function taskIsCancelled(task, action = null) {
    const taskStatus = String(task?.status || "");
    const actionStatus = String(action?.status || "");
    return taskStatus === "Cancelled" || taskStatus === "Rejected"
        || actionStatus === "Cancelled" || actionStatus === "Rejected" || actionStatus === "Dismissed";
}

function workUpdateBlocked(task) {
    if (!task) return false;
    if (taskIsCancelled(task)) return true;
    if (task.status === "Completed") return true;
    const saved = closeSnapshot(task);
    if (saved.reviewPending) return false;
    return Boolean(saved.closedAt);
}

function taskAwaitingReopen(task) {
    if (!task) return false;
    if (task.status === "Cancelled" || task.status === "Rejected") return false;
    if (task.status === "Completed") return true;
    const saved = closeSnapshot(task);
    if (saved.reviewPending) return false;
    if (saved.closedAt) return true;
    return completionWindowOpen(task);
}

function actionAwaitingReopen(action) {
    if (!isGeneralHubRequestType(action?.requestType)) return false;
    return ["Approved", "Completed", "Closed"].includes(String(action?.status || ""));
}

function sourceAwaitingReopen(task, action) {
    if (taskAwaitingReopen(task)) return true;
    return !task && actionAwaitingReopen(action);
}

async function viewerCanReopen(task, viewer, action = null) {
    if (!sourceAwaitingReopen(task, action)) return false;
    if (viewer?.superUser) return true;
    const requester = await viewerIsTaskRequester(task, viewer, action);
    if (!requester) return false;
    if (taskCountsAsGeneral(task, action)) return true;
    if (closeSnapshot(task).closedAt) return true;
    return completionWindowOpen(task);
}

function reopenNeedsReason(task, viewer) {
    if (stageWasSaved(closeSnapshot(task).stageBeforeClose)) return false;
    return isGeneralTask(task) && !viewer?.superUser;
}

async function assigneeToRestore(task) {
    const saved = closeSnapshot(task);
    const load = async (id) => (isObjectId(id) ? findAssignee(String(id)) : null);
    const returned = await load(saved.returnAssigneeId);
    if (returned) return returned;
    const current = await load(task?.assignee);
    if (current) return current;
    const original = await load(saved.originalAssigneeId);
    if (original) return original;
    const named = await findEmployeeByName(
        personBaseName(saved.returnAssigneeName)
        || personBaseName(task?.assigneeName)
        || personBaseName(saved.originalAssigneeName),
    );
    return named || null;
}

async function notifyRequesterTaskClosed(task, target) {
    if (!task) return { sent: false };
    const saved = closeSnapshot(task);
    if (saved.requesterNotifiedAt) return { sent: false, already: true };
    if (isSystemRequester(task.requestedByName)) return { sent: false, system: true };
    const requester = await resolveTaskRequesterEmployee(task);
    const companyEmail = await businessEmail(requester);
    const requesterName = personName(requester) || personBaseName(task.requestedByName) || "there";
    const link = taskDetailLink(target);
    const recordId = String(target?.action?._id || task._id || "");
    const sentence = task.status === "Completed"
        ? "Your task is closed."
        : "Your task is closed. After 2 days the status becomes Completed. An admin super user can reopen it. If this is a general task, you can reopen it with a reason.";
    let channel = "";
    if (companyEmail) {
        const closedCard = taskActionMail({
            action: "closed",
            recipientName: requesterName,
            hello: requesterName,
            lines: [sentence],
            taskName: task.taskName,
            taskNumber: task.taskNumber,
            description: task.description,
            taskType: task.taskType,
            priority: task.priority,
            dueDate: task.completionDate,
            assignedTo: task.assigneeName,
            assignedBy: task.requestedByName,
            createdBy: task.requestedByName,
            status: task.status,
            link,
        });
        const sent = await sendTaskActivityEmail({
            to: [companyEmail],
            subject: closedCard.subject,
            html: closedCard.html,
            recordId,
            emailType: "Task closed",
        });
        if (sent?.sent) channel = "email";
    } else if (requester?.employeeId) {
        const phone = await resolveEmployeeWhatsAppPhone(requester.employeeId);
        if (phone) {
            const result = await sendAutomatedWhatsApp({
                phone,
                templateName: AUTOMATED_WHATSAPP.taskClosed,
                bodyParams: [task.taskName || "Task"],
                extras: {
                    source: "auto",
                    skipPaidChannelCheck: true,
                    employeeId: requester.employeeId || "",
                    contactName: requesterName,
                },
                session: { text: `${sentence} ${task.taskName || "Task"}. ${link}` },
            });
            if (result?.success === true) channel = "whatsapp";
        }
    }
    if (!channel) return { sent: false };
    const told = channel === "whatsapp"
        ? `${requesterName} was sent a WhatsApp message that this task is closed and can be reopened.`
        : `${requesterName} was emailed that this task is closed and can be reopened.`;
    task.closeRequest = {
        ...closeSnapshot(task),
        requesterNotifiedAt: new Date(),
        requesterChannel: channel,
    };
    task.markModified("closeRequest");
    task.history = task.history || [];
    task.history.push(historyEntry("Requester Notified", told, "Task Manager"));
    await pushWorkUpdate(task, {
        authorName: "Task Manager",
        authorRole: "",
        kind: "Closed",
        badge: channel === "whatsapp" ? "WhatsApp" : "Email",
        text: told,
    }, SILENT_MAIL);
    await task.save();
    return { sent: true, channel };
}

function dashboardActionIsClosed(action) {
    return ["Approved", "Rejected", "Dismissed", "Completed", "Cancelled"].includes(String(action?.status || ""));
}

async function closeFlags(task, viewer, currentAssigneeId, assigneeEmpId, action = null) {
    const reassigned = taskWasReassigned(task);
    const saved = closeSnapshot(task);
    const completed = task?.status === "Completed" || (Boolean(saved.closedAt) && !saved.reviewPending);
    const notified = Boolean(saved.assigneeNotifiedAt);
    const closed = Boolean(saved.closedAt);
    const viewerIsAssignee = viewerIsCurrentAssignee(viewer, {
        assigneeId: currentAssigneeId,
        assigneeEmpId,
        assigneeName: task?.assigneeName,
    });
    const original = reassigned ? await resolveOriginalAssignee(task) : null;
    const viewerIsOriginal = viewerMatchesEmployee(viewer, original);
    const cancelled = task?.status === "Cancelled" || task?.status === "Rejected";
    // A workflow request can be open before anyone edits it, so there is no task row yet.
    const open = task
        ? !completed && !cancelled
        : Boolean(action) && !dashboardActionIsClosed(action);
    const completionPending = completionAwaitingApproval(saved, completed);
    const closeScheduled = completionWindowOpen(task);
    const requesterViewer = await viewerIsTaskRequester(task, viewer, action);
    const viewerIsReassignee = Boolean(reassigned && viewerIsAssignee && !viewerIsOriginal);
    const reviewPending = Boolean(saved.reviewPending) && !completed;
    const reviewAccepted = Boolean(saved.reviewAccepted) && !reviewPending && open;
    const actionAccess = taskEditAndReassignAccess({
        open,
        superUser: Boolean(viewer?.superUser),
        requester: requesterViewer,
        assignee: viewerIsAssignee,
        originalAssignee: viewerIsOriginal,
        reviewPending,
        completionPending,
        reviewAccepted,
    });
    let closeMessage = "";
    if (closeScheduled) {
        closeMessage = "This task is closed. The status becomes Completed after 2 days. An admin super user can reopen it. The requester of a general task can reopen it with a reason.";
    } else if (closed) {
        closeMessage = saved.requesterChannel === "whatsapp"
            ? "The requester was sent one WhatsApp message that this request is completed."
            : saved.requesterChannel === "email"
                ? "The requester was emailed that this request is completed."
                : "This request is closed.";
    } else if (completionPending) {
        closeMessage = `${saved.completionRequestedByName || "The reassigned employee"} completed this task. Approve it or reject it with a reason.`;
    } else if (notified) {
        closeMessage = `${saved.requestedByName || "The reassigned employee"} completed this task. The assignee can close this request.`;
    }
    const general = taskCountsAsGeneral(task, action);
    const canEdit = Boolean(actionAccess.canEdit && general);
    const canReopen = sourceAwaitingReopen(task, action) && (
        Boolean(viewer?.superUser) || (requesterViewer && (general || closeScheduled || Boolean(saved.closedAt) || actionAwaitingReopen(action)))
    );
    if (!closeScheduled && general && sourceAwaitingReopen(task, action)) {
        const requesterLabel = personBaseName(preferRequesterName(task?.requestedByName, action?.requestedByName)) || "The requester";
        closeMessage = canReopen
            ? "This request is closed. Reopen it to return it to the stage it was in before it closed."
            : `This request is closed. ${requesterLabel} can reopen it.`;
    }
    const flags = {
        reassigned,
        canEdit,
        canReassign: false,
        canAssign: actionAccess.canAssign,
        canCloseUnassigned: general && open && viewerIsAssignee && !reviewPending && !closeScheduled && (Boolean(saved.assigneeCleared) || Boolean(saved.reviewAccepted)),
        canReturn: open && reassigned && viewerIsAssignee && !viewerIsOriginal,
        // The list already sends this. Without it the details page only sees
        // completionPending and names the assignee who just clicked Complete.
        reviewPending,
        completionPending,
        completionByName: saved.completionRequestedByName || "",
        completionNote: saved.completionNote || "",
        canComplete: false,
        canMarkRejected: false,
        canMarkCompleted: false,
        // Approve and Reject stay on a completion that is waiting for approval.
        // An open task with no approval waiting does not show them. Delete stays.
        canRejectWithNote: false,
        canHandBackToOriginal: false,
        canSubmitCompletion: open && viewerIsReassignee && !completionPending && !saved.reassignmentReleased && !closeScheduled,
        canApproveCompletion: open && reassigned && completionPending && !saved.reassignmentReleased && (viewerIsOriginal || requesterViewer || viewer?.superUser) && !closeScheduled,
        canRejectCompletion: open && reassigned && completionPending && !saved.reassignmentReleased && (viewerIsOriginal || requesterViewer || viewer?.superUser) && !closeScheduled,
        canRecallCompletion: open && reassigned && completionPending && !saved.reassignmentReleased && (viewerIsReassignee || Boolean(viewer?.superUser)) && !closeScheduled,
        canRecallGeneral: open && reviewPending && (viewerIsAssignee || Boolean(viewer?.superUser)) && !closeScheduled,
        canConfirmComplete: false,
        canCloseNow: false,
        canRequestClose: false,
        canFinishClose: false,
        canReopen,
        reopenNeedsReason: canReopen && reopenNeedsReason(task, viewer),
        showReopen: canReopen,
        closeScheduled,
        closeState: closed ? "closed" : completionPending ? "confirm" : notified ? "requested" : "none",
        closeMessage,
        canCompleteGeneral: false,
        canApproveGeneral: false,
        canRejectGeneral: false,
    };
    const dateType = displayTaskType(task?.taskType) || (action ? categoryFromRequestType(action.requestType, action.extra2 || "") : "");
    const dateRole = dateChangeActorRole({
        assignee: viewerIsAssignee,
    });
    const dateTypeAllowed = taskAllowsDateChange(dateType);
    const dateRequest = task?.dateChangeRequest?.toObject
        ? task.dateChangeRequest.toObject()
        : (task?.dateChangeRequest || {});
    const datePending = Boolean(open && dateRequest.status === "Pending" && dateRequest.proposedDate);
    flags.dateChangeRole = open && dateTypeAllowed ? dateRole : "";
    flags.dateChangePending = datePending;
    flags.dateChangeProposal = datePending ? {
        proposedDate: dateRequest.proposedDate,
        previousDate: dateRequest.previousDate || null,
        description: String(dateRequest.description || ""),
        requestedByName: String(dateRequest.requestedByName || ""),
        requestedByRole: String(dateRequest.requestedByRole || ""),
        requestedByEmpId: String(dateRequest.requestedByEmpId || ""),
        requestedByDesignation: "",
        requestedByPhoto: "",
        requestedAt: dateRequest.requestedAt || null,
    } : null;
    if (datePending && flags.dateChangeProposal && isObjectId(dateRequest.requestedById)) {
        const asker = await findAssignee(String(dateRequest.requestedById));
        if (asker) {
            flags.dateChangeProposal.requestedByName = personName(asker) || flags.dateChangeProposal.requestedByName;
            flags.dateChangeProposal.requestedByEmpId = String(asker.employeeId || dateRequest.requestedByEmpId || "");
            flags.dateChangeProposal.requestedByDesignation = String(asker.designation || "");
            flags.dateChangeProposal.requestedByPhoto = await signedProfilePhoto(asker.profilePicture);
        }
    }
    flags.canChangeCompletionDate = Boolean(flags.dateChangeRole) && !datePending;
    flags.canDecideDateChange = datePending && canDecideDateChange({
        requester: requesterViewer,
        assignee: reassigned ? viewerIsOriginal : viewerIsAssignee,
        requestRole: dateRequest.requestedByRole,
    });
    flags.reviewAccepted = Boolean(saved.reviewAccepted) && !reviewPending && open;
    if (open && saved.reviewAccepted && !reviewPending) {
        const kept = personBaseName(saved.returnAssigneeName || task?.assigneeName) || "The assignee";
        flags.closeMessage = `${kept} remains the assignee.`;
    } else if (open && saved.assigneeCleared) {
        flags.closeMessage = "There is no assignee. Reassign the task, or close it.";
    }
    const needsRequesterReview = general;
    let result = flags;
    if (needsRequesterReview) {
    if (reviewPending) {
        flags.closeMessage = `${saved.completionRequestedByName || saved.returnAssigneeName || "The assignee"} completed this task. Accept and close it, or reject it with a reason.`;
    } else if (saved.reviewAccepted && open) {
        const kept = personBaseName(saved.returnAssigneeName || task?.assigneeName) || "The assignee";
        flags.closeMessage = `${kept} remains the assignee. The requester can close this task.`;
    } else if (saved.reviewReturned && open) {
        flags.closeMessage = "This task was rejected and is open again for the assignee.";
    }
    result = {
        ...flags,
        canSubmitCompletion: false,
        canApproveCompletion: false,
        canRejectCompletion: false,
        canRecallCompletion: false,
        canConfirmComplete: false,
        canMarkRejected: false,
        canMarkCompleted: false,
        canRejectWithNote: flags.canRejectWithNote && !reviewPending,
        canHandBackToOriginal: false,
        canCloseNow: false,
        canRequestClose: false,
        canFinishClose: false,
        canCompleteGeneral: open && viewerIsAssignee && !reviewPending && !saved.reviewAccepted,
        canApproveGeneral: reviewPending && requesterViewer,
        canRejectGeneral: reviewPending && requesterViewer,
    };
    }
    let blockMessage = "";
    try {
        blockMessage = await projectTaskCompletionMessage(action);
    } catch (blockError) {
        console.error("Work order project completion check failed:", blockError);
    }
    if (blockMessage) {
        result = {
            ...result,
            canCompleteGeneral: false,
            canCloseUnassigned: false,
            canCloseNow: false,
            closeMessage: reviewPending ? result.closeMessage : blockMessage,
        };
    }
    const taskManager = requesterViewer || viewerIsAssignee;
    if (!taskManager) {
        result = {
            ...result,
            canEdit: false,
            canAssign: false,
            canCloseUnassigned: false,
            canReturn: false,
            canSubmitCompletion: false,
            canApproveCompletion: false,
            canRejectCompletion: false,
            canRecallCompletion: false,
            canRecallGeneral: false,
            canReopen: false,
            showReopen: false,
            canCompleteGeneral: false,
            canApproveGeneral: false,
            canRejectGeneral: false,
            canRejectWithNote: false,
            canHandBackToOriginal: false,
            canMarkRejected: false,
            canMarkCompleted: false,
            canChangeCompletionDate: false,
            dateChangeRole: "",
        };
    } else if (general) {
        result = {
            ...result,
            canEdit: open && requesterViewer,
            canCompleteGeneral: open && viewerIsAssignee && !reviewPending && !saved.reviewAccepted,
            canApproveGeneral: reviewPending && requesterViewer,
            canRejectGeneral: reviewPending && requesterViewer,
            canCloseUnassigned: open && viewerIsAssignee && !reviewPending && !closeScheduled && (Boolean(saved.assigneeCleared) || Boolean(saved.reviewAccepted)),
        };
    }
    const openSubtasks = await unfinishedSubtaskCount(task, action);
    if (!openSubtasks) return result;
    return {
        ...result,
        canCompleteGeneral: false,
        canCloseUnassigned: false,
        canApproveGeneral: false,
        canSubmitCompletion: false,
        canApproveCompletion: false,
        canCloseNow: false,
        canConfirmComplete: false,
        closeMessage: "Close every subtask before closing this main task.",
    };
}

function assigneeOf(target) {
    if (target.kind === "manual") {
        return {
            assigneeId: String(target.task.assignee || ""),
            assigneeEmpId: target.task.assigneeEmpId || "",
        };
    }
    const overlay = target.task;
    return {
        assigneeId: String(overlay?.assignee || target.action.assignedTo || ""),
        assigneeEmpId: overlay?.assigneeEmpId || target.action.assignedToEmpId || "",
    };
}

const EMPLOYEE_RECORD_TYPES = new Set([
    "Employee Document Expiry Reminder",
    "Employee Document Not Renew",
    "Profile Activation",
    "Profile Incomplete",
    "Probation Change",
    "Left User Request",
    "Attendance Suspension Request",
    "Card Deleted Progress",
    "Salary Enrollment",
    "Salary DMF Approval",
    "Notice Request",
]);

const COMPANY_RECORD_TYPES = new Set([
    "Document Expiry Reminder",
    "Company Activation",
    "Company Activation Incomplete",
    "Company Document Not Renew",
]);

function readMeta(extra3) {
    if (!extra3) return {};
    if (typeof extra3 === "object") return extra3;
    try {
        const parsed = JSON.parse(String(extra3));
        return parsed && typeof parsed === "object" ? parsed : {};
    } catch {
        return {};
    }
}

/** Extra facts from the record this task points at. Missing records stay blank. */
async function loadTaskSourceFacts(action) {
    const type = String(action?.requestType || "");
    if (isAttendanceTaskType(type)) {
        const map = await attendanceFactsByActionId([action]);
        return map.get(String(action?._id || "")) || {};
    }
    if (type === "Inventory Bill Draft") {
        const map = await billItemsByRequestId([action]);
        return map.get(String(action?.requestId || "")) || {};
    }
    const id = String(action?.requestId || "");
    if (!isObjectId(id)) return {};
    try {
        if (type === "Fine" || type === "Group Fine Request") {
            const fine = await Fine.findById(id)
                .select("fineId fineType fineAmount description remarks companyDescription assignedEmployees assetId fineStatus")
                .lean();
            if (!fine) return {};
            const people = fine.assignedEmployees || [];
            return {
                fineId: fine.fineId || "",
                fineType: fine.fineType || "",
                amount: fine.fineAmount != null ? fine.fineAmount : "",
                reason: [fine.description, fine.remarks, fine.companyDescription].filter(Boolean).join(". "),
                employeeName: people.map((row) => row.employeeName).filter(Boolean).join(", "),
                employeeId: people.map((row) => row.employeeId).filter(Boolean).join(", "),
                assetNo: fine.assetId || "",
                status: fine.fineStatus || "",
            };
        }
        if (type === "Loan" || type === "Employee Loan Request" || type === "Employee Advance Request" || type === "Advance") {
            const loan = await Loan.findById(id)
                .select("type amount reason employeeId duration monthStart eligibilityNotes status")
                .lean();
            if (!loan) return {};
            return {
                loanType: loan.type || "",
                amount: loan.amount != null ? loan.amount : "",
                reason: [loan.reason, loan.eligibilityNotes].filter(Boolean).join(". "),
                employeeId: loan.employeeId || "",
                duration: loan.duration ? `${loan.duration} months` : "",
                monthStart: loan.monthStart || "",
                status: loan.status || "",
            };
        }
        if (type === "Reward") {
            const reward = await Reward.findById(id)
                .select("rewardId rewardType amount remarks employeeName employeeId rewardStatus")
                .lean();
            if (!reward) return {};
            return {
                rewardType: reward.rewardType || "",
                amount: reward.amount != null ? reward.amount : "",
                reason: reward.remarks || "",
                employeeName: reward.employeeName || "",
                employeeId: reward.employeeId || "",
                reference: reward.rewardId || "",
                status: reward.rewardStatus || "",
            };
        }
        if (type === "Payment Approval") {
            const payment = await Payment.findById(id)
                .select("paymentId paymentType amount description paidByName status referenceId")
                .lean();
            if (!payment) return {};
            return {
                paymentType: payment.paymentType || "",
                amount: payment.amount != null ? payment.amount : "",
                reason: payment.description || "",
                employeeName: payment.paidByName || "",
                reference: payment.paymentId || payment.referenceId || "",
                status: payment.status || "",
            };
        }
        if (type === "Vehicle Service Request") {
            const meta = readMeta(action.extra3);
            const asset = await AssetItem.findById(id)
                .select("assetId name plateEmirate plateNumber activeServiceWorkflow.stage activeServiceWorkflow.serviceRecordId services._id services.serviceReqNo services.serviceType services.description services.currentKm services.paidBy services.value services.workflowSnapshot.stage")
                .lean();
            if (!asset) return {};
            const serviceId = String(meta.serviceRecordId || "");
            const service = (asset.services || []).find((row) => String(row?._id || "") === serviceId);
            const plate = [asset.plateEmirate, asset.plateNumber].filter(Boolean).join(" ").trim();
            const active = asset.activeServiceWorkflow || {};
            const liveStage = String(active.serviceRecordId || "") === serviceId ? active.stage : "";
            return {
                assetNo: asset.assetId || "",
                assetName: asset.name || "",
                vehicleNo: plate || "",
                serviceNo: service?.serviceReqNo || "",
                serviceType: service?.serviceType || meta.serviceType || "",
                stage: liveStage || service?.workflowSnapshot?.stage || "",
                currentKm: service?.currentKm ?? "",
                reason: service?.description || "",
                status: service?.paidBy ? `Paid by ${service.paidBy}` : "",
                amount: service?.value != null && service.value !== "" ? service.value : "",
            };
        }
        if (COMPANY_RECORD_TYPES.has(type)) {
            const company = await Company.findById(id).select("name companyId").lean();
            if (!company) return {};
            return { companyName: company.name || "", companyId: company.companyId || "" };
        }
        if (EMPLOYEE_RECORD_TYPES.has(type)) {
            const employee = await EmployeeBasic.findById(id)
                .select("firstName lastName employeeId department designation")
                .lean();
            if (!employee) return {};
            return {
                employeeName: [employee.firstName, employee.lastName].filter(Boolean).join(" ").trim(),
                employeeId: employee.employeeId || "",
                department: employee.department || "",
                designation: employee.designation || "",
            };
        }
    } catch (error) {
        console.error("Task source facts:", error?.message || error);
    }
    return {};
}

async function alignTaskWithAttendanceRequest(target) {
    const task = target?.task;
    const requestId = String(target?.action?.requestId || "").trim();
    if (!task?.save || !isObjectId(requestId)) return;
    const change = await AttendanceChangeRequest.findById(requestId).select("stage").lean()
        || await AttendanceChangeRequest.findOne({
            "proposed.attendanceId": requestId,
            stage: { $ne: "superseded" },
        }).sort({ updatedAt: -1 }).select("stage").lean();
    const stage = String(change?.stage || "");
    const open = stage === "pending_reportee" || stage === "pending_hr" || stage === "pending_requester";
    if (stage === "rejected" && task.status !== "Cancelled") {
        task.status = "Cancelled";
        await task.save();
    } else if (open && ["Completed", "Cancelled", "Rejected"].includes(String(task.status || ""))) {
        task.status = "In Progress";
        await task.save();
    }
}

async function buildDetail(target, viewer) {
    if (target?.action?.requestType === "Vehicle Service Request" && target.action?._id) {
        try {
            const moved = await realignVehicleServiceTask(target.action);
            if (moved) {
                const [freshTask, freshAction] = await Promise.all([
                    target.task?._id ? TaskManagerTask.findById(target.task._id) : null,
                    DashboardAction.findById(target.action._id).lean(),
                ]);
                if (freshTask) target.task = freshTask;
                if (freshAction) target.action = freshAction;
            }
        } catch (error) {
            console.error("Vehicle service task handoff:", error?.message || error);
        }
    }
    await alignTaskWithAttendanceRequest(target);
    if (target?.task) {
        try {
            await releaseReviewLeftByReassignment(target.task);
        } catch (releaseError) {
            console.error("Reassignment review release failed:", releaseError);
        }
    }
    const manual = target.kind === "manual";
    const task = target.task;
    const action = target.action;
    const detachedExpiry = manual && /^expiry follow-up required:/i.test(String(task?.taskName || ""));
    const assigneeId = manual ? task.assignee : task?.assignee || action.assignedTo;
    const assigneeCode = manual ? task.assigneeEmpId : task?.assigneeEmpId || action.assignedToEmpId;
    const people = await loadPeopleDetails([assigneeId], [assigneeCode]);
    const { byId, byCode } = peopleIndex(people);
    const assigneeEmp = byId.get(String(assigneeId || "")) || byCode.get(String(assigneeCode || "")) || null;
    const sourceRequesters = await sourceRequesterNameMap(action ? [action] : []);
    let requesterName = displayRequesterName(
        preferRequesterName(task?.requestedByName, action?.requestedByName),
        action,
        sourceRequesters,
    ) || "System";
    if (String(task?.parentTaskKey || "").trim()) {
        const parentAssignee = await parentAssigneeForSubtask(task);
        if (parentAssignee) requesterName = personName(parentAssignee) || requesterName;
    }
    if (action?.requestType === "Vehicle Service Request") {
        const lockedRequester = originalVehicleServiceRequester(task, requesterName);
        if (lockedRequester) requesterName = lockedRequester;
    }
    let requester = action?.requestType === "Vehicle Service Request" && requesterName && requesterName !== "System"
        ? await findEmployeeByName(requesterName)
        : await resolveTaskRequesterEmployee(task, personBaseName(requesterName) || requesterName);
    if (!manual && isWorkOrderRequestType(action?.requestType)) {
        const coordinator = await activeProjectCoordinator().catch(() => null);
        if (coordinator?.name) {
            requesterName = coordinator.name;
            if (coordinator.employee) requester = coordinator.employee;
        }
    }
    let destination = manual
        ? moduleForText(task.taskName, task.description, task.taskType)
        : moduleForRequestType(action.requestType, `${action.extra1 || ""} ${action.extra2 || ""} ${action.extra3 || ""}`);
    const assigneeCleared = Boolean(task?.closeRequest?.assigneeCleared);
    const cardAssignee = contactCard(assigneeCleared ? null : assigneeEmp);
    if (assigneeCleared) {
        cardAssignee.name = "";
        cardAssignee.id = "";
        cardAssignee.employeeId = "";
        cardAssignee.role = "";
        cardAssignee.email = "";
        cardAssignee.phone = "";
        cardAssignee.photo = "";
    } else if (!cardAssignee.name) {
        cardAssignee.name = task?.assigneeName || "Unassigned";
    }
    const cardRequester = contactCard(requester);
    if (!cardRequester.name) cardRequester.name = personBaseName(requesterName) || requesterName;
    const heldAssignee = assigneeCleared ? "" : String(task?.closeRequest?.returnAssigneeName || "").trim();
    if (heldAssignee) cardAssignee.name = personBaseName(heldAssignee) || heldAssignee;
    const originalAssigneeName = String(task?.originalAssigneeName || task?.closeRequest?.originalAssigneeName || "").trim();
    const originalAssigneeId = String(task?.originalAssigneeId || task?.closeRequest?.originalAssigneeId || "");
    const taskClosed = String(task?.status || "") === "Completed"
        || (Boolean(task?.closeRequest?.closedAt) && !task?.closeRequest?.reviewPending);
    const hideReassigned = assigneeCleared || taskClosed || Boolean(task?.closeRequest?.reassignmentReleased);

    const { assigneeId: currentAssigneeId, assigneeEmpId } = assigneeOf(target);
    const workflowAssigneeReplaced = !manual && action?.requestType !== "Task Manager";
    const assigneePair = reassignmentAssignees({
        assigneeName: cardAssignee.name,
        originalAssigneeName: workflowAssigneeReplaced ? "" : originalAssigneeName,
        closed: workflowAssigneeReplaced ? false : hideReassigned,
    });
    const showOriginalAssignee = !workflowAssigneeReplaced && Boolean(assigneePair.reassignedAssigneeName || (taskClosed && originalAssigneeName));
    const originalEmp = showOriginalAssignee && isObjectId(originalAssigneeId)
        ? await employeeById(originalAssigneeId)
        : null;
    const vehicles = manual || !action ? new Map() : await vehicleDisplayById([action]);
    const source = manual || !action ? {} : await loadTaskSourceFacts(action);
    const workflowLocked = !manual && action?.requestType !== "Task Manager";
    let mailAction = action;
    if (!mailAction && isObjectId(task?.sourceDashboardActionId)) {
        mailAction = await DashboardAction.findById(task.sourceDashboardActionId);
    }
    if (!mailAction && /^expiry follow-up required:/i.test(String(task?.taskName || ""))) {
        const sameReminder = {
            extra1: task.taskName,
            requestType: {
                $in: [
                    "Vehicle Document Expiry Reminder",
                    "Employee Document Expiry Reminder",
                    "Document Expiry Reminder",
                ],
            },
        };
        const extra2 = String(task.description || "").trim();
        if (extra2) sameReminder.extra2 = extra2;
        mailAction = await DashboardAction.findOne(sameReminder).sort({ updatedAt: -1 });
    }
    if (manual && mailAction?.requestType) {
        destination = moduleForRequestType(
            mailAction.requestType,
            `${mailAction.extra1 || ""} ${mailAction.extra2 || ""} ${task?.taskName || ""} ${task?.description || ""}`,
        );
    } else if (detachedExpiry) {
        destination = moduleForExpiryOwner(task?.description);
    }
    const taskTitle = String(task?.taskName || mailAction?.extra1 || "").trim();
    const expirySource = [mailAction?.extra1, task?.description, task?.taskName]
        .map((value) => String(value || "").trim())
        .find((value) => /expiry follow-up required:/i.test(value)) || "";
    const docLabel = documentLabelFromExpiryText(expirySource);
    const mailMeta = readActionMeta(mailAction?.extra3);
    const docType = String(mailMeta.vehicleDocType || mailMeta.docType || "").trim() || docTypeFromLabel(docLabel);
    const focusMatch = expirySource.match(/expiry follow-up required:\s*(.+?)(?:\s*[([\{]\s*exp:|$)/i);
    const requestType = String(mailAction?.requestType || "");
    const documentExpiry = /document expiry/i.test(requestType) || Boolean(docLabel);
    const broadRecord = !documentExpiry && /expiry|reminder/i.test(requestType);
    const vehicleService = requestType === "Vehicle Service Request";
    const exactIds = [action?._id, mailAction?._id, task?._id, task?.sourceDashboardActionId];
    const requestIds = [mailAction?.requestId, action?.requestId].map((id) => String(id || "").trim()).filter((id) => isObjectId(id));
    const serviceRecordIdForMail = String(mailMeta.serviceRecordId || "").trim();
    if (requestIds.length) {
        const siblings = await DashboardAction.find({ requestId: { $in: requestIds } })
            .select("_id requestId extra3")
            .lean();
        for (const row of siblings) {
            if (vehicleService) {
                const rowMeta = readActionMeta(row.extra3);
                const sameService = serviceRecordIdForMail
                    && String(rowMeta.serviceRecordId || "") === serviceRecordIdForMail;
                if (!sameService) continue;
            }
            exactIds.push(row._id);
        }
        const changes = vehicleService ? [] : await AttendanceChangeRequest.find({
            $or: [
                { _id: { $in: requestIds } },
                { "proposed.attendanceId": { $in: requestIds.map(String) } },
            ],
        }).select("_id proposed.attendanceId").lean();
        const changeIds = [];
        for (const row of changes) {
            exactIds.push(row._id);
            if (row.proposed?.attendanceId) exactIds.push(row.proposed.attendanceId);
            changeIds.push(row._id);
        }
        if (changeIds.length) {
            const changeActions = await DashboardAction.find({ requestId: { $in: changeIds } }).select("_id").lean();
            for (const row of changeActions) exactIds.push(row._id);
        }
    }
    let recordEmails = [];
    let serviceRecordId = serviceRecordIdForMail;
    let serviceReqNo = "";
    let serviceType = "";
    let exactAssetCode = "";
    let vehicleName = "";
    let vehiclePlate = "";
    let activeServiceRecordId = "";
    const vehicleAssetId = String(mailAction?.requestId || action?.requestId || "").trim();
    if (vehicleService) {
        const meta = readActionMeta(mailAction?.extra3);
        serviceRecordId = String(meta.serviceRecordId || serviceRecordIdForMail || "").trim();
        serviceType = String(meta.serviceType || "").trim() || serviceTypeFromTaskText(`${taskTitle} ${mailAction?.extra1 || ""} ${mailAction?.extra2 || ""}`);
        if (isObjectId(vehicleAssetId)) {
            const asset = await AssetItem.findById(vehicleAssetId)
                .select("assetId name plateEmirate plateNumber activeServiceWorkflow.serviceRecordId services._id services.serviceReqNo services.serviceType")
                .lean();
            const service = (asset?.services || []).find((row) => String(row?._id || "") === serviceRecordId);
            serviceReqNo = String(service?.serviceReqNo || "").trim();
            if (!serviceType) serviceType = String(service?.serviceType || "").trim();
            if (asset?.assetId) exactAssetCode = String(asset.assetId).trim();
            vehicleName = String(asset?.name || "").trim();
            vehiclePlate = [asset?.plateEmirate, asset?.plateNumber].filter(Boolean).join(" ").trim();
            activeServiceRecordId = String(asset?.activeServiceWorkflow?.serviceRecordId || "").trim();
        }
    }
    const vehicleMailScope = {
        serviceRecordId,
        serviceReqNo,
        serviceType,
        assetId: vehicleAssetId,
        assetCode: exactAssetCode,
        plate: vehiclePlate,
        vehicleName,
        activeServiceRecordId,
    };
    if (mailAction?._id) await attachStoredEmailsToAction(mailAction, vehicleService ? vehicleMailScope : {});
    const taskEmails = await findEmailsForTask({ ids: exactIds });
    if (vehicleService) {
        const candidates = await findEmailsForTask({
            ids: [serviceRecordId, serviceReqNo, vehicleAssetId, exactAssetCode].filter(Boolean),
        });
        recordEmails = candidates.filter((row) => emailBelongsToVehicleService(row, vehicleMailScope));
    } else if (documentExpiry) {
        const recordId = String(mailAction?.requestId || mailMeta.vehicleMongoId || "").trim();
        const candidates = recordId
            ? await findEmailsForTask({
                ids: [recordId],
                prefixes: [recordId],
                onlyExpiry: true,
            })
            : [];
        recordEmails = candidates.filter((row) => emailBelongsToDocumentExpiry(row, { docLabel, docType }));
    } else if (broadRecord) {
        const focus = focusMatch ? focusMatch[1].trim() : "";
        recordEmails = await findEmailsForTask({
            prefixes: focus ? [mailAction?.requestId] : [],
            focus,
            requireFocus: true,
        });
    } else {
        recordEmails = await findEmailsForTask({
            ids: [
                mailAction?.requestId,
                action?.requestId,
                mailMeta.attendanceId,
                mailMeta.leaveRequestGroupId,
                mailMeta.groupId,
            ],
        });
    }
    const seenEmail = new Set();
    const seenBody = new Set();
    const emails = [];
    const allowedMailIds = new Set(exactIds.map((id) => String(id || "")).filter(Boolean));
    const rowsForThisTask = vehicleService
        ? [...taskEmails, ...recordEmails].filter((row) => emailShownOnVehicleServiceTask(row, vehicleMailScope, allowedMailIds))
        : [...taskEmails, ...recordEmails];
    for (const row of rowsForThisTask) {
        const id = String(row?.id || "");
        const recipients = (row?.to || []).join(",");
        const bodyKey = `${row?.subject || ""}\n${recipients}\n${row?.html || ""}`;
        if (!id || seenEmail.has(id) || (row?.html && seenBody.has(bodyKey))) continue;
        if (!row?.html) {
            const richerCopy = rowsForThisTask.some((other) => (
                other !== row
                && other?.html
                && other?.subject === row?.subject
                && (other?.to || []).join(",") === recipients
            ));
            if (richerCopy) continue;
        }
        seenEmail.add(id);
        if (row?.html) seenBody.add(bodyKey);
        emails.push(row);
    }
    emails.sort((a, b) => new Date(b.sentAt || 0) - new Date(a.sentAt || 0));

    const deleteCategory = manual
        ? (displayTaskType(task?.taskType) || "General Task")
        : categoryFromRequestType(action?.requestType, action?.extra2 || "");
    const viewerIsRequester = await viewerIsTaskRequester(task, viewer, action);
    const requesterMayDelete = requesterMayDeleteCategory(deleteCategory) && viewerIsRequester;
    const finishedForDelete = recordIsFinishedForDelete(task, action);
    const deleteSealed = ["Cancelled", "Rejected"].includes(String(task?.status || ""))
        || ["Rejected", "Dismissed", "Cancelled"].includes(String(action?.status || ""));
    const heldAssigneeId = assigneeCleared ? "" : String(task?.closeRequest?.returnAssigneeId || "").trim();
    const heldAssigneeName = assigneeCleared ? "" : String(task?.closeRequest?.returnAssigneeName || "").trim();
    const hasOtherAssignee = assigneeBlocksDelete({
        assigneeId: heldAssigneeId || (assigneeCleared ? "" : String(task?.assignee || action?.assignedTo || "")),
        assigneeEmpId: assigneeCleared
            ? ""
            : String(task?.closeRequest?.returnAssigneeEmpId || task?.assigneeEmpId || action?.assignedToEmpId || ""),
        assigneeName: heldAssigneeName || (assigneeCleared ? "" : String(task?.assigneeName || "")),
        requesterEmployeeId: requester?._id || "",
        requesterEmpCode: requester?.employeeId || "",
        requesterName,
        assigneeCleared,
    });
    const deleteFields = {
        taskCategory: deleteCategory,
        requestedByName: String(task?.parentTaskKey || "").trim()
            ? requesterName
            : (task?.requestedByName || action?.requestedByName || ""),
        requestedByUserId: String(task?.parentTaskKey || "").trim() ? undefined : task?.requestedByUserId,
        hasOtherAssignee,
    };
    const assigneeMayManage = viewerIsCurrentAssignee(viewer, {
        assigneeId: String(currentAssigneeId || ""),
        assigneeEmpId: assigneeCleared ? "" : String(task?.assigneeEmpId || action?.assignedToEmpId || ""),
        assigneeName: assigneeCleared ? "" : String(task?.assigneeName || ""),
    });
    const canManageTask = Boolean(viewerIsRequester || assigneeMayManage);
    const canDelete = false;
    const canCancel = Boolean(viewerIsRequester)
        && taskCountsAsGeneral(task, action)
        && !deleteSealed
        && !finishedForDelete
        && !generalTaskClosed(task)
        && !["Completed", "Cancelled", "Rejected"].includes(String(task?.status || action?.status || ""));
    const deleteBlockedByAssignee = Boolean(
        hasOtherAssignee
        && !canDelete
        && !deleteSealed
        && !finishedForDelete
        && !generalTaskClosed(task)
        && requesterMayDelete
    );
    const sourceGate = await evaluateSourceTaskCompletion(
        { task, action: action || mailAction || null },
        {
            category: manual
                ? (displayTaskType(task?.taskType) || "General Task")
                : deleteCategory,
            action: action || mailAction || null,
        },
    );

    const taskNumber = await taskNumberFor(target);

    const savedClose = task?.closeRequest || {};
    const taskDone = ["Completed", "Cancelled", "Rejected"].includes(String(task?.status || ""))
        || (Boolean(savedClose.closedAt) && !savedClose.reviewPending);
    const holdRow = {
        requestType: manual ? "" : (action?.requestType || ""),
        id: manual ? "" : String(action?.requestId || ""),
        assigneeId: String(currentAssigneeId || ""),
        assigneeName: cardAssignee.name,
        reassignedAssigneeName: assigneePair.reassignedAssigneeName,
        reassignedAssigneeId: assigneePair.reassignedAssigneeName ? String(currentAssigneeId || "") : "",
        originalAssigneeName,
        mainAssigneeName: assigneePair.mainAssigneeName || "",
        requesterName: cardRequester.name,
        displayStatus: detailDisplayStatus(task, action, manual),
        completionPending: completionAwaitingApproval(savedClose, taskDone),
        reviewPending: Boolean(savedClose.reviewPending) && !taskDone,
        closeScheduled: completionWindowOpen(task),
    };
    try {
        await attachHoldSteps([holdRow]);
    } catch (holdError) {
        console.error("Task waiting steps failed:", holdError);
    }

    const workOrderNo = isWorkOrderRequestType(action?.requestType)
        ? workOrderNoInText(action?.extra1, action?.extra2, action?.subjectName, task?.taskName, task?.description)
        : "";
    const labels = isWorkOrderRequestType(action?.requestType)
        ? await workOrderLabels({ workOrderNo, requestId: action?.requestId })
        : { projectName: "", workOrderDescription: "" };
    const projectName = labels.projectName;

    return {
        actionId: manual ? `manual-${task._id}` : String(action._id),
        taskNumber,
        workOrderNo,
        projectName,
        workOrderDescription: labels.workOrderDescription,
        manual,
        workflowLocked,
        canReassign: false,
        taskOwnerName: String(task?.parentTaskKey || "").trim()
            ? (requesterName || "System")
            : (String(task?.taskOwnerName || requesterName || "System").trim() || "System"),
        canDelete,
        canCancel,
        canManageTask,
        canAddWorkUpdate: canManageTask && !taskIsCancelled(task, action) && !generalTaskClosed(task),
        deleteBlockedByAssignee,
        accessPath: (manual
            ? isManualTaskType(displayTaskType(task?.taskType) || "General Task")
            : categoryFromRequestType(action?.requestType, action?.extra2 || "") === "General Task")
            ? ""
            : accessPathFor(
                destination,
                (action || mailAction)?.requestId,
                (action || mailAction)?.subjectEmployeeId,
                {
                    extra1: (action || mailAction)?.extra1 || task?.taskName,
                    extra2: (action || mailAction)?.extra2 || task?.description,
                    extra3: (action || mailAction)?.extra3,
                    requestType: (action || mailAction)?.requestType,
                },
            ),
        ...taskTitleAndDescription({
            requestType: manual ? task?.taskType : action?.requestType,
            extra1: manual ? task?.description : action?.extra1,
            extra2: manual ? "" : action?.extra2,
            extra3: manual ? "" : action?.extra3,
            subjectName: manual ? "" : action?.subjectName,
            subjectEmployeeId: manual ? "" : action?.subjectEmployeeId,
            comment: manual ? "" : action?.comment,
            requestedBy: requesterName,
            taskName: task?.taskName,
            description: task?.description || (manual ? "" : action?.extra2),
            manual,
            source,
            ...(manual ? {} : vehicleDisplayFor(action, vehicles)),
        }),
        taskCategory: String(task?.parentTaskKey || "").trim()
            ? "General Task"
            : (manual
                ? (displayTaskType(task?.taskType) || "General Task")
                : categoryFromRequestType(action?.requestType, action?.extra2 || "")),
        displayStatus: detailDisplayStatus(task, action, manual),
        holdSteps: holdRow.holdSteps || [],
        requestType: String(task?.parentTaskKey || "").trim()
            ? "General Task"
            : (manual ? displayTaskType(task.taskType) : action.requestType),
        priority: (!String(task?.parentTaskKey || "").trim() && (manual
            ? (displayTaskType(task?.taskType) || "General Task")
            : categoryFromRequestType(action?.requestType, action?.extra2 || "")) === "System Task")
            ? "High"
            : (task?.priority || "Medium"),
        status: task?.status || action?.status || "Pending",
        requestDate: manual
            ? ((detachedExpiry && (mailAction?.requestedDate || task?.completionDate))
                ? (mailAction?.requestedDate || task.completionDate)
                : task.createdAt)
            : (action.requestedDate || action.createdAt),
        completionDate: task?.completionDate || action?.actionedDate || null,
        originalCompletionDate: task?.originalCompletionDate || null,
        updatedAt: task?.updatedAt || action?.updatedAt || null,
        assigneeId: assigneeCleared
            ? ""
            : (!workflowAssigneeReplaced && taskClosed && originalAssigneeName && originalAssigneeId)
                ? originalAssigneeId
                : (cardAssignee.id || String(currentAssigneeId || "")),
        assigneeName: assigneeCleared
            ? ""
            : (!workflowAssigneeReplaced && taskClosed && originalAssigneeName)
                ? (assigneePair.mainAssigneeName || originalAssigneeName)
                : cardAssignee.name,
        assigneeEmpId: assigneeCleared
            ? ""
            : (!workflowAssigneeReplaced && taskClosed && originalAssigneeName)
                ? (originalEmp?.employeeId || task?.closeRequest?.originalAssigneeEmpId || "")
                : (cardAssignee.employeeId || assigneeEmpId || ""),
        assigneeRole: assigneeCleared
            ? ""
            : (!workflowAssigneeReplaced && taskClosed && originalAssigneeName) ? (originalEmp?.designation || "") : cardAssignee.role,
        assigneeEmail: assigneeCleared
            ? ""
            : (!workflowAssigneeReplaced && taskClosed && originalAssigneeName)
                ? (originalEmp?.companyEmail || originalEmp?.workEmail || "")
                : cardAssignee.email,
        assigneePhone: assigneeCleared ? "" : (!workflowAssigneeReplaced && taskClosed && originalAssigneeName) ? (originalEmp?.phone || "") : cardAssignee.phone,
        assigneePhoto: assigneeCleared
            ? ""
            : await signedProfilePhoto(
                (!workflowAssigneeReplaced && taskClosed && originalAssigneeName) ? (originalEmp?.profilePicture || "") : cardAssignee.photo,
            ),
        mainAssigneeName: assigneeCleared ? "" : (assigneePair.mainAssigneeName || cardAssignee.name),
        reassignedAssigneeName: assigneeCleared ? "" : assigneePair.reassignedAssigneeName,
        mainAssigneeRole: assigneeCleared ? "" : (showOriginalAssignee ? (originalEmp?.designation || "") : cardAssignee.role),
        mainAssigneePhoto: assigneeCleared
            ? ""
            : await signedProfilePhoto(
                showOriginalAssignee ? (originalEmp?.profilePicture || "") : cardAssignee.photo,
            ),
        reassignedAssigneePhoto: !assigneeCleared && assigneePair.reassignedAssigneeName
            ? await signedProfilePhoto(cardAssignee.photo)
            : "",
        originalAssigneeName,
        originalAssigneeId,
        requesterName: cardRequester.name,
        requesterBaseName: cardRequester.name,
        requesterRole: cardRequester.role,
        requesterEmail: cardRequester.email,
        requesterPhone: cardRequester.phone,
        requesterPhoto: await signedProfilePhoto(cardRequester.photo),
        attachments: task?.attachments || [],
        comments: [...(task?.comments || [])].sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt)),
        updates: markReassignmentEmails(task?.updates, emails)
            .map((item) => presentRejectionUpdate(item?.toObject ? item.toObject() : item, {
                reason: savedClose.reviewNote || "",
                description: savedClose.completionNote || "",
                returned: Boolean(savedClose.reviewReturned),
            }))
            .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt)),
        history: task?.history || [],
        emails,
        reminders: task?.reminders || { dueDate: true, overdue: false },
        notifications: {
            workUpdate: task?.notifications?.workUpdate !== false,
            comment: task?.notifications?.comment !== false,
        },
        department: (action?.requestType === "Vehicle Service Request"
            ? vehicleServiceStepDepartment(source.stage || String(action?.extra2 || "").match(/Current stage:\s*([^.\n]+)/i)?.[1])
            : "")
            || assigneeEmp?.department
            || requester?.department
            || "",
        relatedTo: relatedLabel(destination.module, destination.label),
        lastUpdatedBy: [...(task?.history || [])].reverse().find((item) => item?.actorName)?.actorName || cardAssignee.name || "",
        handoff: await handoffPeople(task?.history, cardAssignee.name),
        ...(await closeFlags(task, viewer, currentAssigneeId, assigneeEmpId, action)),
        sourcePending: Boolean(sourceGate.pending),
        sourceStatus: sourceGate.status || "",
        sourceLink: sourceGate.link || "",
        sourcePendingMessage: sourceGate.message || "",
        module: destination.module,
        moduleLabel: destination.label,
        modulePath: destination.path,
    };
}

const EMPLOYEE_LOOKUP_SELECT = "firstName lastName employeeId designation companyEmail workEmail profilePicture primaryReportee status";

function exactNamePattern(value) {
    return new RegExp(`^${escapeIdPattern(value)}$`, "i");
}

async function loadNamedEmployee(named) {
    if (!named?._id) return null;
    const [detailed] = await loadPeopleDetails([named._id], [named.employeeId]);
    return detailed || named;
}

async function findEmployeeByName(fullName) {
    const parts = String(fullName || "").trim().split(/\s+/).filter(Boolean);
    if (!parts.length || parts.join(" ").toLowerCase() === "system") return null;
    const cuts = parts.length === 1
        ? [1]
        : Array.from({ length: parts.length - 1 }, (_, index) => index + 1);
    for (const cut of cuts) {
        const firstName = parts.slice(0, cut).join(" ");
        const lastName = parts.slice(cut).join(" ");
        const query = lastName
            ? { firstName: exactNamePattern(firstName), lastName: exactNamePattern(lastName) }
            : { firstName: exactNamePattern(firstName) };
        const named = await EmployeeBasic.findOne(query).select(EMPLOYEE_LOOKUP_SELECT).lean();
        if (named) return loadNamedEmployee(named);
    }
    return loadNamedEmployee(await findEmployeeByCompactName(parts));
}

function compactPersonName(value) {
    return String(value || "").toLowerCase().replace(/[^a-z0-9]+/g, "");
}

async function findEmployeeByCompactName(parts) {
    const target = compactPersonName(parts.join(" "));
    if (target.length < 6) return null;
    const anchors = [...parts]
        .filter((part) => part.length >= 3)
        .sort((a, b) => b.length - a.length)
        .slice(0, 2);
    if (!anchors.length) return null;
    const rows = await EmployeeBasic.find({
        $and: anchors.map((token) => ({
            $or: [
                { firstName: new RegExp(escapeIdPattern(token), "i") },
                { lastName: new RegExp(escapeIdPattern(token), "i") },
            ],
        })),
    }).select(EMPLOYEE_LOOKUP_SELECT).limit(20).lean();
    const hits = rows.filter((emp) => compactPersonName(`${emp.firstName || ""} ${emp.lastName || ""}`) === target);
    if (hits.length === 1) return hits[0];
    const active = hits.filter((emp) => String(emp.status || "") !== "Left User");
    return active.length === 1 ? active[0] : null;
}

async function requestedUser(userId) {
    if (!isObjectId(userId)) return null;
    return User.findById(userId).select("name employeeId email companyEmail profilePicture").lean();
}

async function employeeForUser(user) {
    if (!user) return null;
    const code = String(user.employeeId || "").trim();
    if (isObjectId(code)) {
        const [byId] = await loadPeopleDetails([code], []);
        if (byId) return byId;
    }
    if (code) {
        const [byCode] = await loadPeopleDetails([], [code]);
        if (byCode) return byCode;
    }
    const emails = [...new Set(
        [user.companyEmail, user.email]
            .map((value) => String(value || "").trim().toLowerCase())
            .filter((value) => value.includes("@")),
    )];
    if (!emails.length) return null;
    const row = await EmployeeBasic.findOne({
        $or: emails.flatMap((email) => ([
            { companyEmail: exactNamePattern(email) },
            { workEmail: exactNamePattern(email) },
        ])),
    }).select(EMPLOYEE_LOOKUP_SELECT).lean();
    return loadNamedEmployee(row);
}

function withUserPhoto(employee, user) {
    if (!employee) return null;
    const photo = String(employee.profilePicture || "").trim();
    const userPhoto = String(user?.profilePicture || "").trim();
    if (photo || !userPhoto) return employee;
    return { ...employee, profilePicture: userPhoto };
}

async function findAssignee(assigneeId) {
    if (!isObjectId(assigneeId)) return null;
    return EmployeeBasic.findOne({ _id: assigneeId, status: { $ne: "Left User" } })
        .select("firstName lastName employeeId designation companyEmail workEmail profilePicture primaryReportee status loginThrough")
        .lean();
}

export const getTaskManagerTask = async (req, res) => {
    try {
        if (!(await denyUnlessViewer(req, res))) return;
        await promoteDueTaskCompletions();
        let target = await loadTarget(req.params.taskKey);
        if (!target) return res.status(404).json({ message: "Task not found." });
        const openedType = String(target.action?.requestType || "");
        const openedStatus = String(target.action?.status || "");
        if (
            (openedType === "Vehicle Value Missing" || openedType === "Asset Value Missing")
            && openedStatus !== "Pending"
            && openedStatus !== "On Hold"
        ) {
            const live = await DashboardAction.findOne({
                requestType: openedType,
                status: { $in: ["Pending", "On Hold"] },
            }).sort({ requestedDate: -1 }).select("_id").lean();
            if (live?._id) {
                const fresh = await loadTarget(String(live._id));
                if (fresh) target = fresh;
            }
        }
        if (
            target.kind === "manual"
            && /^Expiry follow-up required:/i.test(String(target.task?.taskName || ""))
        ) {
            try {
                const { repairDetachedExpiryFollowUps } = await import("../../utils/repairDetachedExpiryTasks.js");
                const closed = await repairDetachedExpiryFollowUps({ task: target.task });
                if (closed) {
                    const fresh = await loadTarget(req.params.taskKey);
                    if (fresh) target = fresh;
                }
            } catch (repairError) {
                console.error("Close detached expiry task:", repairError);
            }
        }
        if (target.action && /^(fine|group fine request)$/i.test(String(target.action.requestType || ""))) {
            const overlays = new Map();
            if (target.task) overlays.set(String(target.action._id), target.task);
            await alignOpenFineDashboardRows([target.action], overlays);
        }
        if (target.action && isLeaveAttendanceTaskType(target.action.requestType)) {
            const overlays = new Map();
            if (target.task) overlays.set(String(target.action._id), target.task);
            const moved = await alignOpenLeaveAttendanceAssignees([target.action], overlays);
            if (moved) {
                const fresh = await loadTarget(req.params.taskKey);
                if (fresh) target = fresh;
            }
        }
        if (target.action) {
            const hubPlan = await alignDecidedGeneralHubTasks([target.action]);
            const actionId = String(target.action._id || "");
            if (hubPlan.approved.some((action) => String(action._id || "") === actionId)) {
                applyHubDecisionToTask(target.task, "Approved");
            } else if (hubPlan.rejected.some((action) => String(action._id || "") === actionId)) {
                applyHubDecisionToTask(target.task, "Rejected");
            }
        }
        const viewer = await resolveTaskViewer(req);
        const detail = await buildDetail(target, viewer);
        detail.canReassign = false;
        detail.parentTaskKey = String(target.task?.parentTaskKey || "");
        detail.parentTaskNumber = String(target.task?.parentTaskNumber || "");
        detail.parentTaskName = String(target.task?.parentTaskName || "");
        if (detail.parentTaskKey) {
            const parentName = await parentTaskDisplayName(detail.parentTaskKey);
            if (parentName) detail.parentTaskName = parentName;
            if (!detail.parentTaskNumber) {
                const parentNumber = await parentTaskDisplayNumber(detail.parentTaskKey);
                if (parentNumber) detail.parentTaskNumber = parentNumber;
            }
        }
        detail.subtasks = await listSubtasks(detail.parentTaskKey || detail.actionId);
        const viewed = assigneeOf(target);
        const viewedRequester = await viewerIsTaskRequester(target.task, viewer, target.action);
        const viewedAssignee = viewerIsCurrentAssignee(viewer, {
            assigneeId: viewed.assigneeId,
            assigneeEmpId: viewed.assigneeEmpId,
            assigneeName: target.task?.assigneeName || target.action?.assignedToEmpId || "",
        });
        const openSubtasks = (detail.subtasks || []).filter((row) => !["Completed", "Cancelled", "Rejected", "Closed"].includes(String(row.status || "")));
        const viewedOpen = !["Completed", "Cancelled", "Rejected"].includes(String(target.task?.status || target.action?.status || ""));
        detail.canDetach = Boolean(
            viewedOpen
            && (detail.parentTaskKey || openSubtasks.length),
        );
        detail.detachNeedsRequest = Boolean(detail.canDetach && !viewedRequester && !viewedAssignee);
        const detachRequest = target.task?.detachRequest || {};
        const detachPending = String(detachRequest.status || "") === "Pending";
        detail.detachPending = detachPending;
        detail.detachRequest = detachPending ? {
            requestedByName: String(detachRequest.requestedByName || ""),
            requestedAt: detachRequest.requestedAt || null,
        } : null;
        detail.canDecideDetach = Boolean(detachPending && viewedRequester && detail.parentTaskKey);
        return res.status(200).json({ task: detail });
    } catch (error) {
        console.error("Task detail error:", error);
        return res.status(500).json({ message: "Failed to load task details" });
    }
};

export const updateTaskManagerTask = async (req, res) => {
    try {
        if (!(await denyUnlessViewer(req, res))) return;
        const target = await loadTarget(req.params.taskKey);
        if (!target) return res.status(404).json({ message: "Task not found." });
        if (taskIsCancelled(target.task, target.action)) {
            return res.status(400).json({ message: "This task is cancelled. No further action is available." });
        }
        if (generalTaskClosed(target.task)) {
            return res.status(400).json({ message: "This task is closed. Edit is disabled." });
        }

        const taskType = canonicalTaskType(req.body?.taskType);
        const priority = String(req.body?.priority || "").trim();
        const taskName = String(req.body?.taskName || "").trim();
        const description = String(req.body?.description || "").trim();
        const assigneeId = String(req.body?.assigneeId || "").trim();
        const completionDate = parseCompletionDate(req.body?.completionDate);
        const attachments = Array.isArray(req.body?.attachments) ? req.body.attachments : [];

        if (!isManualTaskType(taskType) || !isManualTaskType(target.task?.taskType)) {
            return res.status(400).json({ message: "Only General Task or Project Task can be updated here." });
        }
        if (!PRIORITIES.has(priority)) return res.status(400).json({ message: "Choose a task priority." });
        if (!taskName) return res.status(400).json({ message: "Task name is required." });
        if (taskName.length > 50) return res.status(400).json({ message: "Task name must be 50 characters or less." });
        if (!isObjectId(assigneeId)) return res.status(400).json({ message: "Select an assignee." });
        if (!completionDate) return res.status(400).json({ message: "Due date is required." });
        const shownDate = shownCompletionDate(target.task, target.action);
        if (dubaiDateKey(shownDate) && dubaiDateKey(shownDate) !== dubaiDateKey(completionDate)) {
            return res.status(403).json({ message: "Only the assignee can change the due date." });
        }

        const assignee = await findAssignee(assigneeId);
        if (!assignee) return res.status(400).json({ message: "Selected assignee was not found." });
        const previousAssigneeId = String(assigneeOf(target).assigneeId || "");
        if (String(assignee._id) !== previousAssigneeId && !isTaskManagerWebEmployee(assignee)) {
            return res.status(400).json({ message: TASK_MANAGER_ASSIGNEE_MESSAGE });
        }
        const viewer = await resolveTaskViewer(req);
        const assigning = req.body?.assign === true;
        const requesterMayEdit = await viewerIsTaskRequester(target.task, viewer, target.action);
        if (assigning) {
            if (!(Boolean(viewer?.superUser) || requesterMayEdit)) {
                return res.status(403).json({
                    message: "Only the requester or an admin super user can assign this task.",
                });
            }
        } else if (!taskCountsAsGeneral(target.task, target.action)) {
            return res.status(403).json({ message: "Only a general task can be edited." });
        } else if (!requesterMayEdit) {
            return res.status(403).json({
                message: "Only the requester can edit a general task.",
            });
        }
        if (assigning && !target.task?.closeRequest?.reviewAccepted) {
            return res.status(400).json({
                message: "Assign is available after the requester approves the completed task.",
            });
        }
        const previous = assigneeOf(target);
        const assigneeChanged = String(previous.assigneeId) !== String(assignee._id);

        const storedFiles = [];
        for (const file of attachments) {
            const data = String(file?.data || "");
            const name = String(file?.name || "attachment").trim() || "attachment";
            if (!data) continue;
            const uploaded = await uploadDocumentToS3(data, "task-manager", name, "raw");
            storedFiles.push({ fileName: name, key: uploaded.publicId || "", url: uploaded.url || "" });
        }

        const assigneeName = personName(assignee) || assignee.employeeId || "Unassigned";
        const previousAssigneeName = assigneeChanged
            ? await nameOfAssignee(previous, target.task?.assigneeName || viewer.name)
            : "";
        let saved;
        if (target.kind === "manual") {
            const task = target.task;
            if (assigneeChanged) {
                rememberOriginalAssignee(task, previous, previousAssigneeName);
                giveTaskToAssignee(task);
            } else if (assigning) {
                giveTaskToAssignee(task);
            }
            task.taskType = taskType;
            task.priority = priority;
            task.taskName = taskName;
            task.description = description;
            task.assignee = assignee._id;
            task.assigneeEmpId = assignee.employeeId || "";
            task.assigneeName = assigneeName;
            const dateChange = applyChangedCompletionDate(task, completionDate, shownCompletionDate(task, target.action));
            if (storedFiles.length) task.attachments = [...(task.attachments || []), ...storedFiles];
            task.history = task.history || [];
            if (dateChange.changed) {
                task.history.push(historyEntry(
                    "Completion Date",
                    `Due date changed from ${dateChange.fromLabel || "—"} to ${dateChange.toLabel}.`,
                    viewer.name,
                ));
            }
            if (assigning) {
                task.history.push(historyEntry("Assigned", `Assigned to ${assigneeName}.`, viewer.name));
            } else {
                task.history.push(historyEntry("Edited", "Task details were updated.", viewer.name));
                if (assigneeChanged) {
                    task.history.push(historyEntry("Reassigned", `Assignee changed to ${assigneeName}.`, viewer.name));
                }
            }
            if (!assigning && !assigneeChanged) {
                await emailTaskHistory(task, {
                    event: "Edited",
                    detail: "Task details were updated.",
                    actorName: viewer.name,
                });
            }
            saved = await task.save();
            await syncManualTaskNotification(saved);
        } else {
            const action = target.action;
            let overlay = target.task;
            if (!overlay) overlay = await ensureOverlay(action);
            if (assigneeChanged) {
                rememberOriginalAssignee(overlay, previous, previousAssigneeName);
                giveTaskToAssignee(overlay);
            } else if (assigning) {
                giveTaskToAssignee(overlay);
            }
            overlay.taskType = taskType;
            overlay.priority = priority;
            overlay.taskName = taskName;
            overlay.description = description;
            overlay.assignee = assignee._id;
            overlay.assigneeEmpId = assignee.employeeId || "";
            overlay.assigneeName = assigneeName;
            const dateChange = applyChangedCompletionDate(overlay, completionDate, shownCompletionDate(overlay, action));
            if (storedFiles.length) overlay.attachments = [...(overlay.attachments || []), ...storedFiles];
            overlay.history = overlay.history || [];
            if (dateChange.changed) {
                overlay.history.push(historyEntry(
                    "Completion Date",
                    `Due date changed from ${dateChange.fromLabel || "—"} to ${dateChange.toLabel}.`,
                    viewer.name,
                ));
            }
            overlay.history.push(historyEntry(
                assigning ? "Assigned" : assigneeChanged ? "Reassigned" : "Edited",
                assigning || assigneeChanged ? `Assigned to ${assigneeName}.` : "Task details were updated.",
                viewer.name,
            ));
            if (!assigning && !assigneeChanged) {
                await emailTaskHistory(overlay, {
                    event: "Edited",
                    detail: "Task details were updated.",
                    actorName: viewer.name,
                });
            }
            saved = await overlay.save();
            action.extra1 = taskName;
            action.assignedTo = assignee._id;
            action.assignedToEmpId = assignee.employeeId || "";
            await action.save();
        }

        if ((assigneeChanged || assigning) && saved) {
            const destination = moduleForText(taskName, description, taskType, target.action?.requestType);
            try {
                await collapseOpenDuplicatesOf(target.action);
            } catch (collapseError) {
                console.error("Duplicate task cleanup failed:", collapseError);
            }
            try {
                await keepReassignmentVisible(saved, target, {
                    previous,
                    newAssignee: assignee,
                    reassigneeName: assigneeName,
                    taskName,
                    moduleName: destination.module,
                });
            } catch (noticeError) {
                console.error("Reassignment notice failed:", noticeError);
            }
            try {
                await sendTaskReassignedEmail({
                    toEmp: assignee,
                    taskName,
                    taskNumber: await taskNumberFor(target),
                    description: saved.description || description,
                    status: saved.status || "Pending",
                    createdAt: saved.createdAt,
                    assignedBy: viewer.name,
                    assignedTo: assigneeName,
                    updatedBy: viewer.name,
                    remarks: assigning
                        ? "The requester assigned this task to you."
                        : "The task was updated and assigned to you.",
                    heading: assigning ? "Task Assigned" : "Task Reassigned",
                    modulePath: destination.path,
                    taskPath: taskOpenPath(taskRecordKey(target, saved)),
                    requesterName: saved.requestedByName,
                    recordId: String(target.action?._id || saved?._id || ""),
                });
            } catch (mailError) {
                console.error("Task edit reassignment email failed:", mailError);
            }
        }

        const fresh = await loadTarget(req.params.taskKey);
        return res.status(200).json({
            message: assigning ? "Task assigned" : "Task updated",
            task: await buildDetail(fresh, viewer),
        });
    } catch (error) {
        console.error("Update task error:", error);
        const message = String(error?.message || "");
        if (/Only PDF|upload|JPEG|PNG|file/i.test(message)) {
            return res.status(400).json({ message: message.replace(/^Failed to upload to storage:\s*/i, "") });
        }
        return res.status(500).json({ message: "Failed to update task" });
    }
};

async function parentTaskDisplayName(parentTaskKey) {
    const target = await loadTarget(parentTaskKey);
    if (!target) return "";
    const manual = target.kind === "manual";
    const task = target.task;
    const action = target.action;
    const titled = taskTitleAndDescription({
        requestType: manual ? task?.taskType : action?.requestType,
        extra1: manual ? task?.description : action?.extra1,
        extra2: manual ? "" : action?.extra2,
        extra3: manual ? "" : action?.extra3,
        subjectName: manual ? "" : action?.subjectName,
        subjectEmployeeId: manual ? "" : action?.subjectEmployeeId,
        comment: manual ? "" : action?.comment,
        taskName: task?.taskName,
        description: task?.description || (manual ? "" : action?.extra2),
        manual,
    });
    return String(titled?.taskName || task?.taskName || action?.subjectName || "").trim();
}

async function parentTaskDisplayNumber(parentTaskKey) {
    const target = await loadTarget(parentTaskKey);
    if (!target) return "";
    return String(target.task?.taskNumber || target.action?.taskNumber || "").trim();
}

async function listSubtasks(parentTaskKey) {
    const key = String(parentTaskKey || "").trim();
    if (!key) return [];
    const rows = await TaskManagerTask.find({ parentTaskKey: key })
        .select("taskNumber taskName taskType priority status assignee assigneeEmpId assigneeName completionDate createdAt requestedByName")
        .sort({ createdAt: -1 })
        .lean();
    return rows.map((row) => ({
        actionId: `manual-${row._id}`,
        taskNumber: row.taskNumber || "",
        taskName: row.taskName || "",
        taskType: row.taskType || "General Task",
        priority: row.priority || "",
        status: row.status || "Pending",
        assigneeId: row.assignee ? String(row.assignee) : "",
        assigneeEmpId: row.assigneeEmpId || "",
        assigneeName: row.assigneeName || "",
        completionDate: row.completionDate || null,
        createdAt: row.createdAt || null,
        requestedByName: row.requestedByName || "",
    }));
}

export const reassignTaskManagerTask = async (req, res) => {
    return res.status(403).json({ message: "Reassign is no longer available." });
    try {
        if (!(await denyUnlessViewer(req, res))) return;
        const target = await loadTarget(req.params.taskKey);
        if (!target) return res.status(404).json({ message: "Task not found." });
        if (generalTaskClosed(target.task)) {
            return res.status(400).json({ message: "This task is closed. Reassign is disabled." });
        }
        const viewer = await resolveTaskViewer(req);
        const current = assigneeOf(target);
        const originalPerson = target.task ? await resolveOriginalAssignee(target.task) : null;
        const requesterMayReassign = await viewerIsTaskRequester(target.task, viewer, target.action);
        const savedForAccess = closeSnapshot(target.task);
        const accessStatus = String(target.task?.status || "");
        const accessDone = accessStatus === "Completed"
            || (Boolean(savedForAccess.closedAt) && !savedForAccess.reviewPending);
        const reassignClosed = ["Completed", "Cancelled", "Rejected"].includes(accessStatus)
            || (Boolean(savedForAccess.closedAt) && !savedForAccess.reviewPending);
        const reassignOpen = target.task
            ? !reassignClosed
            : Boolean(target.action) && !dashboardActionIsClosed(target.action);
        // Rejection sends the task back. The completion timestamp from that review
        // can still be stored, and it must not keep Reassign away from the assignee.
        const reviewPending = Boolean(savedForAccess.reviewPending) && !accessDone;
        const completionPending = completionAwaitingApproval(savedForAccess, accessDone);
        const reassignAccess = taskEditAndReassignAccess({
            open: reassignOpen,
            superUser: Boolean(viewer?.superUser),
            requester: requesterMayReassign,
            assignee: viewerIsCurrentAssignee(viewer, {
                assigneeId: current.assigneeId,
                assigneeEmpId: current.assigneeEmpId,
                assigneeName: target.task?.assigneeName,
            }),
            originalAssignee: viewerMatchesEmployee(viewer, originalPerson),
            reviewPending,
            completionPending,
            reviewAccepted: Boolean(savedForAccess.reviewAccepted) && !reviewPending && reassignOpen,
        });
        if (!taskAllowsManualReassign(categoryOfTarget(target))) {
            return res.status(403).json({
                message: "This task follows the ERP workflow. Reassign it from the related record.",
            });
        }
        if (!reassignAccess.canReassign) {
            const approved = Boolean(savedForAccess.reviewAccepted) && !savedForAccess.reviewPending && !reassignClosed;
            return res.status(403).json({
                message: approved
                    ? "This task was approved. Use Assign to update it and choose the assignee."
                    : savedForAccess.reviewPending
                        ? "Only the requester or an admin super user can reassign this task after the assignee completed it."
                        : "Only the requester, the current assignee, the original assignee, or the admin super user can reassign this task.",
            });
        }

        const assigneeId = String(req.body?.assigneeId || "").trim();
        const reason = String(req.body?.reason || "").trim();
        if (!isObjectId(assigneeId)) return res.status(400).json({ message: "Select a new assignee." });
        if (!reason) return res.status(400).json({ message: "Reason for reassignment is required." });
        if (reason.length > 500) return res.status(400).json({ message: "Reason must be 500 characters or less." });

        const assignee = await findAssignee(assigneeId);
        if (!assignee) return res.status(400).json({ message: "Selected assignee was not found." });
        const assigneeName = personName(assignee) || assignee.employeeId || "Unassigned";
        const savedClose = closeSnapshot(target.task);
        const inReview = Boolean(savedClose.reviewPending);
        const assigneeWasCleared = Boolean(savedClose.assigneeCleared);
        const sameAssignee = String(current.assigneeId || "") === String(assignee._id)
            || Boolean(
                current.assigneeEmpId
                && assignee.employeeId
                && String(current.assigneeEmpId).trim().toLowerCase() === String(assignee.employeeId).trim().toLowerCase(),
            );
        if (sameAssignee && !inReview && !assigneeWasCleared) {
            return res.status(400).json({ message: "This task is already assigned to that employee." });
        }
        const previousName = await nameOfAssignee(
            current,
            savedClose.returnAssigneeName || (target.kind === "manual" ? target.task?.assigneeName : target.task?.assigneeName || ""),
        );
        const detail = reassignmentWorkText(previousName, assigneeName, reason);

        let taskName = "";
        let requesterName = "";
        let modulePath = "/task-manager";
        let moduleName = "general";
        let noticeTask = null;

        if (target.kind === "manual") {
            const task = target.task;
            rememberOriginalAssignee(task, current, previousName);
            giveTaskToAssignee(task);
            task.assignee = assignee._id;
            task.assigneeEmpId = assignee.employeeId || "";
            task.assigneeName = assigneeName;
            task.history = task.history || [];
            task.history.push(historyEntry("Reassigned", detail, viewer.name));
            await pushWorkUpdate(task, {
                authorName: viewer.name,
                authorRole: await authorRoleFor(viewer),
                kind: "Reassigned",
                badge: "Reassigned",
                text: detail,
            }, SILENT_MAIL);
            await task.save();
            await syncManualTaskNotification(task);
            taskName = task.taskName;
            requesterName = task.requestedByName;
            const destination = moduleForText(task.taskName, task.description, task.taskType);
            modulePath = destination.path;
            moduleName = destination.module;
            noticeTask = task;
        } else {
            const action = target.action;
            action.assignedTo = assignee._id;
            action.assignedToEmpId = assignee.employeeId || "";
            await action.save();
            let overlay = target.task;
            if (!overlay) overlay = await ensureOverlay(action);
            rememberOriginalAssignee(overlay, current, previousName);
            giveTaskToAssignee(overlay);
            overlay.assignee = assignee._id;
            overlay.assigneeEmpId = assignee.employeeId || "";
            overlay.assigneeName = assigneeName;
            overlay.history = overlay.history || [];
            overlay.history.push(historyEntry("Reassigned", detail, viewer.name));
            await pushWorkUpdate(overlay, {
                authorName: viewer.name,
                authorRole: await authorRoleFor(viewer),
                kind: "Reassigned",
                badge: "Reassigned",
                text: detail,
            }, SILENT_MAIL);
            await overlay.save();
            try {
                const { syncMomPendingWithAssignee } = await import("../../utils/syncMomPendingWith.js");
                await syncMomPendingWithAssignee(action, assignee);
            } catch (momError) {
                console.error("MOM pending with was not updated:", momError);
            }
            taskName = overlay.taskName || action.extra1 || action.requestType;
            requesterName = overlay.requestedByName || action.requestedByName || "";
            const destination = moduleForRequestType(action.requestType, `${action.extra1 || ""} ${action.extra2 || ""} ${action.extra3 || ""}`);
            modulePath = destination.path;
            moduleName = destination.module;
            noticeTask = overlay;
        }

        try {
            await collapseOpenDuplicatesOf(target.action || noticeTask);
        } catch (collapseError) {
            console.error("Duplicate task cleanup failed:", collapseError);
        }
        try {
            await keepReassignmentVisible(noticeTask, target, {
                previous: current,
                newAssignee: assignee,
                reassigneeName: assigneeName,
                taskName,
                moduleName,
            });
        } catch (noticeError) {
            console.error("Reassignment notice failed:", noticeError);
        }
        if (target.kind !== "manual" && target.action) {
            try {
                await shareReassignedModuleNotifications({
                    action: target.action,
                    originalId: noticeTask?.closeRequest?.originalAssigneeId,
                    originalEmpId: noticeTask?.closeRequest?.originalAssigneeEmpId || "",
                    reassigneeId: assignee._id,
                    reassigneeEmpId: assignee.employeeId || "",
                });
            } catch (shareError) {
                console.error("Reassignment notification share failed:", shareError);
            }
        }
        const openPath = taskOpenPath(taskRecordKey(target, noticeTask));
        const recordId = String(target.action?._id || noticeTask?._id || "");

        let emailSent = false;
        try {
            const result = await sendTaskReassignedEmail({
                toEmp: assignee,
                taskName,
                taskNumber: await taskNumberFor(target),
                description: noticeTask?.description || "",
                status: noticeTask?.status || "Pending",
                createdAt: noticeTask?.createdAt,
                assignedBy: viewer.name,
                assignedTo: assigneeName,
                updatedBy: viewer.name,
                remarks: reason,
                heading: "Task Reassigned",
                modulePath,
                taskPath: openPath,
                requesterName,
                recordId,
            });
            emailSent = Boolean(result.sent);
        } catch (mailError) {
            console.error("Reassignment email failed:", mailError);
        }
        if (emailSent && noticeTask?.updates?.length) {
            const last = noticeTask.updates[noticeTask.updates.length - 1];
            const kind = String(last?.kind || last?.badge || "");
            if (kind === "Reassigned") {
                last.emailSent = true;
                last.assigneeNotified = true;
                last.assigneeName = assigneeName;
                noticeTask.markModified("updates");
                await noticeTask.save();
            }
        }

        const fresh = await loadTarget(req.params.taskKey);
        const sentBack = personBaseName(previousName).toLowerCase() === personBaseName(assigneeName).toLowerCase();
        return res.status(200).json({
            message: sentBack
                ? (emailSent
                    ? `Task sent back to ${assigneeName}. They were emailed.`
                    : `Task sent back to ${assigneeName}. The email could not be sent.`)
                : (emailSent
                    ? "Task reassigned. It stays with the original assignee and the new assignee. The new assignee was emailed."
                    : "Task reassigned. It stays with both assignees. The new assignee email could not be sent."),
            emailSent,
            task: await buildDetail(fresh, viewer),
        });
    } catch (error) {
        console.error("Reassign task error:", error);
        return res.status(500).json({ message: "Failed to reassign task" });
    }
};

export const returnTaskManagerTask = async (req, res) => {
    try {
        if (!(await denyUnlessViewer(req, res))) return;
        const note = readDescription(req.body);
        if (note.error) return res.status(400).json({ message: note.error });
        const target = await loadTarget(req.params.taskKey);
        if (!target?.task) return res.status(404).json({ message: "Task not found." });
        const viewer = await resolveTaskViewer(req);
        const task = target.task;
        if (!taskWasReassigned(task)) return res.status(400).json({ message: "Only a reassigned task can be returned." });
        if (task.status === "Completed" || task.status === "Cancelled") {
            return res.status(400).json({ message: "This task is already closed." });
        }
        const current = assigneeOf(target);
        if (!viewerIsCurrentAssignee(viewer, { ...current, assigneeName: task.assigneeName })) {
            return res.status(403).json({ message: "Only the current assignee can return this task." });
        }
        const original = await resolveOriginalAssignee(task);
        if (!original) return res.status(400).json({ message: "The original assignee could not be found." });
        if (viewerMatchesEmployee(viewer, original)) {
            return res.status(400).json({ message: "This task is already with the original assignee." });
        }
        const originalName = personName(original) || task.closeRequest?.originalAssigneeName || "the original assignee";
        clearPendingCompletion(task);
        const text = `Returned to ${originalName}. ${note.text}`;
        if (target.kind !== "manual" && target.action) {
            target.action.assignedTo = original._id;
            target.action.assignedToEmpId = original.employeeId || "";
            await target.action.save();
            try {
                await dismissModuleBarShares(target.action.requestId);
            } catch (shareError) {
                console.error("Return notification share clear failed:", shareError);
            }
        }
        task.assignee = original._id;
        task.assigneeEmpId = original.employeeId || "";
        task.assigneeName = originalName;
        task.history = task.history || [];
        task.history.push(historyEntry("Returned", text, viewer.name));
        await pushWorkUpdate(task, {
            authorName: viewer.name,
            authorRole: await authorRoleFor(viewer),
            kind: "Returned",
            badge: "Returned",
            text,
        }, SILENT_MAIL);
        await task.save();
        if (!task.sourceDashboardActionId) await syncManualTaskNotification(task);
        try {
            // The return stays on the task and in the email. It does not open a vehicle, employee, or company bell.
            await closeReassignmentNotices(task);
        } catch (noticeError) {
            console.error("Return notice clear failed:", noticeError);
        }
        const recordId = String(target.action?._id || task._id || "");
        let emailSent = false;
        try {
            const taskNumber = await taskNumberFor(target);
            const sent = await mailEmployee(original, {
                ...taskActionMail({
                    action: "returned",
                    actorName: viewer.name,
                    recipientName: originalName,
                    hello: originalName,
                    lines: [
                        `${viewer.name} returned this task to you.`,
                        `Task number: ${taskNumber || "—"}`,
                        `Task name: ${task.taskName || "Task"}`,
                    ],
                    taskName: task.taskName,
                    taskNumber,
                    description: note.text,
                    eventDescription: note.text,
                    taskType: task.taskType,
                    priority: task.priority,
                    dueDate: task.completionDate,
                    assignedTo: task.assigneeName,
                    assignedBy: task.requestedByName,
                    createdBy: task.requestedByName,
                    status: task.status,
                    link: taskDetailLink(target),
                }),
                recordId,
                emailType: "Task returned",
            });
            emailSent = Boolean(sent?.sent);
        } catch (mailError) {
            console.error("Return email failed:", mailError);
        }
        const fresh = await loadTarget(req.params.taskKey);
        return res.status(200).json({
            message: emailSent
                ? "Task returned. The original assignee was emailed."
                : "Task returned. The original assignee email could not be sent.",
            emailSent,
            task: await buildDetail(fresh, viewer),
        });
    } catch (error) {
        console.error("Return task error:", error);
        return res.status(500).json({ message: "Failed to return task" });
    }
};

async function resolveTaskRequesterEmployee(task, fallbackName = "") {
    if (String(task?.parentTaskKey || "").trim()) {
        const parentAssignee = await parentAssigneeForSubtask(task);
        if (parentAssignee) return parentAssignee;
    }
    const user = await requestedUser(task?.requestedByUserId);
    const linked = await employeeForUser(user);
    if (linked?._id) return withUserPhoto(linked, user);
    const name = personBaseName(fallbackName) || personBaseName(task?.requestedByName) || personBaseName(user?.name);
    if (!name || isSystemRequester(name)) return null;
    return withUserPhoto(await findEmployeeByName(name), user);
}

async function closeTaskForRequester(res, target, viewer, noteText, taskKey) {
    const task = target.task;
    if (task.status === "Completed" || task.status === "Cancelled" || task.status === "Rejected") {
        res.status(400).json({ message: "This task is already closed." });
        return true;
    }
    if (await blockOpenWorkOrderProject(res, target.action)) return true;
    if (await blockUntilSourceFinished(res, target)) return true;
    if (await blockUntilSubtasksFinished(res, target)) return true;
    const stage = captureStageBeforeClose(task);
    const note = String(noteText || "").trim();
    await giveTaskBackToOriginalAssignee(task, target, viewer.name);
    task.status = "Completed";
    const savedClose = closeSnapshot(task);
    task.closeRequest = {
        ...savedClose,
        closedAt: new Date(),
        closedByName: viewer.name,
        completesAt: null,
        reviewPending: false,
        stageBeforeClose: stage,
        finishedBy: rememberFinishedPeople(savedClose, [
            {
                employeeId: task.assignee,
                empId: task.assigneeEmpId,
                name: task.assigneeName,
                role: "assignee",
            },
            {
                name: task.requestedByName,
                role: "requester",
            },
        ]),
    };
    task.markModified("closeRequest");
    task.history = task.history || [];
    task.history.push(historyEntry("Closed", note ? `${viewer.name} closed this task. ${note}` : `${viewer.name} closed this task.`, viewer.name));
    await pushWorkUpdate(task, {
        authorName: viewer.name,
        authorRole: await authorRoleFor(viewer),
        kind: "Work Update",
        badge: "Closed",
        text: note || `${viewer.name} closed this task. The requester can reopen it.`,
    }, SILENT_MAIL);
    await task.save();
    if (!task.sourceDashboardActionId) await syncManualTaskNotification(task);
    try {
        await releaseCompletedTaskFromNotificationBars(task, target.action);
    } catch (noticeError) {
        console.error("Completed task notification clear failed:", noticeError);
    }
    let requesterMailed = false;
    try {
        const requester = await resolveTaskRequesterEmployee(task);
        const requesterName = personName(requester) || personBaseName(task.requestedByName) || "there";
        const sent = await mailEmployee(requester, {
            ...taskActionMail({
                action: "closed",
                actorName: viewer.name,
                recipientName: requesterName,
                hello: requesterName,
                lines: [
                    `${viewer.name} closed this task.`,
                    "Open the task and choose Reopen the task to return it to the stage it was in before it closed.",
                ],
                taskName: task.taskName,
                taskNumber: task.taskNumber,
                description: note,
                eventDescription: note,
                taskType: task.taskType,
                priority: task.priority,
                dueDate: task.completionDate,
                assignedTo: task.assigneeName,
                assignedBy: task.requestedByName,
                createdBy: task.requestedByName,
                status: task.status,
                link: taskDetailLink(target),
            }),
            recordId: String(target.action?._id || task._id || ""),
            emailType: "Task closed",
        });
        requesterMailed = Boolean(sent?.sent);
    } catch (mailError) {
        console.error("Requester close email failed:", mailError);
    }
    const fresh = await loadTarget(taskKey);
    res.status(200).json({
        message: requesterMailed
            ? "Task closed. The requester was emailed."
            : "Task closed. The requester email could not be sent.",
        emailSent: requesterMailed,
        task: await buildDetail(fresh || target, viewer),
    });
    return true;
}

export const submitTaskCompletion = async (req, res) => {
    try {
        if (!(await denyUnlessViewer(req, res))) return;
        const confirmClose = req.body?.confirmClose === true;
        const note = confirmClose
            ? { text: String(req.body?.description || req.body?.reason || "").trim().slice(0, 500) }
            : readDescription(req.body);
        if (note.error) return res.status(400).json({ message: note.error });
        const target = await loadTarget(req.params.taskKey);
        if (!target) return res.status(404).json({ message: "Task not found." });
        if (taskIsCancelled(target.task, target.action)) {
            return res.status(400).json({ message: "This task is cancelled. No further action is available." });
        }
        // Opening a workflow task (a fine, for example) uses the request itself.
        // The task row is created only when someone acts on it. Reassign already
        // creates that row. Close must do the same, or it answers "Task not found."
        if (!target.task && target.action) {
            target.task = await ensureOverlay(target.action);
            if (target.task?.isNew) {
                const named = await nameOfAssignee({
                    assigneeId: target.action.assignedTo,
                    assigneeEmpId: target.action.assignedToEmpId || "",
                }, "");
                if (named) target.task.assigneeName = named;
                if (!String(target.task.requestedByName || "").trim()) {
                    const sourceRequesters = await sourceRequesterNameMap([target.action]);
                    const requesterName = displayRequesterName("", target.action, sourceRequesters);
                    if (requesterName && requesterName !== "System") {
                        target.task.requestedByName = requesterName;
                    }
                }
            }
        }
        if (!target.task) return res.status(404).json({ message: "Task not found." });
        const viewer = await resolveTaskViewer(req);
        const task = target.task;
        const currentAssignee = assigneeOf(target);
        const originalAssignee = taskWasReassigned(task) ? await resolveOriginalAssignee(task) : null;
        const viewerIsReassignedHolder = Boolean(
            originalAssignee
            && viewerIsCurrentAssignee(viewer, currentAssignee)
            && !viewerMatchesEmployee(viewer, originalAssignee),
        );
        const mayCloseTask = Boolean(
            viewer?.superUser
            || viewerMatchesEmployee(viewer, originalAssignee)
            || (viewerIsCurrentAssignee(viewer, currentAssignee) && !viewerIsReassignedHolder),
        );
        const generalTask = isGeneralTask(task, target.action);
        if (confirmClose) {
            if (!generalTask) {
                return res.status(403).json({ message: "Only a general task can be closed from Task Manager." });
            }
            const savedClose = closeSnapshot(task);
            const assigneeMayClose = viewerIsCurrentAssignee(viewer, assigneeOf(target))
                && !savedClose.reviewPending
                && (savedClose.reviewAccepted || savedClose.assigneeCleared);
            if (!assigneeMayClose) {
                return res.status(403).json({
                    message: "Only the assignee can close this task.",
                });
            }
            if (await closeTaskForRequester(res, target, viewer, note.text, req.params.taskKey)) return;
            return;
        }
        if (!generalTask && !viewerIsReassignedHolder && mayCloseTask) {
            return res.status(403).json({ message: "Only a general task can be closed from Task Manager." });
        }
        if (generalTask) {
            if (task.status === "Completed" || task.status === "Cancelled" || task.status === "Rejected") {
                return res.status(400).json({ message: "This task is already closed." });
            }
            const saved = closeSnapshot(task);
            if (saved.reviewPending) {
                return res.status(400).json({ message: "This task is already with the requester for review." });
            }
            if (saved.reviewAccepted) {
                return res.status(400).json({ message: "This task is approved. The requester can close it." });
            }
            const current = assigneeOf(target);
            if (!viewerIsCurrentAssignee(viewer, current)) {
                return res.status(403).json({ message: "Only the assignee can close this task." });
            }
            if (await blockOpenWorkOrderProject(res, target.action)) return;
            if (await blockUntilSubtasksFinished(res, target)) return;
            const requester = await resolveTaskRequesterEmployee(task);
            if (!requester?._id) {
                return res.status(400).json({ message: "The original requester could not be found." });
            }
            const requesterName = personName(requester) || personBaseName(task.requestedByName) || "the requester";
            const assigneeName = task.assigneeName || viewer.name || "The assignee";
            task.closeRequest = {
                ...saved,
                reviewPending: true,
                reviewReturned: false,
                reviewAccepted: false,
                reviewNote: note.text,
                completionRequestedAt: new Date(),
                completionRequestedByName: viewer.name,
                completionNote: note.text,
                returnAssigneeId: task.assignee || null,
                returnAssigneeEmpId: task.assigneeEmpId || "",
                returnAssigneeName: assigneeName,
                completesAt: null,
            };
            task.markModified("closeRequest");
            task.status = "Pending";
            task.history = task.history || [];
            task.history.push(historyEntry("Pending Review", `${viewer.name} completed this task. ${note.text}`, viewer.name));
            const storedFiles = await storeTaskAttachments(req.body?.attachments);
            if (storedFiles.length) task.attachments = [...(task.attachments || []), ...storedFiles];
            await pushWorkUpdate(task, {
                authorName: viewer.name,
                authorRole: await authorRoleFor(viewer),
                kind: "Work Update",
                badge: "Pending Review",
                text: note.text,
            }, SILENT_MAIL);
            await task.save();
            await syncManualTaskNotification(task);
            let emailSent = false;
            try {
                const sent = await mailEmployee(requester, {
                    ...taskActionMail({
                        action: "completed",
                        actorName: viewer.name,
                        recipientName: requesterName,
                        hello: requesterName,
                        lines: [
                            `${viewer.name} completed this task and sent it to you for review.`,
                            "Accept and close it, or reject it with a reason.",
                        ],
                        taskName: task.taskName,
                        taskNumber: task.taskNumber,
                        description: note.text,
                        eventDescription: note.text,
                        items: storedFiles.map((file) => file.fileName).filter(Boolean),
                        taskType: task.taskType,
                        priority: task.priority,
                        dueDate: task.completionDate,
                        assignedTo: task.assigneeName,
                        assignedBy: task.requestedByName,
                        createdBy: task.requestedByName,
                        status: task.status,
                        link: taskDetailLink(target),
                    }),
                    recordId: String(task._id || ""),
                    emailType: "Task review",
                });
                emailSent = Boolean(sent?.sent);
            } catch (mailError) {
                console.error("General task review email failed:", mailError);
            }
            const fresh = await loadTarget(req.params.taskKey);
            return res.status(200).json({
                message: emailSent
                    ? "Sent to the requester for review. They were emailed."
                    : "Sent to the requester for review. The requester email could not be sent.",
                emailSent,
                task: await buildDetail(fresh, viewer),
            });
        }
        if (!taskWasReassigned(task)) {
            return res.status(400).json({ message: "Close confirmation is for a task that was reassigned." });
        }
        if (task.status === "Completed" || task.status === "Cancelled") {
            return res.status(400).json({ message: "This task is already closed." });
        }
        const current = assigneeOf(target);
        const original = await resolveOriginalAssignee(task);
        if (!original) return res.status(400).json({ message: "The original assignee could not be found." });
        if (!viewerIsCurrentAssignee(viewer, current) || viewerMatchesEmployee(viewer, original)) {
            return res.status(403).json({ message: "Only the reassigned employee can send this for confirmation." });
        }
        const saved = closeSnapshot(task);
        if (saved.completionRequestedAt && !saved.completionConfirmedAt && !saved.reassignmentReleased) {
            return res.status(400).json({ message: "This task is already waiting for the original assignee to approve it." });
        }
        if (await blockUntilSubtasksFinished(res, target)) return;
        const text = `${viewer.name} completed this task. ${note.text}`;
        task.closeRequest = {
            ...saved,
            completionRequestedAt: new Date(),
            completionRequestedById: isObjectId(viewer.employeeObjectId) ? viewer.employeeObjectId : (isObjectId(current.assigneeId) ? current.assigneeId : null),
            completionRequestedByName: viewer.name,
            completionNote: note.text,
            completionConfirmedAt: null,
            reassignmentReleased: false,
        };
        task.markModified("closeRequest");
        task.history = task.history || [];
        task.history.push(historyEntry("Completed", text, viewer.name));
        await pushWorkUpdate(task, {
            authorName: viewer.name,
            authorRole: await authorRoleFor(viewer),
            kind: "Work Update",
            badge: "Pending approval",
            text: note.text,
        }, SILENT_MAIL);
        await task.save();
        const destination = target.kind === "manual"
            ? moduleForText(task.taskName, task.description, task.taskType)
            : moduleForRequestType(target.action?.requestType, `${target.action?.extra1 || ""} ${target.action?.extra2 || ""} ${target.action?.extra3 || ""}`);
        if (original?._id) {
            try {
                await upsertTaskNotice(task, {
                    employeeId: original._id,
                    empId: original.employeeId || "",
                    taskName: task.taskName,
                    moduleName: destination.module,
                    taskKey: taskRecordKey(target, task),
                    noticeText: `${viewer.name} completed this task. Approve it or reject it with a reason.`,
                });
            } catch (noticeError) {
                console.error("Completion notice failed:", noticeError);
            }
        }
        let emailSent = false;
        try {
            const sent = await mailEmployee(original, {
                ...taskActionMail({
                    action: "completed",
                    actorName: viewer.name,
                    recipientName: personName(original) || "",
                    hello: personName(original) || "there",
                    lines: [
                        `${viewer.name} completed this task.`,
                        "Approve it, or reject it with a reason.",
                    ],
                    taskName: task.taskName,
                    taskNumber: task.taskNumber,
                    description: note.text,
                    eventDescription: note.text,
                    taskType: task.taskType,
                    priority: task.priority,
                    dueDate: task.completionDate,
                    assignedTo: task.assigneeName,
                    assignedBy: task.requestedByName,
                    createdBy: task.requestedByName,
                    status: task.status,
                    link: taskDetailLink(target),
                }),
                recordId: String(target.action?._id || task._id || ""),
                emailType: "Task completed",
            });
            emailSent = Boolean(sent?.sent);
        } catch (mailError) {
            console.error("Completion email failed:", mailError);
        }
        const fresh = await loadTarget(req.params.taskKey);
        return res.status(200).json({
            message: emailSent
                ? "Sent to the original assignee. They were emailed to approve or reject it."
                : "Sent to the original assignee. The email could not be sent.",
            emailSent,
            task: await buildDetail(fresh, viewer),
        });
    } catch (error) {
        console.error("Submit close error:", error);
        return res.status(500).json({ message: "Failed to send the close" });
    }
};

export const reviewGeneralTask = async (req, res) => {
    try {
        if (!(await denyUnlessViewer(req, res))) return;
        const decision = String(req.body?.decision || "").trim().toLowerCase();
        if (decision !== "approve" && decision !== "reject" && decision !== "close") {
            return res.status(400).json({ message: "Choose approve, reject, or close." });
        }
        const target = await loadTarget(req.params.taskKey);
        if (taskIsCancelled(target?.task, target?.action)) {
            return res.status(400).json({ message: "This task is cancelled. No further action is available." });
        }
        const reviewable = isGeneralTask(target.task) || String(target.task?.taskType || '') === 'System Task';
        if (!target?.task || !reviewable) {
            return res.status(400).json({ message: "This review is for a General Task or a System Task." });
        }
        const viewer = await resolveTaskViewer(req);
        const task = target.task;
        const saved = closeSnapshot(task);
        const reviewAssignee = viewerIsCurrentAssignee(viewer, assigneeOf(target));
        const requesterViewer = await viewerIsTaskRequester(task, viewer);
        if (decision === "close") {
            if (!reviewAssignee) {
                return res.status(403).json({ message: "Only the assignee can close this task." });
            }
        } else if (!requesterViewer) {
            return res.status(403).json({ message: "Only the requester can approve or reject this task." });
        }
        if (decision === "close") {
            if (!isGeneralTask(task, target.action)) {
                return res.status(400).json({ message: "Only a general task can be closed from Task Manager." });
            }
            const keepAssignee = Boolean(saved.reviewAccepted) && !saved.assigneeCleared;
            if ((!saved.assigneeCleared && !keepAssignee) || task.status === "Completed") {
                return res.status(400).json({ message: "Close is available after this task is approved, or when it has no assignee." });
            }
            if (await blockOpenWorkOrderProject(res, target.action)) return;
            if (await blockUntilSourceFinished(res, target)) return;
            if (await blockUntilSubtasksFinished(res, target)) return;
            task.status = "Completed";
            task.closeRequest = {
                ...saved,
                assigneeCleared: keepAssignee ? false : true,
                reviewPending: false,
                reviewReturned: false,
                reviewAccepted: false,
                closedAt: new Date(),
                closedByName: viewer.name,
                completionConfirmedAt: new Date(),
                completesAt: null,
                finishedBy: rememberFinishedPeople(saved, [
                    {
                        employeeId: task.assignee,
                        empId: task.assigneeEmpId,
                        name: task.assigneeName,
                        role: "assignee",
                    },
                    {
                        name: task.requestedByName,
                        role: "requester",
                    },
                ]),
            };
            task.markModified("closeRequest");
            task.history = task.history || [];
            task.history.push(historyEntry("Closed", `${viewer.name} closed this task. It is completed.`, viewer.name));
            await pushWorkUpdate(task, {
                authorName: viewer.name,
                authorRole: await authorRoleFor(viewer),
                kind: "Work Update",
                badge: "Closed",
                text: `${viewer.name} closed this task. It is completed.`,
            }, SILENT_MAIL);
            await task.save();
            await syncManualTaskNotification(task);
            const freshClosed = await loadTarget(req.params.taskKey);
            return res.status(200).json({
                message: "Task closed. It is completed.",
                task: await buildDetail(freshClosed, viewer),
            });
        }
        if (!saved.reviewPending || task.status === "Completed") {
            return res.status(400).json({ message: "This task is not waiting for review." });
        }
        if (decision === "approve" && isGeneralTask(task, target.action)) {
            if (await blockUntilSubtasksFinished(res, target)) return;
            const keptName = personBaseName(saved.returnAssigneeName || task.assigneeName) || "The assignee";
            const keptId = saved.returnAssigneeId || task.assignee;
            if (!task.assignee && saved.returnAssigneeId) task.assignee = saved.returnAssigneeId;
            if (!String(task.assigneeEmpId || "").trim() && saved.returnAssigneeEmpId) {
                task.assigneeEmpId = saved.returnAssigneeEmpId;
            }
            if (!String(task.assigneeName || "").trim() && saved.returnAssigneeName) {
                task.assigneeName = personBaseName(saved.returnAssigneeName) || saved.returnAssigneeName;
            }
            task.status = "Completed";
            task.closeRequest = {
                ...saved,
                reviewPending: false,
                reviewReturned: false,
                reviewAccepted: false,
                assigneeCleared: false,
                reassignmentReleased: false,
                finishedBy: rememberFinishedPeople(saved, [
                    {
                        employeeId: keptId,
                        empId: task.assigneeEmpId || saved.returnAssigneeEmpId,
                        name: keptName,
                        role: "assignee",
                    },
                    {
                        name: task.requestedByName,
                        role: "requester",
                    },
                ]),
                completionConfirmedAt: new Date(),
                closedAt: new Date(),
                closedByName: viewer.name,
                completesAt: null,
            };
            task.markModified("closeRequest");
            task.history = task.history || [];
            task.history.push(historyEntry(
                "Closed",
                `${viewer.name} accepted the completion and closed this task.`,
                viewer.name,
            ));
            await pushWorkUpdate(task, {
                authorName: viewer.name,
                authorRole: await authorRoleFor(viewer),
                kind: "Work Update",
                badge: "Closed",
                text: `${viewer.name} accepted the completion and closed this task.`,
            }, SILENT_MAIL);
            await task.save();
            try {
                await closeReassignmentNotices(task);
                await DashboardAction.updateMany(
                    { requestId: task._id, requestType: "Task Manager", status: "Pending" },
                    { $set: { status: "Dismissed", actionedDate: new Date() } },
                );
            } catch (noticeError) {
                console.error("Clear assignee notices failed:", noticeError);
            }
            await syncManualTaskNotification(task);
            let emailSent = false;
            const kept = isObjectId(keptId) ? await findAssignee(String(keptId)) : null;
            if (kept?._id) {
                try {
                    const sent = await mailEmployee(kept, {
                        ...taskActionMail({
                            action: "closed",
                            actorName: viewer.name,
                            recipientName: personName(kept) || keptName,
                            hello: personName(kept) || keptName,
                            lines: [
                                `${viewer.name} accepted the completion and closed this task.`,
                            ],
                            taskName: task.taskName,
                            taskNumber: task.taskNumber,
                            description: task.description,
                            taskType: task.taskType,
                            priority: task.priority,
                            dueDate: task.completionDate,
                            assignedTo: task.assigneeName,
                            assignedBy: task.requestedByName,
                            createdBy: task.requestedByName,
                            status: task.status,
                            link: taskDetailLink(target),
                        }),
                        recordId: String(task._id || ""),
                        emailType: "Task closed",
                    });
                    emailSent = Boolean(sent?.sent);
                } catch (mailError) {
                    console.error("General task close email failed:", mailError);
                }
            }
            const fresh = await loadTarget(req.params.taskKey);
            return res.status(200).json({
                message: emailSent
                    ? "Task accepted and closed. The assignee was emailed."
                    : "Task accepted and closed.",
                emailSent,
                task: await buildDetail(fresh, viewer),
            });
        }
        if (decision === "approve") {
            const keptName = personBaseName(saved.returnAssigneeName || task.assigneeName) || "The assignee";
            const keptId = saved.returnAssigneeId || task.assignee;
            if (!task.assignee && saved.returnAssigneeId) task.assignee = saved.returnAssigneeId;
            if (!String(task.assigneeEmpId || "").trim() && saved.returnAssigneeEmpId) {
                task.assigneeEmpId = saved.returnAssigneeEmpId;
            }
            if (!String(task.assigneeName || "").trim() && saved.returnAssigneeName) {
                task.assigneeName = personBaseName(saved.returnAssigneeName) || saved.returnAssigneeName;
            }
            task.status = "Pending";
            task.closeRequest = {
                ...saved,
                reviewPending: false,
                reviewReturned: false,
                reviewAccepted: true,
                assigneeCleared: false,
                reassignmentReleased: false,
                finishedBy: rememberFinishedPeople(saved, [{
                    employeeId: keptId,
                    empId: task.assigneeEmpId || saved.returnAssigneeEmpId,
                    name: keptName,
                    role: "assignee",
                }]),
                completionRequestedAt: null,
                completionRequestedById: null,
                completionRequestedByName: "",
                completionNote: "",
                completionConfirmedAt: new Date(),
                closedAt: null,
                completesAt: null,
            };
            task.markModified("closeRequest");
            task.history = task.history || [];
            task.history.push(historyEntry(
                "Approved",
                `${viewer.name} approved this task. ${keptName} remains the assignee.`,
                viewer.name,
            ));
            await pushWorkUpdate(task, {
                authorName: viewer.name,
                authorRole: await authorRoleFor(viewer),
                kind: "Work Update",
                badge: "Approved",
                text: `${viewer.name} approved this task. ${keptName} remains the assignee.`,
            }, SILENT_MAIL);
            await task.save();
            await syncExcessKmReviewFromTask(task, 'approve').catch((error) => {
                console.warn('[excess km review approve]', error?.message || error);
            });
            try {
                await closeReassignmentNotices(task);
                await DashboardAction.updateMany(
                    { requestId: task._id, requestType: "Task Manager", status: "Pending" },
                    { $set: { status: "Dismissed", actionedDate: new Date() } },
                );
            } catch (noticeError) {
                console.error("Clear assignee notices failed:", noticeError);
            }
            await syncManualTaskNotification(task);
            let emailSent = false;
            const kept = isObjectId(keptId) ? await findAssignee(String(keptId)) : null;
            if (kept?._id) {
                try {
                    const sent = await mailEmployee(kept, {
                        ...taskActionMail({
                            action: "approved",
                            actorName: viewer.name,
                            recipientName: personName(kept) || keptName,
                            hello: personName(kept) || keptName,
                            lines: [
                                `${viewer.name} approved this task. You remain the assignee.`,
                            ],
                            taskName: task.taskName,
                            taskNumber: task.taskNumber,
                            description: task.description,
                            taskType: task.taskType,
                            priority: task.priority,
                            dueDate: task.completionDate,
                            assignedTo: task.assigneeName,
                            assignedBy: task.requestedByName,
                            createdBy: task.requestedByName,
                            status: task.status,
                            link: taskDetailLink(target),
                        }),
                        recordId: String(task._id || ""),
                        emailType: "Task approved",
                    });
                    emailSent = Boolean(sent?.sent);
                } catch (mailError) {
                    console.error("General task approve email failed:", mailError);
                }
            }
            const fresh = await loadTarget(req.params.taskKey);
            return res.status(200).json({
                message: emailSent
                    ? `Approved. ${keptName} remains the assignee and was emailed.`
                    : `Approved. ${keptName} remains the assignee.`,
                emailSent,
                task: await buildDetail(fresh, viewer),
            });
        }
        const note = readDescription(req.body);
        if (note.error) return res.status(400).json({ message: "A rejection reason is required." });
        const rejectionDescription = String(saved.completionNote || "").trim();
        const rejectionText = rejectionWorkUpdateText({
            reason: note.text,
            description: rejectionDescription,
        });
        if (superUserRejectsImmediately(task, viewer)) {
            applyFinalRejection(task);
            const text = `${viewer.name} rejected this task. The status is Rejected. ${note.text}`;
            task.history = task.history || [];
            task.history.push(historyEntry("Rejected", text, viewer.name));
            await pushWorkUpdate(task, {
                authorName: viewer.name,
                authorRole: await authorRoleFor(viewer),
                kind: "Rejected",
                badge: "Rejected",
                text: rejectionText,
            }, SILENT_MAIL);
            await task.save();
            await syncExcessKmReviewFromTask(task, 'reject').catch((error) => {
                console.warn('[excess km review reject]', error?.message || error);
            });
            await closeReassignmentNotices(task);
            await syncManualTaskNotification(task);
            const assignee = isObjectId(saved.returnAssigneeId) ? await findAssignee(String(saved.returnAssigneeId)) : null;
            let emailSent = false;
            if (assignee?._id) {
                try {
                    const assigneeName = personName(assignee) || saved.returnAssigneeName || "there";
                    const sent = await mailEmployee(assignee, {
                        ...taskActionMail({
                            action: "rejected",
                            actorName: viewer.name,
                            recipientName: assigneeName,
                            hello: assigneeName,
                            lines: [
                                `${viewer.name} rejected this task. The status is Rejected.`,
                            ],
                            taskName: task.taskName,
                            taskNumber: task.taskNumber,
                            description: note.text,
                            eventDescription: note.text,
                            taskType: task.taskType,
                            priority: task.priority,
                            dueDate: task.completionDate,
                            assignedTo: task.assigneeName,
                            assignedBy: task.requestedByName,
                            createdBy: task.requestedByName,
                            status: task.status,
                            link: taskDetailLink(target),
                        }),
                        recordId: String(task._id || ""),
                        emailType: "Task rejected",
                    });
                    emailSent = Boolean(sent?.sent);
                } catch (mailError) {
                    console.error("Super user task reject email failed:", mailError);
                }
            }
            const freshFinal = await loadTarget(req.params.taskKey);
            return res.status(200).json({
                message: emailSent
                    ? "Task rejected. The status is Rejected. The assignee was emailed."
                    : "Task rejected. The status is Rejected.",
                emailSent,
                task: await buildDetail(freshFinal, viewer),
            });
        }
        const assignee = isObjectId(saved.returnAssigneeId) ? await findAssignee(String(saved.returnAssigneeId)) : null;
        if (!assignee?._id) {
            return res.status(400).json({ message: "The assigned user could not be found." });
        }
        const assigneeName = personName(assignee) || saved.returnAssigneeName || "the assignee";
        task.status = "Pending";
        task.assignee = assignee._id;
        task.assigneeEmpId = assignee.employeeId || saved.returnAssigneeEmpId || "";
        task.assigneeName = assigneeName;
        task.closeRequest = {
            ...saved,
            reviewPending: false,
            reviewReturned: true,
            reviewAccepted: false,
            reviewNote: note.text,
            completionRequestedAt: null,
            completionRequestedById: null,
            completionRequestedByName: "",
            completionNote: "",
            completionConfirmedAt: null,
            completesAt: null,
        };
        task.markModified("closeRequest");
        task.history = task.history || [];
        task.history.push(historyEntry("Rejected", `${viewer.name} rejected this task. ${note.text}`, viewer.name));
        await pushWorkUpdate(task, {
            authorName: viewer.name,
            authorRole: await authorRoleFor(viewer),
            kind: "Rejected",
            badge: "Rejected",
            text: rejectionText,
        }, SILENT_MAIL);
        await task.save();
        await syncExcessKmReviewFromTask(task, 'reject').catch((error) => {
            console.warn('[excess km review reject]', error?.message || error);
        });
        await syncManualTaskNotification(task);
        let emailSent = false;
        try {
            const sent = await mailEmployee(assignee, {
                ...taskActionMail({
                    action: "rejected",
                    actorName: viewer.name,
                    recipientName: assigneeName,
                    hello: assigneeName,
                    lines: [
                        `${viewer.name} rejected this task. It is open again for you to correct and resubmit.`,
                    ],
                    taskName: task.taskName,
                    taskNumber: task.taskNumber,
                    description: note.text,
                    eventDescription: note.text,
                    taskType: task.taskType,
                    priority: task.priority,
                    dueDate: task.completionDate,
                    assignedTo: task.assigneeName,
                    assignedBy: task.requestedByName,
                    createdBy: task.requestedByName,
                    status: task.status,
                    link: taskDetailLink(target),
                }),
                recordId: String(task._id || ""),
                emailType: "Task rejected",
            });
            emailSent = Boolean(sent?.sent);
        } catch (mailError) {
            console.error("General task reject email failed:", mailError);
        }
        const fresh = await loadTarget(req.params.taskKey);
        return res.status(200).json({
            message: emailSent
                ? "Task rejected and returned to the assignee. They were emailed."
                : "Task rejected and returned to the assignee. The assignee email could not be sent.",
            emailSent,
            task: await buildDetail(fresh, viewer),
        });
    } catch (error) {
        console.error("Review general task error:", error);
        return res.status(500).json({ message: "Failed to review the task" });
    }
};

export const confirmTaskCompletion = async (req, res) => {
    try {
        if (!(await denyUnlessViewer(req, res))) return;
        const decision = String(req.body?.decision || "approve").trim().toLowerCase();
        if (decision !== "approve" && decision !== "reject") {
            return res.status(400).json({ message: "Choose approve or reject." });
        }
        const note = decision === "reject"
            ? readDescription(req.body)
            : { text: String(req.body?.description || req.body?.reason || "").trim().slice(0, 500) };
        if (note.error) {
            return res.status(400).json({ message: decision === "reject" ? "A reason is required." : note.error });
        }
        const target = await loadTarget(req.params.taskKey);
        if (!target?.task) return res.status(404).json({ message: "Task not found." });
        const viewer = await resolveTaskViewer(req);
        const task = target.task;
        if (!taskWasReassigned(task)) {
            return res.status(400).json({ message: "Only a reassigned task uses this approval." });
        }
        if (task.status === "Completed" || task.status === "Cancelled" || task.status === "Rejected") {
            return res.status(400).json({ message: "This task is already closed." });
        }
        const original = await resolveOriginalAssignee(task);
        const requesterMayDecide = await viewerIsTaskRequester(task, viewer, target.action);
        if (!viewerMatchesEmployee(viewer, original) && !requesterMayDecide && !viewer.superUser) {
            return res.status(403).json({ message: "Only the original assignee or the requester can approve or reject this." });
        }
        const current = assigneeOf(target);
        const saved = closeSnapshot(task);
        if (!saved.completionRequestedAt || saved.completionConfirmedAt || saved.reassignmentReleased) {
            return res.status(400).json({ message: "The reassigned employee has to complete this task before you approve or reject it." });
        }
        if (decision === "approve" && await blockUntilSubtasksFinished(res, target)) return;
        const requestedId = saved.completionRequestedById;
        const recipient = isObjectId(requestedId)
            ? await employeeById(requestedId)
            : (isObjectId(current.assigneeId) ? await employeeById(current.assigneeId) : null);
        const recipientName = personName(recipient) || saved.completionRequestedByName || "the reassigned employee";

        if (decision === "reject") {
            task.closeRequest = {
                ...saved,
                completionRequestedAt: null,
                completionRequestedById: null,
                completionRequestedByName: "",
                completionNote: "",
                completionConfirmedAt: null,
                reassignmentReleased: false,
            };
            task.markModified("closeRequest");
            task.history = task.history || [];
            task.history.push(historyEntry("Rejected", `${viewer.name} rejected the completed work from ${recipientName}. ${note.text}`, viewer.name));
            await pushWorkUpdate(task, {
                authorName: viewer.name,
                authorRole: await authorRoleFor(viewer),
                kind: "Rejected",
                badge: "Rejected",
                text: rejectionWorkUpdateText({
                    reason: note.text,
                    description: String(saved.completionNote || "").trim(),
                }),
            }, SILENT_MAIL);
            await task.save();
            let emailSent = false;
            if (recipient) {
                try {
                    const sent = await mailEmployee(recipient, {
                        ...taskActionMail({
                            action: "rejected",
                            actorName: viewer.name,
                            recipientName,
                            hello: recipientName,
                            lines: [
                                `${viewer.name} rejected this completed task.`,
                                "Complete my task again after you have corrected it.",
                            ],
                            taskName: task.taskName,
                            taskNumber: task.taskNumber,
                            description: note.text,
                            eventDescription: note.text,
                            taskType: task.taskType,
                            priority: task.priority,
                            dueDate: task.completionDate,
                            assignedTo: task.assigneeName,
                            assignedBy: task.requestedByName,
                            createdBy: task.requestedByName,
                            status: task.status,
                            link: taskDetailLink(target),
                        }),
                        recordId: String(target.action?._id || task._id || ""),
                        emailType: "Task rejected",
                    });
                    emailSent = Boolean(sent?.sent);
                } catch (mailError) {
                    console.error("Completion reject email failed:", mailError);
                }
            }
            const fresh = await loadTarget(req.params.taskKey);
            return res.status(200).json({
                message: emailSent
                    ? "Rejected. The reassigned employee was emailed and can complete the task again."
                    : "Rejected. The reassigned employee can complete the task again. The email could not be sent.",
                emailSent,
                task: await buildDetail(fresh, viewer),
            });
        }

        const originalName = personName(original) || String(saved.originalAssigneeName || "").trim();
        if (original?._id) {
            task.assignee = original._id;
            task.assigneeEmpId = original.employeeId || saved.originalAssigneeEmpId || "";
        }
        if (originalName) task.assigneeName = originalName;
        if (target.kind !== "manual" && target.action && original?._id) {
            target.action.assignedTo = original._id;
            target.action.assignedToEmpId = original.employeeId || "";
            if (typeof target.action.save === "function") await target.action.save();
        }
        task.closeRequest = {
            ...saved,
            reassignmentReleased: true,
            finishedBy: rememberFinishedPeople(saved, [{
                employeeId: recipient?._id || requestedId,
                empId: recipient?.employeeId || "",
                name: recipientName,
                role: "reassignee",
            }]),
            completionRequestedAt: null,
            completionRequestedById: null,
            completionRequestedByName: "",
            completionNote: "",
            completionConfirmedAt: new Date(),
            closedAt: null,
            completesAt: null,
        };
        task.markModified("closeRequest");
        task.history = task.history || [];
        task.history.push(historyEntry(
            "Approved",
            `${viewer.name} approved the completed work from ${recipientName}. ${recipientName} is no longer an assignee.`,
            viewer.name,
        ));
        await pushWorkUpdate(task, {
            authorName: viewer.name,
            authorRole: await authorRoleFor(viewer),
            kind: "Work Update",
            badge: "Approved",
            text: `${viewer.name} approved the completed work from ${recipientName}. ${recipientName} is no longer an assignee.`,
        }, SILENT_MAIL);
        await task.save();
        await closeReassignmentNotices(task);
        if (!task.sourceDashboardActionId) await syncManualTaskNotification(task);
        const fresh = await loadTarget(req.params.taskKey);
        return res.status(200).json({
            message: "Approved. The reassigned employee is no longer an assignee.",
            task: await buildDetail(fresh, viewer),
        });
    } catch (error) {
        console.error("Confirm close error:", error);
        return res.status(500).json({ message: "Failed to update the completed task" });
    }
};

export const recallTaskCompletion = async (req, res) => {
    try {
        if (!(await denyUnlessViewer(req, res))) return;
        const target = await loadTarget(req.params.taskKey);
        if (!target?.task) return res.status(404).json({ message: "Task not found." });
        const viewer = await resolveTaskViewer(req);
        const task = target.task;
        const savedReview = closeSnapshot(task);
        const waitingOnRequester = Boolean(savedReview.reviewPending)
            && !savedReview.reviewAccepted
            && !["Completed", "Cancelled", "Rejected"].includes(String(task.status || ""));
        if (waitingOnRequester) {
            const current = assigneeOf(target);
            if (!viewer?.superUser && !viewerIsCurrentAssignee(viewer, { ...current, assigneeName: task.assigneeName })) {
                return res.status(403).json({ message: "Only the assignee can recall this task." });
            }
            const requester = await resolveTaskRequesterEmployee(task);
            const requesterName = personName(requester) || personBaseName(task.requestedByName) || "the requester";
            task.status = "Pending";
            task.closeRequest = {
                ...savedReview,
                reviewPending: false,
                reviewReturned: false,
                reviewAccepted: false,
                reviewNote: "",
                completionRequestedAt: null,
                completionRequestedById: null,
                completionRequestedByName: "",
                completionNote: "",
                completionConfirmedAt: null,
                completesAt: null,
            };
            task.markModified("closeRequest");
            task.history = task.history || [];
            task.history.push(historyEntry(
                "Recalled",
                `${viewer.name} recalled this task. It is no longer pending with ${requesterName}.`,
                viewer.name,
            ));
            await pushWorkUpdate(task, {
                authorName: viewer.name,
                authorRole: await authorRoleFor(viewer),
                kind: "Work Update",
                badge: "Recalled",
                text: `${viewer.name} recalled the completed task. ${requesterName} no longer has it for approval.`,
            }, SILENT_MAIL);
            await task.save();
            await syncManualTaskNotification(task);
            let emailSent = false;
            if (requester) {
                try {
                    const sent = await mailEmployee(requester, {
                        ...taskActionMail({
                            action: "recalled",
                            actorName: viewer.name,
                            recipientName: requesterName,
                            hello: requesterName,
                            lines: [
                                `${viewer.name} recalled this completed task.`,
                                "It is no longer waiting for your approval.",
                            ],
                            taskName: task.taskName,
                            taskNumber: task.taskNumber,
                            description: task.description,
                            taskType: task.taskType,
                            priority: task.priority,
                            dueDate: task.completionDate,
                            assignedTo: task.assigneeName,
                            assignedBy: task.requestedByName,
                            createdBy: task.requestedByName,
                            status: task.status,
                            link: taskDetailLink(target),
                        }),
                        recordId: String(target.action?._id || task._id || ""),
                        emailType: "Task recalled",
                    });
                    emailSent = Boolean(sent?.sent);
                } catch (mailError) {
                    console.error("General recall email failed:", mailError);
                }
            }
            const freshReview = await loadTarget(req.params.taskKey);
            return res.status(200).json({
                message: emailSent
                    ? "Recalled. The completion request was removed. The requester was emailed."
                    : "Recalled. The completion request was removed and the task is back with the assignee.",
                emailSent,
                task: await buildDetail(freshReview, viewer),
            });
        }
        if (!taskWasReassigned(task)) {
            return res.status(400).json({ message: "Only a reassigned task can be recalled." });
        }
        if (task.status === "Completed" || task.status === "Cancelled" || task.status === "Rejected") {
            return res.status(400).json({ message: "This task is already closed." });
        }
        const original = await resolveOriginalAssignee(task);
        const current = assigneeOf(target);
        const viewerIsReassignee = viewerIsCurrentAssignee(viewer, current) && !viewerMatchesEmployee(viewer, original);
        if (!viewerIsReassignee && !viewer?.superUser) {
            return res.status(403).json({ message: "Only the reassigned employee can recall this task." });
        }
        const saved = closeSnapshot(task);
        if (!saved.completionRequestedAt || saved.completionConfirmedAt || saved.reassignmentReleased) {
            return res.status(400).json({ message: "This task is not waiting for the original assignee." });
        }
        const originalName = personName(original) || String(saved.originalAssigneeName || "").trim() || "the original assignee";
        const reassigneeName = saved.completionRequestedByName || task.assigneeName || viewer.name || "The reassigned employee";
        task.closeRequest = {
            ...saved,
            completionRequestedAt: null,
            completionRequestedById: null,
            completionRequestedByName: "",
            completionNote: "",
            completionConfirmedAt: null,
            reassignmentReleased: false,
        };
        task.markModified("closeRequest");
        task.history = task.history || [];
        task.history.push(historyEntry(
            "Recalled",
            `${viewer.name} recalled this task. It is no longer pending with ${originalName}.`,
            viewer.name,
        ));
        await pushWorkUpdate(task, {
            authorName: viewer.name,
            authorRole: await authorRoleFor(viewer),
            kind: "Work Update",
            badge: "Recalled",
            text: `${viewer.name} recalled this task. It is back with ${reassigneeName}.`,
        }, SILENT_MAIL);
        await task.save();
        if (original?._id) {
            try {
                const destination = target.kind === "manual"
                    ? moduleForText(task.taskName, task.description, task.taskType)
                    : moduleForRequestType(target.action?.requestType, `${target.action?.extra1 || ""} ${target.action?.extra2 || ""} ${target.action?.extra3 || ""}`);
                await upsertTaskNotice(task, {
                    employeeId: original._id,
                    empId: original.employeeId || saved.originalAssigneeEmpId || "",
                    taskName: task.taskName,
                    moduleName: destination.module,
                    taskKey: taskRecordKey(target, task),
                    noticeText: `Reassigned to: ${reassigneeName}`,
                });
            } catch (noticeError) {
                console.error("Recall notice failed:", noticeError);
            }
        }
        let emailSent = false;
        if (original) {
            try {
                const sent = await mailEmployee(original, {
                    ...taskActionMail({
                        action: "recalled",
                        actorName: viewer.name,
                        recipientName: originalName,
                        hello: originalName,
                        lines: [
                            `${viewer.name} recalled this task.`,
                            "It is no longer waiting for your approval.",
                        ],
                        taskName: task.taskName,
                        taskNumber: task.taskNumber,
                        description: task.description,
                        taskType: task.taskType,
                        priority: task.priority,
                        dueDate: task.completionDate,
                        assignedTo: task.assigneeName,
                        assignedBy: task.requestedByName,
                        createdBy: task.requestedByName,
                        status: task.status,
                        link: taskDetailLink(target),
                    }),
                    recordId: String(target.action?._id || task._id || ""),
                    emailType: "Task recalled",
                });
                emailSent = Boolean(sent?.sent);
            } catch (mailError) {
                console.error("Recall email failed:", mailError);
            }
        }
        const fresh = await loadTarget(req.params.taskKey);
        return res.status(200).json({
            message: emailSent
                ? "Recalled. The task is back with the reassigned employee. The original assignee was emailed."
                : "Recalled. The task is back with the reassigned employee.",
            emailSent,
            task: await buildDetail(fresh, viewer),
        });
    } catch (error) {
        console.error("Recall task error:", error);
        return res.status(500).json({ message: "Failed to recall the task" });
    }
};

async function restoreReopenedGeneralSource(target, task) {
    const action = target?.action;
    if (!action || !isGeneralHubRequestType(action.requestType) || !isObjectId(action.requestId)) return;
    const assigneeId = isObjectId(task?.assignee) ? task.assignee : null;
    const hub = await EmployeeHubRequest.findById(action.requestId);
    if (hub && hub.status !== "Pending") {
        hub.status = "Pending";
        hub.decisionNote = "";
        hub.decidedAt = null;
        hub.decidedBy = null;
        if (assigneeId) {
            hub.assignedTo = assigneeId;
            hub.assignedToEmpId = task.assigneeEmpId || hub.assignedToEmpId || "";
        }
        await hub.save();
    }
    const assigneeUpdate = assigneeId
        ? { assignedTo: assigneeId, assignedToEmpId: task.assigneeEmpId || "" }
        : {};
    await DashboardAction.updateMany(
        { requestId: action.requestId, requestType: action.requestType, status: "Approved" },
        { $set: { status: "Pending", actionedDate: null, ...assigneeUpdate } },
    );
    action.status = "Pending";
    action.actionedDate = null;
    if (assigneeId) {
        action.assignedTo = assigneeId;
        action.assignedToEmpId = task.assigneeEmpId || action.assignedToEmpId || "";
    }
    if (typeof action.save === "function") await action.save();
}

export const reopenTaskManagerTask = async (req, res) => {
    try {
        if (!(await denyUnlessViewer(req, res))) return;
        await promoteDueTaskCompletions();
        const target = await loadTarget(req.params.taskKey);
        if (!target?.task && !(target?.action && actionAwaitingReopen(target.action))) {
            return res.status(404).json({ message: "Task not found." });
        }
        const viewer = await resolveTaskViewer(req);
        if (!target.task) {
            if (!(await viewerCanReopen(null, viewer, target.action))) {
                return res.status(403).json({
                    message: "Only the requester can reopen this general task.",
                });
            }
            target.task = blankOverlay(target.action);
            target.task.status = "Pending";
            await target.task.save();
            await restoreReopenedGeneralSource(target, target.task);
            const opened = await loadTarget(req.params.taskKey);
            return res.status(200).json({
                message: "Task reopened. It is back to the stage it was in before it closed.",
                task: await buildDetail(opened || target, viewer),
            });
        }
        const task = target.task;
        if (!taskAwaitingReopen(task)) {
            return res.status(400).json({ message: "Only a completed or closed task can be reopened." });
        }
        if (!(await viewerCanReopen(task, viewer, target.action))) {
            return res.status(403).json({
                message: "Only an admin super user can reopen this task. The requester can reopen a task that was closed.",
            });
        }
        let noteText = "";
        if (reopenNeedsReason(task, viewer)) {
            const note = readDescription(req.body);
            if (note.error) return res.status(400).json({ message: "A reason is required to reopen this task." });
            noteText = note.text;
        }
        const saved = closeSnapshot(task);
        const stage = saved.stageBeforeClose || {};
        const restoreStage = stageWasSaved(stage);
        const worker = restoreStage ? null : await assigneeToRestore(task);
        const previousName = String(task.assigneeName || "").trim();
        const workerName = restoreStage
            ? (String(stage.assigneeName || "").trim() || previousName || "the assignee")
            : (personName(worker) || saved.originalAssigneeName || previousName || "the original assignee");
        if (restoreStage) {
            if (stage.assigneeId) task.assignee = stage.assigneeId;
            task.assigneeEmpId = stage.assigneeEmpId || task.assigneeEmpId || "";
            task.assigneeName = workerName;
        } else if (worker?._id) {
            task.assignee = worker._id;
            task.assigneeEmpId = worker.employeeId || saved.originalAssigneeEmpId || task.assigneeEmpId || "";
            task.assigneeName = workerName;
        }
        const text = noteText
            ? `${viewer.name} reopened this task. Reason: ${noteText}`
            : `${viewer.name} reopened this task. It is back to the stage it was in before it closed.`;
        task.status = restoreStage && stage.status && !["Completed", "Cancelled", "Rejected"].includes(stage.status)
            ? stage.status
            : "Pending";
        task.closeRequest = {
            ...saved,
            reopenedAt: new Date(),
            requesterNotifiedAt: null,
            requesterChannel: "",
            closedAt: null,
            closedByName: "",
            completesAt: null,
            completionConfirmedAt: restoreStage ? null : null,
            completionRequestedAt: restoreStage ? (stage.completionRequestedAt || null) : null,
            completionRequestedById: restoreStage ? (stage.completionRequestedById || null) : null,
            completionRequestedByName: restoreStage ? (stage.completionRequestedByName || "") : "",
            completionNote: restoreStage ? (stage.completionNote || "") : "",
            reassignmentReleased: restoreStage ? Boolean(stage.reassignmentReleased) : Boolean(saved.reassignmentReleased),
            reviewPending: restoreStage ? Boolean(stage.reviewPending) : false,
            reviewReturned: restoreStage ? Boolean(stage.reviewReturned) : false,
            reviewNote: noteText || (restoreStage ? (saved.reviewNote || "") : ""),
            returnAssigneeId: restoreStage ? (stage.returnAssigneeId || null) : null,
            returnAssigneeEmpId: restoreStage ? (stage.returnAssigneeEmpId || "") : "",
            returnAssigneeName: restoreStage ? (stage.returnAssigneeName || "") : "",
            stageBeforeClose: emptyStageBeforeClose(),
        };
        task.markModified("closeRequest");
        task.history = task.history || [];
        task.history.push(historyEntry("Reopened", text, viewer.name));
        if (previousName && workerName && previousName.toLowerCase() !== workerName.toLowerCase()) {
            task.history.push(historyEntry("Returned", `The task is open again with ${workerName}.`, viewer.name));
        }
        await pushWorkUpdate(task, {
            authorName: viewer.name,
            authorRole: await authorRoleFor(viewer),
            kind: "Reopened",
            badge: "Open",
            text,
        }, SILENT_MAIL);
        await task.save();
        await restoreReopenedGeneralSource(target, task);
        if (target.action && String(target.action.requestType || "") === "Task Manager") {
            const restoreId = restoreStage ? stage.assigneeId : worker?._id;
            if (restoreId) {
                target.action.assignedTo = restoreId;
                target.action.assignedToEmpId = restoreStage
                    ? (stage.assigneeEmpId || "")
                    : (worker.employeeId || "");
                target.action.status = "Pending";
                target.action.actionedDate = null;
                await target.action.save();
            }
        }
        if (!task.sourceDashboardActionId) await syncManualTaskNotification(task);
        let emailSent = false;
        let taskNumber = "";
        try {
            taskNumber = await taskNumberFor(target);
            const mailTarget = worker
                || (isObjectId(stage.assigneeId) ? await employeeById(stage.assigneeId) : await findEmployeeByName(workerName));
            const sent = await mailEmployee(mailTarget, {
                ...taskActionMail({
                    action: "reopened",
                    actorName: viewer.name,
                    recipientName: workerName,
                    hello: workerName,
                    lines: [
                        `${viewer.name} reopened this task. It is back to the stage it was in before it closed.`,
                        `Task number: ${taskNumber || "—"}`,
                        "Open the task details page to continue the work.",
                        ...(noteText ? [`Reason: ${noteText}`] : []),
                    ],
                    taskName: task.taskName,
                    taskNumber,
                    description: task.description,
                    taskType: task.taskType,
                    priority: task.priority,
                    dueDate: task.completionDate,
                    assignedTo: task.assigneeName,
                    assignedBy: task.requestedByName,
                    createdBy: task.requestedByName,
                    status: task.status,
                    link: taskDetailLink(target),
                }),
                recordId: String(task._id || target.action?._id || ""),
                emailType: "Task reopened",
            });
            emailSent = Boolean(sent?.sent);
        } catch (mailError) {
            console.error("Reopen email failed:", mailError);
        }
        const fresh = await loadTarget(req.params.taskKey);
        const mailed = emailSent
            ? `Task reopened. It is open again. ${workerName} was emailed${taskNumber ? ` task ${taskNumber} and` : ""} a link to this page.`
            : "Task reopened. It is open again. The original assignee email could not be sent.";
        return res.status(200).json({
            message: mailed,
            emailSent,
            task: await buildDetail(fresh, viewer),
        });
    } catch (error) {
        console.error("Reopen task error:", error);
        return res.status(500).json({ message: "Failed to reopen the task" });
    }
};

export const updateTaskManagerTaskStatus = async (req, res) => {
    try {
        if (!(await denyUnlessViewer(req, res))) return;
        const target = await loadTarget(req.params.taskKey);
        if (!target) return res.status(404).json({ message: "Task not found." });
        if (taskIsCancelled(target.task, target.action)) {
            return res.status(400).json({ message: "This task is cancelled. No further action is available." });
        }
        if (generalTaskClosed(target.task)) {
            return res.status(400).json({ message: "This task is closed. Complete, edit, reassign, and delete are disabled." });
        }
        const status = String(req.body?.status || "").trim();
        if (!STATUSES.has(status)) return res.status(400).json({ message: "Choose a valid status." });
        const viewer = await resolveTaskViewer(req);
        const current = assigneeOf(target);
            if (status === "Rejected") {
            const flags = await closeFlags(target.task, viewer, current.assigneeId, current.assigneeEmpId, target.action);
            if (!flags.canRejectWithNote) {
                return res.status(403).json({ message: "Reject is available when this task is waiting for approval." });
            }
            const note = readDescription(req.body);
            if (note.error) return res.status(400).json({ message: "A rejection comment is required." });
            const task = target.task || (target.action ? await ensureOverlay(target.action) : null);
            if (!task) return res.status(404).json({ message: "Task not found." });
            const rejectCategory = target.action
                ? categoryFromRequestType(target.action.requestType, target.action.extra2 || "")
                : "";
            const finalReject = superUserRejectsImmediately(task, viewer, rejectCategory);
            const text = finalReject
                ? `${viewer.name} rejected this task. The status is Rejected. ${note.text}`
                : note.text;
            if (finalReject) applyFinalRejection(task);
            else task.status = "Rejected";
            task.history = task.history || [];
            task.history.push(historyEntry("Rejected", text, viewer.name));
            await pushWorkUpdate(task, {
                authorName: viewer.name,
                authorRole: await authorRoleFor(viewer),
                kind: "Rejected",
                badge: "Rejected",
                text,
            }, SILENT_MAIL);
            await task.save();
            if (target.action && !["Rejected", "Cancelled", "Dismissed"].includes(String(target.action.status || ""))) {
                target.action.status = "Rejected";
                target.action.actionedDate = new Date();
                target.action.comment = "Rejected from Task Manager";
                await target.action.save();
            }
            try {
                await closeReassignmentNotices(task);
            } catch (noticeError) {
                console.error("Reject notice clear failed:", noticeError);
            }
            if (!task.sourceDashboardActionId) await syncManualTaskNotification(task);
            const fresh = await loadTarget(req.params.taskKey);
            return res.status(200).json({
                message: finalReject ? "Task rejected. The status is Rejected." : "Task rejected",
                task: await buildDetail(fresh, viewer),
            });
        }
        const closeCategory = categoryOfTarget(target);
        if (status === "Completed" && !taskAllowsManualClose(closeCategory)) {
            return res.status(400).json({
                message: "This task closes from the ERP record after the required work is finished.",
            });
        }
        const workflowLocked = target.kind === "dashboard" && target.action?.requestType !== "Task Manager";
        const completingReassigned = workflowLocked
            && status === "Completed"
            && viewerIsCurrentAssignee(viewer, current)
            && taskWasReassigned(target.task);
        if (workflowLocked && !completingReassigned) {
            return res.status(400).json({
                message: "This request is updated on its own page.",
            });
        }
        const task = target.task || (target.action ? await ensureOverlay(target.action) : null);
        if (!task) return res.status(404).json({ message: "Task not found." });
        if (status === "Completed" && taskWasReassigned(task)) {
            return res.status(400).json({
                message: "The reassigned employee closes first. The original assignee confirms close after that.",
            });
        }
        if (status === "Completed" && isGeneralTask(task)) {
            return res.status(400).json({
                message: "Complete the task with a reply. The requester reviews it before it closes.",
            });
        }
        if (status === "Completed") {
            if (await blockUntilSourceFinished(res, { ...target, task })) return;
            if (await blockUntilSubtasksFinished(res, { ...target, task })) return;
            if (completionWindowOpen(task)) {
                return res.status(400).json({ message: "This task is already closed. The status becomes Completed after 2 days." });
            }
            const saved = closeSnapshot(task);
            const text = `${viewer.name} closed this task. The status becomes Completed after 2 days.`;
            task.closeRequest = {
                ...saved,
                completesAt: scheduleCompletion(),
                completionConfirmedAt: saved.completionConfirmedAt || new Date(),
                closedByName: viewer.name,
            };
            task.markModified("closeRequest");
            task.history = task.history || [];
            task.history.push(historyEntry("Closed", text, viewer.name));
            await pushWorkUpdate(task, {
                authorName: viewer.name,
                authorRole: await authorRoleFor(viewer),
                kind: "Closed",
                badge: "Closed",
                text,
            }, SILENT_MAIL);
            await task.save();
            try {
                await notifyRequesterTaskClosed(task, target);
            } catch (noticeError) {
                console.error("Requester close notice failed:", noticeError);
            }
            const fresh = await loadTarget(req.params.taskKey);
            return res.status(200).json({
                message: "Task closed. The status becomes Completed after 2 days.",
                task: await buildDetail(fresh, viewer),
            });
        }
        task.status = status;
        task.history = task.history || [];
        task.history.push(historyEntry("Status", `Status set to ${status}.`, viewer.name));
        await pushWorkUpdate(task, {
            authorName: viewer.name,
            authorRole: await authorRoleFor(viewer),
            kind: "Status Changed",
            badge: status,
            text: `Status set to ${status}.`,
        });
        await task.save();
        if (status === "Cancelled") await closeReassignmentNotices(task);
        if (!task.sourceDashboardActionId) await syncManualTaskNotification(task);
        const fresh = await loadTarget(req.params.taskKey);
        return res.status(200).json({ message: "Status updated", task: await buildDetail(fresh, viewer) });
    } catch (error) {
        console.error("Task status error:", error);
        return res.status(500).json({ message: "Failed to update status" });
    }
};

export const closeTaskManagerRequest = async (req, res) => {
    try {
        if (!(await denyUnlessViewer(req, res))) return;
        const target = await loadTarget(req.params.taskKey);
        if (!target) return res.status(404).json({ message: "Task not found." });
        const step = String(req.body?.step || "").trim().toLowerCase();
        if (step !== "request" && step !== "finish") {
            return res.status(400).json({ message: "Choose the close step." });
        }
        const viewer = await resolveTaskViewer(req);
        const task = target.task;
        if (!task) return res.status(400).json({ message: "Complete the task before closing the request." });
        if (!isGeneralTask(task, target.action)) {
            return res.status(400).json({ message: "Only a general task can be closed from Task Manager." });
        }
        if (task.status !== "Completed") {
            return res.status(400).json({ message: "Mark the task completed before closing the request." });
        }
        if (!taskWasReassigned(task)) {
            return res.status(400).json({ message: "This close step is for a task that was reassigned." });
        }

        const current = assigneeOf(target);
        const saved = closeSnapshot(task);
        const link = taskDetailLink(target);
        const recordId = String(target.action?._id || task._id || "");

        if (step === "request") {
            if (!viewerIsCurrentAssignee(viewer, current)) {
                return res.status(403).json({ message: "Only the reassigned employee can send this close request." });
            }
            if (saved.closedAt) return res.status(400).json({ message: "This request is already closed." });
            if (saved.assigneeNotifiedAt) {
                return res.status(200).json({
                    message: "The assignee was already emailed once.",
                    task: await buildDetail(target, viewer),
                });
            }
            const original = await resolveOriginalAssignee(task);
            const originalEmail = String(original?.companyEmail || original?.workEmail || "").trim();
            if (!original || !originalEmail) {
                return res.status(400).json({ message: "The original assignee has no email address." });
            }
            const reassignedName = task.assigneeName || viewer.name || "The reassigned employee";
            const closeCard = taskActionMail({
                action: "completed",
                actorName: reassignedName,
                recipientName: personName(original) || "",
                hello: personName(original) || "there",
                lines: [`${reassignedName} completed this task. You can close this request now.`],
                taskName: task.taskName,
                taskNumber: task.taskNumber,
                description: task.description,
                taskType: task.taskType,
                priority: task.priority,
                dueDate: task.completionDate,
                assignedTo: task.assigneeName,
                assignedBy: task.requestedByName,
                createdBy: task.requestedByName,
                status: task.status,
                link,
            });
            const sent = await sendTaskActivityEmail({
                to: [originalEmail],
                subject: closeCard.subject,
                html: closeCard.html,
                recordId,
                emailType: "Close request",
            });
            if (!sent?.sent) return res.status(500).json({ message: "The assignee email could not be sent." });
            const next = closeSnapshot(task);
            task.closeRequest = {
                ...next,
                requestedAt: next.requestedAt || new Date(),
                requestedByName: reassignedName,
                assigneeNotifiedAt: new Date(),
            };
            task.markModified("closeRequest");
            task.history = task.history || [];
            task.history.push(historyEntry("Close Request", `${reassignedName} completed this task. ${personName(original)} can close it.`, viewer.name));
            await pushWorkUpdate(task, {
                authorName: viewer.name,
                authorRole: await authorRoleFor(viewer),
                kind: "Close Request",
                badge: "Completed",
                text: `${reassignedName} completed this task. ${personName(original)} can close this request.`,
            }, SILENT_MAIL);
            await task.save();
            const fresh = await loadTarget(req.params.taskKey);
            return res.status(200).json({
                message: "The assignee was emailed once to close this request.",
                task: await buildDetail(fresh, viewer),
            });
        }

        const original = await resolveOriginalAssignee(task);
        if (!viewerMatchesEmployee(viewer, original)) {
            return res.status(403).json({ message: "Only the original assignee can close this request." });
        }
        if (!saved.requestedAt) {
            return res.status(400).json({ message: "The reassigned employee has not asked you to close this yet." });
        }
        if (saved.closedAt || saved.requesterNotifiedAt) {
            return res.status(200).json({
                message: "The requester was already told that this request is completed.",
                task: await buildDetail(target, viewer),
            });
        }

        if (isSystemRequester(task.requestedByName)) {
            const stage = captureStageBeforeClose(task);
            await giveTaskBackToOriginalAssignee(task, target, viewer.name);
            const next = closeSnapshot(task);
            task.closeRequest = {
                ...next,
                closedAt: new Date(),
                closedByName: viewer.name,
                stageBeforeClose: stageWasSaved(next.stageBeforeClose) ? next.stageBeforeClose : stage,
            };
            task.markModified("closeRequest");
            task.history = task.history || [];
            task.history.push(historyEntry("Request Closed", "The requester is System, so no close message was sent.", viewer.name));
            await task.save();
            const fresh = await loadTarget(req.params.taskKey);
            return res.status(200).json({
                message: "This request is closed. The admin super user can reopen it.",
                task: await buildDetail(fresh, viewer),
            });
        }

        const requester = await resolveTaskRequesterEmployee(task);
        const companyEmail = String(requester?.companyEmail || "").trim();
        const requesterName = personName(requester) || personBaseName(task.requestedByName) || "there";
        let channel = "";
        if (companyEmail) {
            const closedCard = taskActionMail({
                action: "closed",
                recipientName: requesterName,
                hello: requesterName,
                lines: ["Your task is closed. After 2 days the status becomes Completed. An admin super user can reopen it. If this is a general task, you can reopen it with a reason."],
                taskName: task.taskName,
                taskNumber: task.taskNumber,
                description: task.description,
                taskType: task.taskType,
                priority: task.priority,
                dueDate: task.completionDate,
                assignedTo: task.assigneeName,
                assignedBy: task.requestedByName,
                createdBy: task.requestedByName,
                status: task.status,
                link,
            });
            const sent = await sendTaskActivityEmail({
                to: [companyEmail],
                subject: closedCard.subject,
                html: closedCard.html,
                recordId,
                emailType: "Request completed",
            });
            if (!sent?.sent) return res.status(500).json({ message: "The requester email could not be sent." });
            channel = "email";
        } else {
            const phone = await resolveEmployeeWhatsAppPhone(requester?.employeeId);
            if (!phone) {
                return res.status(400).json({ message: "The requester has no company email and no WhatsApp number." });
            }
            const result = await sendAutomatedWhatsApp({
                phone,
                templateName: AUTOMATED_WHATSAPP.taskClosed,
                bodyParams: [task.taskName || "Task"],
                extras: {
                    source: "auto",
                    skipPaidChannelCheck: true,
                    employeeId: requester?.employeeId || "",
                    contactName: requesterName,
                },
                session: {
                    text: `Your task is closed. After 2 days the status becomes Completed. An admin super user can reopen it. If this is a general task, you can reopen it with a reason. ${task.taskName || "Task"}. ${link}`,
                },
            });
            if (result?.success !== true) {
                return res.status(500).json({ message: result?.error || "The WhatsApp message could not be sent." });
            }
            channel = "whatsapp";
        }

        const stage = captureStageBeforeClose(task);
        await giveTaskBackToOriginalAssignee(task, target, viewer.name);
        const next = closeSnapshot(task);
        task.closeRequest = {
            ...next,
            closedAt: new Date(),
            closedByName: viewer.name,
            requesterNotifiedAt: new Date(),
            requesterChannel: channel,
            stageBeforeClose: stageWasSaved(next.stageBeforeClose) ? next.stageBeforeClose : stage,
        };
        task.markModified("closeRequest");
        task.history = task.history || [];
        const told = channel === "whatsapp"
            ? `${requesterName} was sent one WhatsApp message that this request is completed.`
            : `${requesterName} was emailed that this request is completed.`;
        task.history.push(historyEntry("Request Closed", told, viewer.name));
        await pushWorkUpdate(task, {
            authorName: viewer.name,
            authorRole: await authorRoleFor(viewer),
            kind: "Request Closed",
            badge: "Closed",
            text: told,
        }, SILENT_MAIL);
        await task.save();
        const fresh = await loadTarget(req.params.taskKey);
        return res.status(200).json({
            message: channel === "whatsapp"
                ? "The requester was sent one WhatsApp message."
                : "The requester was emailed that this request is completed.",
            task: await buildDetail(fresh, viewer),
        });
    } catch (error) {
        console.error("Close task request error:", error);
        return res.status(500).json({ message: "Failed to close the request" });
    }
};

export const addTaskManagerComment = async (req, res) => {
    try {
        if (!(await denyUnlessViewer(req, res))) return;
        const target = await loadTarget(req.params.taskKey);
        if (!target) return res.status(404).json({ message: "Task not found." });
        if (taskIsCancelled(target.task, target.action)) {
            return res.status(400).json({ message: "This task is cancelled. No further action is available." });
        }
        const text = String(req.body?.text || "").trim();
        if (!text) return res.status(400).json({ message: "Comment is required." });
        if (text.length > 1000) return res.status(400).json({ message: "Comment must be 1000 characters or less." });
        const viewer = await resolveTaskViewer(req);
        let task = target.task;
        if (!task && target.action) task = await ensureOverlay(target.action);
        const commentRequester = await viewerIsTaskRequester(task, viewer, target.action);
        const commentAssignee = viewerIsCurrentAssignee(viewer, assigneeOf(target));
        if (!commentRequester && !commentAssignee) {
            return res.status(403).json({ message: "Only the requester or the assignee can add a comment." });
        }
        const safeText = sanitizeComment(text);
        if (!plainText(safeText)) return res.status(400).json({ message: "Comment is required." });
        const commentCard = taskActionMail({
            action: "comment",
            actorName: viewer.name,
            recipientName: task.assigneeName || task.requestedByName,
            lines: [`${viewer.name} added a comment.`, plainText(safeText)],
            eventDescription: plainText(safeText),
            taskName: task.taskName,
            taskNumber: task.taskNumber,
            description: task.description,
            taskType: task.taskType,
            priority: task.priority,
            dueDate: task.completionDate,
            assignedTo: task.assigneeName,
            assignedBy: task.requestedByName,
            createdBy: task.requestedByName,
            status: task.status,
            link: taskDetailLink({ task, action: target.action }),
        });
        const mail = await notifyParties(task, {
            notifyKind: "comment",
            subject: commentCard.subject,
            html: commentCard.html,
        });
        task.comments = task.comments || [];
        task.comments.push({
            authorName: viewer.name,
            authorRole: await authorRoleFor(viewer),
            text: safeText,
            createdAt: new Date(),
            ...mail,
        });
        task.history = task.history || [];
        task.history.push(historyEntry("Comment", text, viewer.name));
        await pushWorkUpdate(task, {
            authorName: viewer.name,
            authorRole: await authorRoleFor(viewer),
            kind: "Work Update",
            badge: "Comment",
            text: safeText,
        }, SILENT_MAIL);
        await task.save();
        const fresh = await loadTarget(req.params.taskKey);
        return res.status(200).json({ task: await buildDetail(fresh, viewer) });
    } catch (error) {
        console.error("Task comment error:", error);
        return res.status(500).json({ message: "Failed to add comment" });
    }
};

export const updateTaskManagerReminders = async (req, res) => {
    try {
        if (!(await denyUnlessViewer(req, res))) return;
        const target = await loadTarget(req.params.taskKey);
        if (!target) return res.status(404).json({ message: "Task not found." });
        if (!target.task && target.action) target.task = await ensureOverlay(target.action);
        if (!target.task) return res.status(404).json({ message: "Task not found." });
        target.task.reminders = {
            dueDate: Boolean(req.body?.dueDate),
            overdue: Boolean(req.body?.overdue),
        };
        await target.task.save();
        const viewer = await resolveTaskViewer(req);
        const fresh = await loadTarget(req.params.taskKey);
        return res.status(200).json({ task: await buildDetail(fresh, viewer) });
    } catch (error) {
        console.error("Task reminder error:", error);
        return res.status(500).json({ message: "Failed to update reminders" });
    }
};

function sameEmployeeRecord(left, right) {
    if (!left || !right) return false;
    if (left._id && right._id && String(left._id) === String(right._id)) return true;
    const leftName = personName(left).toLowerCase();
    const rightName = personName(right).toLowerCase();
    return Boolean(leftName && leftName === rightName);
}

function companyAddress(emp) {
    return String(emp?.companyEmail || "").trim();
}

async function dateChangePeople(task, action = null) {
    const assigneeId = task?.assignee || action?.assignedTo || "";
    const current = isObjectId(assigneeId) ? await findAssignee(String(assigneeId)) : null;
    const reassigned = taskWasReassigned(task);
    const original = reassigned ? await resolveOriginalAssignee(task) : null;
    const hasReassignee = Boolean(reassigned && current && (!original || !sameEmployeeRecord(current, original)));
    const requester = await resolveTaskRequesterEmployee(task);
    return {
        requester,
        assignee: hasReassignee ? (original || null) : (current || original || null),
        reassignee: hasReassignee ? current : null,
    };
}

function dateChangeAddresses(people) {
    return {
        requester: companyAddress(people?.requester),
        assignee: companyAddress(people?.assignee),
        reassignee: companyAddress(people?.reassignee),
    };
}

async function emailDateChange(target, task, event, people, { subject, lines, description, emailType, hello }) {
    const to = dateChangeMailTargets(event, dateChangeAddresses(people));
    if (!to.length) return { sent: false, to };
    try {
        const dateCard = taskActionMail({
            action: /reject/i.test(emailType) ? "rejected" : "dateChange",
            actorName: "",
            recipientName: hello || "",
            hello: hello || "there",
            lines,
            eventDescription: description || (Array.isArray(lines) ? lines.filter(Boolean).join("\n") : ""),
            taskName: task?.taskName,
            taskNumber: task?.taskNumber,
            description,
            taskType: task?.taskType,
            priority: task?.priority,
            dueDate: task?.completionDate,
            assignedTo: task?.assigneeName,
            assignedBy: task?.requestedByName,
            createdBy: task?.requestedByName,
            status: task?.status,
            link: taskDetailLink({ ...target, task }),
            subject: subject ? `${subject} – ${task?.taskName || "Task"}${task?.taskNumber ? ` | ${task.taskNumber}` : ""}` : "",
        });
        const result = await sendTaskActivityEmail({
            to,
            subject: dateCard.subject,
            html: dateCard.html,
            recordId: String(task?.sourceDashboardActionId || target?.action?._id || task?._id || ""),
            emailType,
        });
        return { sent: Boolean(result?.sent), to };
    } catch (error) {
        console.error("Completion date email failed:", error);
        return { sent: false, to };
    }
}

async function rememberDateMail(task, viewerName, sent) {
    if (sent) return;
    task.history = task.history || [];
    task.history.push(historyEntry(
        "Completion Date",
        "No company email was sent for this date change.",
        viewerName,
    ));
    await task.save();
}

async function syncCompletionDateNotice(task) {
    if (task?.sourceDashboardActionId) return;
    try {
        await syncManualTaskNotification(task);
    } catch (noticeError) {
        console.error("Completion date notice sync failed:", noticeError);
    }
}

function storedDateRequest(task) {
    if (task?.dateChangeRequest?.toObject) return task.dateChangeRequest.toObject();
    return { ...(task?.dateChangeRequest || {}) };
}

async function pushDateChangeUpdate(task, viewer, { badge, text }) {
    await pushWorkUpdate(task, {
        authorName: viewer?.name || "",
        authorRole: await authorRoleFor(viewer),
        kind: "Completion Date",
        badge,
        text: String(text || "").trim(),
    }, SILENT_MAIL);
}

export const changeTaskCompletionDate = async (req, res) => {
    try {
        if (!(await denyUnlessViewer(req, res))) return;
        const target = await loadTarget(req.params.taskKey);
        if (!target) return res.status(404).json({ message: "Task not found." });
        if (taskIsCancelled(target.task, target.action)) {
            return res.status(400).json({ message: "This task is cancelled. No further action is available." });
        }
        const viewer = await resolveTaskViewer(req);
        const action = target.action || null;
        const dateType = displayTaskType(target.task?.taskType)
            || (action ? categoryFromRequestType(action.requestType, action.extra2 || "") : "");
        if (!taskAllowsDateChange(dateType)) {
            return res.status(400).json({ message: "A system task cannot change its due date." });
        }
        const note = readDescription(req.body);
        if (note.error) return res.status(400).json({ message: note.error });
        const nextDate = parseCompletionDate(req.body?.completionDate);
        if (!nextDate) return res.status(400).json({ message: "Choose a due date." });

        const current = assigneeOf(target);
        const flags = await closeFlags(target.task, viewer, current.assigneeId, current.assigneeEmpId, action);
        if (flags.dateChangePending) {
            return res.status(400).json({ message: "A due date change is already waiting for approval." });
        }
        if (flags.dateChangeRole !== "assignee") {
            return res.status(403).json({ message: "Only the assignee can change the due date." });
        }

        let task = target.task;
        if (!task && action) task = await ensureOverlay(action);
        if (!task) return res.status(404).json({ message: "Task not found." });
        target.task = task;

        const shown = shownCompletionDate(task, action);
        if (dubaiDateKey(shown) && dubaiDateKey(shown) === dubaiDateKey(nextDate)) {
            return res.status(400).json({ message: "Choose a different due date." });
        }
        const people = await dateChangePeople(task, action);
        const fromLabel = readableDate(shown) || "—";
        const toLabel = readableDate(nextDate);
        const taskName = task.taskName || "Task";
        task.history = task.history || [];

        const requesterViewer = await viewerIsTaskRequester(task, viewer, action);
        if (flags.dateChangeRole === "requester" || (flags.dateChangeRole === "assignee" && requesterViewer)) {
            const change = applyChangedCompletionDate(task, nextDate, shown);
            if (!change.changed) return res.status(400).json({ message: "Choose a different due date." });
            task.dateChangeRequest = {
                status: "",
                requestedByRole: "",
                requestedById: null,
                requestedByEmpId: "",
                requestedByName: "",
                description: "",
                proposedDate: null,
                previousDate: null,
                requestedAt: null,
                decidedAt: null,
                decidedByName: "",
                decisionReason: "",
            };
            task.markModified("dateChangeRequest");
            task.history.push(historyEntry(
                "Completion Date",
                `Due date changed from ${change.fromLabel || fromLabel} to ${change.toLabel || toLabel}. ${note.text}`,
                viewer.name,
            ));
            await pushDateChangeUpdate(task, viewer, {
                badge: "Changed",
                text: `Due date changed from ${change.fromLabel || fromLabel} to ${change.toLabel || toLabel}.\n${note.text}`,
            });
            await task.save();
            const mailed = await emailDateChange(target, task, "requester-changed", people, {
                subject: `Due date changed: ${taskName}`,
                lines: [`${viewer.name} changed the due date from ${change.fromLabel || fromLabel} to ${change.toLabel || toLabel}.`],
                description: note.text,
                emailType: "Due date changed",
            });
            await rememberDateMail(task, viewer.name, mailed.sent);
            await syncCompletionDateNotice(task);
            const fresh = await loadTarget(req.params.taskKey);
            const who = people.reassignee
                ? "The requester, assignee, and reassignee were emailed at their company address."
                : "The requester and assignee were emailed at their company address.";
            return res.status(200).json({
                outcome: "changed",
                message: mailed.sent ? `Due date changed. ${who}` : "Due date changed. No company email was found.",
                task: await buildDetail(fresh || { ...target, task }, viewer),
            });
        }

        const waitingFor = flags.dateChangeRole === "reassignee" ? "assignee" : "requester";
        const requestRole = flags.dateChangeRole === "other" ? "other" : flags.dateChangeRole;
        task.dateChangeRequest = {
            status: "Pending",
            requestedByRole: requestRole,
            requestedById: isObjectId(viewer?.employeeObjectId) ? viewer.employeeObjectId : null,
            requestedByEmpId: viewer?.employeeId || "",
            requestedByName: viewer.name || "",
            description: note.text,
            proposedDate: nextDate,
            previousDate: shown ? new Date(shown) : null,
            requestedAt: new Date(),
            decidedAt: null,
            decidedByName: "",
            decisionReason: "",
        };
        task.markModified("dateChangeRequest");
        task.history.push(historyEntry(
            "Completion Date",
            `Asked to change the due date from ${fromLabel} to ${toLabel}. Waiting for the ${waitingFor} to approve. ${note.text}`,
            viewer.name,
        ));
        await pushDateChangeUpdate(task, viewer, {
            badge: "Pending approval",
            text: `Asked to change the due date from ${fromLabel} to ${toLabel}. Waiting for the ${waitingFor} to approve.\n${note.text}`,
        });
        await task.save();
        const event = flags.dateChangeRole === "reassignee" ? "reassignee-requested" : "assignee-requested";
        const approver = flags.dateChangeRole === "reassignee" ? people.assignee : people.requester;
        const mailed = await emailDateChange(target, task, event, people, {
            subject: `Approve due date change: ${taskName}`,
            hello: personName(approver) || "there",
            lines: [
                `${viewer.name} asked to change the due date from ${fromLabel} to ${toLabel}.`,
                "Open the task to approve it, or reject it with a reason.",
            ],
            description: note.text,
            emailType: "Due date approval",
        });
        await rememberDateMail(task, viewer.name, mailed.sent);
        const fresh = await loadTarget(req.params.taskKey);
        const asked = flags.dateChangeRole === "reassignee"
            ? "The assignee was emailed at their company address to approve or reject this date change."
            : "The requester was emailed at their company address to approve or reject this date change.";
        return res.status(200).json({
            outcome: "pending",
            message: mailed.sent ? asked : "The date change is waiting for approval. No company email was found.",
            task: await buildDetail(fresh || { ...target, task }, viewer),
        });
    } catch (error) {
        console.error("Change completion date error:", error);
        return res.status(500).json({ message: "Failed to change the due date" });
    }
};

export const decideTaskCompletionDate = async (req, res) => {
    try {
        if (!(await denyUnlessViewer(req, res))) return;
        const decision = String(req.body?.decision || "").trim().toLowerCase();
        if (decision !== "approve" && decision !== "reject") {
            return res.status(400).json({ message: "Choose approve or reject." });
        }
        const target = await loadTarget(req.params.taskKey);
        if (!target?.task) return res.status(404).json({ message: "Task not found." });
        const viewer = await resolveTaskViewer(req);
        const action = target.action || null;
        const dateType = displayTaskType(target.task?.taskType)
            || (action ? categoryFromRequestType(action.requestType, action.extra2 || "") : "");
        if (!taskAllowsDateChange(dateType)) {
            return res.status(400).json({ message: "A system task cannot change its due date." });
        }
        const current = assigneeOf(target);
        const flags = await closeFlags(target.task, viewer, current.assigneeId, current.assigneeEmpId, action);
        if (!flags.canDecideDateChange) {
            return res.status(403).json({ message: "You cannot decide this date change." });
        }
        const task = target.task;
        const request = storedDateRequest(task);
        if (request.status !== "Pending" || !request.proposedDate) {
            return res.status(400).json({ message: "There is no due date change waiting for approval." });
        }
        const proposed = request.proposedDate instanceof Date ? request.proposedDate : new Date(request.proposedDate);
        if (Number.isNaN(proposed.getTime())) {
            return res.status(400).json({ message: "The requested due date is not valid." });
        }
        const people = await dateChangePeople(task, action);
        const fromLabel = readableDate(request.previousDate) || "—";
        const toLabel = readableDate(proposed);
        const taskName = task.taskName || "Task";
        task.history = task.history || [];

        if (decision === "reject") {
            const reason = String(req.body?.reason || req.body?.description || "").trim();
            if (!reason) return res.status(400).json({ message: "A reason is required." });
            if (reason.length > 500) return res.status(400).json({ message: "Reason must be 500 characters or less." });
            task.dateChangeRequest = {
                ...request,
                status: "Rejected",
                decidedAt: new Date(),
                decidedByName: viewer.name || "",
                decisionReason: reason,
            };
            task.markModified("dateChangeRequest");
            task.history.push(historyEntry(
                "Completion Date",
                `Rejected the due date change from ${fromLabel} to ${toLabel}. ${reason}`,
                viewer.name,
            ));
            await pushDateChangeUpdate(task, viewer, {
                badge: "Rejected",
                text: [
                    `Rejected the due date change from ${fromLabel} to ${toLabel}.`,
                    request.description ? `Request: ${request.description}` : "",
                    `Reason: ${reason}`,
                ].filter(Boolean).join("\n"),
            });
            await task.save();
            const event = request.requestedByRole === "reassignee" ? "reassignee-rejected" : "assignee-rejected";
            const askedEmployee = isObjectId(request.requestedById)
                ? await findAssignee(String(request.requestedById))
                : null;
            const asker = askedEmployee || (request.requestedByRole === "reassignee" ? people.reassignee : people.assignee);
            const rejectPeople = request.requestedByRole === "reassignee"
                ? { ...people, reassignee: asker }
                : { ...people, assignee: asker };
            const mailed = await emailDateChange(target, task, event, rejectPeople, {
                subject: `Due date change rejected: ${taskName}`,
                hello: personName(asker) || request.requestedByName || "there",
                lines: [
                    `${viewer.name} rejected the due date change from ${fromLabel} to ${toLabel}.`,
                    request.description ? `Request: ${request.description}` : "",
                    `Reason: ${reason}`,
                ].filter(Boolean),
                description: "",
                emailType: "Due date rejected",
            });
            await rememberDateMail(task, viewer.name, mailed.sent);
            const fresh = await loadTarget(req.params.taskKey);
            return res.status(200).json({
                outcome: "rejected",
                message: mailed.sent
                    ? "The date change was rejected. The person who asked was emailed the reason at their company address."
                    : "The date change was rejected. No company email was found.",
                task: await buildDetail(fresh || target, viewer),
            });
        }

        const change = applyChangedCompletionDate(task, proposed, shownCompletionDate(task, action));
        if (!change.changed) {
            return res.status(400).json({ message: "Choose a different due date." });
        }
        task.dateChangeRequest = {
            ...request,
            status: "Approved",
            decidedAt: new Date(),
            decidedByName: viewer.name || "",
            decisionReason: "",
        };
        task.markModified("dateChangeRequest");
        task.history.push(historyEntry(
            "Completion Date",
            `Approved the due date change from ${change.fromLabel || fromLabel} to ${change.toLabel || toLabel}. ${request.description || ""}`.trim(),
            viewer.name,
        ));
        await pushDateChangeUpdate(task, viewer, {
            badge: "Approved",
            text: [
                `Approved the due date change from ${change.fromLabel || fromLabel} to ${change.toLabel || toLabel}.`,
                request.description || "",
            ].filter(Boolean).join("\n"),
        });
        await task.save();
        const event = request.requestedByRole === "reassignee" ? "reassignee-approved" : "assignee-approved";
        const mailed = await emailDateChange(target, task, event, people, {
            subject: `Due date changed: ${taskName}`,
            lines: [`${viewer.name} approved the due date change from ${change.fromLabel || fromLabel} to ${change.toLabel || toLabel}.`],
            description: request.description || "",
            emailType: "Due date changed",
        });
        await rememberDateMail(task, viewer.name, mailed.sent);
        await syncCompletionDateNotice(task);
        const fresh = await loadTarget(req.params.taskKey);
        const who = request.requestedByRole === "reassignee"
            ? "The requester and reassignee were emailed at their company address."
            : (people.reassignee
                ? "The assignee and reassignee were emailed at their company address."
                : "The assignee was emailed at their company address.");
        return res.status(200).json({
            outcome: "approved",
            message: mailed.sent ? `Due date changed. ${who}` : "Due date changed. No company email was found.",
            task: await buildDetail(fresh || target, viewer),
        });
    } catch (error) {
        console.error("Decide completion date error:", error);
        return res.status(500).json({ message: "Failed to decide the due date" });
    }
};

function blankOverlay(action) {
    const taskType = categoryFromRequestType(action?.requestType, action?.extra2 || "") || "Workflow Task";
    return new TaskManagerTask({
        sourceDashboardActionId: action._id,
        taskType,
        priority: "Medium",
        taskName: action.extra1 || action.requestType || "Task",
        description: action.extra2 || "",
        assignee: action.assignedTo,
        assigneeEmpId: action.assignedToEmpId || "",
        assigneeName: action.subjectName || "",
        completionDate: action.requestedDate || new Date(),
        requestedByName: action.requestedByName || "",
        taskOwnerName: action.requestedByName || "",
        originalAssigneeId: action.assignedTo || null,
        originalAssigneeEmpId: action.assignedToEmpId || "",
        originalAssigneeName: action.subjectName || "",
        status: "Pending",
    });
}

/** Reuse the task already linked to this request. A second copy is closed. */
async function ensureOverlay(action) {
    if (!action?._id) return null;
    const rows = await TaskManagerTask.find({ sourceDashboardActionId: action._id }).sort({ updatedAt: -1 });
    const open = rows.filter((row) => !["Completed", "Cancelled", "Rejected"].includes(String(row.status || "")));
    const pool = open.length ? open : rows.filter((row) => String(row.status || "") !== "Cancelled");
    if (!pool.length) return blankOverlay(action);
    const [keep, ...extra] = pool;
    if (extra.length) {
        await TaskManagerTask.updateMany(
            { _id: { $in: extra.map((row) => row._id) }, status: { $nin: ["Completed", "Cancelled"] } },
            { $set: { status: "Cancelled" } },
        );
    }
    return keep;
}

export const addTaskManagerUpdate = async (req, res) => {
    try {
        if (!(await denyUnlessViewer(req, res))) return;
        const target = await loadTarget(req.params.taskKey);
        if (!target) return res.status(404).json({ message: "Task not found." });
        if (taskIsCancelled(target.task, target.action)) {
            return res.status(400).json({ message: "This task is cancelled. No further action is available." });
        }
        const text = String(req.body?.text || "").trim();
        if (!text) return res.status(400).json({ message: "Work update is required." });
        if (text.length > 2000) return res.status(400).json({ message: "Work update must be 2000 characters or less." });
        const mentionIds = Array.isArray(req.body?.mentions) ? req.body.mentions : [];
        const incomingFiles = Array.isArray(req.body?.attachments) ? req.body.attachments : [];
        if (incomingFiles.length > 1) return res.status(400).json({ message: "Attach one file to a work update." });
        const viewer = await resolveTaskViewer(req);
        const task = target.task || (target.action ? await ensureOverlay(target.action) : null);
        if (!task) return res.status(404).json({ message: "Task not found." });
        if (workUpdateBlocked(task)) {
            return res.status(400).json({ message: "This task is closed. Reopen it before adding a work update." });
        }
        const updateRequester = await viewerIsTaskRequester(task, viewer, target.action);
        const updateAssignee = viewerIsCurrentAssignee(viewer, assigneeOf(target));
        if (!updateRequester && !updateAssignee) {
            return res.status(403).json({ message: "Only the requester or the assignee can add a work update." });
        }
        const storedFiles = await storeTaskAttachments(incomingFiles);
        const destination = target.kind === "manual"
            ? moduleForText(task.taskName, task.description, task.taskType)
            : moduleForRequestType(target.action?.requestType, `${target.action?.extra1 || ""} ${target.action?.extra2 || ""} ${target.action?.extra3 || ""}`);
        const accessPath = accessPathFor(
            destination,
            target.kind === "manual" ? "" : target.action?.requestId,
            target.kind === "manual" ? "" : target.action?.subjectEmployeeId,
            target.kind === "manual" ? null : {
                extra1: target.action?.extra1,
                extra2: target.action?.extra2,
                extra3: target.action?.extra3,
                requestType: target.action?.requestType,
            },
        );
        const mail = await notifyWorkUpdateAudience(task, {
            text,
            authorName: viewer.name,
            mentionIds,
            accessPath,
            items: storedFiles.map((file) => file.fileName).filter(Boolean),
        });
        await pushWorkUpdate(task, {
            authorName: viewer.name,
            authorRole: await authorRoleFor(viewer),
            kind: "Work Update",
            badge: "",
            text,
            attachments: storedFiles,
        }, mail);
        if (storedFiles.length) task.attachments = [...(task.attachments || []), ...storedFiles];
        task.history = task.history || [];
        task.history.push(historyEntry("Work Update", text, viewer.name));
        await task.save();
        const fresh = await loadTarget(req.params.taskKey);
        return res.status(200).json({ message: "Work update added", task: await buildDetail(fresh, viewer) });
    } catch (error) {
        console.error("Task work update error:", error);
        return res.status(500).json({ message: "Failed to add the work update" });
    }
};

export const updateTaskManagerNotifications = async (req, res) => {
    try {
        if (!(await denyUnlessViewer(req, res))) return;
        const target = await loadTarget(req.params.taskKey);
        if (!target) return res.status(404).json({ message: "Task not found." });
        const task = target.task || (target.action ? await ensureOverlay(target.action) : null);
        if (!task) return res.status(404).json({ message: "Task not found." });
        const current = task.notifications || {};
        task.notifications = {
            workUpdate: req.body?.workUpdate == null ? current.workUpdate !== false : Boolean(req.body.workUpdate),
            comment: req.body?.comment == null ? current.comment !== false : Boolean(req.body.comment),
        };
        await task.save();
        const viewer = await resolveTaskViewer(req);
        const fresh = await loadTarget(req.params.taskKey);
        return res.status(200).json({ task: await buildDetail(fresh, viewer) });
    } catch (error) {
        console.error("Task notification settings error:", error);
        return res.status(500).json({ message: "Failed to update notification settings" });
    }
};

const WORKFLOW_CHAINS = {
    leave: ["created", "assigned", "manager", "hr", "leaveBalance", "done"],
    attendance: ["created", "assigned", "manager", "done"],
    fine: ["created", "assigned", "manager", "hr", "accounts", "done"],
    loan: ["created", "assigned", "manager", "hr", "accounts", "done"],
    salary: ["created", "assigned", "hr", "accounts", "done"],
    reward: ["created", "assigned", "manager", "hr", "done"],
    vehicle: ["created", "assigned", "admin", "hr", "done"],
    utility: ["created", "assigned", "admin", "accounts", "done"],
    tools: ["created", "assigned", "admin", "done"],
    payment: ["created", "assigned", "accounts", "done"],
    company: ["created", "assigned", "admin", "done"],
    employees: ["created", "assigned", "hr", "done"],
    general: ["created", "assigned", "done"],
};

const ROLE_STEP = {
    manager: { title: "Manager Approval", label: "HOD" },
    hr: { title: "HR Approval", label: "HR" },
    accounts: { title: "Accounts Approval", label: "Accounts" },
    admin: { title: "Admin Approval", label: "Admin" },
};

function stepPerson(emp, fallbackName = "") {
    const card = contactCard(emp);
    if (!card.name && fallbackName) card.name = fallbackName;
    return {
        personId: card.id || "",
        personName: card.name || fallbackName || "",
        personRole: card.role || "",
        personPhoto: card.photo || "",
    };
}

function personBaseName(value) {
    return String(value || "").trim().replace(/\s*\([^)]*\)\s*$/, "").trim();
}

async function handoffPeople(history, currentName) {
    const events = (Array.isArray(history) ? history : []).filter((item) => item?.event === "Reassigned");
    const rows = [];
    const push = (name, role, at) => {
        const clean = personBaseName(name);
        if (!clean || ["system", "unassigned", "the previous assignee", "another employee"].includes(clean.toLowerCase())) return;
        const previous = rows[rows.length - 1];
        if (previous && previous.name.toLowerCase() === clean.toLowerCase()) return;
        rows.push({ name: clean, role, at: at || null });
    };
    if (!events.length) {
        push(currentName, "Assignee", null);
    } else {
        events.forEach((event, index) => {
            const hop = parseReassignment(event.detail, event.actorName);
            if (index === 0) push(hop.from, "Assignee", event.createdAt);
            push(hop.to, rows.length ? "Reassigned" : "Assignee", event.createdAt);
        });
        push(currentName, rows.length ? "Reassigned" : "Assignee", null);
    }
    const cache = new Map();
    const people = [];
    for (const row of rows) {
        const key = row.name.toLowerCase();
        if (!cache.has(key)) cache.set(key, await findEmployeeByName(row.name));
        const person = stepPerson(cache.get(key), row.name);
        const card = contactCard(cache.get(key));
        people.push({
            ...person,
            email: card.email || "",
            role: row.role,
            at: row.at,
            current: false,
        });
    }
    if (people.length) people[people.length - 1].current = true;
    return people;
}

async function reportingManager(employee) {
    if (!employee?._id) return null;
    const row = await EmployeeBasic.findById(employee._id)
        .populate("primaryReportee", "firstName lastName employeeId designation companyEmail profilePicture status")
        .lean();
    const manager = row?.primaryReportee;
    if (!manager || manager.status === "Left User") return null;
    return manager;
}

async function buildTaskWorkflow(target, viewer) {
    const manual = target.kind === "manual";
    const task = target.task;
    const action = target.action;
    const { assigneeId, assigneeEmpId } = assigneeOf(target);
    const assigneeEmp = await findAssignee(assigneeId);
    const sourceRequesters = await sourceRequesterNameMap(action ? [action] : []);
    const requesterName = displayRequesterName(
        preferRequesterName(task?.requestedByName, action?.requestedByName),
        action,
        sourceRequesters,
    ) || "System";
    const requesterEmp = await findEmployeeByName(requesterName);
    const assigneeName = stepPerson(assigneeEmp, manual ? task?.assigneeName : action?.subjectName || "Unassigned").personName;
    const destination = manual
        ? moduleForText(task?.taskName, task?.description, task?.taskType)
        : moduleForRequestType(action?.requestType, `${action?.extra1 || ""} ${action?.extra2 || ""} ${action?.extra3 || ""}`);
    const category = manual
        ? (displayTaskType(task?.taskType) || "General Task")
        : categoryFromRequestType(action?.requestType, action?.extra2 || "");
    const requestDate = manual ? task?.createdAt : action?.requestedDate || action?.createdAt || null;
    const updatedAt = task?.updatedAt || action?.updatedAt || requestDate;
    const requester = stepPerson(requesterEmp, requesterName);
    const assignee = stepPerson(assigneeEmp, assigneeName);

    let changeRequest = null;
    if (!manual && isAttendanceTaskType(action?.requestType) && isObjectId(action?.requestId)) {
        const changeSelect = "stage reporteeName hrName rejectedByName requestedByName decidedAtReportee decidedAtHr";
        changeRequest = await AttendanceChangeRequest.findById(action.requestId).select(changeSelect).lean();
        if (!changeRequest) {
            changeRequest = await AttendanceChangeRequest.findOne({
                "proposed.attendanceId": String(action.requestId),
                stage: { $ne: "superseded" },
            })
                .sort({ updatedAt: -1 })
                .select(changeSelect)
                .lean();
        }
    }

    const stage = String(changeRequest?.stage || "");
    const requestOpen = stage === "pending_reportee" || stage === "pending_hr" || stage === "pending_requester";
    const requestRejected = stage === "rejected";
    if (task?.save && requestRejected && task.status !== "Cancelled" && task.status !== "Rejected") {
        task.status = "Cancelled";
        await task.save();
    } else if (task?.save && requestOpen && ["Completed", "Cancelled", "Rejected"].includes(String(task.status || ""))) {
        task.status = "In Progress";
        await task.save();
    }
    const raw = requestRejected
        ? "Cancelled"
        : requestOpen
          ? "In Progress"
          : String(task?.status || action?.status || "Pending");
    let holderName = assignee.personName;
    if (stage === "pending_reportee" && changeRequest?.reporteeName) holderName = personBaseName(changeRequest.reporteeName);
    else if (stage === "pending_hr" && changeRequest?.hrName) holderName = personBaseName(changeRequest.hrName);
    else if (stage === "pending_requester" && requester.personName) holderName = personBaseName(requester.personName);

    let workflowHistory = task?.history || [];
    if (!manual && action?.requestType === "Vehicle Service Request") {
        const serviceId = serviceIdFromExtra3(action?.extra3);
        if (serviceId && action?.requestId) {
            const asset = await AssetItem.findById(action.requestId).select("services activeServiceWorkflow").lean();
            const service = (asset?.services || []).find((row) => String(row._id) === serviceId);
            if (service) {
                const sources = vehicleServiceHistorySources(asset, service);
                const events = vehicleServiceAssignmentEvents({
                    ...sources,
                    currentAssignee: holderName,
                });
                if (events.length) workflowHistory = events;
            }
        }
    }

    const tracks = buildActionTracks({
        requesterName: requester.personName || requesterName,
        assigneeName: holderName,
        originalAssigneeName: task?.closeRequest?.originalAssigneeName || "",
        requestDate,
        status: raw,
        history: workflowHistory,
        change: changeRequest,
    });
    const people = new Map();
    const personFor = async (name) => {
        const key = personBaseName(name).toLowerCase();
        if (!key || key === "system") return { personId: "", personName: "", personRole: "", personPhoto: "" };
        if (!people.has(key)) people.set(key, stepPerson(await findEmployeeByName(name), personBaseName(name)));
        return people.get(key);
    };
    const steps = [];
    for (const track of tracks) {
        const sameAssignee = personBaseName(track.personName).toLowerCase() === personBaseName(assignee.personName).toLowerCase();
        const person = sameAssignee && assignee.personId ? assignee : await personFor(track.personName);
        steps.push({
            ...track,
            personId: person.personId || "",
            personName: person.personName || track.personName || "",
            personRole: person.personRole || "",
            personPhoto: person.personPhoto || "",
            at: track.at || (track.key === "created" ? requestDate : updatedAt),
        });
    }

    const workflowLocked = !manual && action?.requestType !== "Task Manager";
    const requesterDecides = await viewerIsTaskRequester(task, viewer, action);
    steps.forEach((step) => {
        const allowed = step.status === "In Progress" && !workflowLocked && requesterDecides;
        step.canAct = allowed;
        step.canReject = allowed;
    });

    return {
        module: destination.module,
        moduleLabel: destination.label,
        modulePath: destination.path,
        accessPath: (manual
            ? isManualTaskType(displayTaskType(task?.taskType) || "General Task")
            : categoryFromRequestType(action?.requestType, action?.extra2 || "") === "General Task")
            ? ""
            : accessPathFor(
                destination,
                action?.requestId,
                action?.subjectEmployeeId,
                {
                    extra1: action?.extra1,
                    extra2: action?.extra2,
                    extra3: action?.extra3,
                    requestType: action?.requestType,
                },
            ),
        workflowLocked,
        taskName: (task?.taskName || action?.extra1 || "Task").trim(),
        steps,
    };
}

export const getTaskManagerWorkflow = async (req, res) => {
    try {
        if (!(await denyUnlessViewer(req, res))) return;
        const target = await loadTarget(req.params.taskKey);
        if (!target) return res.status(404).json({ message: "Task not found." });
        const viewer = await resolveTaskViewer(req);
        return res.status(200).json(await buildTaskWorkflow(target, viewer));
    } catch (error) {
        console.error("Task workflow error:", error);
        return res.status(500).json({ message: "Failed to load the workflow" });
    }
};

/** The next person an approval is sent to. They are not listed until that acceptance is recorded. */
async function nextRoleAssignee(target) {
    const manual = target.kind === "manual";
    const task = target.task;
    const action = target.action;
    const destination = manual
        ? moduleForText(task?.taskName, task?.description, task?.taskType)
        : moduleForRequestType(action?.requestType, `${action?.extra1 || ""} ${action?.extra2 || ""} ${action?.extra3 || ""}`);
    const category = manual
        ? (displayTaskType(task?.taskType) || "General Task")
        : categoryFromRequestType(action?.requestType, action?.extra2 || "");
    if (isManualTaskType(category)) return null;
    const roleKeys = (WORKFLOW_CHAINS[destination.module] || WORKFLOW_CHAINS.general).filter((key) => ROLE_STEP[key]);
    if (!roleKeys.length) return null;
    const { assigneeId } = assigneeOf(target);
    const assigneeEmp = await findAssignee(assigneeId);
    const sourceRequesters = await sourceRequesterNameMap(action ? [action] : []);
    const requesterName = displayRequesterName(
        preferRequesterName(task?.requestedByName, action?.requestedByName),
        action,
        sourceRequesters,
    ) || "System";
    const requesterEmp = await findEmployeeByName(requesterName);
    const manager = (await reportingManager(requesterEmp)) || (await reportingManager(assigneeEmp));
    const [hr, accounts, admin] = await Promise.all([
        getDepartmentHOD("hr").catch(() => null),
        getDepartmentHOD("finance").catch(() => null),
        getDepartmentHOD("admincontroller").catch(() => null),
    ]);
    const holders = { manager, hr, accounts, admin };
    const currentId = String(assigneeId || "");
    const matched = roleKeys.findIndex((key) => holders[key]?._id && String(holders[key]._id) === currentId);
    for (let index = matched >= 0 ? matched + 1 : 0; index < roleKeys.length; index += 1) {
        const person = holders[roleKeys[index]];
        if (person?._id && String(person._id) !== currentId) return person;
    }
    return null;
}

export const decideTaskManagerWorkflow = async (req, res) => {
    try {
        if (!(await denyUnlessViewer(req, res))) return;
        const target = await loadTarget(req.params.taskKey);
        if (!target) return res.status(404).json({ message: "Task not found." });
        if (!target.task || (target.kind === "dashboard" && target.action?.requestType !== "Task Manager")) {
            return res.status(400).json({
                message: "This request is approved on its own page. You can still reassign it here.",
            });
        }
        const decision = String(req.body?.decision || "").trim().toLowerCase();
        if (decision !== "approve" && decision !== "reject") {
            return res.status(400).json({ message: "Choose approve or reject." });
        }
        const viewer = await resolveTaskViewer(req);
        const workflow = await buildTaskWorkflow(target, viewer);
        const currentIndex = workflow.steps.findIndex((step) => step.status === "In Progress");
        const current = workflow.steps[currentIndex];
        const rejecting = decision === "reject";
        if (rejecting ? !(current?.canReject || current?.canAct) : !current?.canAct) {
            return res.status(403).json({ message: "Only the requester can approve or reject this step." });
        }

        const task = target.task;
        task.history = task.history || [];
        let finalReject = false;
        if (decision === "reject") {
            const rejectCategory = target.kind === "manual"
                ? (displayTaskType(task.taskType) || "")
                : categoryFromRequestType(target.action?.requestType, target.action?.extra2 || "");
            finalReject = superUserRejectsImmediately(task, viewer, rejectCategory);
            if (finalReject) {
                applyFinalRejection(task);
                task.history.push(historyEntry(
                    "Rejected",
                    `${viewer.name} rejected this task. The status is Rejected.`,
                    viewer.name,
                ));
            } else {
                task.status = "Cancelled";
                task.history.push(historyEntry("Rejected", `${viewer.name} rejected this task.`, viewer.name));
            }
            await emailTaskHistory(task, {
                event: "Rejected",
                detail: finalReject
                    ? `${viewer.name} rejected this task. The status is Rejected.`
                    : `${viewer.name} rejected this task.`,
                actorName: viewer.name,
            });
            await task.save();
            if (
                finalReject
                && target.action
                && String(target.action.requestType || "") === "Task Manager"
                && !["Rejected", "Cancelled", "Dismissed"].includes(String(target.action.status || ""))
            ) {
                target.action.status = "Rejected";
                target.action.actionedDate = new Date();
                target.action.comment = "Rejected by admin super user";
                await target.action.save();
            }
            await closeReassignmentNotices(task);
            await syncManualTaskNotification(task);
        } else {
            const nextPerson = await nextRoleAssignee(target);
            if (nextPerson?._id) {
                const assignee = await findAssignee(nextPerson._id);
                if (!assignee) return res.status(400).json({ message: "The next person in this workflow was not found." });
                const assigneeName = personName(assignee) || assignee.employeeId || "Unassigned";
                const previousAssignee = { assigneeId: task.assignee, assigneeEmpId: task.assigneeEmpId || "" };
                rememberOriginalAssignee(task, previousAssignee, task.assigneeName || "");
                task.assignee = assignee._id;
                task.assigneeEmpId = assignee.employeeId || "";
                task.assigneeName = assigneeName;
                task.status = "In Progress";
                task.history.push(historyEntry("Approved", `${viewer.name} accepted. Sent to ${assigneeName}.`, viewer.name));
                await task.save();
                await syncManualTaskNotification(task);
                const destination = moduleForText(task.taskName, task.description, task.taskType);
                try {
                    await keepReassignmentVisible(task, target, {
                        previous: previousAssignee,
                        newAssignee: assignee,
                        reassigneeName: assigneeName,
                        taskName: task.taskName,
                        moduleName: destination.module,
                    });
                } catch (noticeError) {
                    console.error("Reassignment notice failed:", noticeError);
                }
                try {
                    await sendTaskReassignedEmail({
                        toEmp: assignee,
                        taskName: task.taskName,
                        taskNumber: await taskNumberFor(target),
                        description: task.description || "",
                        status: task.status || "In Progress",
                        createdAt: task.createdAt,
                        assignedBy: viewer.name,
                        assignedTo: assigneeName,
                        updatedBy: viewer.name,
                        remarks: `${viewer.name} accepted this task. It is now with you.`,
                        heading: "Task Assigned",
                        modulePath: workflow.modulePath,
                        taskPath: taskOpenPath(taskRecordKey(target, task)),
                        requesterName: task.requestedByName,
                        recordId: String(task._id || ""),
                    });
                } catch (mailError) {
                    console.error("Workflow approval email failed:", mailError);
                }
            } else {
                if (await blockUntilSourceFinished(res, target)) return;
                if (await blockUntilSubtasksFinished(res, target)) return;
                const stage = captureStageBeforeClose(task);
                await giveTaskBackToOriginalAssignee(task, target, viewer.name);
                task.status = "Completed";
                if (taskCountsAsGeneral(task, target.action)) {
                    const savedClose = closeSnapshot(task);
                    task.closeRequest = {
                        ...savedClose,
                        closedAt: savedClose.closedAt || new Date(),
                        closedByName: viewer.name,
                        reviewPending: false,
                        completesAt: null,
                        stageBeforeClose: stageWasSaved(savedClose.stageBeforeClose) ? savedClose.stageBeforeClose : stage,
                    };
                    task.markModified("closeRequest");
                }
                task.history.push(historyEntry("Approved", `${viewer.name} accepted. The task is completed.`, viewer.name));
                await emailTaskHistory(task, {
                    event: "Approved",
                    detail: `${viewer.name} accepted. The task is completed.`,
                    actorName: viewer.name,
                });
                await task.save();
                await closeReassignmentNotices(task);
                await syncManualTaskNotification(task);
                try {
                    await releaseCompletedTaskFromNotificationBars(task, target.action);
                } catch (noticeError) {
                    console.error("Completed task notification clear failed:", noticeError);
                }
            }
        }

        const fresh = await loadTarget(req.params.taskKey);
        return res.status(200).json({
            message: finalReject
                ? "Task rejected. The status is Rejected."
                : decision === "reject"
                    ? "Step rejected."
                    : "Step approved.",
            ...(await buildTaskWorkflow(fresh, viewer)),
            task: await buildDetail(fresh, viewer),
        });
    } catch (error) {
        console.error("Task workflow decision error:", error);
        return res.status(500).json({ message: "Failed to update the workflow" });
    }
};

function readActionMeta(value) {
    if (!value) return {};
    if (typeof value === "object") return value;
    try {
        return JSON.parse(value);
    } catch {
        return {};
    }
}

const HUB_REQUEST_TYPES = new Set([
    "Employee Leave Request",
    "Employee Advance Request",
    "Employee Loan Request",
    "Employee Salary Request",
    "Employee Certificate Request",
    "Employee Asset Request",
    "Employee Fine Request",
    "Employee Vehicle Request",
    "Employee Utility Request",
]);

const ASSET_PENDING_TYPES = new Set([
    "Asset Return",
    "Asset Transfer",
    "Asset Leave",
    "Asset End of Life",
    "Asset Loss Damage",
    "Asset Retention",
    "Asset Accessory",
    "Asset Accessory Approval",
    "Asset Accessory Unattach",
    "Asset Owner On Duty",
    "Asset On Duty Request",
    "Vehicle Assignment Photo Review",
]);

function restoreFromContext(asset, context) {
    if (!context) return false;
    if (context.previousStatus) asset.status = context.previousStatus;
    if (context.previousAssignedTo) asset.assignedTo = context.previousAssignedTo;
    else if (context.oldAssignedTo && isObjectId(context.oldAssignedTo)) asset.assignedTo = context.oldAssignedTo;
    if (context.previousAssignedToType) asset.assignedToType = context.previousAssignedToType;
    if (Object.prototype.hasOwnProperty.call(context, "previousAssignedCompany")) {
        asset.assignedCompany = context.previousAssignedCompany;
    }
    if (Object.prototype.hasOwnProperty.call(context, "previousAcceptanceStatus")) {
        asset.acceptanceStatus = context.previousAcceptanceStatus;
    }
    if (Object.prototype.hasOwnProperty.call(context, "previousAssignedBy")) asset.assignedBy = context.previousAssignedBy;
    else if (context.oldAssignedBy && isObjectId(context.oldAssignedBy)) asset.assignedBy = context.oldAssignedBy;
    if (Object.prototype.hasOwnProperty.call(context, "previousAssignmentType")) {
        asset.assignmentType = context.previousAssignmentType;
    } else if (Object.prototype.hasOwnProperty.call(context, "oldAssignmentType")) {
        asset.assignmentType = context.oldAssignmentType;
    }
    if (context.previousOwnership) asset.ownership = context.previousOwnership;
    return Boolean(context.previousStatus || context.previousAssignedTo || context.oldAssignedTo);
}

function clearAssetAssignment(asset) {
    asset.assignedTo = null;
    asset.assignedCompany = null;
    asset.assignedBy = null;
    asset.acceptedBy = null;
    asset.assignedToType = "Employee";
    asset.assignmentType = null;
    asset.assignedDays = null;
    asset.assignedDate = null;
    asset.temporaryEndDate = null;
    asset.temporaryReminderSentAt = null;
    asset.temporaryExpiredSentAt = null;
    asset.acceptanceStatus = null;
    asset.actionRequiredBy = null;
    asset.pendingAction = null;
    asset.pendingActionDetails = null;
    asset.negotiationHistory = [];
    asset.status = "Unassigned";
    asset.ownership = "Unassigned";
}

async function undoAssetAssignment(assetId) {
    if (!isObjectId(assetId)) return;
    const asset = await AssetItem.findById(assetId);
    if (!asset) return;
    const details = asset.pendingActionDetails || {};
    const restored = restoreFromContext(
        asset,
        details.serviceReassignContext || details.parkingReassignContext || null,
    );
    if (!restored) clearAssetAssignment(asset);
    else {
        asset.pendingAction = null;
        asset.actionRequiredBy = null;
        asset.pendingActionDetails = null;
        asset.acceptanceStatus = asset.acceptanceStatus || "Accepted";
        if (!asset.status || asset.status === "Pending") asset.status = "Assigned";
    }
    await asset.save();
    await AssetHistory.create({
        assetId: asset._id,
        action: restored ? "Restored" : "Unassigned",
        comments: "Assignment undone because the task was deleted.",
        date: new Date(),
    });
}

async function undoPendingAssetRequest(assetId) {
    if (!isObjectId(assetId)) return;
    const asset = await AssetItem.findById(assetId);
    if (!asset) return;
    const details = asset.pendingActionDetails || {};
    const restored = restoreFromContext(asset, details.returnHandoverContext || null);
    if (!restored && asset.status === "Pending") {
        asset.status = asset.assignedTo || asset.assignedCompany ? "Assigned" : "Unassigned";
    }
    asset.pendingAction = null;
    asset.actionRequiredBy = null;
    asset.pendingActionDetails = null;
    await asset.save();
    await AssetHistory.create({
        assetId: asset._id,
        action: "Restored",
        comments: "Request undone because the task was deleted.",
        date: new Date(),
    });
}

async function undoLeaveRequest(action) {
    const meta = readActionMeta(action.extra3);
    const ids = [action.requestId, meta.attendanceId, meta.leaveAttendanceId]
        .map((value) => String(value || ""))
        .filter(isObjectId);
    const groupIds = [meta.groupId, meta.leaveRequestGroupId, action.requestId]
        .map((value) => String(value || "").trim())
        .filter(Boolean);
    const or = [];
    if (ids.length) or.push({ _id: { $in: ids } });
    if (groupIds.length) or.push({ leaveRequestGroupId: { $in: groupIds } });
    const from = String(meta.from || "").trim();
    const to = String(meta.to || from).trim();
    const employeeMongoId = String(meta.employeeMongoId || "").trim();
    if (employeeMongoId && /^\d{4}-\d{2}-\d{2}$/.test(from)) {
        or.push({
            employeeMongoId,
            leaveRequestFromDate: from,
            ...(to ? { leaveRequestToDate: to } : {}),
            leaveRequestStatus: { $in: ["pending", "approved", "rejected"] },
        });
    }
    if (!or.length) return;
    const rows = await Attendance.find({ $or: or });
    for (const record of rows) {
        const requestStatus = String(record.leaveRequestStatus || "").trim();
        if (!requestStatus && !record.leaveRequestGroupId) continue;
        const prevKey = String(record.previousStatusKey || "not_marked");
        const hadNoClock = !String(record.timeIn || "").trim();
        if (hadNoClock && (!prevKey || prevKey === "not_marked")) {
            await Attendance.deleteOne({ _id: record._id });
            continue;
        }
        record.statusKey = prevKey || "not_marked";
        record.statusLabel = record.previousStatusLabel || record.statusLabel;
        record.leaveRequestStatus = "";
        record.leaveRequestKind = "";
        record.requestedStatusKey = "";
        record.requestedStatusLabel = "";
        record.leaveRequestFromDate = "";
        record.leaveRequestToDate = "";
        record.leaveRequestGroupId = "";
        record.leaveApprovalStage = "";
        record.annualLeaveNotEligible = false;
        record.leaveRequestedAt = null;
        record.leaveDecidedAt = null;
        record.leaveDecidedBy = null;
        record.leaveRequestReason = "";
        record.leaveRequestDayPart = "";
        record.leaveRequestTimeIn = "";
        record.leaveRequestTimeOut = "";
        record.approvalStatus = "";
        record.leavePayType = "";
        await record.save();
    }
}

async function undoMoneyRequest(Model, requestId, statusField) {
    if (!isObjectId(requestId)) return;
    const row = await Model.findById(requestId);
    if (!row) return;
    const status = String(row[statusField] || "");
    if (["Paid", "Approved (Paid)", "Completed", "Active"].includes(status)) return;
    row[statusField] = "Cancelled";
    if (row.approvalStatus && !["Paid", "Approved (Paid)"].includes(String(row.approvalStatus))) {
        row.approvalStatus = "Cancelled";
    }
    await row.save();
}

const ATTENDANCE_APPROVAL_TYPES = new Set([
    "Attendance Change Request",
    "Hour Approval Request",
    "Flexible OT Request",
]);

function escapeIdPattern(value) {
    return String(value || "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Drop the approval document behind an attendance task and clear a still-pending
 * hour or overtime mark. Applied attendance days stay as they are.
 * Returns the approval ids so their bells and mail alerts can be removed too.
 */
async function undoAttendanceApproval(action) {
    const requestType = String(action?.requestType || "");
    if (!ATTENDANCE_APPROVAL_TYPES.has(requestType)) return [];
    const requestId = String(action?.requestId || "");
    if (!isObjectId(requestId)) return [];

    const changes = await AttendanceChangeRequest.find({
        $or: [{ _id: requestId }, { "proposed.attendanceId": requestId }],
    }).select("_id proposed.attendanceId").lean();
    const changeIds = changes.map((row) => row._id);
    const attendanceIds = new Set();
    if (!changes.some((row) => String(row._id) === requestId)) attendanceIds.add(requestId);
    for (const row of changes) {
        const attendanceId = String(row?.proposed?.attendanceId || "");
        if (isObjectId(attendanceId)) attendanceIds.add(attendanceId);
    }

    for (const id of attendanceIds) {
        const record = await Attendance.findById(id);
        if (!record) continue;
        let dirty = false;
        if (record.hourAdjustStatus === "pending") {
            record.hourAdjustStatus = "";
            record.hourAdjustKind = "";
            record.hourAdjustReason = "";
            record.hourAdjustMode = "";
            record.hoursApproved = 0;
            dirty = true;
        }
        if (record.flexibleOtStatus === "pending") {
            record.flexibleOtStatus = "";
            record.flexibleOtReason = "";
            record.flexibleOtApprovedHours = 0;
            dirty = true;
        }
        if (dirty) await record.save();
    }

    if (changeIds.length) await AttendanceChangeRequest.deleteMany({ _id: { $in: changeIds } });
    return changeIds;
}

async function deleteAlertsForRecords(recordIds = []) {
    const ids = [...new Set((recordIds || []).map((id) => String(id || "")).filter(Boolean))];
    if (!ids.length) return;
    const or = [{ recordId: { $in: ids } }];
    for (const id of ids) {
        or.push({ recordId: new RegExp(`^${escapeIdPattern(id)}:`, "i") });
    }
    await EmailNotificationLog.deleteMany({ $or: or });
}

/** Reverse the request this task started, then drop every related bell. */
async function undoTaskProcess(action) {
    const requestType = String(action?.requestType || "");
    const requestId = action?.requestId;
    if (ATTENDANCE_APPROVAL_TYPES.has(requestType)) return;
    if (requestType === "Asset Assignment" || requestType === "Asset Reassign") {
        await undoAssetAssignment(requestId);
        return;
    }
    if (ASSET_PENDING_TYPES.has(requestType)) {
        await undoPendingAssetRequest(requestId);
        return;
    }
    if (HUB_REQUEST_TYPES.has(requestType)) {
        if (isObjectId(requestId)) await EmployeeHubRequest.deleteOne({ _id: requestId });
        if (requestType === "Employee Leave Request") await undoLeaveRequest(action);
        return;
    }
    if (requestType === "Attendance Leave Request") {
        await undoLeaveRequest(action);
        return;
    }
    if (requestType === "Loan") {
        await undoMoneyRequest(Loan, requestId, "status");
        return;
    }
    if (requestType === "Fine" || requestType === "Group Fine Request") {
        await undoMoneyRequest(Fine, requestId, "fineStatus");
        return;
    }
    if (requestType === "Reward") {
        await undoMoneyRequest(Reward, requestId, "rewardStatus");
    }
}

/** Pending salary reminder and the enrolment approval share the employee, not the request id. */
async function relatedSalaryEnrollmentActions(action) {
    if (String(action?.requestType || "") !== "Salary Enrollment") return [];
    const meta = readActionMeta(action.extra3);
    const code = String(action.subjectEmployeeId || meta.employeeId || "").trim();
    if (!code) return [];
    const pattern = new RegExp(`^${escapeIdPattern(code)}$`, "i");
    return DashboardAction.find({
        requestType: "Salary Enrollment",
        status: { $in: ["Pending", "On Hold", "Rejected"] },
        $or: [
            { subjectEmployeeId: pattern },
            { extra3: new RegExp(`"employeeId"\\s*:\\s*"${escapeIdPattern(code)}"`, "i") },
        ],
    }).select("_id requestId").lean();
}

/**
 * Drop the task, its workflow rows, and its notifications.
 * preserveSource leaves the leave, fine, loan, document, or service record in place.
 */
async function deleteTaskSource(action, { preserveSource = false } = {}) {
    if (!action?._id) return;
    const requestType = String(action.requestType || "");
    const requestId = action.requestId;
    if (requestType === "Vehicle Service Request" && isObjectId(requestId)) {
        const serviceRecordId = String(readActionMeta(action.extra3).serviceRecordId || "").trim();
        if (!preserveSource && isObjectId(serviceRecordId)) {
            const asset = await AssetItem.findById(requestId);
            const service = asset?.services?.id?.(serviceRecordId);
            if (asset && service) {
                const previous = String(asset.activeServiceWorkflow?.previousStatus || "").trim();
                const activeId = String(asset.activeServiceWorkflow?.serviceRecordId || "");
                service.deleteOne();
                if (activeId === serviceRecordId) {
                    asset.activeServiceWorkflow = undefined;
                    asset.markModified("activeServiceWorkflow");
                    asset.onServiceActive = false;
                    if (asset.status === "On Service" && previous) asset.status = previous;
                }
                await asset.save();
            }
        }
        const bells = await DashboardAction.find({
            requestId,
            requestType: "Vehicle Service Request",
        }).select("_id extra3").lean();
        const relatedIds = bells
            .filter((row) => {
                if (String(row._id) === String(action._id)) return true;
                if (!serviceRecordId) return false;
                return String(readActionMeta(row.extra3).serviceRecordId || "") === serviceRecordId;
            })
            .map((row) => row._id);
        const doomedService = relatedIds.length
            ? await DashboardAction.find({ _id: { $in: relatedIds } })
                .select("requestType requestId subjectEmployeeId extra1 extra3")
                .lean()
            : [];
        await deleteTasksAndBellsForActions(relatedIds);
        await deleteDashboardActionsForVehicleService(requestId, serviceRecordId);
        if (relatedIds.length) await DashboardAction.deleteMany({ _id: { $in: relatedIds } });
        await deleteAlertsForRecords([...relatedIds, requestId, serviceRecordId]);
        await purgePendingCopiesOf([action, ...doomedService]);
        return;
    }

    if (!preserveSource) await undoTaskProcess(action);
    const approvalIds = preserveSource ? [] : await undoAttendanceApproval(action);

    const ids = [action._id];
    const salaryFamily = await relatedSalaryEnrollmentActions(action);
    const salaryRecordIds = [];
    for (const row of salaryFamily) {
        ids.push(row._id);
        if (isObjectId(row.requestId)) salaryRecordIds.push(row.requestId);
    }
    if (requestType === "Salary Enrollment") {
        const codes = new Set();
        const rememberCode = (row) => {
            const meta = readActionMeta(row?.extra3);
            const code = String(row?.subjectEmployeeId || meta.employeeId || "").trim();
            if (code) codes.add(code);
        };
        rememberCode(action);
        for (const row of salaryFamily) rememberCode(row);
        for (const code of codes) {
            try {
                await withdrawPendingSalaryEnrollment(code);
            } catch (error) {
                console.error("Salary approval withdraw failed:", error);
            }
        }
    }
    const title = String(action.extra1 || "").trim();
    const leaveRequest = requestType === "Employee Leave Request" || requestType === "Attendance Leave Request";
    const attendanceApproval = ATTENDANCE_APPROVAL_TYPES.has(requestType);
    const fineRequest = requestType === "Fine" || requestType === "Group Fine Request";
    const expiryNotice = /expiry/i.test(requestType);
    const siblingTypes = requestType === "Asset Assignment" || requestType === "Asset Reassign"
        ? ["Asset Assignment", "Asset", "Asset Reassign"]
        : leaveRequest
            ? ["Employee Leave Request", "Attendance Leave Request", "Employee Request Resend"]
            : HUB_REQUEST_TYPES.has(requestType)
                ? [...HUB_REQUEST_TYPES, "Employee Request Resend"]
                : attendanceApproval
                    ? [...ATTENDANCE_APPROVAL_TYPES]
                    : fineRequest
                        ? ["Fine", "Group Fine Request"]
                        : [requestType];
    const requestIds = [requestId, ...approvalIds].filter((id) => isObjectId(id));
    if (requestIds.length && requestType && requestType !== "Task Manager") {
        const related = await DashboardAction.find({
            requestId: { $in: requestIds },
            ...(attendanceApproval ? {} : { requestType: { $in: siblingTypes } }),
            ...(title && expiryNotice ? { extra1: title } : {}),
        }).select("_id").lean();
        related.forEach((row) => ids.push(row._id));
    }
    const doomed = await DashboardAction.find({ _id: { $in: ids } })
        .select("requestType requestId subjectEmployeeId extra1 extra3")
        .lean();
    await deleteTasksAndBellsForActions(ids);
    await DashboardAction.deleteMany({ _id: { $in: ids } });
    await deleteAlertsForRecords([...ids, ...approvalIds, requestId, ...salaryRecordIds]);
    await purgePendingCopiesOf([action, ...doomed]);
}

async function deleteTasksAndBellsForActions(actionIds = []) {
    const ids = (actionIds || []).filter((id) => isObjectId(id));
    if (!ids.length) return;
    const tasks = await TaskManagerTask.find({ sourceDashboardActionId: { $in: ids } })
        .select("_id closeRequest")
        .lean();
    const taskIds = tasks.map((task) => task._id).filter((id) => isObjectId(id));
    const noticeIds = [];
    for (const task of tasks) {
        for (const notice of task.closeRequest?.reassignmentNotices || []) {
            if (isObjectId(notice?.requestId)) noticeIds.push(notice.requestId);
        }
    }
    const bellOr = [];
    if (taskIds.length || noticeIds.length) {
        bellOr.push({ requestId: { $in: [...taskIds, ...noticeIds] } });
    }
    for (const taskId of taskIds) {
        const id = String(taskId);
        bellOr.push({ extra3: new RegExp(`"taskManagerId"\\s*:\\s*"${id}"`) });
        bellOr.push({ extra3: new RegExp(`"taskKey"\\s*:\\s*"(?:manual-)?${id}"`) });
    }
    if (bellOr.length) {
        await DashboardAction.deleteMany({ requestType: "Task Manager", $or: bellOr });
    }
    await TaskManagerTask.deleteMany({ sourceDashboardActionId: { $in: ids } });
}

async function deleteTaskManagerBells(task) {
    if (!task?._id) return;
    await deleteReassignmentNotices(task);
    const id = String(task._id);
    await DashboardAction.deleteMany({
        requestType: "Task Manager",
        $or: [
            { requestId: task._id },
            { extra3: new RegExp(`"taskManagerId"\\s*:\\s*"${id}"`) },
            { extra3: new RegExp(`"taskKey"\\s*:\\s*"(?:manual-)?${id}"`) },
        ],
    });
}

function categoryOfTarget(target) {
    const action = target?.action;
    if (action?.requestType && action.requestType !== "Task Manager") {
        return categoryFromRequestType(action.requestType, action.extra2 || "");
    }
    return displayTaskType(target?.task?.taskType) || "General Task";
}

async function assigneeEmployee(assigneeId, assigneeEmpId, storedName = "") {
    let person = isObjectId(assigneeId) ? await findAssignee(assigneeId) : null;
    if (!person && assigneeEmpId) {
        person = await EmployeeBasic.findOne({
            employeeId: String(assigneeEmpId).trim(),
            status: { $ne: "Left User" },
        })
            .select("firstName lastName employeeId designation companyEmail workEmail profilePicture primaryReportee status")
            .lean();
    }
    const name = personBaseName(storedName);
    if (!person && name) person = await findEmployeeByName(name);
    return {
        person,
        name: personName(person) || name,
    };
}

async function taskNumberFor(target) {
    const manual = target?.kind === "manual";
    const task = target?.task;
    const action = target?.action;
    const actionId = manual
        ? String(task?.sourceDashboardActionId || "")
        : String(action?._id || task?.sourceDashboardActionId || "");
    const manualId = task?._id ? String(task._id) : "";
    if (!actionId && !manualId) return "";
    try {
        return await oneTaskNumber({
            actionId,
            manualId,
            requestDate: action?.requestedDate || action?.createdAt || task?.createdAt,
        });
    } catch (numberError) {
        console.error("Task number lookup failed:", numberError);
        return firstStoredTaskNumber(task?.taskNumber, action?.taskNumber);
    }
}

/** Snapshot the assignee mail before the task row is removed. */
async function prepareAdminDeletedTaskMail(target, actorName, viewer = null) {
    const { assigneeId, assigneeEmpId } = assigneeOf(target);
    const assignee = await assigneeEmployee(
        assigneeId,
        assigneeEmpId,
        target?.task?.assigneeName || "",
    );
    if (!assignee.person || !assignee.name) return null;
    if (viewer && viewerMatchesEmployee(viewer, assignee.person)) return null;
    const manual = target.kind === "manual";
    const task = target.task;
    const action = target.action;
    const titled = taskTitleAndDescription({
        requestType: manual ? task?.taskType : action?.requestType,
        extra1: manual ? task?.description : action?.extra1,
        extra2: manual ? "" : action?.extra2,
        extra3: manual ? "" : action?.extra3,
        subjectName: manual ? "" : action?.subjectName,
        subjectEmployeeId: manual ? "" : action?.subjectEmployeeId,
        taskName: task?.taskName,
        description: task?.description || (manual ? "" : action?.extra2),
        manual,
    });
    let taskNumber = "";
    try {
        taskNumber = await taskNumberFor(target);
    } catch (numberError) {
        console.error("Deleted task number lookup failed:", numberError);
    }
    const mail = adminDeletedTaskEmail({
        assigneeName: assignee.name,
        taskName: titled.taskName || task?.taskName || action?.extra1 || "Task",
        taskNumber,
        description: titled.description || "",
        actorName,
    });
    return {
        person: assignee.person,
        assigneeName: assignee.name,
        subject: mail.subject,
        html: mail.html,
        recordId: String(action?._id || task?._id || ""),
    };
}

/** Remove the task, its workflow, and its notifications. Caller checks permission. */
export async function eraseTaskByKey(taskKey, { preserveSource = false } = {}) {
    const target = await loadTarget(taskKey);
    if (!target) return { ok: false, status: 404, message: "Task not found." };
    const task = target.task;
    const manual = target.kind === "manual";
    if (task) await deleteTaskManagerBells(task);
    if (manual && task?._id) {
        if (task.sourceDashboardActionId) {
            const source = await DashboardAction.findById(task.sourceDashboardActionId);
            if (source) await deleteTaskSource(source, { preserveSource });
        }
        await deleteAlertsForRecords([task._id, task.sourceDashboardActionId]);
        await TaskManagerTask.deleteOne({ _id: task._id });
        await deleteTaskManagerBells(task);
    } else if (target.action?._id) {
        await deleteTaskSource(target.action, { preserveSource });
        if (task?._id) {
            await deleteAlertsForRecords([task._id, target.action._id]);
            await TaskManagerTask.deleteOne({ _id: task._id });
            await deleteTaskManagerBells(task);
        }
    }
    return { ok: true, message: "Task deleted." };
}

async function cancelOpenSubtasks(parentKey, actorName) {
    const key = String(parentKey || "").trim();
    if (!key) return;
    const rows = await TaskManagerTask.find({
        parentTaskKey: key,
        status: { $nin: ["Completed", "Cancelled", "Rejected"] },
    });
    for (const row of rows) {
        row.status = "Cancelled";
        row.history = row.history || [];
        row.history.push(historyEntry("Cancelled", `${actorName} cancelled this task. The status is Cancelled.`, actorName));
        await row.save();
        if (!row.sourceDashboardActionId) await syncManualTaskNotification(row);
    }
}

export const cancelTaskManagerTask = async (req, res) => {
    try {
        if (!(await denyUnlessViewer(req, res))) return;
        const target = await loadTarget(req.params.taskKey);
        if (!target) return res.status(404).json({ message: "Task not found." });
        const viewer = await resolveTaskViewer(req);
        if (taskIsCancelled(target.task, target.action)) {
            return res.status(400).json({ message: "This task is already cancelled." });
        }
        if (recordIsFinishedForDelete(target.task, target.action) || generalTaskClosed(target.task)) {
            return res.status(400).json({ message: "A completed or closed task cannot be cancelled." });
        }
        if (!taskCountsAsGeneral(target.task, target.action)) {
            return res.status(400).json({ message: "Only a general task can be cancelled." });
        }
        const requesterMayCancel = await viewerIsTaskRequester(target.task, viewer, target.action);
        if (!requesterMayCancel) {
            return res.status(403).json({ message: "Only the requester can cancel this task." });
        }
        const task = target.task || (target.action ? await ensureOverlay(target.action) : null);
        if (!task) return res.status(404).json({ message: "Task not found." });
        const actorName = viewer.name || "Requester";
        task.status = "Cancelled";
        task.history = task.history || [];
        task.history.push(historyEntry("Cancelled", `${actorName} cancelled this task. The status is Cancelled.`, actorName));
        await task.save();
        if (target.action && !["Cancelled", "Rejected", "Dismissed"].includes(String(target.action.status || ""))) {
            target.action.status = "Cancelled";
            target.action.actionedDate = new Date();
            target.action.comment = "Cancelled from Task Manager";
            await target.action.save();
        }
        if (!String(task.parentTaskKey || "").trim()) {
            const listKey = task.sourceDashboardActionId
                ? String(task.sourceDashboardActionId)
                : `manual-${task._id}`;
            await cancelOpenSubtasks(listKey, actorName);
        }
        try {
            await closeReassignmentNotices(task);
        } catch (noticeError) {
            console.error("Cancel notice clear failed:", noticeError);
        }
        if (!task.sourceDashboardActionId) await syncManualTaskNotification(task);
        const fresh = await loadTarget(req.params.taskKey);
        return res.status(200).json({
            message: "Task cancelled.",
            task: await buildDetail(fresh || target, viewer),
        });
    } catch (error) {
        console.error("Cancel task error:", error);
        return res.status(500).json({ message: "Failed to cancel task" });
    }
};

export const deleteTaskManagerTask = async (req, res) => {
    try {
        if (!(await denyUnlessViewer(req, res))) return;
        return res.status(403).json({ message: "Delete is no longer available. Cancel the task instead." });
    } catch (error) {
        console.error("Delete task error:", error);
        return res.status(500).json({ message: "Failed to delete task" });
    }
};

function sameViewerPerson(viewer, employee) {
    if (!viewer || !employee) return false;
    return viewerIsCurrentAssignee(viewer, {
        assigneeId: String(employee._id || employee.assigneeId || ""),
        assigneeEmpId: employee.employeeId || employee.assigneeEmpId || "",
        assigneeName: personName(employee) || employee.assigneeName || "",
    });
}

async function detachActorRole(viewer, subtask, parentTarget) {
    const subRequester = await resolveTaskRequesterEmployee(subtask);
    const subAssignee = isObjectId(subtask?.assignee) ? await findAssignee(String(subtask.assignee)) : null;
    const parentRequester = parentTarget
        ? await viewerIsTaskRequester(parentTarget.task, viewer, parentTarget.action)
        : false;
    const parentAssignee = parentTarget
        ? viewerIsCurrentAssignee(viewer, assigneeOf(parentTarget))
        : false;
    if (sameViewerPerson(viewer, subRequester) || parentRequester) return "requester";
    if (sameViewerPerson(viewer, subAssignee) || parentAssignee) return "assignee";
    return "";
}

export const detachTaskManagerSubtask = async (req, res) => {
    try {
        if (!(await denyUnlessViewer(req, res))) return;
        const viewer = await resolveTaskViewer(req);
        const viewed = await loadTarget(req.params.taskKey);
        if (!viewed) return res.status(404).json({ message: "Task not found." });
        if (taskIsCancelled(viewed.task, viewed.action)) {
            return res.status(400).json({ message: "This task is cancelled. No further action is available." });
        }

        const requestedKey = String(req.body?.subtaskKey || "").trim();
        const viewedParent = String(viewed.task?.parentTaskKey || "").trim();
        const subtaskKey = requestedKey || (viewedParent ? String(req.params.taskKey) : "");
        if (!subtaskKey) return res.status(400).json({ message: "Choose a subtask to detach." });

        const subTarget = await loadTarget(subtaskKey);
        const subtask = subTarget?.task;
        const parentKey = String(subtask?.parentTaskKey || "").trim();
        if (!subtask || !parentKey) {
            return res.status(400).json({ message: "Only a subtask can be detached." });
        }
        const groupKey = viewedParent || String(req.params.taskKey);
        if (parentKey !== groupKey && parentKey !== String(viewed.action?._id || "") && `manual-${subtask._id}` !== String(req.params.taskKey)) {
            return res.status(400).json({ message: "That subtask does not belong to this task." });
        }
        if (["Completed", "Cancelled", "Rejected"].includes(String(subtask.status || ""))) {
            return res.status(400).json({ message: "A closed subtask cannot be detached." });
        }

        const parentTarget = await loadTarget(parentKey);
        const viewedCurrent = assigneeOf(viewed);
        const viewedRequester = await viewerIsTaskRequester(viewed.task, viewer, viewed.action);
        const viewedAssignee = viewerIsCurrentAssignee(viewer, {
            assigneeId: viewedCurrent.assigneeId,
            assigneeEmpId: viewedCurrent.assigneeEmpId,
            assigneeName: viewed.task?.assigneeName || "",
        });
        const subtaskRequester = await viewerIsTaskRequester(subtask, viewer, subTarget?.action);
        const subtaskAssignee = viewerIsCurrentAssignee(viewer, {
            assigneeId: String(subtask.assignee || ""),
            assigneeEmpId: subtask.assigneeEmpId || "",
            assigneeName: subtask.assigneeName || "",
        });
        const mayDetachNow = viewedRequester || viewedAssignee || subtaskRequester || subtaskAssignee;
        if (!mayDetachNow) {
            if (String(subtask.detachRequest?.status || "") === "Pending") {
                return res.status(400).json({ message: "A detach request is already waiting for the subtask requester." });
            }
            const requester = await resolveTaskRequesterEmployee(subtask);
            subtask.detachRequest = {
                status: "Pending",
                requestedById: isObjectId(viewer?.employeeObjectId) ? viewer.employeeObjectId : null,
                requestedByEmpId: viewer?.employeeId || "",
                requestedByName: viewer.name || "",
                requestedAt: new Date(),
                decidedAt: null,
                decidedByName: "",
                decisionReason: "",
            };
            subtask.history = subtask.history || [];
            subtask.history.push(historyEntry(
                "Detach requested",
                `${viewer.name} asked to detach this subtask. Waiting for the requester to approve.`,
                viewer.name,
            ));
            await subtask.save();
            let emailSent = false;
            if (requester && !sameViewerPerson(viewer, requester)) {
                try {
                    const mailed = await mailEmployee(requester, {
                        ...taskActionMail({
                            action: "detached",
                            actorName: viewer.name,
                            recipientName: personName(requester) || "",
                            hello: personName(requester) || "there",
                            lines: [
                                `${viewer.name} asked to detach this subtask from ${subtask.parentTaskNumber || "the main task"}.`,
                                "Open the task to approve the detach, or reject it with a reason.",
                            ],
                            eventDescription: `${viewer.name} asked to detach this subtask from ${subtask.parentTaskNumber || "the main task"}. Open the task to approve the detach, or reject it with a reason.`,
                            items: [
                                subtask.parentTaskNumber ? `Main task ${subtask.parentTaskNumber}` : "",
                                subtask.taskNumber ? `Sub task ${subtask.taskNumber}` : "",
                            ].filter(Boolean),
                            taskName: subtask.taskName,
                            description: subtask.description,
                            link: `${emailFrontendUrl()}${taskOpenPath(`manual-${subtask._id}`)}`,
                            taskNumber: subtask.taskNumber,
                            taskType: "General Task",
                            taskOwner: subtask.requestedByName,
                            assignedTo: subtask.assigneeName,
                            dueDate: subtask.completionDate,
                            priority: subtask.priority,
                            status: subtask.status || "Pending",
                        }),
                        recordId: String(subtask._id),
                        emailType: "Subtask detach request",
                    });
                    emailSent = Boolean(mailed?.sent);
                } catch (mailError) {
                    console.error("Subtask detach request email failed:", mailError);
                }
            }
            return res.status(200).json({
                requested: true,
                message: emailSent
                    ? "Detach request sent to the subtask requester."
                    : "Detach request saved. The subtask requester can approve it.",
                emailSent,
            });
        }
        const actorRole = (viewedRequester || subtaskRequester) ? "requester" : "assignee";

        const previousNumber = String(subtask.taskNumber || "").trim();
        const nextNumber = await claimFreshTaskNumber(subtask.createdAt || new Date());
        if (!nextNumber) return res.status(500).json({ message: "Could not give the detached task a new number." });

        const parentNumber = String(subtask.parentTaskNumber || parentTarget?.task?.taskNumber || parentTarget?.action?.taskNumber || "").trim();
        await TaskManagerTask.updateOne(
            { _id: subtask._id },
            {
                $set: {
                    taskNumber: nextNumber,
                    parentTaskKey: "",
                    parentTaskNumber: "",
                    parentTaskName: "",
                    detachRequest: {
                        status: "",
                        requestedById: null,
                        requestedByEmpId: "",
                        requestedByName: "",
                        requestedAt: null,
                        decidedAt: null,
                        decidedByName: "",
                        decisionReason: "",
                    },
                },
                $push: {
                    history: historyEntry(
                        "Detached",
                        `Detached from ${parentNumber || "the main task"}. Task number changed from ${previousNumber || "—"} to ${nextNumber}.`,
                        viewer.name,
                    ),
                },
            },
        );
        await DashboardAction.updateMany(
            { requestId: { $in: [subtask._id, String(subtask._id)] }, requestType: "Task Manager" },
            { $set: { taskNumber: nextNumber } },
        );

        const fresh = await TaskManagerTask.findById(subtask._id);
        if (fresh) {
            try {
                await syncManualTaskNotification(fresh);
            } catch (syncError) {
                console.error("Detached task notification sync failed:", syncError);
            }
        }
        if (parentTarget?.task) {
            parentTarget.task.history = parentTarget.task.history || [];
            parentTarget.task.history.push(historyEntry(
                "Detached",
                `${previousNumber || "A subtask"} was detached and is now ${nextNumber}.`,
                viewer.name,
            ));
            await parentTarget.task.save();
        }

        const assigneePerson = isObjectId(subtask.assignee)
            ? await findAssignee(String(subtask.assignee))
            : await findEmployeeByName(subtask.assigneeName);
        const requesterPerson = await resolveTaskRequesterEmployee(subtask)
            || await findEmployeeByName(subtask.requestedByName);
        const namedRequester = await findEmployeeByName(subtask.requestedByName);
        const namedAssignee = await findEmployeeByName(subtask.assigneeName);
        const parentAssignee = parentTarget?.task
            ? (isObjectId(parentTarget.task.assignee)
                ? await findAssignee(String(parentTarget.task.assignee))
                : await findEmployeeByName(parentTarget.task.assigneeName))
            : null;
        const detachPeople = [];
        const seenDetach = new Set();
        for (const person of [assigneePerson, requesterPerson, namedRequester, namedAssignee, parentAssignee]) {
            const id = String(person?._id || "");
            if (!person || !id || seenDetach.has(id) || sameViewerPerson(viewer, person)) continue;
            seenDetach.add(id);
            detachPeople.push(person);
        }
        const detachDescription = `${viewer.name} detached this subtask from ${parentNumber || "the main task"}. The task number changed from ${previousNumber || "—"} to ${nextNumber}. It is now a separate task.`;
        const detachItems = [
            parentNumber ? `Main task ${parentNumber}` : "",
            previousNumber ? `Previous number ${previousNumber}` : "",
            `New number ${nextNumber}`,
        ].filter(Boolean);
        let emailSent = false;
        const mailedDetach = new Set();
        for (const recipient of detachPeople) {
            const address = (await businessEmail(recipient)).toLowerCase();
            if (!address || mailedDetach.has(address)) continue;
            mailedDetach.add(address);
            try {
                const mailed = await mailEmployee(recipient, {
                    ...taskActionMail({
                        action: "detached",
                        actorName: viewer.name,
                        recipientName: personName(recipient) || "",
                        hello: personName(recipient) || "there",
                        lines: [
                            `${viewer.name} detached this subtask from ${parentNumber || "the main task"}.`,
                            `The task number changed from ${previousNumber || "—"} to ${nextNumber}. It is now a separate task.`,
                        ],
                        eventDescription: detachDescription,
                        items: detachItems,
                        taskName: fresh?.taskName || subtask.taskName,
                        description: fresh?.description || subtask.description,
                        link: `${emailFrontendUrl()}${taskOpenPath(`manual-${subtask._id}`)}`,
                        taskNumber: nextNumber,
                        taskType: "General Task",
                        taskOwner: fresh?.requestedByName || subtask.requestedByName,
                        assignedTo: fresh?.assigneeName || subtask.assigneeName,
                        dueDate: fresh?.completionDate || subtask.completionDate,
                        priority: fresh?.priority || subtask.priority,
                        status: fresh?.status || subtask.status || "Pending",
                    }),
                    recordId: String(subtask._id),
                    emailType: "Subtask detached",
                });
                if (mailed?.sent) emailSent = true;
            } catch (mailError) {
                console.error("Subtask detached email failed:", mailError);
            }
        }

        const who = actorRole === "requester" ? "the assigned employee" : "the requester";
        return res.status(200).json({
            message: emailSent
                ? `Subtask detached as ${nextNumber}. ${who} was emailed.`
                : `Subtask detached as ${nextNumber}.`,
            taskKey: `manual-${subtask._id}`,
            taskNumber: nextNumber,
            previousNumber,
            emailSent,
        });
    } catch (error) {
        console.error("Detach subtask error:", error);
        return res.status(500).json({ message: "Failed to detach the subtask" });
    }
};

export const decideTaskManagerDetach = async (req, res) => {
    try {
        if (!(await denyUnlessViewer(req, res))) return;
        const decision = String(req.body?.decision || "").trim().toLowerCase();
        if (decision !== "approve" && decision !== "reject") {
            return res.status(400).json({ message: "Choose approve or reject." });
        }
        const viewer = await resolveTaskViewer(req);
        const target = await loadTarget(req.params.taskKey);
        const subtask = target?.task;
        if (!subtask || !String(subtask.parentTaskKey || "").trim()) {
            return res.status(400).json({ message: "Open the subtask to decide this detach request." });
        }
        if (String(subtask.detachRequest?.status || "") !== "Pending") {
            return res.status(400).json({ message: "There is no detach request waiting for approval." });
        }
        if (!(await viewerIsTaskRequester(subtask, viewer, target.action))) {
            return res.status(403).json({ message: "Only the subtask requester can decide this detach request." });
        }
        if (decision === "reject") {
            const reason = String(req.body?.reason || "").trim();
            if (!reason) return res.status(400).json({ message: "A reason is required." });
            subtask.detachRequest.status = "Rejected";
            subtask.detachRequest.decidedAt = new Date();
            subtask.detachRequest.decidedByName = viewer.name || "";
            subtask.detachRequest.decisionReason = reason;
            subtask.history = subtask.history || [];
            subtask.history.push(historyEntry("Detach rejected", reason, viewer.name));
            await subtask.save();
            return res.status(200).json({ message: "Detach request rejected.", task: await buildDetail(target, viewer) });
        }
        req.body = { ...(req.body || {}), subtaskKey: String(req.params.taskKey) };
        return detachTaskManagerSubtask(req, res);
    } catch (error) {
        console.error("Detach decision error:", error);
        return res.status(500).json({ message: "Failed to decide the detach request" });
    }
};

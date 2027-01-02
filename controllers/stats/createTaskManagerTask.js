import mongoose from "mongoose";
import EmployeeBasic from "../../models/EmployeeBasic.js";
import TaskManagerTask from "../../models/TaskManagerTask.js";
import { uploadDocumentToS3 } from "../../utils/s3Upload.js";
import { canonicalTaskType, isManualTaskType, resolveTaskViewer, sendTaskReassignedEmail, syncManualTaskNotification, taskOpenPath } from "../../utils/taskManagerModule.js";
import { viewerMaySeeAllNotifications } from "./getTaskManagerNotifications.js";
import { claimSubtaskNumber, claimTaskNumber, oneTaskNumber } from "../../utils/taskNumberStore.js";
import { parseTaskNumber } from "../../utils/taskNumber.js";
import DashboardAction from "../../models/DashboardAction.js";
import User from "../../models/User.js";
import {
    TASK_MANAGER_ASSIGNEE_MESSAGE,
    TASK_MANAGER_WEB_EMPLOYEE_QUERY,
    isTaskManagerWebEmployee,
} from "../../utils/taskManagerEmployee.js";

const PRIORITIES = new Set(["High", "Medium", "Low"]);
const MAX_ATTACHMENTS = 5;

function isObjectId(value) {
    const text = String(value || "");
    return /^[a-fA-F0-9]{24}$/.test(text) && mongoose.Types.ObjectId.isValid(text);
}

async function loadParentTask(parentTaskKey) {
    if (parentTaskKey.startsWith("manual-")) {
        const id = parentTaskKey.slice("manual-".length);
        if (!isObjectId(id)) return null;
        const task = await TaskManagerTask.findById(id).select("taskNumber taskName parentTaskKey assignee assigneeEmpId assigneeName closeRequest requestedByName requestedByUserId").lean();
        if (!task) return null;
        return {
            taskNumber: task.taskNumber || "",
            taskName: task.taskName || "",
            parentTaskKey: String(task.parentTaskKey || "").trim(),
            assigneeId: String(task.closeRequest?.returnAssigneeId || task.assignee || ""),
            assigneeEmpId: task.closeRequest?.returnAssigneeEmpId || task.assigneeEmpId || "",
            assigneeName: task.closeRequest?.returnAssigneeName || task.assigneeName || "",
            requestedByName: task.requestedByName || "",
            requestedByUserId: task.requestedByUserId ? String(task.requestedByUserId) : "",
        };
    }
    if (!isObjectId(parentTaskKey)) return null;
    const action = await DashboardAction.findById(parentTaskKey).select("subjectName extra1 assignedTo assignedToEmpId taskNumber requestedDate createdAt requestedByName").lean();
    if (!action) return null;
    const overlay = await TaskManagerTask.findOne({ sourceDashboardActionId: parentTaskKey }).select("taskNumber taskName assignee assigneeEmpId assigneeName closeRequest requestedByName requestedByUserId").lean();
    return {
        taskNumber: overlay?.taskNumber || action.taskNumber || "",
        requestDate: action.requestedDate || action.createdAt || null,
        taskName: overlay?.taskName || action.subjectName || action.extra1 || "",
        parentTaskKey: "",
        assigneeId: String(overlay?.closeRequest?.returnAssigneeId || overlay?.assignee || action.assignedTo || ""),
        assigneeEmpId: overlay?.closeRequest?.returnAssigneeEmpId || overlay?.assigneeEmpId || action.assignedToEmpId || "",
        assigneeName: overlay?.closeRequest?.returnAssigneeName || overlay?.assigneeName || "",
        requestedByName: overlay?.requestedByName || action.requestedByName || "",
        requestedByUserId: overlay?.requestedByUserId ? String(overlay.requestedByUserId) : "",
    };
}

async function parentAssigneeEmployee(parent) {
    if (isObjectId(parent?.assigneeId)) {
        const byId = await EmployeeBasic.findById(parent.assigneeId).select("firstName lastName employeeId").lean();
        if (byId) return byId;
    }
    const code = String(parent?.assigneeEmpId || "").trim();
    if (!code) return null;
    return EmployeeBasic.findOne({ employeeId: code }).select("firstName lastName employeeId").lean();
}

function viewerIsParentRequester(viewer, parent) {
    if (!viewer || !parent) return false;
    if (parent.requestedByUserId && viewer.userId && String(parent.requestedByUserId) === String(viewer.userId)) return true;
    const requesterName = String(parent.requestedByName || "").trim().toLowerCase().replace(/\s*\([^)]*\)\s*$/, "").trim();
    const viewerName = String(viewer.name || "").trim().toLowerCase().replace(/\s*\([^)]*\)\s*$/, "").trim();
    return Boolean(requesterName && viewerName && requesterName === viewerName);
}

function viewerIsParentAssignee(viewer, employee) {
    if (!viewer || !employee) return false;
    const id = String(employee._id || "");
    if (id && viewer.employeeObjectId && id === String(viewer.employeeObjectId)) return true;
    const code = String(employee.employeeId || "").trim().toLowerCase();
    if (code && viewer.employeeId && code === String(viewer.employeeId).trim().toLowerCase()) return true;
    const viewerName = String(viewer.name || "").trim().toLowerCase();
    const employeeName = personName(employee).toLowerCase();
    return Boolean(viewerName && employeeName && viewerName === employeeName);
}

function personName(record) {
    return [record?.firstName, record?.lastName].filter(Boolean).join(" ").trim();
}

function parseCompletionDate(value) {
    const text = String(value || "").trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) return null;
    const date = new Date(`${text}T12:00:00+04:00`);
    return Number.isNaN(date.getTime()) ? null : date;
}

export const getTaskManagerAssignees = async (req, res) => {
    try {
        if (!(await viewerMaySeeAllNotifications(req))) {
            return res.status(403).json({ message: "Access denied. HRM view permission is required." });
        }

        const employees = await EmployeeBasic.find(TASK_MANAGER_WEB_EMPLOYEE_QUERY)
            .select("firstName lastName employeeId companyEmail loginThrough")
            .sort({ firstName: 1, lastName: 1 })
            .lean();
        const eligible = employees.filter(isTaskManagerWebEmployee);

        return res.status(200).json({
            employees: eligible.map((employee) => ({
                id: String(employee._id),
                name: personName(employee) || employee.employeeId,
                employeeId: employee.employeeId || "",
            })),
        });
    } catch (error) {
        console.error("Task Manager assignees error:", error);
        return res.status(500).json({ message: "Failed to load assignees" });
    }
};

export const createTaskManagerTask = async (req, res) => {
    try {
        if (!(await viewerMaySeeAllNotifications(req))) {
            return res.status(403).json({ message: "Access denied. HRM view permission is required." });
        }

        const parentTaskKey = String(req.body?.parentTaskKey || "").trim();
        const taskType = parentTaskKey ? "General Task" : canonicalTaskType(req.body?.taskType);
        const priority = String(req.body?.priority || "").trim();
        const taskName = String(req.body?.taskName || "").trim();
        const description = String(req.body?.description || "").trim();
        const assigneeId = String(req.body?.assigneeId || "").trim();
        const completionDate = parseCompletionDate(req.body?.completionDate);
        const attachments = Array.isArray(req.body?.attachments) ? req.body.attachments : [];

        if (!isManualTaskType(taskType)) {
            return res.status(400).json({ message: "Choose General Task or Project Task." });
        }
        if (!PRIORITIES.has(priority)) {
            return res.status(400).json({ message: "Choose a task priority." });
        }
        if (!taskName) {
            return res.status(400).json({ message: "Task name is required." });
        }
        if (taskName.length > 50) {
            return res.status(400).json({ message: "Task name must be 50 characters or less." });
        }
        if (description.length > 2000) {
            return res.status(400).json({ message: "Description must be 2000 characters or less." });
        }
        if (!isObjectId(assigneeId)) {
            return res.status(400).json({ message: "Select an assignee." });
        }
        if (!completionDate) {
            return res.status(400).json({ message: "Due date is required." });
        }
        if (attachments.length > MAX_ATTACHMENTS) {
            return res.status(400).json({ message: `You can attach up to ${MAX_ATTACHMENTS} files.` });
        }

        const assignee = await EmployeeBasic.findOne({
            _id: assigneeId,
            status: { $ne: "Left User" },
        })
            .select("firstName lastName employeeId companyEmail workEmail loginThrough")
            .lean();
        if (!assignee) {
            return res.status(400).json({ message: "Selected assignee was not found." });
        }
        if (!isTaskManagerWebEmployee(assignee)) {
            return res.status(400).json({ message: TASK_MANAGER_ASSIGNEE_MESSAGE });
        }

        let parentTaskNumber = "";
        let parentTaskName = "";
        let requesterName = String(req.user?.name || "").trim() || "System";
        let requesterUserId = isObjectId(req.user?.id) ? req.user.id : undefined;
        if (parentTaskKey) {
            const parent = await loadParentTask(parentTaskKey);
            if (!parent) {
                return res.status(400).json({ message: "The parent task was not found." });
            }
            if (parent.parentTaskKey) {
                return res.status(400).json({ message: "A subtask cannot have its own subtask." });
            }
            const parentAssignee = await parentAssigneeEmployee(parent);
            if (!parentAssignee) {
                return res.status(400).json({ message: "The main task needs an assignee before a subtask can be created." });
            }
            const viewer = await resolveTaskViewer(req);
            if (!viewerIsParentRequester(viewer, parent) && !viewerIsParentAssignee(viewer, parentAssignee)) {
                return res.status(403).json({ message: "Only the requester or the assignee can create a subtask." });
            }
            parentTaskNumber = parent.taskNumber;
            parentTaskName = parent.taskName;
            requesterName = personName(parentAssignee) || parent.assigneeName || "System";
            const linkedUser = parentAssignee.employeeId
                ? await User.findOne({ employeeId: parentAssignee.employeeId }).select("_id").lean()
                : null;
            requesterUserId = linkedUser?._id || undefined;
        }

        const storedFiles = [];
        for (const file of attachments) {
            const data = String(file?.data || "");
            const name = String(file?.name || "attachment").trim() || "attachment";
            if (!data) continue;
            const uploaded = await uploadDocumentToS3(data, "task-manager", name, "raw");
            storedFiles.push({
                fileName: name,
                key: uploaded.publicId || "",
                url: uploaded.url || "",
            });
        }

        const created = await TaskManagerTask.create({
            taskType,
            priority,
            taskName,
            description,
            assignee: assignee._id,
            assigneeEmpId: assignee.employeeId || "",
            assigneeName: personName(assignee) || assignee.employeeId || "Unassigned",
            completionDate,
            attachments: storedFiles,
            requestedByName: requesterName,
            requestedByUserId: requesterUserId,
            taskOwnerName: requesterName,
            originalAssigneeId: assignee._id,
            originalAssigneeEmpId: assignee.employeeId || "",
            originalAssigneeName: personName(assignee) || assignee.employeeId || "",
            parentTaskKey,
            parentTaskNumber,
            parentTaskName,
            status: "Pending",
            history: [
                {
                    event: "Created",
                    detail: `Created and assigned to ${personName(assignee) || assignee.employeeId || "Unassigned"}.`,
                    actorName: String(req.user?.name || "").trim() || "System",
                    createdAt: new Date(),
                },
            ],
            updates: [
                {
                    authorName: String(req.user?.name || "").trim() || "System",
                    authorRole: "",
                    kind: "Status Changed",
                    badge: "Created",
                    text: `Task created and assigned to ${personName(assignee) || "the assignee"} for processing.`,
                    createdAt: new Date(),
                    assigneeName: personName(assignee) || "",
                    requesterName,
                },
            ],
        });
        let taskNumber = "";
        try {
            if (parentTaskKey) {
                let parentNumber = parseTaskNumber(parentTaskNumber) ? parentTaskNumber : "";
                if (!parentNumber) {
                    parentNumber = await oneTaskNumber({
                        actionId: parentTaskKey.startsWith("manual-") ? "" : parentTaskKey,
                        manualId: parentTaskKey.startsWith("manual-") ? parentTaskKey.slice("manual-".length) : "",
                        requestDate: created.createdAt,
                    });
                }
                if (parentNumber && parentNumber !== parentTaskNumber) {
                    parentTaskNumber = parentNumber;
                    created.parentTaskNumber = parentNumber;
                    await created.save();
                }
                taskNumber = await claimSubtaskNumber({
                    id: created._id,
                    parentTaskKey,
                    parentTaskNumber: parentNumber,
                });
            }
            if (!taskNumber) {
                taskNumber = await claimTaskNumber({
                    kind: "manual",
                    id: created._id,
                    requestDate: created.createdAt,
                });
            }
            if (taskNumber) created.taskNumber = taskNumber;
        } catch (numberError) {
            console.error("Task number save failed:", numberError);
        }
        try {
            await syncManualTaskNotification(created);
        } catch (syncError) {
            console.error("Task notification sync failed:", syncError);
        }
        const creatorName = String(req.user?.name || "").trim() || "System";
        if (created.updates?.[0]) {
            try {
                const sent = await sendTaskReassignedEmail({
                    toEmp: assignee,
                    taskName: created.taskName,
                    taskNumber,
                    description,
                    status: created.status || "Pending",
                    createdAt: created.createdAt,
                    assignedBy: creatorName,
                    assignedTo: personName(assignee),
                    updatedBy: creatorName,
                    updatedAt: created.createdAt,
                    remarks: parentTaskKey
                        ? "A new sub task has been assigned to you."
                        : "A new task has been assigned to you.",
                    heading: parentTaskKey ? "New Sub Task" : "Task Assigned",
                    action: parentTaskKey ? "newSubTask" : "newTask",
                    taskType: created.taskType || taskType,
                    priority: created.priority || priority,
                    dueDate: created.completionDate || completionDate,
                    createdBy: requesterName || creatorName,
                    taskPath: `${taskOpenPath(`manual-${created._id}`)}${taskNumber ? `?no=${encodeURIComponent(taskNumber)}` : ""}`,
                    recordId: String(created._id),
                    emailType: "Task created",
                });
                if (sent.sent) {
                    created.updates[0].emailSent = true;
                    created.updates[0].assigneeNotified = true;
                    created.markModified("updates");
                    await created.save();
                }
            } catch (mailError) {
                console.error("Task created email failed:", mailError);
            }
        }

        return res.status(201).json({
            message: "Task created",
            task: {
                id: String(created._id),
                taskNumber,
                taskType: created.taskType,
                priority: created.priority,
                taskName: created.taskName,
            },
        });
    } catch (error) {
        console.error("Create task manager task error:", error);
        const message = String(error?.message || "");
        if (/Only PDF|upload|JPEG|PNG|file/i.test(message)) {
            return res.status(400).json({ message: message.replace(/^Failed to upload to storage:\s*/i, "") });
        }
        return res.status(500).json({ message: "Failed to create task" });
    }
};

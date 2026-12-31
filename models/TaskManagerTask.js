import mongoose from "mongoose";
import { guardStoredTaskNumber } from "../utils/taskNumber.js";

const attachmentSchema = new mongoose.Schema(
    {
        fileName: { type: String, default: "" },
        key: { type: String, default: "" },
        url: { type: String, default: "" },
    },
    { _id: false },
);

const taskManagerTaskSchema = new mongoose.Schema(
    {
        taskType: {
            type: String,
            enum: ["System Task", "Workflow Task", "Work Flow Task", "General Task", "Project Task"],
            required: true,
        },
        priority: {
            type: String,
            enum: ["High", "Medium", "Low"],
            required: true,
        },
        taskName: { type: String, required: true, trim: true },
        description: { type: String, default: "", trim: true },
        assignee: { type: mongoose.Schema.Types.ObjectId, ref: "EmployeeBasic", default: null },
        assigneeEmpId: { type: String, default: "" },
        assigneeName: { type: String, default: "" },
        completionDate: { type: Date, required: true },
        originalCompletionDate: { type: Date, default: null },
        attachments: { type: [attachmentSchema], default: [] },
        requestedByName: { type: String, default: "" },
        requestedByUserId: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
        taskOwnerName: { type: String, default: "" },
        originalAssigneeId: { type: mongoose.Schema.Types.ObjectId, ref: "EmployeeBasic", default: null },
        originalAssigneeEmpId: { type: String, default: "" },
        originalAssigneeName: { type: String, default: "" },
        sourceDashboardActionId: { type: mongoose.Schema.Types.ObjectId, default: null },
        parentTaskKey: { type: String, default: "", index: true },
        parentTaskNumber: { type: String, default: "" },
        parentTaskName: { type: String, default: "" },
        taskNumber: { type: String },
        status: {
            type: String,
            enum: ["Pending", "In Progress", "Completed", "Cancelled", "Rejected"],
            default: "Pending",
        },
        comments: {
            type: [
                {
                    authorName: { type: String, default: "" },
                    authorRole: { type: String, default: "" },
                    text: { type: String, default: "" },
                    createdAt: { type: Date, default: Date.now },
                    emailSent: { type: Boolean, default: false },
                    assigneeNotified: { type: Boolean, default: false },
                    requesterNotified: { type: Boolean, default: false },
                    assigneeName: { type: String, default: "" },
                    requesterName: { type: String, default: "" },
                },
            ],
            default: [],
        },
        updates: {
            type: [
                {
                    authorName: { type: String, default: "" },
                    authorRole: { type: String, default: "" },
                    kind: { type: String, default: "Work Update" },
                    badge: { type: String, default: "" },
                    text: { type: String, default: "" },
                    createdAt: { type: Date, default: Date.now },
                    emailSent: { type: Boolean, default: false },
                    assigneeNotified: { type: Boolean, default: false },
                    requesterNotified: { type: Boolean, default: false },
                    assigneeName: { type: String, default: "" },
                    requesterName: { type: String, default: "" },
                    attachments: { type: [attachmentSchema], default: [] },
                },
            ],
            default: [],
        },
        notifications: {
            workUpdate: { type: Boolean, default: true },
            comment: { type: Boolean, default: true },
        },
        history: {
            type: [
                {
                    event: { type: String, default: "" },
                    detail: { type: String, default: "" },
                    actorName: { type: String, default: "" },
                    createdAt: { type: Date, default: Date.now },
                },
            ],
            default: [],
        },
        reminders: {
            dueDate: { type: Boolean, default: true },
            overdue: { type: Boolean, default: false },
        },
        detachRequest: {
            status: { type: String, enum: ["", "Pending", "Approved", "Rejected"], default: "" },
            requestedById: { type: mongoose.Schema.Types.ObjectId, ref: "EmployeeBasic", default: null },
            requestedByEmpId: { type: String, default: "" },
            requestedByName: { type: String, default: "" },
            requestedAt: { type: Date, default: null },
            decidedAt: { type: Date, default: null },
            decidedByName: { type: String, default: "" },
            decisionReason: { type: String, default: "" },
        },
        dateChangeRequest: {
            status: { type: String, enum: ["", "Pending", "Approved", "Rejected"], default: "" },
            requestedByRole: { type: String, enum: ["", "assignee", "reassignee", "requester", "other"], default: "" },
            requestedById: { type: mongoose.Schema.Types.ObjectId, ref: "EmployeeBasic", default: null },
            requestedByEmpId: { type: String, default: "" },
            requestedByName: { type: String, default: "" },
            description: { type: String, default: "" },
            proposedDate: { type: Date, default: null },
            previousDate: { type: Date, default: null },
            requestedAt: { type: Date, default: null },
            decidedAt: { type: Date, default: null },
            decidedByName: { type: String, default: "" },
            decisionReason: { type: String, default: "" },
        },
        closeRequest: {
            originalAssigneeId: { type: mongoose.Schema.Types.ObjectId, ref: "EmployeeBasic", default: null },
            originalAssigneeEmpId: { type: String, default: "" },
            originalAssigneeName: { type: String, default: "" },
            requestedAt: { type: Date, default: null },
            requestedByName: { type: String, default: "" },
            assigneeNotifiedAt: { type: Date, default: null },
            closedAt: { type: Date, default: null },
            closedByName: { type: String, default: "" },
            requesterNotifiedAt: { type: Date, default: null },
            requesterChannel: { type: String, default: "" },
            reopenedAt: { type: Date, default: null },
            completionRequestedAt: { type: Date, default: null },
            completionRequestedById: { type: mongoose.Schema.Types.ObjectId, ref: "EmployeeBasic", default: null },
            completionRequestedByName: { type: String, default: "" },
            completionNote: { type: String, default: "" },
            completionConfirmedAt: { type: Date, default: null },
            completesAt: { type: Date, default: null },
            reassignmentReleased: { type: Boolean, default: false },
            stageBeforeClose: {
                status: { type: String, default: "" },
                assigneeId: { type: mongoose.Schema.Types.ObjectId, ref: "EmployeeBasic", default: null },
                assigneeEmpId: { type: String, default: "" },
                assigneeName: { type: String, default: "" },
                completionRequestedAt: { type: Date, default: null },
                completionRequestedById: { type: mongoose.Schema.Types.ObjectId, ref: "EmployeeBasic", default: null },
                completionRequestedByName: { type: String, default: "" },
                completionNote: { type: String, default: "" },
                reassignmentReleased: { type: Boolean, default: false },
                reviewPending: { type: Boolean, default: false },
                reviewReturned: { type: Boolean, default: false },
                returnAssigneeId: { type: mongoose.Schema.Types.ObjectId, ref: "EmployeeBasic", default: null },
                returnAssigneeEmpId: { type: String, default: "" },
                returnAssigneeName: { type: String, default: "" },
            },
            reviewPending: { type: Boolean, default: false },
            reviewReturned: { type: Boolean, default: false },
            reviewAccepted: { type: Boolean, default: false },
            reviewNote: { type: String, default: "" },
            assigneeCleared: { type: Boolean, default: false },
            returnAssigneeId: { type: mongoose.Schema.Types.ObjectId, ref: "EmployeeBasic", default: null },
            returnAssigneeEmpId: { type: String, default: "" },
            returnAssigneeName: { type: String, default: "" },
            finishedBy: {
                type: [{
                    employeeId: { type: mongoose.Schema.Types.ObjectId, ref: "EmployeeBasic", default: null },
                    empId: { type: String, default: "" },
                    name: { type: String, default: "" },
                    role: { type: String, default: "" },
                }],
                default: [],
            },
            reassignmentNotices: {
                type: [
                    {
                        employeeId: { type: mongoose.Schema.Types.ObjectId, ref: "EmployeeBasic", default: null },
                        empId: { type: String, default: "" },
                        requestId: { type: mongoose.Schema.Types.ObjectId, default: null },
                    },
                ],
                default: [],
            },
        },
    },
    { timestamps: true },
);

taskManagerTaskSchema.index({ priority: 1, createdAt: -1 });
taskManagerTaskSchema.index({ assignee: 1, status: 1 });
taskManagerTaskSchema.index({ sourceDashboardActionId: 1 });
taskManagerTaskSchema.index({ taskNumber: 1 });
guardStoredTaskNumber(taskManagerTaskSchema);

taskManagerTaskSchema.pre("save", async function keepTaskOwnerAndOriginalAssignee() {
    if (this.isNew) {
        if (!String(this.taskOwnerName || "").trim()) this.taskOwnerName = String(this.requestedByName || "").trim();
        if (!this.originalAssigneeId && this.assignee) this.originalAssigneeId = this.assignee;
        if (!String(this.originalAssigneeEmpId || "").trim()) this.originalAssigneeEmpId = String(this.assigneeEmpId || "").trim();
        if (!String(this.originalAssigneeName || "").trim()) this.originalAssigneeName = String(this.assigneeName || "").trim();
        return;
    }
    const existing = await this.constructor.findById(this._id)
        .select("requestedByName requestedByUserId taskOwnerName originalAssigneeId originalAssigneeEmpId originalAssigneeName")
        .lean();
    if (!existing) return;
    const owner = String(existing.taskOwnerName || existing.requestedByName || "").trim();
    if (owner) {
        this.taskOwnerName = owner;
        this.requestedByName = String(existing.requestedByName || owner).trim() || owner;
    }
    if (existing.requestedByUserId) this.requestedByUserId = existing.requestedByUserId;
    if (existing.originalAssigneeId) this.originalAssigneeId = existing.originalAssigneeId;
    if (String(existing.originalAssigneeName || "").trim()) {
        this.originalAssigneeName = existing.originalAssigneeName;
        this.originalAssigneeEmpId = existing.originalAssigneeEmpId || this.originalAssigneeEmpId;
    }
});

export default mongoose.model("TaskManagerTask", taskManagerTaskSchema);

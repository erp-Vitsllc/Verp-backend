import DashboardAction from "../models/DashboardAction.js";
import EmployeeBasic from "../models/EmployeeBasic.js";
import TaskManagerTask from "../models/TaskManagerTask.js";
import {
    buildProfileActivationHoldMessage,
    buildProfileActivationRejectedMessage,
} from "./employeeProfileNotificationMessages.js";
import { foldIntoAdminOfficerServiceTrackIfOpen } from "./vehicleServiceAdminOfficerNotification.js";
import { noticeAlreadyDeleted } from "./deletedTaskNotice.js";
import { activityExtra3Lock, pickActivityRow, pickVehicleServiceHandoffRow } from "./taskDuplicateKey.js";
import {
    completeOwnRequestTasks,
    ensureOwnRequestTask,
    isLeaveAttendanceTaskType,
} from "./ensureRequestTask.js";
import {
    employeeWorkflowType,
    ensureEmployeeWorkflowTask,
    handoffHistoryEntries,
    isAutomaticWorkflowHandoff,
    pushHandoffHistory,
    pushTaskHistory,
    requesterNameForActor,
} from "./employeeWorkflowTask.js";
import { ensureOpenNoticeTasks } from "./ensureOpenNoticeTasks.js";
import { preserveRequestedDateUpdate } from "./preserveNotificationRequestedDate.js";

function rowMeta(extra3) {
    if (!extra3) return null;
    if (typeof extra3 === "object") return extra3;
    try {
        const parsed = JSON.parse(String(extra3));
        return parsed && typeof parsed === "object" ? parsed : null;
    } catch {
        return null;
    }
}

function isAdminTrack(row) {
    return Boolean(rowMeta(row?.extra3)?.adminOfficerServiceTrack);
}

/** Reminders can have several open tasks on one record, one per document or bill. */
function sharesOneTask(requestType) {
    return !/expiry|not renew|card deleted|value missing|asset overdue|profile incomplete|payment reminder|fuel reminder|images missing|submit reminder/i.test(
        String(requestType || ""),
    );
}

function purchaserWorkflow(requestType) {
    return requestType === "Purchase Approval"
        || requestType === "Stock Approval"
        || requestType === "Delivery Approval";
}

/**
 * HR and Accounts already have one task for this service, opened while it was with Admin.
 * Write the next person onto that same task. A new notice with different extra3 must not leave the task behind.
 */
async function handVehicleServiceToAssignee({
    requestId,
    serviceRecordId,
    assignee,
    assigneeId,
    extra1,
    extra2,
}) {
    const rows = await DashboardAction.find({
        requestId,
        requestType: "Vehicle Service Request",
    }).select("_id extra3 status assignedTo assignedToEmpId").lean();
    const kept = pickVehicleServiceHandoffRow(rows, serviceRecordId);
    if (!kept?._id) return false;
    const previousAssigneeId = String(kept.assignedTo || "");
    const assigneeChanged = previousAssigneeId !== String(assigneeId);
    await DashboardAction.findByIdAndUpdate(kept._id, {
        $set: {
            assignedTo: assigneeId,
            assignedToEmpId: assignee?.employeeId || "",
            status: "Pending",
            ...(extra1 ? { extra1 } : {}),
            ...(extra2 ? { extra2 } : {}),
            comment: "",
        },
        $unset: { actionedDate: "" },
    });
    await followActivityAssignee(kept._id, assignee, assigneeId, {
        reopen: true,
        requestType: "Vehicle Service Request",
        previousAssigneeId: assigneeChanged ? previousAssigneeId : "",
    });
    if (extra1 || extra2) {
        await TaskManagerTask.updateMany(
            { sourceDashboardActionId: kept._id, status: { $nin: ["Completed", "Cancelled", "Rejected"] } },
            {
                $set: {
                    ...(extra1 ? { taskName: extra1 } : {}),
                    ...(extra2 ? { description: extra2 } : {}),
                },
            },
        );
    }
    const extraIds = rows
        .filter((row) => {
            if (String(row._id) === String(kept._id)) return false;
            if (!["Pending", "On Hold"].includes(String(row.status || ""))) return false;
            const meta = rowMeta(row.extra3);
            if (!meta || meta.adminOfficerServiceTrack || meta.serviceRejectionReturn) return false;
            return String(meta.serviceRecordId || "") === String(serviceRecordId);
        })
        .map((row) => row._id);
    if (extraIds.length) {
        await DashboardAction.updateMany(
            { _id: { $in: extraIds } },
            { $set: { status: "Approved", actionedDate: new Date(), comment: "Moved to the next step" } },
        );
    }
    return true;
}

/** The next approval stays on the task already open for this activity. */
async function followActivityAssignee(actionId, assignee, assigneeId, {
    reopen = false,
    requestType = "",
    previousAssigneeId = "",
} = {}) {
    if (!actionId || !assigneeId) return;
    const name = `${assignee?.firstName || ""} ${assignee?.lastName || ""}`.trim();
    const filter = {
        sourceDashboardActionId: actionId,
        status: reopen
            ? { $nin: ["Cancelled"] }
            : { $nin: ["Cancelled", "Rejected"] },
    };
    if (!reopen) filter.assignee = { $ne: assigneeId };
    const tasks = await TaskManagerTask.find(filter);
    if (!tasks.length) {
        await createWorkflowHandoffTask({
            actionId,
            assignee,
            assigneeId,
            assigneeName: name,
            requestType,
            previousAssigneeId,
        });
        return;
    }
    for (const task of tasks) {
        const previousId = task.assignee || null;
        const previousEmpId = String(task.assigneeEmpId || "").trim();
        const previousName = String(task.assigneeName || "").trim();
        const wasFinished = ["Completed", "Rejected"].includes(String(task.status || ""));
        const assigneeChanged = String(task.assignee || "") !== String(assigneeId);
        task.assignee = assigneeId;
        task.assigneeEmpId = assignee?.employeeId || "";
        if (name) task.assigneeName = name;
        task.status = "Pending";
        const close = task.closeRequest?.toObject ? task.closeRequest.toObject() : { ...(task.closeRequest || {}) };
        const keptOriginal = Boolean(close.originalAssigneeId || String(close.originalAssigneeName || "").trim());
        task.closeRequest = {
            ...close,
            originalAssigneeId: keptOriginal ? close.originalAssigneeId : previousId,
            originalAssigneeEmpId: keptOriginal ? (close.originalAssigneeEmpId || "") : previousEmpId,
            originalAssigneeName: keptOriginal ? (close.originalAssigneeName || "") : previousName,
            reassignmentReleased: false,
            completionRequestedAt: null,
            completionConfirmedAt: null,
            reviewPending: false,
            ...(isLeaveAttendanceTaskType(requestType)
                ? {
                    returnAssigneeId: null,
                    returnAssigneeEmpId: "",
                    returnAssigneeName: "",
                }
                : {}),
        };
        task.markModified("closeRequest");
        const moved = assigneeChanged && previousName.toLowerCase() !== name.toLowerCase();
        if (moved) {
            pushHandoffHistory(task, previousName, name || previousName);
        } else if (wasFinished) {
            pushTaskHistory(task, {
                event: "Reopened",
                detail: name ? `The task is open again with ${name}.` : "The task is open again.",
                actorName: name || previousName || "Employee",
                createdAt: new Date(),
            });
        }
        await task.save();
    }
}

/** A workflow task that did not exist yet still keeps who finished and who received it. */
async function createWorkflowHandoffTask({
    actionId,
    assignee,
    assigneeId,
    assigneeName,
    requestType,
    previousAssigneeId,
}) {
    if (!isAutomaticWorkflowHandoff(requestType)) return;
    if (!previousAssigneeId || String(previousAssigneeId) === String(assigneeId)) return;
    const action = await DashboardAction.findById(actionId).lean();
    if (!action) return;
    const previousName = await requesterNameForActor(previousAssigneeId);
    const nextName = assigneeName || await requesterNameForActor(assigneeId);
    const history = handoffHistoryEntries(previousName, nextName);
    if (!history.length) return;
    await TaskManagerTask.create({
        sourceDashboardActionId: actionId,
        taskType: "Workflow Task",
        priority: "Medium",
        taskName: action.extra1 || action.requestType || requestType || "Task",
        description: action.extra2 || "",
        assignee: assigneeId,
        assigneeEmpId: assignee?.employeeId || action.assignedToEmpId || "",
        assigneeName: nextName,
        completionDate: action.requestedDate || new Date(),
        requestedByName: action.requestedByName || previousName || nextName,
        taskOwnerName: action.requestedByName || previousName || nextName,
        originalAssigneeId: previousAssigneeId || assigneeId,
        originalAssigneeName: previousName || nextName,
        status: "Pending",
        history,
    });
}

/**
 * Synchronize a request with the DashboardAction collection.
 * This ensures the current person responsible for an action sees it in their dashboard.
 * 
 * @param {Object} data - The action data
 * @param {String} data.requestId - ID of the source request (Loan, Reward, etc)
 * @param {String} data.requestType - Type of request
 * @param {String} data.assignedTo - ObjectId of the employee who needs to action it
 * @param {String} data.status - 'Pending', 'Approved', 'Rejected'
 * @param {Object} data.subjectEmployee - The employee record the request is about
 * @param {String} data.extra1 - Dashboard metadata
 * @param {String} data.extra2 - Dashboard metadata
 */
export const syncDashboardAction = async (data) => {
    try {
        const {
            requestId,
            requestType,
            assignedTo,
            status,
            subjectEmployee,
            extra1,
            extra2,
            extra3,
            actionedBy,
            comment,
            requestedByName,
            /** New submit or resubmit: store this request instant, even if the row is reused. */
            refreshRequestedDate = false,
            /** Profile Activation On Hold: outcome row for the submitter (dashboard / sidebar). */
            profileActivationNotifyAssignee,
            /** Company Activation On Hold: outcome row for the submitter. */
            companyActivationNotifyAssignee,
            /** Vehicle Profile Activation On Hold: outcome row for the submitter. */
            vehicleProfileActivationNotifyAssignee,
            /** Asset creation rejected: outcome row for the creator (resubmit). */
            assetCreationNotifyAssignee,
            /** Loss & Damage rejected: outcome row for the original requester (resubmit). */
            lossDamageNotifyAssignee,
            /** When true, do not mark assignee Pending rows as completed (used for Profile hold: HR keeps the task open). */
            skipPendingCompletion = false,
        } = data;

        // 1. If status is NOT pending, find and update any existing pending actions for this request
        if (status !== 'Pending') {
            if (!skipPendingCompletion) {
                const query = { requestId: requestId, status: 'Pending' };
                if (requestType) {
                    query.requestType = requestType;
                }
                // NEW: If assignedTo is provided for a non-pending status, only clear THAT person's action.
                // This is critical for parallel workflows (Reward) where one person acting shouldn't clear everyone.
                if (assignedTo) {
                    query.assignedTo = assignedTo;
                }
                if (requestType === 'Vehicle Disposition Request' && extra3) {
                    query.extra3 = String(extra3);
                }
                // Vehicle service: never wipe the Admin Officer create-track row on mid-stage approve/reject.
                // That row clears on Complete via closeAdminOfficerServiceTrackNotification (billing is Accounts-only).
                if (requestType === 'Vehicle Service Request') {
                    if (extra3) {
                        query.extra3 = String(extra3);
                    } else {
                        query.extra3 = {
                            $not: { $regex: '"adminOfficerServiceTrack"\\s*:\\s*true', $options: 'i' },
                        };
                    }
                }

                let closingTaskIds = [];
                if (isLeaveAttendanceTaskType(requestType)) {
                    const closing = await DashboardAction.find(query).select("_id").lean();
                    closingTaskIds = closing.map((row) => row._id);
                }
                await DashboardAction.updateMany(
                    query,
                    {
                        status: status,
                        actionedDate: new Date(),
                        actionedBy: actionedBy,
                        comment: comment
                    }
                );
                if (closingTaskIds.length) {
                    await completeOwnRequestTasks(closingTaskIds, status);
                }
            }

            // Profile Activation — On Hold / Rejected: dashboard / task row for the **submitter** (not the profile subject).
            // Approve: email only; no outcome row here (callers omit profileActivationNotifyAssignee).
            if (
                requestType === 'Profile Activation' &&
                (status === 'On Hold' || status === 'Rejected') &&
                subjectEmployee?._id &&
                profileActivationNotifyAssignee?._id
            ) {
                const assignee = profileActivationNotifyAssignee;
                const subj = subjectEmployee;
                const subjectNameDisplay = `${subj.firstName || ''} ${subj.lastName || ''}`.trim() || 'Employee';
                const outcomeExtra1 =
                    extra1 ||
                    (status === "On Hold"
                        ? buildProfileActivationHoldMessage({
                              employeeName: subjectNameDisplay,
                              employeeId: subj.employeeId,
                          })
                        : buildProfileActivationRejectedMessage({
                              employeeName: subjectNameDisplay,
                              employeeId: subj.employeeId,
                          }));
                await DashboardAction.findOneAndUpdate(
                    { requestId, assignedTo: assignee._id, requestType },
                    preserveRequestedDateUpdate({
                        assignedTo: assignee._id,
                        assignedToEmpId: assignee.employeeId,
                        requestId,
                        requestType,
                        status: status,
                        subjectEmployeeId: subj.employeeId,
                        subjectName: subjectNameDisplay,
                        requestedByName: requestedByName || '',
                        extra1: outcomeExtra1,
                        extra2: subj.designation || '',
                        extra3:
                            extra3 ??
                            JSON.stringify({ activationSubject: 'employee', activationViewerRole: 'submitter' }),
                        actionedDate: new Date(),
                        actionedBy: actionedBy || null,
                        comment: comment || '',
                    }),
                    { upsert: true, new: true, setDefaultsOnInsert: true },
                );
            }

            if (
                requestType === "Company Activation" &&
                (status === "On Hold" || status === "Rejected") &&
                subjectEmployee &&
                companyActivationNotifyAssignee?._id
            ) {
                const assignee = companyActivationNotifyAssignee;
                const subj = subjectEmployee;
                const subjectNameDisplay =
                    `${subj.firstName || ""} ${subj.lastName || ""}`.trim() || subj.name || "Company";
                const outcomeExtra1 =
                    extra1 ||
                    `[Company profile] HR ${status.toLowerCase()} your activation — please review the comments and update the profile.`;
                await DashboardAction.findOneAndUpdate(
                    { requestId, assignedTo: assignee._id, requestType },
                    preserveRequestedDateUpdate({
                        assignedTo: assignee._id,
                        assignedToEmpId: assignee.employeeId,
                        requestId,
                        requestType: "Company Activation",
                        status: status,
                        subjectEmployeeId: subj.employeeId || subj.companyId || "",
                        subjectName: subjectNameDisplay,
                        requestedByName: requestedByName || "",
                        extra1: outcomeExtra1,
                        extra2: extra2 || "",
                        extra3:
                            extra3 ??
                            JSON.stringify({
                                companyActivationViewerRole: "submitter",
                                activationSubject: "company",
                            }),
                        actionedDate: new Date(),
                        actionedBy: actionedBy || null,
                        comment: comment || "",
                    }),
                    { upsert: true, new: true, setDefaultsOnInsert: true },
                );
            }

            if (
                requestType === 'Vehicle Profile Activation' &&
                (status === 'On Hold' || status === 'Rejected') &&
                subjectEmployee &&
                vehicleProfileActivationNotifyAssignee?._id
            ) {
                const assignee = vehicleProfileActivationNotifyAssignee;
                const subj = subjectEmployee;
                const subjectNameDisplay = `${subj.firstName || ''} ${subj.lastName || ''}`.trim() || 'Vehicle';
                const outcomeExtra1 =
                    extra1 ||
                    `[Fleet] HR ${status.toLowerCase()} your vehicle activation — please review the comments and update the profile.`;
                await DashboardAction.findOneAndUpdate(
                    { requestId, assignedTo: assignee._id, requestType },
                    preserveRequestedDateUpdate({
                        assignedTo: assignee._id,
                        assignedToEmpId: assignee.employeeId,
                        requestId,
                        requestType: 'Vehicle Profile Activation',
                        status: status,
                        subjectEmployeeId: subj.employeeId || '',
                        subjectName: subjectNameDisplay,
                        requestedByName: requestedByName || '',
                        extra1: outcomeExtra1,
                        extra2: extra2 || '',
                        extra3:
                            extra3 ??
                            JSON.stringify({
                                activationSubject: 'vehicle',
                                activationViewerRole: 'submitter',
                            }),
                        actionedDate: new Date(),
                        actionedBy: actionedBy || null,
                        comment: comment || '',
                    }),
                    { upsert: true, new: true, setDefaultsOnInsert: true },
                );
            }

            if (
                requestType === 'Asset Loss Damage' &&
                status === 'Rejected' &&
                lossDamageNotifyAssignee?._id
            ) {
                const assignee = lossDamageNotifyAssignee;
                const subj = subjectEmployee || assignee;
                const subjectNameDisplay =
                    `${subj.firstName || ''} ${subj.lastName || ''}`.trim() || 'Employee';
                const outcomeExtra1 =
                    extra1 ||
                    '[Loss & Damage] Your request was rejected — you may update and submit again.';
                await DashboardAction.findOneAndUpdate(
                    { requestId, assignedTo: assignee._id, requestType: 'Asset Loss Damage' },
                    preserveRequestedDateUpdate({
                        assignedTo: assignee._id,
                        assignedToEmpId: assignee.employeeId,
                        requestId,
                        requestType: 'Asset Loss Damage',
                        status: 'Rejected',
                        subjectEmployeeId: subj.employeeId || '',
                        subjectName: subjectNameDisplay,
                        requestedByName: requestedByName || '',
                        extra1: outcomeExtra1,
                        extra2: extra2 || '',
                        extra3:
                            extra3 ??
                            JSON.stringify({
                                lossDamageViewerRole: 'requester',
                                outcome: 'reject',
                            }),
                        actionedDate: new Date(),
                        actionedBy: actionedBy || null,
                        comment: comment || '',
                    }),
                    { upsert: true, new: true, setDefaultsOnInsert: true },
                );
            }

            if (
                requestType === 'Asset Approval' &&
                status === 'Rejected' &&
                subjectEmployee?._id &&
                assetCreationNotifyAssignee?._id
            ) {
                const assignee = assetCreationNotifyAssignee;
                const subj = subjectEmployee;
                const subjectNameDisplay =
                    `${subj.firstName || ''} ${subj.lastName || ''}`.trim() || 'Employee';
                const outcomeExtra1 =
                    extra1 ||
                    '[Asset creation] Your asset was not approved — update the draft and resubmit for Asset Controller review.';
                await DashboardAction.findOneAndUpdate(
                    { requestId, assignedTo: assignee._id, requestType: 'Asset Approval' },
                    preserveRequestedDateUpdate({
                        assignedTo: assignee._id,
                        assignedToEmpId: assignee.employeeId,
                        requestId,
                        requestType: 'Asset Approval',
                        status: 'Rejected',
                        subjectEmployeeId: subj.employeeId || '',
                        subjectName: subjectNameDisplay,
                        requestedByName: requestedByName || '',
                        extra1: outcomeExtra1,
                        extra2: extra2 || '',
                        extra3:
                            extra3 ??
                            JSON.stringify({
                                assetCreationViewerRole: 'creator',
                                outcome: 'reject'
                            }),
                        actionedDate: new Date(),
                        actionedBy: actionedBy || null,
                        comment: comment || ''
                    }),
                    { upsert: true, new: true, setDefaultsOnInsert: true }
                );
            }

            // If it's fully completed and no next step, we stop here.
            // But usually, an action's completion triggers a NEW pending action for the next person.
            // That would be a separate call to syncDashboardAction with the new 'assignedTo'.
            return;
        }

        // 2. If status IS Pending, we ensure there is a record for the assignedTo user.
        // A deleted system or workflow task stays deleted. Do not build the bell again.
        if (await noticeAlreadyDeleted({
            requestType,
            requestId,
            extra1,
            extra3,
            subjectEmployeeId: subjectEmployee?.employeeId,
        })) {
            return;
        }
        if (!assignedTo) return;

        let actualAssignedTo = assignedTo;
        let assignee = await EmployeeBasic.findById(assignedTo).select('employeeId firstName lastName');

        if (!assignee) {
            // It might be a USER ID (from User collection). 
            // We need to resolve it to an Employee ID because DashboardAction.assignedTo refs EmployeeBasic
            const User = (await import("../models/User.js")).default;
            const user = await User.findById(assignedTo).select('employeeId');
            if (user) {
                assignee = await EmployeeBasic.findOne({ employeeId: user.employeeId }).select('employeeId firstName lastName');
                if (assignee) {
                    actualAssignedTo = assignee._id;
                    if (process.env.NODE_ENV === "production") {
                        console.log(`[syncDashboardAction] Resolved UserID ${assignedTo} to EmployeeID ${actualAssignedTo} (${assignee.employeeId})`);
                    }
                }
            }
        }

        if (!assignee) {
            console.warn(`[syncDashboardAction] Could not resolve assignedTo ID ${assignedTo} to any Employee record.`);
            return;
        }

        if (requestType === 'Vehicle Service Request' && status === 'Pending') {
            const incomingMeta = rowMeta(extra3);
            const serviceRecordId = String(incomingMeta?.serviceRecordId || "").trim();
            if (
                serviceRecordId
                && !incomingMeta?.adminOfficerServiceTrack
                && !incomingMeta?.serviceRejectionReturn
            ) {
                const moved = await handVehicleServiceToAssignee({
                    requestId,
                    serviceRecordId,
                    assignee,
                    assigneeId: actualAssignedTo,
                    extra1,
                    extra2,
                });
                if (moved) return;
            }
            const folded = await foldIntoAdminOfficerServiceTrackIfOpen({
                requestId,
                assignedTo: actualAssignedTo,
                extra1,
                extra2,
                extra3,
            });
            if (folded) return;
        }

        // Upsert the pending action
        const pendingExtra3 =
            extra3 !== undefined && extra3 !== null
                ? String(extra3)
                : requestType === 'Profile Activation'
                    ? JSON.stringify({ activationSubject: 'employee', activationViewerRole: 'hr' })
                    : requestType === 'Vehicle Profile Activation'
                        ? JSON.stringify({ activationSubject: 'vehicle', activationViewerRole: 'flowchart_hr' })
                        : undefined;

        const fineInboxType = requestType === 'Fine' || requestType === 'Group Fine Request';
        if (!sharesOneTask(requestType)) {
            const separateFilter = {
                requestId,
                assignedTo: actualAssignedTo,
                status: 'Pending',
                ...(requestType ? { requestType } : {}),
            };
            const separateLock = activityExtra3Lock(requestType, pendingExtra3);
            if (separateLock) separateFilter.extra3 = separateLock;
            const separateDoc = {
                assignedTo: actualAssignedTo,
                assignedToEmpId: assignee.employeeId,
                requestId,
                requestType,
                status: 'Pending',
                subjectEmployeeId: subjectEmployee?.employeeId,
                subjectName: subjectEmployee
                    ? `${subjectEmployee.firstName || ''} ${subjectEmployee.lastName || ''}`.trim() || data.subjectName || 'Vehicle'
                    : data.subjectName || '',
                requestedByName: requestedByName || '',
                extra1,
                extra2,
                ...(pendingExtra3 ? { extra3: pendingExtra3 } : {}),
            };
            const separateSaved = await DashboardAction.findOneAndUpdate(
                separateFilter,
                refreshRequestedDate
                    ? { $set: { ...separateDoc, requestedDate: new Date() } }
                    : preserveRequestedDateUpdate(separateDoc),
                { upsert: true, new: true },
            );
            if (isLeaveAttendanceTaskType(requestType)) {
                await ensureOwnRequestTask(separateSaved, assignee);
            }
            if (employeeWorkflowType(requestType) || requestType === "Vehicle Service Request" || purchaserWorkflow(requestType)) {
                await ensureEmployeeWorkflowTask(separateSaved, assignee, requestedByName, {
                    forceWorkflow: requestType === "Vehicle Service Request" || purchaserWorkflow(requestType),
                    lockRequester: fineInboxType || purchaserWorkflow(requestType) || requestType === "Inventory Bill Draft",
                });
            }
            await ensureOpenNoticeTasks([separateSaved]).catch((error) => {
                console.warn("[notice task]", error?.message || error);
            });
            return;
        }

        // One activity keeps one row. The next approval (HR, then Accounts, then payment)
        // updates that row instead of opening a second task.
        // A parallel job stays separate: another service on the same vehicle, the admin
        // create-track, or a disposition / inspection lane stored on extra3.
        const lockedExtra3 = activityExtra3Lock(requestType, pendingExtra3);
        const identity = {
            requestId,
            ...(fineInboxType
                ? { requestType: { $in: ['Fine', 'Group Fine Request'] } }
                : (requestType ? { requestType } : {})),
            ...(lockedExtra3 ? { extra3: lockedExtra3 } : {}),
        };

        const updateDoc = {
            assignedTo: actualAssignedTo,
            assignedToEmpId: assignee.employeeId,
            requestId: requestId,
            requestType: requestType,
            status: 'Pending',
            subjectEmployeeId: subjectEmployee?.employeeId,
            subjectName: subjectEmployee
                ? `${subjectEmployee.firstName || ''} ${subjectEmployee.lastName || ''}`.trim() ||
                  data.subjectName ||
                  'Vehicle'
                : data.subjectName || '',
            requestedByName: requestedByName || '',
            extra1: extra1,
            extra2: extra2,
            ...(pendingExtra3 ? { extra3: pendingExtra3 } : {}),
        };

        const candidates = await DashboardAction.find({
            ...identity,
            comment: { $not: /^module-bar-share:/ },
        })
            .select('_id status extra3 assignedTo updatedAt')
            .sort({ updatedAt: -1 })
            .lean();
        const pool = requestType === 'Vehicle Service Request' && !lockedExtra3
            ? candidates.filter((row) => !isAdminTrack(row))
            : candidates;
        const target = pickActivityRow(pool);
        let keptId = target?._id || null;

        if (keptId) {
            const previousAssigneeId = String(target.assignedTo || "");
            const assigneeChanged = previousAssigneeId !== String(actualAssignedTo);
            const revived = target.status !== "Pending" && target.status !== "On Hold";
            const stampNewRequest = revived || refreshRequestedDate === true;
            await DashboardAction.findByIdAndUpdate(keptId, {
                $set: stampNewRequest
                    ? { ...updateDoc, requestedDate: new Date() }
                    : updateDoc,
            });
            if (assigneeChanged || revived) {
                await followActivityAssignee(keptId, assignee, actualAssignedTo, {
                    reopen: true,
                    requestType,
                    previousAssigneeId: assigneeChanged ? previousAssigneeId : "",
                });
            }
        } else {
            const created = await DashboardAction.create({
                ...updateDoc,
                requestedDate: new Date(),
            });
            keptId = created?._id || null;
        }

        const duplicateFilter = {
            ...identity,
            ...(keptId ? { _id: { $ne: keptId } } : {}),
            status: "Pending",
            comment: { $not: /^module-bar-share:/ },
            ...(requestType === "Vehicle Service Request" && !lockedExtra3
                ? { extra3: { $not: { $regex: '"adminOfficerServiceTrack"\\s*:\\s*true', $options: "i" } } }
                : {}),
        };
        let duplicateTaskIds = [];
        if (isLeaveAttendanceTaskType(requestType)) {
            const duplicates = await DashboardAction.find(duplicateFilter).select("_id").lean();
            duplicateTaskIds = duplicates.map((row) => row._id);
        }
        await DashboardAction.updateMany(
            duplicateFilter,
            {
                $set: {
                    status: "Dismissed",
                    actionedDate: new Date(),
                    comment: "Closed: this activity already has one task",
                },
            },
        );
        if (duplicateTaskIds.length) {
            await completeOwnRequestTasks(duplicateTaskIds, "Dismissed");
        }

        if (keptId && isLeaveAttendanceTaskType(requestType)) {
            const fresh = await DashboardAction.findById(keptId);
            await ensureOwnRequestTask(fresh, assignee);
        }
        if (keptId && (employeeWorkflowType(requestType) || requestType === "Vehicle Service Request" || purchaserWorkflow(requestType))) {
            const fresh = await DashboardAction.findById(keptId);
            if (fresh && ["Pending", "On Hold"].includes(String(fresh.status || ""))) {
                await ensureEmployeeWorkflowTask(fresh, assignee, requestedByName, {
                    forceWorkflow: requestType === "Vehicle Service Request" || purchaserWorkflow(requestType),
                    lockRequester: fineInboxType || purchaserWorkflow(requestType) || requestType === "Inventory Bill Draft",
                });
            }
        }
        if (keptId) {
            await ensureOpenNoticeTasks([{ _id: keptId, ...updateDoc }]).catch((error) => {
                console.warn("[notice task]", error?.message || error);
            });
        }

    } catch (error) {
        console.error(`[syncDashboardAction] Failed to sync ${data.requestType}:`, error);
    }
};

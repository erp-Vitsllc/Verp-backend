import { taskAssignmentEmail } from "./taskAssignmentEmail.js";

/**
 * Mail for the assignee when an admin super user deletes their task.
 * The task is already gone, so this message has no open link.
 */
export function adminDeletedTaskEmail({
    assigneeName = "",
    taskName = "",
    taskNumber = "",
    description = "",
    actorName = "",
} = {}) {
    return taskAssignmentEmail({
        action: "deleted",
        taskName,
        taskNumber,
        description: "",
        createdBy: actorName,
        assignedBy: actorName,
        assignedTo: assigneeName,
        actorName,
        recipientName: assigneeName,
        remarks: actorName
            ? `${actorName} deleted this task. You no longer need to work on it.`
            : "This task was deleted. You no longer need to work on it.",
        requiredAction: actorName
            ? `${actorName} deleted this task. You no longer need to work on it.`
            : "This task was deleted. You no longer need to work on it.",
    });
}

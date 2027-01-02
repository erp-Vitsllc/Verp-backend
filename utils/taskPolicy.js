/** Task Manager policy: type rules for close, delete, reassignment, and overdue. */

export function policyTaskType(value) {
    const text = String(value || "").trim();
    if (text === "Work Flow Task") return "Workflow Task";
    return text;
}

export function isAutoClosedTaskType(value) {
    const type = policyTaskType(value);
    return type === "System Task" || type === "Workflow Task" || type === "Project Task";
}

export function isGeneralPolicyTask(value) {
    return policyTaskType(value) === "General Task";
}

/** System, workflow, and project tasks close from the ERP record, not from Task Manager. */
export function taskAllowsManualClose(value) {
    return isGeneralPolicyTask(value);
}

/** System tasks and their history stay. Other types are not deleted from Task Manager either, except a general task the owner still holds. */
export function taskAllowsDelete(value) {
    return isGeneralPolicyTask(value);
}

/** Workflow and project assignees follow the ERP workflow. System and general tasks may be reassigned. */
export function taskAllowsManualReassign(value) {
    const type = policyTaskType(value);
    return type === "System Task" || type === "General Task";
}

/** System tasks keep the ERP due date. Every other task type can change it. */
export function taskAllowsDateChange(value) {
    const type = policyTaskType(value);
    return Boolean(type) && type !== "System Task";
}

export function dueDatePassed(dueDate, todayKey) {
    if (!dueDate || !todayKey) return false;
    const due = dueDate instanceof Date ? dueDate : new Date(dueDate);
    if (Number.isNaN(due.getTime())) return false;
    const key = new Intl.DateTimeFormat("en-CA", {
        timeZone: "Asia/Dubai",
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
    }).format(due);
    return key < String(todayKey);
}

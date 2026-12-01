/**
 * Notices that stay on email, WhatsApp, or the bell only.
 * A row of one of these types does not become a Task Manager task.
 */

const EXCLUDED_REQUEST_TYPES = new Set([
    "birthday wish",
    "birthdaywish",
    "salary process reminder",
    "salaryprocessreminder",
    "salarymonthapproved",
    "salary slip",
    "salaryslip",
    "fine approved",
    "fineapproved",
    "loan approved",
    "loanapproved",
    "advance approved",
    "advanceapproved",
    "tools handover report",
    "toolshandoverreport",
    "tools monthly report",
    "toolsmonthlyreport",
    "vehicle handover",
    "vehiclehandover",
    "card deleted progress",
    "asset reassign",
    "asset retention",
    "advance",
    "loan request",
    "loan/advance",
    "task manager",
]);

export function noticeSkipsTaskManager(requestType) {
    const type = String(requestType || "").trim().toLowerCase();
    if (!type) return false;
    if (EXCLUDED_REQUEST_TYPES.has(type)) return true;
    return /^work order mr \d+$/.test(type);
}

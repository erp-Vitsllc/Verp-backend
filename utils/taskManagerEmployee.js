export const TASK_MANAGER_ASSIGNEE_MESSAGE =
    "Select an ERP web user who has a company email address.";

export function taskManagerCompanyEmail(employee) {
    return String(employee?.companyEmail || "").trim();
}

export function isTaskManagerWebEmployee(employee) {
    return employee?.loginThrough?.web === true && Boolean(taskManagerCompanyEmail(employee));
}

export const TASK_MANAGER_WEB_EMPLOYEE_QUERY = {
    employeeId: { $ne: "VEGA-HR-0000" },
    status: { $ne: "Left User" },
    profileStatus: "active",
    "loginThrough.web": true,
    companyEmail: { $exists: true, $nin: [null, ""] },
};

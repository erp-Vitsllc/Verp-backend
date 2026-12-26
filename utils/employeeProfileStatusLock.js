const LEFT_USER_STATUS = "Left User";

function isLeftUserEmployee(employee = {}) {
    return String(employee?.status || "").trim() === LEFT_USER_STATUS;
}

/** True once HR has fully activated this profile — profileStatus must never return to inactive. */
export function hasEmployeeProfileEverBeenActivated(employee = {}) {
    const profileStatus = String(employee?.profileStatus || "").toLowerCase();
    if (profileStatus === "active") return true;

    const profileApprovalStatus = String(employee?.profileApprovalStatus || "").toLowerCase();
    if (profileApprovalStatus === "active") return true;

    const workflow = Array.isArray(employee?.profileWorkflow) ? employee.profileWorkflow : [];
    return workflow.some((step) => String(step?.status || "").toLowerCase() === "active");
}

/** Use when writing profileStatus — blocks demotion to inactive after first activation. */
export function resolveEmployeeProfileStatusWrite(employee = {}, requestedStatus = "inactive") {
    if (isLeftUserEmployee(employee)) return "inactive";
    const requested = String(requestedStatus || "").toLowerCase();
    if (requested === "inactive" && hasEmployeeProfileEverBeenActivated(employee)) {
        return "active";
    }
    return requestedStatus;
}

/** API/list/detail: Left User is inactive; otherwise once activated, always expose profileStatus as active. */
export function normalizeEmployeeProfileStatusForApi(employee = {}) {
    if (!employee || typeof employee !== "object") return employee;
    if (isLeftUserEmployee(employee)) {
        employee.profileStatus = "inactive";
        return employee;
    }
    if (hasEmployeeProfileEverBeenActivated(employee)) {
        employee.profileStatus = "active";
    }
    return employee;
}

export function employeeProfileStatusNeedsRepair(employee = {}) {
    if (isLeftUserEmployee(employee)) {
        return String(employee?.profileStatus || "").toLowerCase() !== "inactive";
    }
    return (
        hasEmployeeProfileEverBeenActivated(employee) &&
        String(employee?.profileStatus || "").toLowerCase() !== "active"
    );
}

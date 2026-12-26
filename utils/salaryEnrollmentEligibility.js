import EmployeeBasic from "../models/EmployeeBasic.js";
import SalaryEnrollment from "../models/SalaryEnrollment.js";
import SalaryHistoricalProfile from "../models/SalaryHistoricalProfile.js";
import {
    PROFILE_COMPLETION_EMPLOYEE_SELECT,
    profileCompletionPercentages,
} from "./scanIncompleteMandatoryProfiles.js";

export const SALARY_ENROLL_PROFILE_MESSAGE =
    "Payroll enrollment requires a 100% complete profile with Active status.";

export function salaryEnrollmentEmployeeKey(employeeId) {
    return String(employeeId || "")
        .trim()
        .replace(/\s+/g, "")
        .toUpperCase();
}

export function isSalaryEnrollmentProfileActive(employee) {
    return String(employee?.profileStatus || "").trim().toLowerCase() === "active";
}

/** Ready to start payroll enrollment: profile status Active and completion at 100%. */
export function salaryEnrollmentProfileGate(employee, percentage) {
    if (!isSalaryEnrollmentProfileActive(employee)) {
        return { eligible: false, message: SALARY_ENROLL_PROFILE_MESSAGE };
    }
    if (!Number.isFinite(Number(percentage)) || Number(percentage) < 100) {
        return { eligible: false, message: SALARY_ENROLL_PROFILE_MESSAGE };
    }
    return { eligible: true, message: "" };
}

export async function eligibleSalaryEnrollmentKeys(employees) {
    const active = (employees || []).filter(
        (emp) => emp?.employeeId && isSalaryEnrollmentProfileActive(emp),
    );
    const percentages = await profileCompletionPercentages(active);
    const keys = new Set();
    for (const emp of active) {
        const key = salaryEnrollmentEmployeeKey(emp.employeeId);
        if (salaryEnrollmentProfileGate(emp, percentages.get(key)).eligible) keys.add(key);
    }
    return keys;
}

export async function employeeAlreadySalaryEnrolled(employeeId) {
    const id = String(employeeId || "").trim();
    if (!id) return false;
    const [enrollment, profile] = await Promise.all([
        SalaryEnrollment.findOne({ employeeId: id }).select("_id").lean(),
        SalaryHistoricalProfile.findOne({ employeeId: id }).select("workflowStatus status").lean(),
    ]);
    if (enrollment) return true;
    return String(profile?.workflowStatus || "") === "locked" || profile?.status === "created";
}

export async function assertSalaryEnrollmentProfileReady(employeeId) {
    const id = String(employeeId || "").trim();
    const employee = await EmployeeBasic.findOne({ employeeId: id })
        .select(PROFILE_COMPLETION_EMPLOYEE_SELECT)
        .lean();
    if (!employee) {
        const err = new Error("Employee not found.");
        err.statusCode = 404;
        throw err;
    }
    const percentages = await profileCompletionPercentages([employee]);
    const gate = salaryEnrollmentProfileGate(
        employee,
        percentages.get(salaryEnrollmentEmployeeKey(employee.employeeId)),
    );
    if (!gate.eligible) {
        const err = new Error(gate.message);
        err.statusCode = 400;
        throw err;
    }
    return employee;
}

/** Unenrolled employees can open payroll enrollment only when the profile gate passes. */
export async function assertCanOpenSalaryEnrollment(employeeId) {
    if (await employeeAlreadySalaryEnrolled(employeeId)) return;
    await assertSalaryEnrollmentProfileReady(employeeId);
}

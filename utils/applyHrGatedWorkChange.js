import EmployeeBasic from "../models/EmployeeBasic.js";
import { applyEmployeeReturnFromLeftUser } from "./applyEmployeeLeftUserStatus.js";
import { applyQueuedAttendanceSuspension } from "./attendanceSuspension.js";
import {
    closeAttendanceSuspensionDashboardTasks,
    closeLeftUserDashboardTasks,
} from "./employeeLeftUserWorkflow.js";

/**
 * Apply an attendance-suspension or Left User return row.
 * Returns true when this change was handled and must not also be saved as a normal card.
 */
export async function applyHrGatedWorkChange(employeeId, change, { employeeMongoId, actionedBy } = {}) {
    const section = String(change?.section || "").toLowerCase();
    if (section === "attendancesuspension") {
        await applyQueuedAttendanceSuspension(employeeId, change?.proposedData);
        try {
            await closeAttendanceSuspensionDashboardTasks({
                employeeMongoId,
                status: "Approved",
                actionedBy,
            });
        } catch (syncErr) {
            console.error("[applyHrGatedWorkChange] attendance dashboard sync:", syncErr);
        }
        return true;
    }
    if (section === "leftuserreturn") {
        const basicDoc = await EmployeeBasic.findOne({ employeeId });
        if (basicDoc) await applyEmployeeReturnFromLeftUser(basicDoc);
        try {
            await closeLeftUserDashboardTasks({
                employeeMongoId,
                status: "Approved",
                actionedBy,
            });
        } catch (syncErr) {
            console.error("[applyHrGatedWorkChange] Left User return dashboard sync:", syncErr);
        }
        return true;
    }
    return false;
}

import { hasPermission, isUserAdministrator } from "../services/permissionService.js";
import { isRequestUserDesignatedFlowchartHr } from "./isDesignatedFlowchartHr.js";
import { isJwtSystemSuperUser } from "./systemSuperUser.js";

/** Work Details card on the group permission page. */
const WORK_DETAILS_EDIT_MODULE = "hrm_employees_view_work_employee";
/** Digital Signature row — the work-details save route still checks this edit flag. */
const WORK_DETAILS_LEGACY_EDIT_MODULE = "hrm_employees_view_work";
const ATTENDANCE_SUSPEND_MODULE = "hrm_employees_view_work_attendance_suspend";
const LEFT_USER_MODULE = "hrm_employees_view_work_left_user";

async function isPortalAdmin(req) {
    if (isJwtSystemSuperUser(req?.user)) return true;
    if (!req?.user?.id) return false;
    return isUserAdministrator(req.user.id);
}

async function hasEdit(req, moduleId) {
    if (!req?.user?.id) return false;
    return hasPermission(req.user.id, moduleId, "edit");
}

/** Work Details edit on the permission page (either work-details row). */
export async function canEditWorkDetails(req) {
    if (await isPortalAdmin(req)) return true;
    if (await isRequestUserDesignatedFlowchartHr(req)) return true;
    return (
        (await hasEdit(req, WORK_DETAILS_EDIT_MODULE)) ||
        (await hasEdit(req, WORK_DETAILS_LEGACY_EDIT_MODULE))
    );
}

/**
 * Set or clear attendance suspension.
 * Work Details edit grants this. The Attendance Suspend row grants it on its own.
 */
export async function canRequestAttendanceSuspension(req) {
    if (await canEditWorkDetails(req)) return true;
    return hasEdit(req, ATTENDANCE_SUSPEND_MODULE);
}

/**
 * Set Left User, or update it (return to Probation).
 * Work Details edit grants this. The Left User row grants it on its own.
 */
export async function canRequestLeftUserChange(req) {
    if (await canEditWorkDetails(req)) return true;
    return hasEdit(req, LEFT_USER_MODULE);
}

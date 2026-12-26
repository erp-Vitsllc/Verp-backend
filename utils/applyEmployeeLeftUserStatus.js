import User from "../models/User.js";
import RefreshToken from "../models/RefreshToken.js";
import { archiveEmployeeProfileForLeftUserReturn } from "./archiveEmployeeProfileForLeftUserReturn.js";

export const LEFT_USER_STATUS = "Left User";

/** Default employee list / counts exclude Left User unless explicitly filtered. */
export function buildEmployeeListStatusMatch(statusQuery) {
    const status = statusQuery ? String(statusQuery).trim() : "";
    if (status === LEFT_USER_STATUS) return { status: LEFT_USER_STATUS };
    if (status) return { status };
    return { status: { $ne: LEFT_USER_STATUS } };
}

export function isLeftUserStatus(value) {
    return String(value || "").trim() === LEFT_USER_STATUS;
}

/** Active employees only — Left User and inactive/rejected profiles receive no notifications. */
export function isEmployeeActiveForNotifications(emp) {
    if (!emp) return false;
    if (isLeftUserStatus(emp.status)) return false;
    const profileStatus = String(emp.profileStatus || "").trim().toLowerCase();
    if (profileStatus === "inactive" || profileStatus === "rejected") return false;
    return true;
}

const LEFT_USER_PENDING_NOTIFICATION_TYPES = [
    "Employee Document Expiry Reminder",
    "Document Expiry Reminder",
    "Probation Change",
    "Left User Request",
    "Profile Activation",
    "Profile Incomplete",
    "Profile HR Submit Reminder",
    "Notice Request",
    "Employee Document Not Renew",
    "Loan",
    "Reward",
    "Fine",
    "Group Fine Request",
];

/** Deactivate the linked ERP user so Left User cannot sign in and the email can be reused. */
export async function deactivateLinkedUserForLeftEmployee(employeeId) {
    const linkedUser = await User.findOne({ employeeId }).select(
        "_id status enablePortalAccess mobileSessionVersion",
    );
    if (!linkedUser) return null;

    const alreadyInactive = String(linkedUser.status || "") === "Inactive";
    if (alreadyInactive && linkedUser.enablePortalAccess === false) return linkedUser;

    linkedUser.status = "Inactive";
    linkedUser.enablePortalAccess = false;
    if (!alreadyInactive) {
        linkedUser.mobileSessionVersion = (Number(linkedUser.mobileSessionVersion) || 0) + 1;
    }
    await linkedUser.save();
    await RefreshToken.deleteMany({ userId: linkedUser._id });
    return linkedUser;
}

/** Apply Left User work status, mark the profile inactive, and deactivate the linked user. */
export async function applyEmployeeLeftUserStatus(employeeDoc) {
    if (!employeeDoc?.employeeId) return;

    employeeDoc.status = LEFT_USER_STATUS;
    employeeDoc.enablePortalAccess = false;
    employeeDoc.profileStatus = "inactive";
    await employeeDoc.save();

    await deactivateLinkedUserForLeftEmployee(employeeDoc.employeeId);

    const DashboardAction = (await import("../models/DashboardAction.js")).default;
    const { clearIncompleteMandatoryProfileCache } = await import("./scanIncompleteMandatoryProfiles.js");
    const { closeLeftUserProfileUpkeep, completeTasksForSourceActions } = await import("./leftUserProfileUpkeep.js");
    clearIncompleteMandatoryProfileCache();
    const employeeObjectId = employeeDoc._id;
    const employeeHumanId = employeeDoc.employeeId;

    const pendingFilter = {
        status: "Pending",
        $or: [
            { requestId: employeeObjectId },
            { subjectEmployeeId: employeeHumanId },
            {
                assignedTo: employeeObjectId,
                requestType: { $in: LEFT_USER_PENDING_NOTIFICATION_TYPES },
            },
            {
                assignedToEmpId: employeeHumanId,
                requestType: { $in: LEFT_USER_PENDING_NOTIFICATION_TYPES },
            },
            {
                requestId: employeeObjectId,
                requestType: { $in: ["Employee Document Expiry Reminder", "Document Expiry Reminder"] },
            },
        ],
    };
    const doomed = await DashboardAction.find(pendingFilter).select("_id").lean();
    await completeTasksForSourceActions(doomed.map((row) => row._id));
    await DashboardAction.deleteMany(pendingFilter);
    await closeLeftUserProfileUpkeep({
        employeeIds: [employeeObjectId, employeeHumanId].filter(Boolean),
    });
}

const PROBATION_RETURN_MONTHS = 6;

/** Reset activation state so returned Left User profiles rebuild like a new joiner. */
function resetEmployeeProfileForLeftUserReturn(employeeDoc) {
    employeeDoc.profileStatus = "inactive";
    employeeDoc.profileApprovalStatus = "draft";
    employeeDoc.profileSubmittedTo = null;
    employeeDoc.profileActivationSubmittedBy = null;
    employeeDoc.profileActivationDraftEditor = null;
    employeeDoc.profileWorkflow = [];
    employeeDoc.profileActivationHold = undefined;
    employeeDoc.noticeRequest = undefined;
    employeeDoc.contractJoiningDate = null;
    employeeDoc.enablePortalAccess = false;
    employeeDoc.markModified("profileWorkflow");
}

/** Admin-only: return Left User to Probation — archive prior data (keep valid-expiry docs live), inactive profile. */
export async function applyEmployeeReturnFromLeftUser(employeeDoc) {
    if (!employeeDoc?.employeeId) return;
    if (!isLeftUserStatus(employeeDoc.status)) return;

    await archiveEmployeeProfileForLeftUserReturn(employeeDoc);

    const todayStr = new Date().toISOString().split("T")[0];
    employeeDoc.status = "Probation";
    employeeDoc.probationPeriod = PROBATION_RETURN_MONTHS;
    employeeDoc.dateOfJoining = todayStr;

    resetEmployeeProfileForLeftUserReturn(employeeDoc);

    await employeeDoc.save();

    await User.findOneAndUpdate(
        { employeeId: employeeDoc.employeeId },
        { $set: { enablePortalAccess: false } },
    );
}

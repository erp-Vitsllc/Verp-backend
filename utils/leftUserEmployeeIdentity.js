import EmployeeBasic from "../models/EmployeeBasic.js";
import { LEFT_USER_STATUS } from "./applyEmployeeLeftUserStatus.js";

function normalizeEmail(email) {
    return String(email || "").trim().toLowerCase();
}

export function reservedEmailForLeftUser(employeeId) {
    return `left.${String(employeeId || "").trim().toLowerCase()}@released.verp.local`;
}

export function isLeftUserEmployeeStatus(status) {
    return String(status || "").trim() === LEFT_USER_STATUS;
}

/**
 * Current employees still own their login email.
 * A Left User profile does not, so a new employee can take that email.
 */
export async function resolveEmployeeEmailConflicts({
    email,
    excludeEmployeeId = "",
} = {}) {
    const nextEmail = normalizeEmail(email);
    if (!nextEmail) return { conflict: false };

    const matches = await EmployeeBasic.find({
        email: nextEmail,
        ...(excludeEmployeeId ? { employeeId: { $ne: excludeEmployeeId } } : {}),
    }).select("_id employeeId email status");

    const activeMatches = matches.filter((match) => !isLeftUserEmployeeStatus(match.status));
    if (activeMatches.length) {
        return { conflict: true, message: "Email already exists" };
    }

    for (const match of matches) {
        if (!isLeftUserEmployeeStatus(match.status)) continue;
        await EmployeeBasic.updateOne(
            { _id: match._id, status: LEFT_USER_STATUS },
            { $set: { email: reservedEmailForLeftUser(match.employeeId) } },
        );
    }

    return { conflict: false };
}

import User from "../models/User.js";

/** User profiles use Deactivate, which stores status Inactive. */
export const DEACTIVATED_USER_STATUS = "Inactive";

export function isDeactivatedUserStatus(status) {
    return String(status || "").trim() === DEACTIVATED_USER_STATUS;
}

export function reservedEmailForDeactivatedUser(userId) {
    return `deactivated.${String(userId)}@released.verp.local`;
}

export function reservedUsernameForDeactivatedUser(userId) {
    return `deactivated_${String(userId)}`;
}

function normalizeEmail(email) {
    return String(email || "").trim().toLowerCase();
}

function normalizeUsername(username) {
    return String(username || "").trim();
}

function normalizeEmployeeId(employeeId) {
    return String(employeeId || "").trim();
}

/**
 * Active / locked / suspended users still own their login identity.
 * A deactivated profile does not, so a new user can take that email or username.
 */
export async function resolveUserIdentityConflicts({
    email,
    username,
    employeeId,
    excludeUserId = null,
} = {}) {
    const nextEmail = normalizeEmail(email);
    const nextUsername = normalizeUsername(username);
    const nextEmployeeId = normalizeEmployeeId(employeeId);
    const or = [];
    if (nextEmail) or.push({ email: nextEmail });
    if (nextUsername) or.push({ username: nextUsername });
    if (nextEmployeeId) or.push({ employeeId: nextEmployeeId });
    if (!or.length) return { field: null };

    const matches = await User.find({
        $or: or,
        ...(excludeUserId ? { _id: { $ne: excludeUserId } } : {}),
    });

    const activeMatches = matches.filter((match) => !isDeactivatedUserStatus(match.status));
    if (nextUsername && activeMatches.some((match) => normalizeUsername(match.username) === nextUsername)) {
        return { field: "username", message: "Username already exists" };
    }
    if (nextEmail && activeMatches.some((match) => normalizeEmail(match.email) === nextEmail)) {
        return { field: "email", message: "Email already exists" };
    }
    if (nextEmployeeId && activeMatches.some((match) => normalizeEmployeeId(match.employeeId) === nextEmployeeId)) {
        return { field: "employeeId", message: "This employee is already a user" };
    }

    for (const match of matches) {
        if (!isDeactivatedUserStatus(match.status)) continue;
        const updates = {};
        if (nextEmail && normalizeEmail(match.email) === nextEmail) {
            updates.email = reservedEmailForDeactivatedUser(match._id);
        }
        if (nextUsername && normalizeUsername(match.username) === nextUsername) {
            updates.username = reservedUsernameForDeactivatedUser(match._id);
        }
        if (nextEmployeeId && normalizeEmployeeId(match.employeeId) === nextEmployeeId) {
            updates.employeeId = null;
        }
        if (Object.keys(updates).length) {
            await User.updateOne({ _id: match._id, status: DEACTIVATED_USER_STATUS }, { $set: updates });
        }
    }

    return { field: null };
}

export async function findActiveUserByEmail(email) {
    const nextEmail = normalizeEmail(email);
    if (!nextEmail) return null;
    return User.findOne({
        email: nextEmail,
        status: { $ne: DEACTIVATED_USER_STATUS },
    }).lean();
}

import test from "node:test";
import assert from "node:assert/strict";
import {
    isDeactivatedUserStatus,
    reservedEmailForDeactivatedUser,
    reservedUsernameForDeactivatedUser,
} from "./deactivatedUserIdentity.js";

test("only Inactive user profiles count as deactivated", () => {
    assert.equal(isDeactivatedUserStatus("Inactive"), true);
    assert.equal(isDeactivatedUserStatus("Active"), false);
    assert.equal(isDeactivatedUserStatus("Locked"), false);
    assert.equal(isDeactivatedUserStatus("Suspended"), false);
});

test("released deactivated identity stays unique per user id", () => {
    assert.equal(
        reservedEmailForDeactivatedUser("abc123"),
        "deactivated.abc123@released.verp.local",
    );
    assert.equal(reservedUsernameForDeactivatedUser("abc123"), "deactivated_abc123");
});

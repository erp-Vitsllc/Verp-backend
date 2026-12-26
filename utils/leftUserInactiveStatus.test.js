import test from "node:test";
import assert from "node:assert/strict";
import {
    employeeProfileStatusNeedsRepair,
    normalizeEmployeeProfileStatusForApi,
    resolveEmployeeProfileStatusWrite,
} from "./employeeProfileStatusLock.js";
import { reservedEmailForLeftUser } from "./leftUserEmployeeIdentity.js";

test("Left User profile writes stay inactive after activation", () => {
    const leftUser = {
        status: "Left User",
        profileStatus: "active",
        profileApprovalStatus: "active",
        profileWorkflow: [{ status: "active" }],
    };
    assert.equal(resolveEmployeeProfileStatusWrite(leftUser, "inactive"), "inactive");
    assert.equal(employeeProfileStatusNeedsRepair(leftUser), true);

    const normalized = normalizeEmployeeProfileStatusForApi({ ...leftUser });
    assert.equal(normalized.profileStatus, "inactive");
});

test("an activated profile that has not left stays active", () => {
    const employee = {
        status: "Permanent",
        profileStatus: "inactive",
        profileApprovalStatus: "active",
    };
    assert.equal(resolveEmployeeProfileStatusWrite(employee, "inactive"), "active");
    assert.equal(employeeProfileStatusNeedsRepair(employee), true);
});

test("released Left User email stays unique per employee id", () => {
    assert.equal(
        reservedEmailForLeftUser("VEGA-HR-00037"),
        "left.vega-hr-00037@released.verp.local",
    );
});

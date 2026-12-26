import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
    SALARY_ENROLL_PROFILE_MESSAGE,
    salaryEnrollmentProfileGate,
} from "./salaryEnrollmentEligibility.js";

describe("salaryEnrollmentProfileGate", () => {
    it("allows payroll enrollment only for an Active profile at 100%", () => {
        assert.deepEqual(salaryEnrollmentProfileGate({ profileStatus: "active" }, 100), {
            eligible: true,
            message: "",
        });
    });

    it("blocks an incomplete profile even when status is Active", () => {
        assert.deepEqual(salaryEnrollmentProfileGate({ profileStatus: "Active" }, 99), {
            eligible: false,
            message: SALARY_ENROLL_PROFILE_MESSAGE,
        });
    });

    it("blocks a complete profile when status is not Active", () => {
        assert.equal(salaryEnrollmentProfileGate({ profileStatus: "inactive" }, 100).eligible, false);
        assert.equal(salaryEnrollmentProfileGate({ profileStatus: "" }, 100).eligible, false);
    });
});

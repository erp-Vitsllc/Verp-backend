import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { isTaskManagerWebEmployee } from "./taskManagerEmployee.js";

describe("task manager employee eligibility", () => {
    it("accepts an ERP web user with a company email", () => {
        assert.equal(isTaskManagerWebEmployee({
            loginThrough: { web: true },
            companyEmail: "person@company.com",
        }), true);
    });

    it("rejects a user without web access or a company email", () => {
        assert.equal(isTaskManagerWebEmployee({
            loginThrough: { web: false },
            companyEmail: "person@company.com",
        }), false);
        assert.equal(isTaskManagerWebEmployee({
            loginThrough: { web: true },
            companyEmail: "",
        }), false);
    });
});

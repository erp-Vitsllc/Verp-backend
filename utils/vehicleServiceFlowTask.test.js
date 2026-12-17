import assert from "node:assert/strict";
import test from "node:test";
import { decideVehicleServiceFlowRole, vehicleServiceStepDepartment } from "./vehicleServiceFlowTask.js";

test("the department follows the current step", () => {
    assert.equal(vehicleServiceStepDepartment("pending_hr"), "HR");
    assert.equal(vehicleServiceStepDepartment("pending_accounts"), "Accounts");
    assert.equal(vehicleServiceStepDepartment("pending_billing"), "Accounts");
    assert.equal(vehicleServiceStepDepartment("pending_admin_officer"), "Admin");
    assert.equal(vehicleServiceStepDepartment("scheduled_service"), "Admin");
    assert.equal(vehicleServiceStepDepartment(""), "");
});

test("a submitted service at HR approval is held by HR even when the remark stage is stale", () => {
    const role = decideVehicleServiceFlowRole(
        { requestStatus: "submitted", workflowStage: "pending" },
        { stage: "pending_hr" },
    );
    assert.equal(role, "hr");
});

test("each workflow stage maps to the employee who must act", () => {
    const submitted = { requestStatus: "submitted" };
    assert.equal(decideVehicleServiceFlowRole({ requestStatus: "pending" }, {}), "admin");
    assert.equal(
        decideVehicleServiceFlowRole(
            { requestStatus: "pending", awaitingResend: true, awaitingResendStep: "initiate" },
            {},
        ),
        "initiate",
    );
    assert.equal(decideVehicleServiceFlowRole(submitted, {}), "admin");
    assert.equal(decideVehicleServiceFlowRole({ oilServiceInitiatedAt: "2026-12-16T00:00:00.000Z" }, {}), "admin");
    assert.equal(decideVehicleServiceFlowRole(submitted, { stage: "pending_admin_officer" }), "admin");
    assert.equal(
        decideVehicleServiceFlowRole(
            { ...submitted, submittedByIsAdminOfficer: true },
            { stage: "pending_admin_officer" },
        ),
        "hr",
    );
    assert.equal(decideVehicleServiceFlowRole(submitted, { stage: "pending_hr" }), "hr");
    assert.equal(decideVehicleServiceFlowRole(submitted, { stage: "pending_accounts" }), "accounts");
    assert.equal(decideVehicleServiceFlowRole(submitted, { stage: "scheduled_service" }), "schedule");
    assert.equal(
        decideVehicleServiceFlowRole(
            { ...submitted, garageSubmittedAt: "2026-12-16T00:00:00.000Z" },
            { stage: "scheduled_service" },
        ),
        "complete",
    );
    assert.equal(decideVehicleServiceFlowRole(submitted, { stage: "pending_admin_return" }), "complete");
    assert.equal(decideVehicleServiceFlowRole(submitted, { stage: "pending_billing" }), "payment");
    assert.equal(decideVehicleServiceFlowRole(submitted, { stage: "complete" }), "done");
    assert.equal(decideVehicleServiceFlowRole(submitted, { stage: "billed" }), "done");
});

test("a rejection resend target wins over the previous stage", () => {
    const remark = {
        requestStatus: "submitted",
        workflowStage: "pending_hr",
        awaitingResend: true,
        awaitingResendStep: "initiate",
    };
    assert.equal(decideVehicleServiceFlowRole(remark, { stage: "pending" }), "initiate");
    assert.equal(
        decideVehicleServiceFlowRole(
            { ...remark, awaitingResendStep: "accounts", workflowStage: "pending_accounts" },
            { stage: "pending_hr" },
        ),
        "accounts",
    );
    assert.equal(
        decideVehicleServiceFlowRole(
            {
                requestStatus: "submitted",
                awaitingResend: true,
                awaitingResendStep: "complete",
                workflowStage: "scheduled_service",
            },
            { stage: "scheduled_service" },
        ),
        "complete",
    );
});

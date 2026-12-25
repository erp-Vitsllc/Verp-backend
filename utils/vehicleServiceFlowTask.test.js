import assert from "node:assert/strict";
import test from "node:test";
import {
    decideVehicleServiceFlowRole,
    focusedServiceNeedsApprovalEmailRetry,
    vehicleServiceStepDepartment,
} from "./vehicleServiceFlowTask.js";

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
    assert.equal(
        decideVehicleServiceFlowRole(
            { ...submitted, amountMode: "warranty", hrApprovedAt: "2026-12-21T07:10:00.000Z" },
            { stage: "scheduled_service" },
        ),
        "schedule",
    );
    assert.equal(
        decideVehicleServiceFlowRole(
            { ...submitted, amountMode: "warranty", hrApprovedAt: "2026-12-21T07:10:00.000Z" },
            { stage: "pending_accounts" },
        ),
        "schedule",
    );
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

function serviceAsset(stage, remark) {
    const service = {
        _id: "svc-1",
        remark: JSON.stringify(remark),
        workflowSnapshot: { stage, serviceRecordId: "svc-1" },
    };
    return {
        asset: {
            activeServiceWorkflow: { serviceRecordId: "svc-1", stage },
            services: { id: () => service },
        },
        service,
    };
}

test("a recent HR handoff retries when the HR approval mail stamp is missing", () => {
    const { asset, service } = serviceAsset("pending_hr", {
        requestStatus: "submitted",
        workflowStage: "pending_hr",
        adminOfficerAcceptedAt: new Date().toISOString(),
    });
    assert.equal(focusedServiceNeedsApprovalEmailRetry(asset, service), true);
});

test("a recent Accounts handoff retries when the Accounts approval mail stamp is missing", () => {
    const { asset, service } = serviceAsset("pending_accounts", {
        requestStatus: "submitted",
        workflowStage: "pending_accounts",
        hrApprovedAt: new Date().toISOString(),
    });
    assert.equal(focusedServiceNeedsApprovalEmailRetry(asset, service), true);
});

test("an already stamped approval step does not retry the mail", () => {
    const hr = serviceAsset("pending_hr", {
        requestStatus: "submitted",
        workflowStage: "pending_hr",
        adminOfficerAcceptedAt: new Date().toISOString(),
        hrApprovalEmailAt: new Date().toISOString(),
    });
    const accounts = serviceAsset("pending_accounts", {
        requestStatus: "submitted",
        workflowStage: "pending_accounts",
        hrApprovedAt: new Date().toISOString(),
        accountsApprovalEmailAt: new Date().toISOString(),
    });
    assert.equal(focusedServiceNeedsApprovalEmailRetry(hr.asset, hr.service), false);
    assert.equal(focusedServiceNeedsApprovalEmailRetry(accounts.asset, accounts.service), false);
});

test("an old waiting HR step does not retry the approval mail", () => {
    const { asset, service } = serviceAsset("pending_hr", {
        requestStatus: "submitted",
        workflowStage: "pending_hr",
        assignmentSubmittedAt: "2026-08-18T06:24:22.889Z",
    });
    assert.equal(focusedServiceNeedsApprovalEmailRetry(asset, service), false);
});

test("a recent warranty HR approval retries the missing schedule mail", () => {
    const { asset, service } = serviceAsset("scheduled_service", {
        requestStatus: "submitted",
        workflowStage: "scheduled_service",
        amountMode: "warranty",
        hrApprovedAt: new Date().toISOString(),
        hrScheduleApprovedAt: new Date().toISOString(),
    });
    assert.equal(focusedServiceNeedsApprovalEmailRetry(asset, service), true);
});

test("a recent Accounts approval retries the missing schedule mail", () => {
    const { asset, service } = serviceAsset("scheduled_service", {
        requestStatus: "submitted",
        workflowStage: "scheduled_service",
        accountsQuoteApprovedAt: new Date().toISOString(),
    });
    assert.equal(focusedServiceNeedsApprovalEmailRetry(asset, service), true);
});

test("an already stamped schedule step does not retry the mail", () => {
    const { asset, service } = serviceAsset("scheduled_service", {
        requestStatus: "submitted",
        workflowStage: "scheduled_service",
        accountsQuoteApprovedAt: new Date().toISOString(),
        scheduleEmailAt: new Date().toISOString(),
    });
    assert.equal(focusedServiceNeedsApprovalEmailRetry(asset, service), false);
});

test("a recent Complete Service step retries the missing owner schedule mail", () => {
    const { asset, service } = serviceAsset("scheduled_service", {
        requestStatus: "submitted",
        workflowStage: "scheduled_service",
        garageSubmittedAt: new Date().toISOString(),
        serviceScheduleCompletedAt: new Date().toISOString(),
    });
    assert.equal(focusedServiceNeedsApprovalEmailRetry(asset, service), true);
});

test("an already stamped Complete Service step does not retry the owner schedule mail", () => {
    const { asset, service } = serviceAsset("scheduled_service", {
        requestStatus: "submitted",
        workflowStage: "scheduled_service",
        garageSubmittedAt: new Date().toISOString(),
        serviceScheduleCompletedAt: new Date().toISOString(),
        scheduledOwnerEmailAt: new Date().toISOString(),
    });
    assert.equal(focusedServiceNeedsApprovalEmailRetry(asset, service), false);
});

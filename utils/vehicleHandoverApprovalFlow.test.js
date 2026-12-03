import test from "node:test";
import assert from "node:assert/strict";
import {
    clearStoredVehicleHandoverFlow,
    fleetHandoverHistoryStillNeedsNotice,
} from "./vehicleHandoverApprovalFlow.js";

test("an approved handover does not stay on the HR bell", () => {
    assert.equal(
        fleetHandoverHistoryStillNeedsNotice({
            action: "Accepted",
            details: { handoverLifecycleStatus: "approved", handoverHrApprovedAt: "2026-07-25" },
        }),
        false,
    );
    assert.equal(
        fleetHandoverHistoryStillNeedsNotice({
            action: "Rejected",
            details: { handoverLifecycleStatus: "rejected" },
        }),
        false,
    );
    assert.equal(
        fleetHandoverHistoryStillNeedsNotice({
            action: "Accepted",
            details: { handoverLifecycleStatus: "approved", hrApprovalSkipped: true },
        }),
        false,
    );
});

test("a handover still waiting on HR keeps its notice", () => {
    assert.equal(
        fleetHandoverHistoryStillNeedsNotice({
            action: "Assigned",
            details: { handoverLifecycleStatus: "accepted" },
        }),
        true,
    );
    assert.equal(
        fleetHandoverHistoryStillNeedsNotice({
            action: "Assigned",
            details: { handoverLifecycleStatus: "pending" },
        }),
        true,
    );
});

test("clearing the HR wait marks the mixed field so the save sticks", () => {
    const marked = [];
    const item = {
        pendingActionDetails: {
            vehicleHandoverFlow: { stage: "hr", historyId: "abc" },
            other: true,
        },
        markModified(path) {
            marked.push(path);
        },
    };
    assert.equal(clearStoredVehicleHandoverFlow(item), true);
    assert.equal(item.pendingActionDetails.vehicleHandoverFlow, undefined);
    assert.equal(item.pendingActionDetails.other, true);
    assert.deepEqual(marked, ["pendingActionDetails"]);
});

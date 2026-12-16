import test from "node:test";
import assert from "node:assert/strict";
import {
    activityTaskKey,
    dismissedMomRowShouldReopen,
    chooseKeptDuplicate,
    documentTaskLabel,
    duplicateOverlayShouldClose,
    keepActivityCopy,
    pickActivityRow,
    pickVehicleServiceHandoffRow,
} from "./taskDuplicateKey.js";

test("fuel limit and fuel close stay two tasks for the same admin officer", () => {
    const adminId = "674a1b2c3d4e5f6789012345";
    const limit = {
        requestType: "Vehicle Access Fuel Reminder",
        requestId: adminId,
        extra1: "2 vehicles have to add December 2026 monthly limit",
        extra3: JSON.stringify({ noticeKind: "monthly-limit", monthKey: "2026-12" }),
    };
    const close = {
        requestType: "Vehicle Access Fuel Reminder",
        requestId: adminId,
        extra1: "3 active vehicles have November 2026 fuel not closed",
        extra3: JSON.stringify({ noticeKind: "month-close", monthKey: "2026-11" }),
    };
    const limitKey = activityTaskKey(limit, { system: true });
    const closeKey = activityTaskKey(close, { system: true });
    assert.notEqual(limitKey, closeKey);
    assert.equal(limitKey, "system|Vehicle Access Fuel Reminder|fuel:monthly-limit:2026-12");
    assert.equal(closeKey, "system|Vehicle Access Fuel Reminder|fuel:month-close:2026-11");
    assert.equal(
        activityTaskKey({ ...limit, extra1: "1 vehicle has to add December 2026 monthly limit" }, { system: true }),
        limitKey,
    );
});

test("each vehicle day over the fuel limit keeps its own task", () => {
    const row = (vehicleId, date) => ({
        requestType: "Vehicle Excess Fuel Limit",
        requestId: vehicleId,
        extra1: "Raza excess fuel limit check",
        extra3: JSON.stringify({ date, monthKey: date.slice(0, 7) }),
    });
    const first = activityTaskKey(row("674a1b2c3d4e5f6789012345", "2026-12-06"), { system: true });
    const nextDay = activityTaskKey(row("674a1b2c3d4e5f6789012345", "2026-12-07"), { system: true });
    const otherVehicle = activityTaskKey(row("674a1b2c3d4e5f6789012346", "2026-12-06"), { system: true });
    assert.notEqual(first, nextDay);
    assert.notEqual(first, otherVehicle);
    assert.equal(first, "system|Vehicle Excess Fuel Limit|674a1b2c3d4e5f6789012345|excess:2026-12-06");
});

test("each weekend or holiday kilometer day keeps its own task", () => {
    const row = (vehicleId, date) => ({
        requestType: "Vehicle Off Day Km",
        requestId: vehicleId,
        extra1: "Raza weekend or holiday kilometer check",
        extra3: JSON.stringify({ date, monthKey: date.slice(0, 7) }),
    });
    const first = activityTaskKey(row("674a1b2c3d4e5f6789012345", "2026-12-06"), { system: true });
    const nextDay = activityTaskKey(row("674a1b2c3d4e5f6789012345", "2026-12-07"), { system: true });
    assert.notEqual(first, nextDay);
    assert.equal(first, "system|Vehicle Off Day Km|674a1b2c3d4e5f6789012345|off-day:2026-12-06");
});

test("each material request keeps its own task", () => {
    const row = (id) => ({
        requestType: "Work Order MR",
        requestId: "wo1",
        extra3: JSON.stringify({ mrSourceKey: id, path: "/mr" }),
    });
    assert.notEqual(activityTaskKey(row("boq")), activityTaskKey(row("update:0")));
    assert.equal(
        activityTaskKey({
            requestType: "Work Order MR",
            requestId: "wo1",
            extra3: JSON.stringify({ path: "/mr" }),
        }),
        "activity|Work Order MR|wo1",
    );
});

test("a MOM row closed as a duplicate of the approval notice can reopen", () => {
    const row = {
        requestType: "Work Order MOM",
        status: "Dismissed",
        comment: "Closed: this activity already has one task",
        extra3: JSON.stringify({ momRowId: "boq", path: "/mom" }),
    };
    assert.equal(dismissedMomRowShouldReopen(row), true);
    assert.equal(dismissedMomRowShouldReopen({ ...row, comment: "MOM task removed" }), false);
    assert.equal(dismissedMomRowShouldReopen({
        requestType: "Work Order MOM",
        status: "Dismissed",
        comment: "Closed: duplicate task",
        extra3: JSON.stringify({ path: "/mom" }),
    }), false);
});

test("each MOM row keeps its own task", () => {
    const row = (id) => ({
        requestType: "Work Order MOM",
        requestId: "wo1",
        extra3: JSON.stringify({ momRowId: id, path: "/mom" }),
    });
    assert.notEqual(activityTaskKey(row("a")), activityTaskKey(row("b")));
    assert.equal(
        activityTaskKey({
            requestType: "Work Order MOM",
            requestId: "wo1",
            extra3: JSON.stringify({ path: "/mom" }),
        }),
        "activity|Work Order MOM|wo1|mom:approval",
    );
    assert.notEqual(activityTaskKey(row("a")), activityTaskKey({
        requestType: "Work Order MOM",
        requestId: "wo1",
        extra3: JSON.stringify({ path: "/mom" }),
    }));
});

test("the same expiry document shares one label when only the date differs", () => {
    const fortuner = documentTaskLabel(
        "Expiry follow-up required: Mulkia (Registration) (Exp: 21/10/2026)",
    );
    const sameCard = documentTaskLabel(
        "Expiry follow-up required: Mulkia (Registration) (Exp: 02/10/2026)",
    );
    const insurance = documentTaskLabel(
        "Expiry follow-up required: Insurance Card (Exp: 21/10/2026)",
    );
    assert.equal(fortuner, "mulkia (registration)");
    assert.equal(sameCard, fortuner);
    assert.notEqual(insurance, fortuner);
});

test("a reassigned copy is the one task that stays", () => {
    const older = { _id: "a", requestedDate: "2026-10-14T00:00:00.000Z" };
    const newer = { _id: "b", requestedDate: "2026-10-15T00:00:00.000Z" };
    assert.equal(chooseKeptDuplicate([older, newer])._id, "b");
    assert.equal(
        chooseKeptDuplicate([older, newer], { reassignedIds: new Set(["a"]) })._id,
        "a",
    );
    assert.equal(
        chooseKeptDuplicate([older, newer], { preferId: "a" })._id,
        "a",
    );
});

const fortuner = {
    _id: "fortuner",
    status: "Pending",
    requestId: "asset-fortuner",
    assignedTo: "raseel",
    extra1: "Expiry follow-up required: Mulkia (Registration) (Exp: 15/10/2026)",
    extra2: "Fortuner (VEGA-VHCL-004)",
    day: "2026-10-15",
    hints: ["dubai l 87926", "fortuner"],
};
const corolla = {
    _id: "corolla",
    status: "Pending",
    requestId: "asset-corolla",
    assignedTo: "raseel",
    extra1: "Expiry follow-up required: Mulkia (Registration) (Exp: 16/10/2026)",
    extra2: "Corolla (VEGA-VHCL-002)",
    day: "2026-10-14",
    hints: ["dubai l 87856", "corolla"],
};

test("the task already shown for that request is not closed again", () => {
    assert.equal(duplicateOverlayShouldClose({
        overlay: {
            _id: "kept",
            status: "Pending",
            taskName: "Expiry follow-up required: Mulkia (Registration) (Exp: 21/10/2026)",
            assignee: "raseel",
            day: "2026-10-15",
        },
        source: { requestId: "asset-fortuner", extra1: fortuner.extra1 },
        liveActions: [fortuner, corolla],
        sourceIsLive: true,
        sourceKey: "system|expiry|asset-fortuner|mulkia (registration)",
        liveKeys: new Set(["system|expiry|asset-fortuner|mulkia (registration)"]),
    }), false);
});

test("two documents on one vehicle stay two reminder tasks", () => {
    const mulkia = {
        requestType: "Vehicle Document Expiry Reminder",
        requestId: "vehicle-1",
        extra1: "Expiry follow-up required: Mulkia (Registration) (Exp: 21/10/2026)",
    };
    const insurance = {
        ...mulkia,
        extra1: "Expiry follow-up required: Insurance Card (Exp: 21/10/2026)",
    };
    assert.notEqual(
        activityTaskKey(mulkia, { system: true }),
        activityTaskKey(insurance, { system: true }),
    );
});

test("one fine, loan, or advance keeps every approval on the same task", () => {
    const hr = {
        requestType: "Loan",
        requestId: "loan-1",
        assignedTo: "hr",
        subjectName: "Zeeshan Muhammad",
        extra1: "AED 5000",
        status: "Approved",
    };
    const payment = {
        requestType: "Loan",
        requestId: "loan-1",
        assignedTo: "accounts",
        subjectName: "Zeeshan Muhammad",
        extra1: "Pay to employee — Loan Pending Payment",
        status: "Pending",
    };
    const otherLoan = { ...payment, requestId: "loan-2", extra1: "AED 5000" };
    assert.equal(activityTaskKey(hr), activityTaskKey(payment));
    assert.notEqual(activityTaskKey(payment), activityTaskKey(otherLoan));

    const finePerson = { requestType: "Fine", requestId: "fine-a", fineBaseId: "FN-26-10", status: "Approved" };
    const fineCompany = { requestType: "Group Fine Request", requestId: "fine-b", fineBaseId: "FN-26-10", status: "Pending" };
    const otherFine = { requestType: "Fine", requestId: "fine-c", fineBaseId: "FN-26-11", status: "Pending" };
    assert.equal(activityTaskKey(finePerson), activityTaskKey(fineCompany));
    assert.notEqual(activityTaskKey(fineCompany), activityTaskKey(otherFine));

    const advanceHr = { requestType: "Loan", requestId: "adv-1", extra1: "AED 200", status: "Approved" };
    const advanceAccounts = { requestType: "Loan", requestId: "adv-1", extra1: "AED 200", assignedTo: "accounts", status: "Pending" };
    assert.equal(activityTaskKey(advanceHr), activityTaskKey(advanceAccounts));
});

test("each handover viewer keeps their own task", () => {
    const row = (role) => ({
        requestType: "Asset Assignment",
        requestId: "vehicle-1",
        extra3: JSON.stringify({
            isFleetVehicle: true,
            handoverViewerRole: role,
            historyId: "hist-1",
        }),
    });
    assert.notEqual(activityTaskKey(row("actor")), activityTaskKey(row("assigner")));
    assert.notEqual(activityTaskKey(row("actor")), activityTaskKey(row("adminOfficer")));
    assert.equal(activityTaskKey(row("actor")), activityTaskKey(row("actor")));
    assert.equal(
        activityTaskKey({ requestType: "Asset Assignment", requestId: "vehicle-1", extra3: "" }),
        "activity|Asset Assignment|vehicle-1",
    );
});

test("a second service or the admin track is its own task", () => {
    const service = (id, extra3) => ({
        requestType: "Vehicle Service Request",
        requestId: "vehicle-1",
        extra3,
        status: "Pending",
    });
    const hr = service("a", JSON.stringify({ serviceRecordId: "service-a" }));
    const accounts = service("a", JSON.stringify({ serviceRecordId: "service-a" }));
    const otherService = service("b", JSON.stringify({ serviceRecordId: "service-b" }));
    const adminTrack = service("track", JSON.stringify({ serviceRecordId: "service-a", adminOfficerServiceTrack: true }));
    assert.equal(activityTaskKey(hr), activityTaskKey(accounts));
    assert.notEqual(activityTaskKey(hr), activityTaskKey(otherService));
    assert.notEqual(activityTaskKey(hr), activityTaskKey(adminTrack));
    const returned = service("return", JSON.stringify({ serviceRecordId: "service-a", serviceRejectionReturn: true }));
    assert.notEqual(activityTaskKey(hr), activityTaskKey(returned));
});

test("vehicle services stay separate when the service id was not loaded", () => {
    const row = (id, label) => ({
        _id: id,
        requestType: "Vehicle Service Request",
        requestId: "vehicle-1",
        extra1: label,
        extra3: "",
        status: "Pending",
    });
    assert.notEqual(
        activityTaskKey(row("oil", "Oil Service pending with Raseel Muhammad — Initiate Service")),
        activityTaskKey(row("tire", "Tire Change pending with Raseel Muhammad — Initiate Service")),
    );
    assert.notEqual(
        activityTaskKey(row("oil", "Oil Service pending with Raseel Muhammad — Initiate Service")),
        activityTaskKey(row("accident", "Accident Repair pending with Raseel Muhammad — Initiate Service")),
    );
});

test("a later approver stays when an older step was reassigned", () => {
    const hr = { _id: "hr", assignedTo: "hr-user", requestedDate: "2026-10-01T00:00:00.000Z" };
    const accounts = { _id: "accounts", assignedTo: "accounts-user", requestedDate: "2026-10-20T00:00:00.000Z" };
    assert.equal(
        keepActivityCopy([hr, accounts], { reassignedIds: new Set(["hr"]) })._id,
        "accounts",
    );
    const olderCopy = { _id: "old", assignedTo: "hr-user", requestedDate: "2026-10-01T00:00:00.000Z" };
    const newerCopy = { _id: "new", assignedTo: "hr-user", requestedDate: "2026-10-20T00:00:00.000Z" };
    assert.equal(
        keepActivityCopy([olderCopy, newerCopy], { reassignedIds: new Set(["old"]) })._id,
        "old",
    );
});

test("the next approval continues the open task, not the hold notice", () => {
    const rows = [
        { _id: "hold", status: "On Hold", updatedAt: 3 },
        { _id: "approved", status: "Approved", updatedAt: 2 },
        { _id: "old", status: "Approved", updatedAt: 1 },
    ];
    assert.equal(pickActivityRow(rows)._id, "approved");
    assert.equal(pickActivityRow([{ _id: "open", status: "Pending" }, ...rows])._id, "open");
    assert.equal(pickActivityRow([{ _id: "paused", status: "On Hold" }])._id, "paused");
    assert.equal(pickActivityRow([{ _id: "sent-back", status: "Rejected" }])._id, "sent-back");
    assert.equal(pickActivityRow([
        { _id: "sent-back", status: "Rejected" },
        { _id: "open", status: "Pending" },
    ])._id, "open");
});

test("a second expiry row for the same vehicle is closed and the other vehicle stays", () => {
    const ghost = {
        _id: "ghost",
        status: "Pending",
        taskName: "Expiry follow-up required: Mulkia (Registration) (Exp: 21/10/2026)",
        description: "Fortuner (VEGA-VHCL-004)",
        assignee: "raseel",
        day: "2026-10-15",
    };
    assert.equal(duplicateOverlayShouldClose({
        overlay: ghost,
        liveActions: [fortuner, corolla],
    }), true);
    assert.equal(duplicateOverlayShouldClose({
        overlay: { ...ghost, description: "", day: "2026-10-15" },
        liveActions: [fortuner, corolla],
    }), true);
    assert.equal(duplicateOverlayShouldClose({
        overlay: { ...ghost, description: "Corolla (VEGA-VHCL-002)" },
        liveActions: [fortuner],
    }), false);
    assert.equal(duplicateOverlayShouldClose({
        overlay: ghost,
        source: { _id: "fortuner", requestId: "asset-fortuner" },
        liveActions: [fortuner, corolla],
        sourceIsLive: true,
    }), false);
    assert.equal(duplicateOverlayShouldClose({
        overlay: {
            ...ghost,
            description: "",
            taskName: "Expiry follow-up required: Insurance Card (Exp: 21/10/2026)",
        },
        liveActions: [fortuner, corolla],
    }), false);
    assert.equal(duplicateOverlayShouldClose({
        overlay: { ...ghost, description: "", day: "2026-10-15" },
        liveActions: [fortuner, { ...corolla, day: "2026-10-15" }],
    }), false);
    assert.equal(duplicateOverlayShouldClose({
        overlay: { _id: "old-copy", status: "Pending", taskName: "Workflow copy" },
        sourceIsLive: false,
        sourceKey: "system|expiry|asset-fortuner|mulkia (registration)",
        liveKeys: new Set(["system|expiry|asset-fortuner|mulkia (registration)"]),
        liveActions: [fortuner, corolla],
    }), true);
});

test("HR and Accounts move the service task that is still with Admin", () => {
    const serviceId = "svc-body";
    const flow = {
        _id: "flow",
        status: "Pending",
        assignedTo: "admin",
        extra3: JSON.stringify({ serviceRecordId: serviceId, serviceFlowTask: true }),
    };
    const accountsBell = {
        _id: "bell",
        status: "Pending",
        assignedTo: "accounts",
        extra3: JSON.stringify({ serviceRecordId: serviceId, serviceType: "Body Work" }),
    };
    const track = {
        _id: "track",
        status: "Pending",
        assignedTo: "admin",
        extra3: JSON.stringify({ serviceRecordId: serviceId, adminOfficerServiceTrack: true }),
    };
    const kept = pickVehicleServiceHandoffRow([track, accountsBell, flow], serviceId);
    assert.equal(kept._id, "flow");
    assert.equal(pickVehicleServiceHandoffRow([track], serviceId), null);
});

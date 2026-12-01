import assert from "node:assert/strict";
import test from "node:test";
import { viewerOwnsSharedBell } from "./sharedBellTask.js";

const hr = { _id: "hr-1", employeeId: "VEGA-HR-0001" };
const admin = { _id: "admin-1", employeeId: "VEGA-AD-0001" };
const accounts = { _id: "acc-1", employeeId: "VEGA-AC-0001" };
const viewer = { employeeObjectId: "hr-1", employeeId: "VEGA-HR-0001" };
const holders = { hr, admin, accounts, assetController: { _id: "ac-1", employeeId: "VEGA-AST-0001" } };

test("HR sees the fleet handover in My Task the same way the vehicle bell does", () => {
    const handover = {
        status: "Pending",
        requestType: "Asset Assignment",
        extra3: JSON.stringify({ isFleetVehicle: true, handoverViewerRole: "actor" }),
    };
    assert.equal(viewerOwnsSharedBell(viewer, handover, holders), true);
    assert.equal(viewerOwnsSharedBell(
        { employeeObjectId: "someone", employeeId: "E-2" },
        handover,
        holders,
    ), false);
    assert.equal(viewerOwnsSharedBell(viewer, {
        status: "Pending",
        requestType: "Asset Assignment",
        extra3: JSON.stringify({ isFleetVehicle: false }),
    }, holders), false);
});

test("admin and accounts see their service bells as their tasks", () => {
    assert.equal(viewerOwnsSharedBell(
        { employeeObjectId: "admin-1", employeeId: "VEGA-AD-0001" },
        {
            status: "Pending",
            requestType: "Vehicle Service Request",
            extra3: JSON.stringify({ adminOfficerServiceTrack: true }),
        },
        holders,
    ), true);
    assert.equal(viewerOwnsSharedBell(
        { employeeObjectId: "admin-1", employeeId: "VEGA-AD-0001" },
        {
            status: "Pending",
            requestType: "Vehicle Access Fuel Reminder",
            extra2: "2026-12",
        },
        holders,
    ), true);
    assert.equal(viewerOwnsSharedBell(
        { employeeObjectId: "acc-1", employeeId: "VEGA-AC-0001" },
        {
            status: "Pending",
            requestType: "Vehicle Service Request",
            extra1: "YARIS — Make Payment",
            extra3: JSON.stringify({ oilStage: "accounts_payment" }),
        },
        holders,
    ), true);
});

import test from "node:test";
import assert from "node:assert/strict";
import { statusShownOnList } from "./getTaskManagerNotifications.js";

test("a completed task stays completed on the list and the details page", () => {
    const shown = statusShownOnList({
        dashboardStatus: "Pending",
        requestType: "Auth Leave",
        requestedKey: "2026-10-10",
        todayKey: "2026-12-04",
        storedStatus: "Completed",
        closeRequest: {},
    });
    assert.equal(shown, "Completed");
});

test("a pending task keeps the same open status the list already uses", () => {
    const shown = statusShownOnList({
        dashboardStatus: "Pending",
        requestType: "Auth Leave",
        requestedKey: "2026-12-04",
        todayKey: "2026-12-04",
        storedStatus: "Pending",
        closeRequest: {},
    });
    assert.equal(shown, "Pending");
});

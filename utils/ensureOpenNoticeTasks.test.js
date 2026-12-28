import test from "node:test";
import assert from "node:assert/strict";
import { taskTypeForOpenNotice } from "./ensureOpenNoticeTasks.js";

test("a vehicle expiry reminder is a system task", () => {
    assert.equal(
        taskTypeForOpenNotice({ requestType: "Vehicle Document Expiry Reminder" }),
        "System Task",
    );
});

test("a handover approval is a workflow task", () => {
    assert.equal(taskTypeForOpenNotice({ requestType: "Asset Assignment" }), "Workflow Task");
});

test("an open salary month is a system task", () => {
    assert.equal(taskTypeForOpenNotice({ requestType: "Salary Month Open" }), "System Task");
});

test("an excess fuel limit check is a system task", () => {
    assert.equal(
        taskTypeForOpenNotice({ requestType: "Vehicle Excess Fuel Limit" }),
        "System Task",
    );
});

test("a weekend or holiday kilometer check is a system task", () => {
    assert.equal(
        taskTypeForOpenNotice({ requestType: "Vehicle Off Day Km" }),
        "System Task",
    );
});

test("fuel limit and fuel close notices are system tasks", () => {
    assert.equal(taskTypeForOpenNotice({ requestType: "Vehicle Access Fuel Reminder" }), "System Task");
});

test("a work order step stays a project task", () => {
    assert.equal(taskTypeForOpenNotice({ requestType: "Work Order MOM" }), "Project Task");
});

test("an early salary, certificate, or asset request is a workflow task", () => {
    assert.equal(taskTypeForOpenNotice({ requestType: "Employee Salary Request" }), "Workflow Task");
    assert.equal(taskTypeForOpenNotice({ requestType: "Employee Certificate Request" }), "Workflow Task");
    assert.equal(taskTypeForOpenNotice({ requestType: "Employee Asset Request" }), "Workflow Task");
});

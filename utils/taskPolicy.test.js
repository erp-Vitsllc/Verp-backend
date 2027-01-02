import test from "node:test";
import assert from "node:assert/strict";
import {
    dueDatePassed,
    isAutoClosedTaskType,
    taskAllowsDateChange,
    taskAllowsDelete,
    taskAllowsManualClose,
    taskAllowsManualReassign,
} from "./taskPolicy.js";

test("system, workflow, and project tasks close from the ERP", () => {
    assert.equal(isAutoClosedTaskType("System Task"), true);
    assert.equal(isAutoClosedTaskType("Workflow Task"), true);
    assert.equal(isAutoClosedTaskType("Work Flow Task"), true);
    assert.equal(isAutoClosedTaskType("Project Task"), true);
    assert.equal(taskAllowsManualClose("General Task"), true);
    assert.equal(taskAllowsManualClose("System Task"), false);
});

test("only a general task can be deleted from Task Manager", () => {
    assert.equal(taskAllowsDelete("General Task"), true);
    assert.equal(taskAllowsDelete("System Task"), false);
    assert.equal(taskAllowsDelete("Workflow Task"), false);
    assert.equal(taskAllowsDelete("Project Task"), false);
});

test("system tasks cannot change the due date", () => {
    assert.equal(taskAllowsDateChange("System Task"), false);
    assert.equal(taskAllowsDateChange("Workflow Task"), true);
    assert.equal(taskAllowsDateChange("Work Flow Task"), true);
    assert.equal(taskAllowsDateChange("General Task"), true);
    assert.equal(taskAllowsDateChange("Project Task"), true);
});

test("workflow and project assignees follow the ERP workflow", () => {
    assert.equal(taskAllowsManualReassign("System Task"), true);
    assert.equal(taskAllowsManualReassign("General Task"), true);
    assert.equal(taskAllowsManualReassign("Workflow Task"), false);
    assert.equal(taskAllowsManualReassign("Project Task"), false);
});

test("overdue starts the day after the due date", () => {
    assert.equal(dueDatePassed("2026-12-15T12:00:00+04:00", "2026-12-16"), true);
    assert.equal(dueDatePassed("2026-12-16T12:00:00+04:00", "2026-12-16"), false);
});

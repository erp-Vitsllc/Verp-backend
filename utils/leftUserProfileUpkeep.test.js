import assert from "node:assert/strict";
import test from "node:test";
import {
    actionIsLeftUserProfileUpkeep,
    taskTextIsLeftUserProfileUpkeep,
} from "./leftUserProfileUpkeep.js";

const abbas = {
    ids: new Set(["507f1f77bcf86cd799439011"]),
    codes: new Set(["VEGA-HR-00037"]),
};

test("profile incomplete about a left user is blocked even when only the record id is set", () => {
    assert.equal(actionIsLeftUserProfileUpkeep({
        requestType: "Profile Incomplete",
        requestId: "507f1f77bcf86cd799439011",
        subjectEmployeeId: "",
    }, abbas), true);
});

test("document expiry and probation about a left user are blocked", () => {
    assert.equal(actionIsLeftUserProfileUpkeep({
        requestType: "Employee Document Expiry Reminder",
        subjectEmployeeId: "VEGA-HR-00037",
    }, abbas), true);
    assert.equal(actionIsLeftUserProfileUpkeep({
        requestType: "Probation Change",
        extra2: "Review VEGA-HR-00037 in Work Details",
    }, abbas), true);
});

test("company document expiry and a left-user approval stay available", () => {
    assert.equal(actionIsLeftUserProfileUpkeep({
        requestType: "Document Expiry Reminder",
        requestId: "company-1",
        subjectEmployeeId: "VEGA-CO-0001",
        extra2: "Vega Digital (VEGA-CO-0001)",
    }, abbas), false);
    assert.equal(actionIsLeftUserProfileUpkeep({
        requestType: "Left User Request",
        requestId: "507f1f77bcf86cd799439011",
        subjectEmployeeId: "VEGA-HR-00037",
    }, abbas), false);
    assert.equal(actionIsLeftUserProfileUpkeep({
        requestType: "Loan",
        subjectEmployeeId: "VEGA-HR-00037",
    }, abbas), false);
});

test("a system task that names the left user is blocked, a general task is not", () => {
    assert.equal(taskTextIsLeftUserProfileUpkeep({
        taskType: "System Task",
        taskName: "Profile incomplete for ABBAS RAZA (VEGA-HR-00037)",
        description: "ABBAS RAZA (VEGA-HR-00037)",
    }, abbas), true);
    assert.equal(taskTextIsLeftUserProfileUpkeep({
        taskType: "System Task",
        taskName: "Expiry follow-up required: Passport",
        description: "ABBAS RAZA (VEGA-HR-00037)",
    }, abbas), true);
    assert.equal(taskTextIsLeftUserProfileUpkeep({
        taskType: "General Task",
        taskName: "Birthday lunch for VEGA-HR-00037",
        description: "Bring a card",
    }, abbas), false);
    assert.equal(taskTextIsLeftUserProfileUpkeep({
        taskType: "System Task",
        taskName: "Call the supplier",
        description: "VEGA-HR-00037 is the contact",
    }, abbas), false);
});

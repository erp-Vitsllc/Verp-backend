import assert from "node:assert/strict";
import test from "node:test";
import { noticeSkipsTaskManager } from "./taskManagerExcludedNotices.js";

const SKIPPED = [
    "BirthdayWish",
    "SalaryProcessReminder",
    "SalaryMonthApproved",
    "SalarySlip",
    "Fine Approved",
    "Loan Approved",
    "Advance Approved",
    "Tools Handover Report",
    "Tools Monthly Report",
    "Vehicle Handover",
    "Card Deleted Progress",
    "Asset Reassign",
    "Asset Retention",
    "Advance",
    "Loan Request",
    "Loan/Advance",
    "Task Manager",
    "Work Order MR 2",
    "Work Order MR 3",
];

const KEPT = [
    "Loan",
    "Employee Advance Request",
    "Employee Loan Request",
    "Employee Salary Request",
    "Fine",
    "Asset Assignment",
    "Asset Approval",
    "Vehicle Handover Images Missing",
    "Vehicle Service Request",
    "Work Order MR",
    "Work Order MOM",
    "Purchase Approval",
    "Utility Bill Payment Reminder",
];

test("email, toast, and alias notices stay out of Task Manager", () => {
    for (const type of SKIPPED) {
        assert.equal(noticeSkipsTaskManager(type), true, type);
    }
});

test("approval and reminder notices still become tasks", () => {
    for (const type of KEPT) {
        assert.equal(noticeSkipsTaskManager(type), false, type);
    }
});

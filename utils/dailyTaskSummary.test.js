import test from "node:test";
import assert from "node:assert/strict";
import {
    classifyPendingTask,
    dubaiDateKey,
    overdueDays,
    reportingWeek,
} from "./dailyTaskSummaryDates.js";
import { dailyTaskSummaryEmail, dailyTaskSummarySubject } from "./dailyTaskSummaryEmail.js";
import {
    buildEmployeeSummary,
    companyMailAddress,
    dailySummaryDedupeKey,
    recipientIsEligible,
} from "./processDailyTaskSummary.js";

test("reporting week runs Monday to Saturday in Dubai dates", () => {
    assert.equal(dubaiDateKey("2026-12-30T04:00:00.000Z"), "2026-12-30");
    assert.deepEqual(reportingWeek("2026-12-30"), {
        monday: "2026-12-28",
        saturday: "2027-01-02",
        sunday: "2027-01-03",
    });
    assert.deepEqual(reportingWeek("2026-12-28").monday, "2026-12-28");
});

test("pending tasks land in one section and overdue days are calendar days", () => {
    assert.equal(classifyPendingTask("2026-12-27", "2026-12-30"), "overdue");
    assert.equal(classifyPendingTask("2026-12-30", "2026-12-30"), "dueToday");
    assert.equal(classifyPendingTask("2026-12-31", "2026-12-30"), "dueTomorrow");
    assert.equal(classifyPendingTask("2027-01-02", "2026-12-30"), "remainingWeek");
    assert.equal(classifyPendingTask("2027-01-04", "2026-12-30"), "");
    assert.equal(overdueDays("2026-12-27", "2026-12-30"), 3);
});

test("summary counts, overdue order, and empty sections stay exclusive", () => {
    const generatedAt = new Date("2026-12-30T03:00:00.000Z");
    const weekStart = new Date("2026-12-27T20:00:00.000Z");
    const summary = buildEmployeeSummary([
        { taskKey: "a", taskNumber: "TSK-26-1", taskName: "Old", dueKey: "2026-12-20", dueDate: "2026-12-20", completed: false },
        { taskKey: "b", taskNumber: "TSK-26-2", taskName: "Older", dueKey: "2026-12-10", dueDate: "2026-12-10", completed: false },
        { taskKey: "c", taskNumber: "TSK-26-3", taskName: "Today", dueKey: "2026-12-30", dueDate: "2026-12-30", completed: false },
        { taskKey: "d", taskNumber: "TSK-26-4", taskName: "Tomorrow", dueKey: "2026-12-31", dueDate: "2026-12-31", completed: false },
        { taskKey: "e", taskNumber: "TSK-26-5", taskName: "Week", dueKey: "2027-01-02", dueDate: "2027-01-02", completed: false },
        { taskKey: "f", taskNumber: "TSK-26-6", taskName: "Later", dueKey: "2027-01-10", dueDate: "2027-01-10", completed: false },
        { taskKey: "g", taskNumber: "TSK-26-7", taskName: "Done", completed: true, completedAt: "2026-12-29T08:00:00.000Z" },
        { taskKey: "h", taskNumber: "TSK-26-8", taskName: "Last week", completed: true, completedAt: "2026-12-26T08:00:00.000Z" },
    ], {
        todayKey: "2026-12-30",
        generatedAt,
        weekStart,
        baseUrl: "https://live.verp.cloud",
    });

    assert.deepEqual(summary.counts, {
        overdue: 2,
        dueToday: 1,
        dueTomorrow: 1,
        remainingWeek: 1,
        totalPending: 6,
        completedWeek: 1,
    });
    assert.equal(summary.sections.overdue[0].taskNumber, "TSK-26-2");
    assert.equal(summary.sections.overdue[0].overdueDays, 20);
    assert.equal(summary.sections.dueToday[0].taskKey, "c");
    assert.equal(summary.sections.completedWeek[0].taskNumber, "TSK-26-7");
});

test("daily summary email matches the requested subject, cards, and links", () => {
    const mail = dailyTaskSummaryEmail({
        employeeName: "Raseel Muhammad",
        dateLabel: "Wednesday, 30 December 2026",
        weekLabel: "28 Dec 2026 – 02 Jan 2027",
        counts: { overdue: 3, dueToday: 2, dueTomorrow: 2, remainingWeek: 4, totalPending: 11, completedWeek: 5 },
        sections: {
            overdue: [{
                taskNumber: "TSK-26-385",
                taskName: "Vehicle Insurance Renewal",
                taskType: "System Task",
                priority: "High",
                dueLabel: "25 Dec 2026",
                overdueDays: 5,
                link: "https://live.verp.cloud/task-manager/abc",
            }],
            dueToday: [],
            dueTomorrow: [],
            remainingWeek: [],
            completedWeek: [],
        },
        dashboardLink: "https://live.verp.cloud/task-manager",
    });

    assert.equal(
        mail.subject,
        "Daily Task Summary – Wednesday, 30 December 2026 | 3 Overdue | 2 Due Today",
    );
    assert.equal(dailyTaskSummarySubject({ dateLabel: "30 Dec 2026", overdueCount: 1, dueTodayCount: 0 }), "Daily Task Summary – 30 Dec 2026 | 1 Overdue | 0 Due Today");
    assert.match(mail.html, /Good morning, Raseel Muhammad/);
    assert.match(mail.html, /Remaining This Week/);
    assert.match(mail.html, /Completed This Week/);
    assert.match(mail.html, /Overdue Tasks \(1\)/);
    assert.doesNotMatch(mail.html, /Due Today \(/);
    assert.match(mail.html, /5 days overdue/);
    assert.match(mail.html, /View Task/);
    assert.match(mail.html, /href="https:\/\/live\.verp\.cloud\/task-manager\/abc"/);
    assert.match(mail.html, /Open My Task Dashboard/);
    assert.match(mail.html, /charset="UTF-8"/);
    assert.match(mail.html, /Automated ERP Task Summary/);
});

test("recipient must be an active user with a company mail address", () => {
    const employee = { status: "Permanent", companyEmail: "raseel@vega.example", profileStatus: "active" };
    const user = { status: "Active", enablePortalAccess: true, companyEmail: "" };
    assert.equal(recipientIsEligible({ employee, user }), true);
    assert.equal(companyMailAddress(employee, user), "raseel@vega.example");
    assert.equal(recipientIsEligible({ employee, user: null }), false);
    assert.equal(recipientIsEligible({ employee: { ...employee, companyEmail: "" }, user }), false);
    assert.equal(recipientIsEligible({ employee: { ...employee, status: "Left User" }, user }), false);
    assert.equal(recipientIsEligible({ employee, user: { ...user, status: "Inactive" } }), false);
    assert.equal(dailySummaryDedupeKey("emp1", "2026-12-31"), "daily-task-summary|emp1|2026-12-31");
});

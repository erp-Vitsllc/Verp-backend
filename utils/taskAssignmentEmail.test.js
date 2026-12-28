import test from "node:test";
import assert from "node:assert/strict";
import { taskAssignmentEmail, taskMailDate, taskMailDateTime } from "./taskAssignmentEmail.js";

test("assignment card uses the task notice layout", () => {
    const mail = taskAssignmentEmail({
        heading: "Task Assigned",
        taskNumber: "TSK-26-105",
        status: "Pending",
        taskName: "CCTV Installation",
        description: "Complete CCTV installation and submit the inspection report.",
        createdAt: "2026-11-20T08:00:00.000Z",
        assignedBy: "Project Manager",
        assignedTo: "Site Engineer",
        updatedBy: "Site Engineer",
        updatedAt: "2026-11-24T10:30:00.000Z",
        remarks: "Installation completed. Kindly approve the task closure.",
        link: "https://live.verp.cloud/task-manager/manual-1",
    });

    assert.equal(mail.subject, "Task assigned to you: CCTV Installation");
    assert.match(mail.html, /VEGA DIGITAL/);
    assert.match(mail.html, /VERP – Task Management/);
    assert.match(mail.html, /Task Assigned/);
    assert.match(mail.html, /Task No: TSK-26-105/);
    assert.match(mail.html, /Pending/);
    assert.match(mail.html, /Task Name:.*CCTV Installation/);
    assert.match(mail.html, /Task Description:.*inspection report/);
    assert.match(mail.html, /Created Date:.*20 Nov 2026/);
    assert.match(mail.html, /Assigned By:.*Project Manager/);
    assert.match(mail.html, /Current Assignee:.*Site Engineer/);
    assert.match(mail.html, /Latest Update/);
    assert.match(mail.html, /Updated By:.*Site Engineer/);
    assert.match(mail.html, /Remarks:.*approve the task closure/);
    assert.match(mail.html, /Open Task in ERP/);
    assert.match(mail.html, /href="https:\/\/live\.verp\.cloud\/task-manager\/manual-1"/);
    assert.match(mail.html, /VEGA Digital IT Solutions LLC/);
    assert.match(mail.html, /Automated ERP Task Notification/);
    assert.equal(taskMailDate("2026-11-20T08:00:00.000Z"), "20 Nov 2026");
    assert.match(taskMailDateTime("2026-11-24T10:30:00.000Z"), /24 Nov 2026, 02:30 PM/);
});

test("reassignment keeps the reassigned subject and escapes the task name", () => {
    const mail = taskAssignmentEmail({
        heading: "Task Reassigned",
        taskName: "A & <B>",
        status: "In Progress",
        assignedTo: "Raseel",
    });
    assert.equal(mail.subject, "Task reassigned to you: A & <B>");
    assert.match(mail.html, /A &amp; &lt;B&gt;/);
    assert.doesNotMatch(mail.html, /<B>/);
    assert.match(mail.html, /In Progress/);
});

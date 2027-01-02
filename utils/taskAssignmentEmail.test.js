import test from "node:test";
import assert from "node:assert/strict";
import { taskAssignmentEmail, taskMailDate, taskMailDateTime, taskMailSubject } from "./taskAssignmentEmail.js";

test("assignment card uses the task notice layout", () => {
    const mail = taskAssignmentEmail({
        action: "newTask",
        taskNumber: "TSK-26-567",
        taskName: "Profile Activation",
        description: "Review employee profile activation and salary details.",
        createdBy: "Saritha CT",
        assignedBy: "Saritha CT",
        assignedTo: "Raseel Muhammad",
        taskType: "Workflow Task",
        priority: "Medium",
        dueDate: "2027-01-05T08:00:00.000Z",
        link: "https://live.verp.cloud/task-manager/manual-1",
    });

    assert.equal(mail.subject, "A Task Has Been Assigned to You – Profile Activation | TSK-26-567");
    assert.match(mail.html, /charset="UTF-8"/);
    assert.match(mail.html, /VEGA Digital/);
    assert.match(mail.html, /TASK MANAGER/);
    assert.match(mail.html, /TSK-26-567/);
    assert.match(mail.html, /New Task/);
    assert.match(mail.html, /#2563EB/);
    assert.match(mail.html, /Profile Activation/);
    assert.match(mail.html, /Created by Saritha CT/);
    assert.match(mail.html, /Task sent by/);
    assert.match(mail.html, /Assigned to/);
    assert.match(mail.html, /Workflow Task/);
    assert.match(mail.html, /Medium/);
    assert.match(mail.html, /05 Jan 2027/);
    assert.match(mail.html, /Open Task in ERP/);
    assert.match(mail.html, /href="https:\/\/live\.verp\.cloud\/task-manager\/manual-1"/);
    assert.match(mail.html, /VEGA Digital IT Solutions LLC/);
    assert.match(mail.html, /Automated ERP notification/);
    assert.equal(taskMailDate("2026-11-20T08:00:00.000Z"), "20 Nov 2026");
    assert.match(taskMailDateTime("2026-11-24T10:30:00.000Z"), /24 Nov 2026, 02:30 PM/);
});

test("action badge colour and subject change with the action", () => {
    const detached = taskAssignmentEmail({
        action: "detached",
        taskName: "A & <B>",
        taskNumber: "TSK-26-540",
        actorName: "NESMI NESMI",
        recipientName: "Raseell Muhmmad",
        assignedTo: "Raseell Muhmmad",
    });
    assert.equal(detached.subject, "NESMI NESMI Detached the Sub Task to Raseell Muhmmad – A & <B> | TSK-26-540");
    assert.match(detached.html, /Detached/);
    assert.match(detached.html, /A &amp; &lt;B&gt;/);
    assert.doesNotMatch(detached.html, /<B>/);

    const cancelled = taskAssignmentEmail({
        action: "cancelled",
        taskName: "Profile Activation",
        taskNumber: "TSK-26-567",
        actorName: "Saritha CT",
    });
    assert.match(cancelled.html, /Cancelled/);
    assert.match(cancelled.html, /#64748B/);
    assert.equal(
        taskMailSubject({
            action: "workUpdate",
            actorName: "Raseel Muhammad",
            recipientName: "Saritha CT",
            taskName: "Profile Activation",
            taskNumber: "TSK-26-567",
        }),
        "Raseel Muhammad Added a Work Update to Saritha CT – Profile Activation | TSK-26-567",
    );
    const update = taskAssignmentEmail({
        action: "workUpdate",
        taskName: "Profile Activation",
        taskNumber: "TSK-26-567",
        description: "Salary details updated for review.",
        remarks: "Checked the passport copy.",
        items: ["passport.pdf"],
        actorName: "Raseel Muhammad",
    });
    assert.match(update.html, /Checked the passport copy/);
    assert.match(update.html, /passport\.pdf/);
    assert.doesNotMatch(update.html, /Salary details updated for review/);
    const done = taskAssignmentEmail({
        action: "completed",
        taskName: "Profile Activation",
        taskNumber: "TSK-26-567",
        description: "Salary details updated for review.",
        remarks: "Passport copy checked and salary confirmed.",
        items: ["salary.pdf"],
        actorName: "Raseel Muhammad",
    });
    assert.match(done.html, /Passport copy checked and salary confirmed/);
    assert.match(done.html, /salary\.pdf/);
    assert.doesNotMatch(done.html, /Salary details updated for review/);
    assert.match(taskAssignmentEmail({ action: "rejected", taskName: "Task" }).html, /#DC2626/);
    assert.match(taskAssignmentEmail({ action: "closed", taskName: "Task" }).html, /#16A34A/);
    assert.match(taskAssignmentEmail({ action: "dueToday", taskName: "Task" }).html, /#EA580C/);
});

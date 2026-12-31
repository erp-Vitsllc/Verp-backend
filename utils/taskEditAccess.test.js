import test from "node:test";
import assert from "node:assert/strict";
import {
    completionAwaitingApproval,
    presentRejectionUpdate,
    rejectionWorkUpdateText,
    taskEditAndReassignAccess,
} from "./taskManagerModule.js";

test("assignee and reassignee cannot edit an open task", () => {
    const assignee = taskEditAndReassignAccess({ open: true, assignee: true });
    assert.equal(assignee.canEdit, false);
    assert.equal(assignee.canReassign, true);

    const reassignee = taskEditAndReassignAccess({ open: true, assignee: true, originalAssignee: false });
    assert.equal(reassignee.canEdit, false);
    assert.equal(reassignee.canReassign, true);
});

test("only the requester can edit an open task", () => {
    assert.equal(taskEditAndReassignAccess({ open: true, requester: true }).canEdit, true);
    assert.equal(taskEditAndReassignAccess({ open: true, superUser: true }).canEdit, false);
    assert.equal(taskEditAndReassignAccess({ open: true, originalAssignee: true }).canEdit, false);
});

test("before completion, the assignee and the requester can both reassign", () => {
    assert.equal(taskEditAndReassignAccess({ open: true, assignee: true }).canReassign, true);
    assert.equal(taskEditAndReassignAccess({ open: true, requester: true }).canReassign, true);
    assert.equal(taskEditAndReassignAccess({ open: true, requester: true }).canAssign, false);
});

test("after the assignee completes, reassign stays with the requester and admin", () => {
    const waiting = { open: true, reviewPending: true, completionPending: true };
    assert.deepEqual(
        taskEditAndReassignAccess({ ...waiting, assignee: true }),
        { canEdit: false, canReassign: false, canAssign: false },
    );
    assert.deepEqual(
        taskEditAndReassignAccess({ ...waiting, originalAssignee: true }),
        { canEdit: false, canReassign: false, canAssign: false },
    );
    assert.deepEqual(
        taskEditAndReassignAccess({ ...waiting, requester: true }),
        { canEdit: true, canReassign: true, canAssign: false },
    );
    assert.deepEqual(
        taskEditAndReassignAccess({ ...waiting, superUser: true }),
        { canEdit: false, canReassign: true, canAssign: false },
    );
});

test("after the requester approves, reassign is replaced by assign", () => {
    const approved = { open: true, reviewAccepted: true };
    assert.deepEqual(
        taskEditAndReassignAccess({ ...approved, requester: true }),
        { canEdit: true, canReassign: false, canAssign: true },
    );
    assert.deepEqual(
        taskEditAndReassignAccess({ ...approved, superUser: true }),
        { canEdit: false, canReassign: false, canAssign: true },
    );
    assert.deepEqual(
        taskEditAndReassignAccess({ ...approved, assignee: true }),
        { canEdit: false, canReassign: false, canAssign: false },
    );
});

test("a reassigned employee who submitted completion cannot reassign", () => {
    const waiting = { open: true, completionPending: true };
    assert.equal(taskEditAndReassignAccess({ ...waiting, assignee: true }).canReassign, false);
    assert.equal(taskEditAndReassignAccess({ ...waiting, assignee: true }).canEdit, false);
    assert.equal(taskEditAndReassignAccess({ ...waiting, originalAssignee: true }).canReassign, true);
    assert.equal(taskEditAndReassignAccess({ ...waiting, originalAssignee: true }).canEdit, false);
    assert.equal(taskEditAndReassignAccess({ ...waiting, requester: true }).canReassign, true);
});

test("after a rejection the assignee and the requester can both reassign", () => {
    const returned = {
        completionRequestedAt: "2026-11-30T07:15:00.000Z",
        completionConfirmedAt: null,
        reviewReturned: true,
        reviewPending: false,
    };
    const stillWaiting = completionAwaitingApproval(returned);
    assert.equal(stillWaiting, false);
    assert.equal(
        taskEditAndReassignAccess({ open: true, assignee: true, completionPending: stillWaiting }).canReassign,
        true,
    );
    assert.equal(
        taskEditAndReassignAccess({ open: true, requester: true, completionPending: stillWaiting }).canReassign,
        true,
    );
    assert.equal(
        taskEditAndReassignAccess({ open: true, assignee: true, completionPending: true }).canReassign,
        false,
    );
});

test("a rejected approval shows the reason and the description", () => {
    assert.equal(
        rejectionWorkUpdateText({
            reason: "please revise the Final amount of each user and update in the ERP",
            description: "Conclusion\n255 AED (33%) - Sajid",
        }),
        [
            "Rejected",
            "Reason: please revise the Final amount of each user and update in the ERP",
            "Description: Conclusion\n255 AED (33%) - Sajid",
        ].join("\n"),
    );
    const shown = presentRejectionUpdate(
        {
            kind: "Work Update",
            badge: "Open",
            text: "please revise the Final amount of each user and update in the ERP",
        },
        {
            reason: "please revise the Final amount of each user and update in the ERP",
            description: "Conclusion",
            returned: true,
        },
    );
    assert.equal(shown.kind, "Rejected");
    assert.equal(shown.badge, "Rejected");
    assert.match(shown.text, /^Rejected\nReason: please revise/);
    assert.match(shown.text, /Description: Conclusion/);
});

test("a closed task hides edit and reassign", () => {
    const closed = taskEditAndReassignAccess({
        open: false,
        requester: true,
        superUser: true,
        assignee: true,
        reviewPending: true,
    });
    assert.equal(closed.canEdit, false);
    assert.equal(closed.canReassign, false);
    assert.equal(closed.canAssign, false);
});

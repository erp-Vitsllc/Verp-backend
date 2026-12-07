import assert from 'node:assert/strict';
import test from 'node:test';
import {
    chooseLpoTaskForApproval,
    lpoApprovalHoldMeta,
    lpoApprovalRelease,
} from './lpoApprovalHandoff.js';

test('approval uses the open LPO task for that follow-up', () => {
    const salesperson = {
        _id: 'sales',
        requestType: 'Work Order LPO',
        status: 'Pending',
        updatedAt: '2026-01-01',
    };
    const accounts = {
        _id: 'accounts',
        requestType: 'Work Order LPO Attachment',
        status: 'Pending',
        updatedAt: '2026-02-01',
    };
    const approval = {
        _id: 'approval',
        requestType: 'Work Order LPO Approval',
        status: 'Pending',
    };
    assert.equal(chooseLpoTaskForApproval([salesperson, accounts, approval], 'salesperson')._id, 'sales');
    assert.equal(chooseLpoTaskForApproval([salesperson, accounts], 'accounts')._id, 'accounts');
    assert.equal(chooseLpoTaskForApproval([
        { ...salesperson, status: 'Approved' },
        accounts,
    ], '')._id, 'accounts');
    assert.equal(chooseLpoTaskForApproval([
        { ...salesperson, status: 'Approved' },
    ], 'salesperson')._id, 'sales');
    assert.equal(chooseLpoTaskForApproval([
        { ...salesperson, status: 'Dismissed' },
    ], 'salesperson')._id, 'sales');
    assert.equal(chooseLpoTaskForApproval([approval], '')._id, 'approval');
    assert.equal(chooseLpoTaskForApproval([salesperson, approval], 'salesperson')._id, 'sales');
});

test('the original assignee is kept when the task is already with the approver', () => {
    const first = lpoApprovalHoldMeta({
        assignedTo: 'worker',
        extra1: 'Add the LPO on WO-26-008',
        extra2: 'Open the work order and add the LPO.',
        extra3: JSON.stringify({ path: '/production/work-order/1/lpo' }),
    }, 'manager');
    assert.equal(first.lpoApprovalHold, true);
    assert.equal(first.lpoReturnAssigneeId, 'worker');
    assert.equal(first.lpoReturnExtra1, 'Add the LPO on WO-26-008');
    assert.equal(first.path, '/production/work-order/1/lpo');

    const again = lpoApprovalHoldMeta({
        assignedTo: 'manager',
        extra1: 'Add the LPO on WO-26-008',
        extra2: 'Sara sent this LPO for your approval.',
        extra3: first,
    }, 'manager');
    assert.equal(again.lpoReturnAssigneeId, 'worker');
    assert.equal(again.lpoReturnExtra2, 'Open the work order and add the LPO.');
});

test('rejection restores the person and the previous note', () => {
    const held = lpoApprovalHoldMeta({
        assignedTo: 'worker',
        extra1: 'Add the supporting document and note on WO-26-008',
        extra2: 'Open WO-26-008, add the supporting document and note, then click Create.',
        extra3: '{}',
    }, 'manager');
    const released = lpoApprovalRelease({
        extra1: 'Add the supporting document and note on WO-26-008',
        extra2: 'Sara sent this LPO for your approval.',
        extra3: held,
    });
    assert.equal(released.assigneeId, 'worker');
    assert.equal(released.extra1, 'Add the supporting document and note on WO-26-008');
    assert.equal(released.extra2, 'Open WO-26-008, add the supporting document and note, then click Create.');
    assert.equal(released.meta.lpoApprovalHold, undefined);
    assert.equal(released.meta.lpoReturnAssigneeId, undefined);
});

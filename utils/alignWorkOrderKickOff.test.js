import test from 'node:test';
import assert from 'node:assert/strict';
import { chooseKickOffRow, kickOffChecklistKind } from './alignWorkOrderKickOff.js';

test('a pending Completion checklist row is the kick-off row when kick off was never opened', () => {
    const plan = chooseKickOffRow([
        { _id: 'c1', status: 'Pending', extra1: 'Completion', extra3: '{"checklistId":"completion"}' },
    ]);
    assert.equal(kickOffChecklistKind(plan && { extra1: 'Completion', extra3: '{"checklistId":"completion"}' }), 'completion');
    assert.equal(plan.keepId, 'c1');
    assert.deepEqual(plan.dismissIds, []);
});

test('an open kick off stays, and the leftover Completion row is closed', () => {
    const plan = chooseKickOffRow([
        { _id: 'k1', status: 'Pending', extra1: 'Kick off', extra3: '{"checklistId":"sales"}' },
        { _id: 'c1', status: 'Pending', extra1: 'Completion', extra3: '{"checklistId":"completion"}' },
    ]);
    assert.equal(plan.keepId, 'k1');
    assert.deepEqual(plan.dismissIds, ['c1']);
});

test('a kick off waiting for the project manager stays the open kick-off row', () => {
    const row = {
        _id: 'k1',
        status: 'Pending',
        extra1: 'Approve sales kick off on WO-26-010',
        extra3: '{"checklistId":"sales","kickOffApproval":"pending"}',
    };
    assert.equal(kickOffChecklistKind(row), 'kickoff');
    const plan = chooseKickOffRow([
        row,
        { _id: 'c1', status: 'Pending', extra1: 'Completion', extra3: '{"checklistId":"completion"}' },
    ]);
    assert.equal(plan.keepId, 'k1');
    assert.deepEqual(plan.dismissIds, ['c1']);
});

test('a finished kick off is not reopened from a leftover Completion row', () => {
    const plan = chooseKickOffRow([
        { _id: 'k1', status: 'Approved', extra1: 'Sales kick off', extra3: '{"checklistId":"sales"}' },
        { _id: 'c1', status: 'Pending', extra1: 'Completion', extra3: '{"checklistId":"completion"}' },
    ]);
    assert.equal(plan.keepId, '');
    assert.deepEqual(plan.dismissIds, ['c1']);
});

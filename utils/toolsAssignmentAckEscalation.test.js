import test from 'node:test';
import assert from 'node:assert/strict';
import {
    buildToolsAssignmentAckRecord,
    isOwnerRequestedToolsAssignment,
    isToolsAckAutoAssignDue,
} from './toolsAssignmentAckEscalation.js';

test('owner-requested reassignment is detected from the stored requester role', () => {
    const item = {
        assignedBy: 'owner-1',
        pendingActionDetails: {
            toolsAssignmentAck: buildToolsAssignmentAckRecord(
                { assignedTo: 'owner-1', status: 'Assigned' },
                new Date(),
                { requestedBy: 'owner-1', requestedByRole: 'owner' },
            ),
        },
    };
    assert.equal(isOwnerRequestedToolsAssignment(item), true);
});

test('asset controller requests stay on the auto-assign path', () => {
    const item = {
        assignedBy: 'controller-1',
        pendingActionDetails: {
            toolsAssignmentAck: buildToolsAssignmentAckRecord(
                { assignedTo: 'owner-1', status: 'Assigned' },
                new Date(),
                { requestedBy: 'controller-1', requestedByRole: 'controller' },
            ),
        },
    };
    assert.equal(isOwnerRequestedToolsAssignment(item), false);
});

test('older pending rows fall back to assigner matching the previous owner', () => {
    const item = {
        assignedBy: 'owner-1',
        pendingActionDetails: {
            toolsAssignmentAck: {
                prior: { assignedTo: 'owner-1' },
            },
        },
    };
    assert.equal(isOwnerRequestedToolsAssignment(item), true);
});

test('24 hour timeout is due only after a full day', () => {
    const requestedAt = new Date('2026-12-25T08:00:00.000Z');
    assert.equal(isToolsAckAutoAssignDue(requestedAt, new Date('2026-12-26T07:59:00.000Z')), false);
    assert.equal(isToolsAckAutoAssignDue(requestedAt, new Date('2026-12-26T08:00:00.000Z')), true);
});

import assert from 'node:assert/strict';
import test from 'node:test';
import { reassigneeNameFromTask } from './syncMomPendingWith.js';

test('a reassigned MOM task shows the new assignee', () => {
    assert.equal(reassigneeNameFromTask({
        status: 'Pending',
        assigneeName: 'Akhila Prasad',
        closeRequest: { originalAssigneeName: 'Raseel Muhammad' },
    }), 'Akhila Prasad');
});

test('a MOM task that was not reassigned does not replace the MOM assignee', () => {
    assert.equal(reassigneeNameFromTask({
        status: 'Pending',
        assigneeName: 'Vishnu Prasad',
        closeRequest: {},
    }), '');
});

test('a closed reassignment does not keep the reassignee', () => {
    assert.equal(reassigneeNameFromTask({
        status: 'Completed',
        assigneeName: 'Akhila Prasad',
        closeRequest: { originalAssigneeName: 'Raseel Muhammad' },
    }), '');
});

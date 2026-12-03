import test from 'node:test';
import assert from 'node:assert/strict';
import { approvalStamp } from './deliveryNoteSigners.js';

test('a purchaser who created the delivery is also the approver on the create date', () => {
    const createdAt = new Date('2026-12-02T06:00:00Z');
    const stamp = approvalStamp({
        status: 'Confirmed',
        stockApplied: true,
        createdByName: 'Raseel Muhammad',
        approverName: 'Raseel Muhammad',
        createdAt,
    });
    assert.equal(stamp, createdAt);
});

test('a separate approval keeps its own date', () => {
    const approvedAt = new Date('2026-12-03T07:00:00Z');
    const stamp = approvalStamp({
        status: 'Confirmed',
        createdByName: 'Staff User',
        approverName: 'Purchase Officer',
        createdAt: new Date('2026-12-01T06:00:00Z'),
        approvedAt,
    });
    assert.equal(stamp, approvedAt);
});

test('a draft has no approval date', () => {
    assert.equal(approvalStamp({
        status: 'Draft',
        createdByName: 'Raseel Muhammad',
        approverName: '',
        createdAt: new Date('2026-12-02T06:00:00Z'),
    }), null);
});

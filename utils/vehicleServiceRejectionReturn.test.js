import test from 'node:test';
import assert from 'node:assert/strict';
import {
    lastRejectionFromHistory,
    rejectionIsRecent,
    rejectionNoticeCopy,
    vehicleServiceRejectionReturnMeta,
} from './vehicleServiceRejectionReturn.js';

test('rejection notice names the step and the reason', () => {
    const copy = rejectionNoticeCopy({
        serviceType: 'Tire Change',
        stageLabel: 'HR Approval',
        comment: 'Quotation total is wrong',
    });
    assert.equal(copy.extra1, 'Tire Change rejected — update and resubmit');
    assert.match(copy.detailLine, /Rejected at HR Approval/);
    assert.match(copy.detailLine, /Quotation total is wrong/);
    assert.match(copy.detailLine, /submit it again/);
});

test('rejection return stays on its own notification lane', () => {
    const meta = JSON.parse(vehicleServiceRejectionReturnMeta(
        { _id: 'vehicle-1' },
        'service-1',
        'Tire Change',
    ));
    assert.equal(meta.serviceRejectionReturn, true);
    assert.equal(meta.serviceRecordId, 'service-1');
    assert.equal(meta.serviceType, 'Tire Change');
});

test('a rejection without a date is still recent enough to email', () => {
    assert.equal(rejectionIsRecent([]), true);
    const recent = lastRejectionFromHistory([
        { action: 'approve', stage: 'pending_hr' },
        { action: 'reject', stage: 'pending_hr', at: new Date() },
    ]);
    assert.equal(recent.stage, 'pending_hr');
    assert.equal(rejectionIsRecent([{ action: 'reject', at: new Date() }]), true);
    assert.equal(
        rejectionIsRecent([{ action: 'reject', at: new Date(Date.now() - 20 * 24 * 60 * 60 * 1000) }]),
        false,
    );
});

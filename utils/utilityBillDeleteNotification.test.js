import test from 'node:test';
import assert from 'node:assert/strict';
import {
    utilityBillDeleteNotificationIds,
    utilityBillPaymentInboxIsOrphan,
} from './utilityBillAdminDelete.js';

const BILL = '6b1c1fb0d4f7ba24a9e55d09';
const BATCH = 'aaaaaaaaaaaaaaaaaaaaaaaa';
const OTHER = 'bbbbbbbbbbbbbbbbbbbbbbbb';

test('deleting one bill always closes that bill notice, and the batch notice only when nothing is left to review', () => {
    assert.deepEqual(
        utilityBillDeleteNotificationIds({
            billId: BILL,
            batchId: BATCH,
            remainingPendingReview: 2,
        }),
        [BILL],
    );
    assert.deepEqual(
        utilityBillDeleteNotificationIds({
            billId: BILL,
            batchId: BATCH,
            remainingPendingReview: 0,
        }),
        [BILL, BATCH],
    );
});

test('a deleted individual bill notice is an orphan even when the account still has other bills', () => {
    const row = {
        requestType: 'Utility Bill Payment',
        requestId: BILL,
        extra3: JSON.stringify({
            billId: BILL,
            batchId: BATCH,
            individual: true,
            utilityType: 'SIM cards',
        }),
    };
    assert.equal(
        utilityBillPaymentInboxIsOrphan(row, new Set([OTHER]), new Set([BATCH])),
        true,
    );
    assert.equal(
        utilityBillPaymentInboxIsOrphan(row, new Set([BILL]), new Set([BATCH])),
        false,
    );
});

test('a group notice stays while another bill in the batch still needs review or payment', () => {
    const row = {
        requestType: 'Utility Bill Payment',
        requestId: BATCH,
        extra3: JSON.stringify({
            billId: BILL,
            batchId: BATCH,
            billCount: 3,
        }),
    };
    assert.equal(
        utilityBillPaymentInboxIsOrphan(row, new Set(), new Set([BATCH])),
        false,
    );
    assert.equal(
        utilityBillPaymentInboxIsOrphan(row, new Set(), new Set()),
        true,
    );
});

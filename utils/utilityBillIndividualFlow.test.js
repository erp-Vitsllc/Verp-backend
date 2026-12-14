import test from 'node:test';
import assert from 'node:assert/strict';
import {
    individualBillOutcomeMessage,
    utilityBillNeedsHr,
    zohoBillOpened,
} from './utilityBillIndividualFlow.js';

test('HR follows contract: missing contract always, otherwise only when actual is higher', () => {
    assert.equal(utilityBillNeedsHr({ monthlyRental: 0, amount: 904.81 }), true);
    assert.equal(utilityBillNeedsHr({ contractAmount: '', actualAmount: 50 }), true);
    assert.equal(utilityBillNeedsHr({ monthlyRental: 100, amount: 140 }), true);
    assert.equal(utilityBillNeedsHr({ monthlyRental: 100, amount: 80 }), false);
    assert.equal(utilityBillNeedsHr({ monthlyRental: 100, amount: 100 }), false);
    assert.equal(
        utilityBillNeedsHr({
            monthlyRental: 100,
            amount: 100,
            companyPayAmount: 100,
            employeePayAmount: 5,
        }),
        true,
    );
    assert.equal(
        utilityBillNeedsHr({
            monthlyRental: 100,
            amount: 100,
            differenceAmount: -5,
        }),
        true,
    );
    assert.equal(
        utilityBillNeedsHr({
            monthlyRental: 100,
            amount: 100,
            zohoLineItems: [{ amount: 100 }, { amount: 5 }],
        }),
        true,
    );
});

test('zoho is updated only when the bill is open', () => {
    assert.equal(zohoBillOpened({ ok: true, zohoBillStatus: 'open' }, {}), true);
    assert.equal(zohoBillOpened({ ok: true, opened: true }, { zohoBillStatus: 'draft' }), true);
    assert.equal(
        zohoBillOpened({ ok: true, skipped: true }, { zohoBillStatus: 'open' }),
        true,
    );
    assert.equal(
        zohoBillOpened({ ok: true, opened: false, zohoBillStatus: 'draft' }, { zohoBillStatus: 'draft' }),
        false,
    );
    assert.equal(zohoBillOpened({ ok: false, message: 'vendor missing' }, {}), false);
});

test('outcome message counts each bill on its own', () => {
    assert.equal(
        individualBillOutcomeMessage({
            total: 10,
            waitingAccounts: 6,
            waitingHr: 3,
            opened: 1,
        }),
        '10 bill(s), each with its own notification. 6 waiting for Accounts. 3 waiting for HR. 1 updated in Zoho.',
    );
    assert.equal(
        individualBillOutcomeMessage({
            total: 2,
            drafted: 2,
            draftHolder: 'HR',
        }),
        '2 bill(s), each with its own notification. 2 stayed as a Zoho draft with HR.',
    );
});

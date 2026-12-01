import test from 'node:test';
import assert from 'node:assert/strict';
import {
    salaryMonthNeedsWork,
    salaryMonthOpenCopy,
    salaryMonthOpenRequestId,
} from './salaryMonthOpenTasks.js';

test('a salary row stays open until process and payment are both finished', () => {
    assert.equal(salaryMonthNeedsWork({ processStatus: 'Pending', paymentStatus: 'Not paid' }), true);
    assert.equal(salaryMonthNeedsWork({ processStatus: 'Pending for HR', paymentStatus: 'Paid' }), true);
    assert.equal(salaryMonthNeedsWork({ processStatus: 'Processed', paymentStatus: 'Not paid' }), true);
    assert.equal(salaryMonthNeedsWork({ processStatus: 'Processed', paymentStatus: 'Partially paid' }), true);
    assert.equal(salaryMonthNeedsWork({ processStatus: 'Processed', paymentStatus: 'Paid' }), false);
});

test('each salary month gets its own task wording and id', () => {
    const copy = salaryMonthOpenCopy({
        monthKey: '2026-11',
        processStatus: 'Pending',
        paymentStatus: 'Not paid',
    });
    assert.equal(copy.extra1, '1 Nov 2026 — complete the salary process and payment');
    assert.equal(copy.extra2, 'Process Pending · Payment Not paid');
    assert.equal(
        String(salaryMonthOpenRequestId('2026-11')),
        String(salaryMonthOpenRequestId('2026-11')),
    );
    assert.notEqual(
        String(salaryMonthOpenRequestId('2026-11')),
        String(salaryMonthOpenRequestId('2026-10')),
    );
});

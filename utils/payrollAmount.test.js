import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { roundPayrollAmount } from './payrollAmount.js';

describe('payroll amount rounding', () => {
    it('rounds .50 and below down, and anything above .50 up', () => {
        assert.equal(roundPayrollAmount(1.5), 1);
        assert.equal(roundPayrollAmount(1.5), 1);
        assert.equal(roundPayrollAmount(1.49), 1);
        assert.equal(roundPayrollAmount(1.51), 2);
        assert.equal(roundPayrollAmount(1.6), 2);
        assert.equal(roundPayrollAmount(9.68), 10);
        assert.equal(roundPayrollAmount(1260.5), 1260);
        assert.equal(roundPayrollAmount(1260.51), 1261);
        assert.equal(roundPayrollAmount(135650.48), 135650);
        assert.equal(roundPayrollAmount(130200.64), 130201);
        assert.equal(roundPayrollAmount(18279.86), 18280);
        assert.equal(roundPayrollAmount(0), 0);
        assert.equal(roundPayrollAmount(140800), 140800);
    });

    it('keeps a sum of rounded lines exact', () => {
        const lines = [10.4, 10.4, 10.6].map(roundPayrollAmount);
        assert.deepEqual(lines, [10, 10, 11]);
        assert.equal(lines.reduce((sum, amount) => sum + amount, 0), 31);
    });
});

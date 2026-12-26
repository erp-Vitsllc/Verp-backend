import test from 'node:test';
import assert from 'node:assert/strict';
import {
    accumulatedFromSlipFigures,
    countEndForMonth,
    countStartForMonth,
    elapsedMonthDays,
} from './employeeMonthPayFigures.js';

test('current month counts from the 1st through yesterday', () => {
    assert.equal(countStartForMonth('2026-12', '2026-09-15', ''), '2026-12-01');
    assert.equal(countEndForMonth('2026-12', '2026-12-22'), '2026-12-21');
    assert.equal(elapsedMonthDays('2026-12-01', '2026-12-21'), 21);
});

test('joining month starts on the later joining or processing day', () => {
    assert.equal(countStartForMonth('2026-09', '2026-09-15', '2026-09-15'), '2026-09-15');
    assert.equal(countStartForMonth('2026-08', '2026-06-01', '2026-08-26'), '2026-08-26');
    assert.equal(elapsedMonthDays('2026-09-15', '2026-09-30'), 16);
});

test('closed month uses slip net, current month uses the same slip share', () => {
    const figures = {
        monthlySalary: 1500,
        extra: 0,
        deduction: 0,
        netSalary: 1400,
    };
    assert.equal(
        accumulatedFromSlipFigures({
            figures,
            monthKey: '2026-11',
            currentMonth: '2026-12',
            elapsedDays: 30,
            calendarDays: 30,
        }),
        1400,
    );
    assert.equal(
        accumulatedFromSlipFigures({
            figures,
            monthKey: '2026-12',
            currentMonth: '2026-12',
            elapsedDays: 21,
            calendarDays: 31,
        }),
        1016.13,
    );
});

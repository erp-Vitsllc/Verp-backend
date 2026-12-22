import test from 'node:test';
import assert from 'node:assert/strict';
import { defaultWeek } from './workingTimeHelpers.js';
import { leavePageApprovedOtHours, sumLeavePageApprovedOtHours } from './leavePageApprovedOt.js';

test('approved overtime with no leave-page note is not added', () => {
    const hours = sumLeavePageApprovedOtHours(
        [{
            date: '2026-10-05',
            statusKey: 'on_office',
            timeIn: '18:00',
            timeOut: '20:00',
            flexibleOtStatus: 'approved',
            flexibleOtApprovedHours: 2,
        }],
        '2026-10',
        {},
        '2026-10-31',
    );
    assert.equal(hours, 0);
});

test('the leave page total uses the noted approved hours', () => {
    const hours = sumLeavePageApprovedOtHours(
        [{
            date: '2026-10-05',
            statusKey: 'on_office',
            timeIn: '18:00',
            timeOut: '20:00',
            flexibleOtStatus: 'approved',
            flexibleOtApprovedHours: 4,
        }],
        '2026-10',
        { '2026-10-05': { otHours: 2, givenTo: '', takenFrom: '' } },
        '2026-10-31',
    );
    assert.equal(hours, 2);
});

test('approved holiday and weekend overtime stays in the leave page total', async () => {
    const week = { ...defaultWeek(), timingMode: 'flexible' };
    const hours = await leavePageApprovedOtHours({
        records: [
            {
                date: '2026-11-08',
                statusKey: 'on_office',
                timeIn: '08:00',
                timeOut: '20:00',
                flexibleRequiredHours: 0,
                flexibleOtStatus: 'approved',
                flexibleOtApprovedHours: 12,
            },
            {
                date: '2026-11-09',
                statusKey: 'on_office',
                timeIn: '08:00',
                timeOut: '20:00',
                flexibleRequiredHours: 10,
                flexibleOtStatus: 'approved',
                flexibleOtApprovedHours: 2,
            },
            {
                date: '2026-11-13',
                statusKey: 'on_office',
                timeIn: '09:00',
                timeOut: '18:00',
                flexibleRequiredHours: 0,
                flexibleOtStatus: 'approved',
                flexibleOtApprovedHours: 9,
                flexibleOtNextDayDate: '2026-11-14',
            },
        ],
        monthKey: '2026-11',
        countTo: '2026-11-30',
        daily: 50,
        week,
        holidayDates: new Set(['2026-11-13']),
        monthlySalary: 1500,
    });
    assert.equal(hours, 14);
});

test('a finished month pays the same approved overtime the leave page shows', async () => {
    const hours = await leavePageApprovedOtHours({
        records: [{
            date: '2026-10-05',
            statusKey: 'on_office',
            timeIn: '18:00',
            timeOut: '20:00',
            flexibleOtStatus: 'approved',
            flexibleOtApprovedHours: 2,
        }],
        monthKey: '2026-10',
        countTo: '2026-10-31',
        daily: 100,
        week: defaultWeek(),
        holidayDates: new Set(),
        monthlySalary: 3100,
    });
    assert.equal(hours, 2);
});

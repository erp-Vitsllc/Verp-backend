import assert from 'node:assert/strict';
import test from 'node:test';
import { enrollLeaveUsedByStatus } from './currentLeaveCycle.js';

test('annual leave used stops at days already taken', () => {
    const used = enrollLeaveUsedByStatus({
        annualLeaveRecords: [{
            leaveType: 'annual',
            status: 'approved',
            fromDate: '2026-12-07',
            toDate: '2027-01-05',
            calendarDays: 30,
        }],
        allRecords: true,
        throughDate: '2026-12-14',
    });
    assert.equal(used.on_leave, 8);
});

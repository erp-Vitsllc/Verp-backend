import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { noticeKeysForRecord } from './deletedTaskNotice.js';
import {
    accessFuelEmailSubject,
    accessFuelInboxMessage,
    accessFuelMonthLabel,
    isAssignedVehicleForAccessFuel,
} from './processVehicleAccessFuelReminders.js';

describe('Access Fuel monthly reminder copy', () => {
    it('uses Assigned status only', () => {
        assert.equal(isAssignedVehicleForAccessFuel({ status: 'Assigned' }), true);
        assert.equal(isAssignedVehicleForAccessFuel({ status: 'assigned' }), true);
        assert.equal(isAssignedVehicleForAccessFuel({ status: 'Unassigned' }), false);
        assert.equal(isAssignedVehicleForAccessFuel({ status: 'Returned' }), false);
        assert.equal(isAssignedVehicleForAccessFuel({}), false);
    });

    it('builds the once-a-month email subject from the month', () => {
        assert.equal(accessFuelEmailSubject('2026-08'), 'Aug vehicle monthly limit');
        assert.equal(accessFuelEmailSubject('2026-09'), 'Sep vehicle monthly limit');
    });

    it('builds the vehicle bell message from the missing monthly-limit count', () => {
        assert.equal(
            accessFuelInboxMessage(3, '2026-09'),
            '3 vehicles have to add September 2026 monthly limit',
        );
        assert.equal(
            accessFuelInboxMessage(1, '2026-08'),
            '1 vehicle has to add August 2026 monthly limit',
        );
        assert.equal(accessFuelMonthLabel('2026-08', 'short'), 'Aug');
    });

    it('keeps each month its own task after an older month was removed', () => {
        const november = noticeKeysForRecord({
            requestType: 'Vehicle Access Fuel Reminder',
            requestId: '674a1b2c3d4e5f6789012345',
            extra1: '2 vehicles have to add November 2026 monthly limit',
            extra2: '2026-11',
        });
        const december = noticeKeysForRecord({
            requestType: 'Vehicle Access Fuel Reminder',
            requestId: '674a1b2c3d4e5f6789012345',
            extra1: '2 vehicles have to add December 2026 monthly limit',
            extra2: '2026-12',
        });
        assert.equal(november.some((key) => december.includes(key)), false);
    });
});

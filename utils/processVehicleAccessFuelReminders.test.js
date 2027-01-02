import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { noticeKeysForRecord } from './deletedTaskNotice.js';
import { formatTaskDisplayParts } from './taskDisplayName.js';
import {
    accessFuelCloseEmailSubject,
    accessFuelCloseInboxMessage,
    accessFuelEmailSubject,
    accessFuelInboxMessage,
    accessFuelMonthLabel,
    isActiveVehicleForFuelClose,
    isAssignedVehicleForAccessFuel,
    fuelReminderRequestId,
    previousAccessFuelMonthKey,
    monthHasAtLeastOneVehicleLimit,
} from './processVehicleAccessFuelReminders.js';

describe('Access Fuel monthly reminder copy', () => {
    it('uses Assigned status only', () => {
        assert.equal(isAssignedVehicleForAccessFuel({ status: 'Assigned' }), true);
        assert.equal(isAssignedVehicleForAccessFuel({ status: 'assigned' }), true);
        assert.equal(isAssignedVehicleForAccessFuel({ status: 'Unassigned' }), false);
        assert.equal(isAssignedVehicleForAccessFuel({ status: 'Returned' }), false);
        assert.equal(isAssignedVehicleForAccessFuel({}), false);
    });

    it('counts only Active vehicles for the previous-month fuel close notice', () => {
        assert.equal(
            isActiveVehicleForFuelClose({
                vehicleProfileActivationStatus: 'active',
                vehicleDispositionStatus: 'active',
            }),
            true,
        );
        assert.equal(
            isActiveVehicleForFuelClose({ vehicleProfileActivationStatus: 'active' }),
            true,
        );
        assert.equal(
            isActiveVehicleForFuelClose({
                vehicleProfileActivationStatus: 'inactive',
                vehicleDispositionStatus: 'active',
            }),
            false,
        );
        assert.equal(
            isActiveVehicleForFuelClose({
                vehicleProfileActivationStatus: 'active',
                vehicleDispositionStatus: 'sold',
            }),
            false,
        );
        assert.equal(
            isActiveVehicleForFuelClose({
                vehicleProfileActivationStatus: 'active',
                vehicleDispositionStatus: 'total loss',
            }),
            false,
        );
        assert.equal(isActiveVehicleForFuelClose({ status: 'Assigned' }), false);
    });

    it('builds the once-a-month email subject from the month', () => {
        assert.equal(accessFuelEmailSubject('2026-08'), 'Aug vehicle monthly limit');
        assert.equal(accessFuelEmailSubject('2026-09'), 'Sep vehicle monthly limit');
    });

    it('closes the fuel limit notice once at least one vehicle has a month limit', () => {
        assert.equal(monthHasAtLeastOneVehicleLimit(0), false);
        assert.equal(monthHasAtLeastOneVehicleLimit(1), true);
        assert.equal(monthHasAtLeastOneVehicleLimit(4), true);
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

    it('names the previous month on the 1st', () => {
        const tz = 'Asia/Dubai';
        assert.equal(previousAccessFuelMonthKey(new Date('2026-12-01T00:30:00.000Z'), tz), '2026-11');
        assert.equal(previousAccessFuelMonthKey(new Date('2026-01-01T00:30:00.000Z'), tz), '2025-12');
        assert.equal(previousAccessFuelMonthKey(new Date('2026-11-30T19:00:00.000Z'), tz), '2026-10');
    });

    it('gives fuel limit and fuel close their own task ids', () => {
        const limit = String(fuelReminderRequestId('2026-12', 'monthly-limit'));
        const close = String(fuelReminderRequestId('2026-11', 'month-close'));
        assert.notEqual(limit, close);
        assert.equal(limit, String(fuelReminderRequestId('2026-12', 'monthly-limit')));
    });

    it('builds the previous-month close message', () => {
        assert.equal(
            accessFuelCloseInboxMessage(3, '2026-11'),
            '3 active vehicles have November 2026 fuel not closed',
        );
        assert.equal(
            accessFuelCloseInboxMessage(1, '2026-11'),
            '1 active vehicle has November 2026 fuel not closed',
        );
        assert.equal(accessFuelCloseEmailSubject('2026-11'), 'Nov vehicle fuel not closed');
    });

    it('keeps the monthly-limit notice separate from the previous-month close notice', () => {
        const limit = noticeKeysForRecord({
            requestType: 'Vehicle Access Fuel Reminder',
            requestId: '674a1b2c3d4e5f6789012345',
            extra1: '2 vehicles have to add December 2026 monthly limit',
            extra2: '2026-12',
            extra3: JSON.stringify({ noticeKind: 'monthly-limit', monthKey: '2026-12' }),
        });
        const close = noticeKeysForRecord({
            requestType: 'Vehicle Access Fuel Reminder',
            requestId: '674a1b2c3d4e5f6789012345',
            extra1: '2 active vehicles have November 2026 fuel not closed',
            extra2: '2026-11',
            extra3: JSON.stringify({ noticeKind: 'month-close', monthKey: '2026-11' }),
        });
        assert.equal(limit.some((key) => close.includes(key)), false);
        assert.equal(close.some((key) => key.endsWith('|month-close')), true);
        const name = formatTaskDisplayParts({
            requestType: 'Vehicle Access Fuel Reminder',
            extra1: '2 active vehicles have November 2026 fuel not closed',
            extra2: '2026-11',
            extra3: JSON.stringify({ noticeKind: 'month-close', monthKey: '2026-11' }),
        });
        assert.equal(name.title, 'Fuel Closing');
        const limitName = formatTaskDisplayParts({
            requestType: 'Vehicle Access Fuel Reminder',
            extra1: '2 vehicles have to add December 2026 monthly limit',
            extra2: '2026-12',
            extra3: JSON.stringify({ noticeKind: 'monthly-limit', monthKey: '2026-12' }),
        });
        assert.equal(limitName.title, 'Fuel Limit');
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

import test from 'node:test';
import assert from 'node:assert/strict';
import { requesterNameFromService } from './vehicleServiceNotificationCopy.js';

test('the person who clicked Initiate stays the task requester', () => {
    const name = requesterNameFromService({
        remark: {
            initiatedByName: 'SHAMEEM ABDUL KAREEM',
            requestedByName: 'NESMI SHAMSUDEEN',
            createdByName: 'NESMI SHAMSUDEEN',
            detailsEnteredByName: 'NESMI SHAMSUDEEN',
            detailsEnteredByIsAdminOfficer: true,
        },
    });
    assert.equal(name, 'SHAMEEM ABDUL KAREEM');
});

test('an admin who both starts and sends the service remains the requester', () => {
    const name = requesterNameFromService({
        remark: {
            initiatedByName: 'NESMI SHAMSUDEEN',
            requestedByName: 'NESMI SHAMSUDEEN',
            createdByName: 'NESMI SHAMSUDEEN',
            detailsEnteredByName: 'NESMI SHAMSUDEEN',
            detailsEnteredByIsAdminOfficer: true,
        },
    });
    assert.equal(name, 'NESMI SHAMSUDEEN');
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { originalVehicleServiceRequester, requesterNameFromService } from './vehicleServiceNotificationCopy.js';

test('the clicker stays the requester when the stored initiator was replaced by the admin', () => {
    const name = requesterNameFromService({
        remark: {
            initiatedByName: 'NESMI SHAMSUDEEN',
            requestedByName: 'NESMI SHAMSUDEEN',
            createdByName: 'NESMI SHAMSUDEEN',
            detailsEnteredByName: 'NESMI SHAMSUDEEN',
            detailsEnteredByIsAdminOfficer: true,
            oilActivityLog: [{ type: 'service_created', byName: 'SHAMEEM ABDUL KAREEM' }],
        },
    });
    assert.equal(name, 'SHAMEEM ABDUL KAREEM');
});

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

test('a rejection does not replace the person who created the task', () => {
    const name = originalVehicleServiceRequester({
        requestedByName: 'NESMI SHAMSUDEEN',
        history: [
            { event: 'Created', actorName: 'SHAMEEM ABDUL KAREEM', detail: 'Created and assigned to NESMI SHAMSUDEEN.' },
            { event: 'Rejected', actorName: 'MOHAMMED RAMEES K A' },
        ],
    }, 'NESMI SHAMSUDEEN');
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

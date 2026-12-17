import test from 'node:test';
import assert from 'node:assert/strict';
import { adminEnteredTheServiceDetails, serviceStartLines } from './vehicleServiceActors.js';

test('an employee click and an admin send is one approval', () => {
    const remark = {
        initiatedByName: 'Raseel',
        detailsEnteredByName: 'NESMI',
        detailsEnteredByIsAdminOfficer: true,
    };
    assert.equal(adminEnteredTheServiceDetails(remark), true);
    assert.deepEqual(serviceStartLines(remark), [
        'Initiated by Raseel',
        'Created and approved by NESMI',
    ]);
});

test('an employee who enters the details still waits for admin approval', () => {
    const remark = {
        initiatedByName: 'Raseel',
        detailsEnteredByName: 'Raseel',
        submittedByIsAdminOfficer: false,
        adminOfficerAcceptedByName: 'NESMI',
    };
    assert.equal(adminEnteredTheServiceDetails(remark), false);
    assert.deepEqual(serviceStartLines(remark), [
        'Initiated and created by Raseel',
        'Approval by NESMI',
    ]);
});

test('an admin who initiates and enters the details has no second approval', () => {
    const remark = {
        initiatedByName: 'NESMI',
        detailsEnteredByName: 'NESMI',
        submittedByIsAdminOfficer: true,
        adminOfficerAcceptedByName: 'NESMI',
    };
    assert.equal(adminEnteredTheServiceDetails(remark), true);
    assert.deepEqual(serviceStartLines(remark), ['Initiated and created by NESMI']);
});

test('an admin send keeps the employee who clicked Initiate', () => {
    const remark = {
        initiatedByName: 'NESMI SHAMSUDEEN',
        requestedByName: 'NESMI SHAMSUDEEN',
        createdByName: 'NESMI SHAMSUDEEN',
        detailsEnteredByName: 'NESMI SHAMSUDEEN',
        detailsEnteredByIsAdminOfficer: true,
        oilActivityLog: [{ type: 'service_created', byName: 'SHAMEEM ABDUL KAREEM' }],
    };
    assert.deepEqual(serviceStartLines(remark), [
        'Initiated by SHAMEEM ABDUL KAREEM',
        'Created and approved by NESMI SHAMSUDEEN',
    ]);
});
test('a rejection returns the service to admin review', () => {
    const remark = {
        initiatedByName: 'NESMI',
        submittedByIsAdminOfficer: true,
        awaitingResend: true,
    };
    assert.equal(adminEnteredTheServiceDetails(remark), false);
    assert.deepEqual(serviceStartLines({ ...remark, awaitingResend: false }).length, 1);
});

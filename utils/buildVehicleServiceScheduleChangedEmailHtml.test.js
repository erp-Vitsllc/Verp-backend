import assert from 'node:assert/strict';
import test from 'node:test';
import {
    buildVehicleServiceScheduleChangedEmailHtml,
    vehicleServiceScheduleChangedSubject,
} from './buildVehicleServiceScheduleChangedEmailHtml.js';
import { rememberPreviousVehicleServiceSchedule } from './vehicleServiceScheduleChange.js';

test('schedule change mail compares the previous and revised schedule', () => {
    const html = buildVehicleServiceScheduleChangedEmailHtml({
        employeeName: 'Ali Driver',
        serviceType: 'Oil Service',
        vehicleName: 'Toyota Corolla',
        vehicleNumber: 'Dubai 24936',
        serviceNumber: 'VSR-0005',
        assetNumber: 'VEH-014',
        requestedBy: 'Priya Shah',
        requestedDate: '19 Dec 2026, 17:39',
        problemDescription: 'Engine noise',
        previousGarage: 'Old Garage',
        newGarage: 'Al Quoz Garage',
        previousStart: '21 Dec 2026, 09:00',
        newStart: '22 Dec 2026, 10:00',
        previousEnd: '21 Dec 2026, 12:00',
        newEnd: '22 Dec 2026, 13:00',
        garageLocation: 'Al Quoz, Dubai',
        contactPerson: 'Hassan',
        contactNumber: '0500000000',
        reason: 'Garage was closed',
        instructions: 'Bring the service card',
        documents: [{ name: 'authorization.pdf', url: 'https://files.example/authorization.pdf' }],
        detailsUrl: 'https://erp.example/service',
    });

    assert.equal(
        vehicleServiceScheduleChangedSubject('Toyota Corolla', 'VSR-0005'),
        'Vehicle Service Schedule Changed – Toyota Corolla – VSR-0005',
    );
    assert.match(html, /Dear Ali Driver,/);
    assert.match(html, /The service schedule for your assigned vehicle has been updated by the Vehicle Admin\./);
    assert.match(html, /Please follow the revised schedule below\./);
    assert.match(html, /Previous Schedule/);
    assert.match(html, /Revised Schedule/);
    assert.match(html, /Old Garage/);
    assert.match(html, /Al Quoz Garage/);
    assert.match(html, /21 Dec 2026, 09:00/);
    assert.match(html, /22 Dec 2026, 10:00/);
    assert.match(html, /Reason for Schedule Change: Garage was closed/);
    assert.match(html, /<a href="https:\/\/files.example\/authorization.pdf">authorization.pdf<\/a>/);
    assert.doesNotMatch(html, />https:\/\/files.example\/authorization.pdf</);
    assert.match(html, /View Updated Service Schedule/);
    assert.match(html, /<a href="https:\/\/erp.example\/service">https:\/\/erp.example\/service<\/a>/);
    assert.match(html, /VERP – Vehicle Management System/);
});

test('a saved schedule keeps the previous garage and times', () => {
    const next = {
        garageSubmittedByName: 'Admin',
        garageName: 'New Garage',
        serviceStartDate: '2026-12-22',
        serviceStartTime: '10:00',
    };
    rememberPreviousVehicleServiceSchedule(next, {
        garageSubmittedByName: 'Admin',
        garageName: 'Old Garage',
        serviceStartDate: '2026-12-21',
        serviceStartTime: '09:00',
        serviceEndDate: '2026-12-21',
        serviceEndTime: '12:00',
    });
    assert.equal(next.previousSchedule.garageName, 'Old Garage');
    assert.equal(next.previousSchedule.startTime, '09:00');
    assert.equal(next.garageName, 'New Garage');
});

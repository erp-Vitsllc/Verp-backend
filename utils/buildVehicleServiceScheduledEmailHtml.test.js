import assert from 'node:assert/strict';
import test from 'node:test';
import {
    buildVehicleServiceScheduledEmailHtml,
    vehicleServiceScheduledSubject,
} from './buildVehicleServiceScheduledEmailHtml.js';

test('scheduled service mail uses the assigned employee letter', () => {
    const html = buildVehicleServiceScheduledEmailHtml({
        employeeName: 'Ali Driver',
        serviceType: 'Oil Service',
        vehicleName: 'Toyota Corolla',
        vehicleNumber: 'Dubai 24936',
        serviceNumber: 'VSR-0005',
        assetNumber: 'VEH-014',
        requestedBy: 'Priya Shah',
        requestedDate: '19 Dec 2026, 17:39',
        problemDescription: 'Engine noise',
        garageName: 'Al Quoz Garage',
        garageLocation: 'Al Quoz, Dubai',
        mapLink: 'https://maps.example/garage',
        contactPerson: 'Hassan',
        contactNumber: '0500000000',
        serviceStartDate: '22 Dec 2026',
        serviceStartTime: '09:00',
        serviceEndDate: '22 Dec 2026',
        serviceEndTime: '12:00',
        instructions: 'Bring the service card',
        documents: [{ name: 'authorization.pdf', url: 'https://files.example/authorization.pdf' }],
        detailsUrl: 'https://erp.example/HRM/Asset/Vehicle/details/asset-1/oil-service/svc-1',
    });

    assert.equal(
        vehicleServiceScheduledSubject('Oil Service', 'Toyota Corolla', 'VSR-0005'),
        'Vehicle Service Scheduled – Toyota Corolla – VSR-0005',
    );
    assert.match(html, /Dear Ali Driver,/);
    assert.match(html, /Your assigned vehicle has been scheduled for <strong>Oil Service<\/strong>\./);
    assert.match(html, /Please proceed with the vehicle service according to the following schedule\./);
    assert.match(html, /Vehicle Name: Toyota Corolla/);
    assert.match(html, /Garage Name: Al Quoz Garage/);
    assert.match(html, /Google Maps Location: <a href="https:\/\/maps.example\/garage">/);
    assert.match(html, /Contact Person: Hassan/);
    assert.match(html, /Service Start Time: 09:00/);
    assert.match(html, /Expected Completion Time: 12:00/);
    assert.match(html, /Bring the service card/);
    assert.match(html, /<a href="https:\/\/files.example\/authorization.pdf">authorization.pdf<\/a>/);
    assert.doesNotMatch(html, />https:\/\/files.example\/authorization.pdf</);
    assert.match(html, /Please ensure the vehicle is delivered to the garage as scheduled\./);
    assert.match(html, /View Service Schedule/);
    assert.match(
        html,
        /<a href="https:\/\/erp.example\/HRM\/Asset\/Vehicle\/details\/asset-1\/oil-service\/svc-1">https:\/\/erp.example\/HRM\/Asset\/Vehicle\/details\/asset-1\/oil-service\/svc-1<\/a>/,
    );
    assert.match(html, /VERP – Vehicle Management System/);
    assert.doesNotMatch(html, /VEHICLE SERVICE SCHEDULED FOR/);
    assert.doesNotMatch(html, /Important note - GPS kilometer reading/);
});

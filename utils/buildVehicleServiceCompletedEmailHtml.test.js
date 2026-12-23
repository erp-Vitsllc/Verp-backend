import assert from 'node:assert/strict';
import test from 'node:test';
import {
    buildVehicleServiceCompletedEmailHtml,
    vehicleServiceCompletedSubject,
} from './buildVehicleServiceCompletedEmailHtml.js';

test('completed service mail uses the completion card with live details', () => {
    const html = buildVehicleServiceCompletedEmailHtml({
        vehicleName: 'Toyota Hilux',
        serviceType: 'Oil Service',
        serviceNumber: 'VS-2026-0028',
        actualCost: 'AED 450.00',
        currentStatus: 'Payment Pending',
        serviceStart: '17 Dec 2026, 09:00 AM',
        serviceCompleted: '17 Dec 2026, 12:30 PM',
        history: [
            { label: 'Service Initiated', detail: 'Employee A — 16 Dec · 09:00 AM' },
            { label: 'Admin Review Completed', detail: 'Vehicle Admin — 16 Dec · 10:00 AM' },
            { label: 'HR Approved', detail: 'HR Officer — 16 Dec · 11:00 AM' },
            { label: 'Accounts Approved', detail: 'Accounts Officer — 16 Dec · 01:00 PM' },
            { label: 'Service Scheduled', detail: 'Vehicle Admin — 16 Dec · 02:00 PM' },
            { label: 'Service Completed', detail: 'Vehicle Admin — 17 Dec · 12:30 PM' },
        ],
        documents: [
            { name: 'Delivery-Note-DO-260013.pdf', url: 'https://files.example/asset-service-invoices/2cd2e36f-fa34-4b58-bc4d-0e47718daa4a-Delivery-Note-DO-260013.pdf?X-Amz-Signature=abc' },
            { name: 'https://files.example/asset-service-workflow-completion/38f98ce5-6306-4817-802b-36981bd40420-Garage-Service-Report.pdf', url: 'https://files.example/asset-service-workflow-completion/38f98ce5-6306-4817-802b-36981bd40420-Garage-Service-Report.pdf?X-Amz-Signature=abc' },
        ],
        detailsUrl: 'https://erp.example/service',
    });

    assert.equal(
        vehicleServiceCompletedSubject('Toyota Hilux', 'VS-2026-0028'),
        'Vehicle Service Completed – Toyota Hilux – VS-2026-0028',
    );
    assert.match(html, /VEGA DIGITAL/);
    assert.match(html, /VERP/);
    assert.match(html, /Vehicle Service Completed/);
    assert.match(html, /Toyota Hilux \| Oil Service \| VS-2026-0028/);
    assert.match(html, /AED 450.00/);
    assert.match(html, /Payment Pending/);
    assert.match(html, /17 Dec 2026, 09:00 AM/);
    assert.match(html, /17 Dec 2026, 12:30 PM/);
    assert.match(html, /Workflow History/);
    assert.match(html, /Service Initiated/);
    assert.match(html, /Admin Review Completed/);
    assert.match(html, /HR Approved/);
    assert.match(html, /Accounts Approved/);
    assert.match(html, /Service Scheduled/);
    assert.match(html, /Delivery-Note-DO-260013.pdf/);
    assert.match(html, /Garage-Service-Report.pdf/);
    assert.doesNotMatch(html, />https:\/\/files.example\/asset-service-invoices\//);
    assert.doesNotMatch(html, /X-Amz-Signature=abc<\/a>/);
    assert.match(html, /View Complete Service Record/);
    assert.match(html, /<a href="https:\/\/erp.example\/service">https:\/\/erp.example\/service<\/a>/);
    assert.doesNotMatch(html, /VEHICLE OIL SERVICE COMPLETION/);
    assert.doesNotMatch(html, /Important reminder/);
});

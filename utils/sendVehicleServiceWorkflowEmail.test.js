import assert from 'node:assert/strict';
import test from 'node:test';
import {
    buildVehicleServiceCreatedMail,
    buildVehicleServiceHrApprovalMail,
    buildVehicleServiceHrRejectionMail,
    buildVehicleServiceAccountsRejectionMail,
    buildVehicleServiceHrResubmitMail,
    buildVehicleServiceAccountsApprovalMail,
    buildVehicleServiceAccountsResubmitMail,
    buildVehicleServiceScheduleMail,
    buildVehicleServicePaymentMail,
    buildVehicleServiceDamageFineMail,
    buildVehicleServiceClosedMail,
    vehicleServiceEmailTypeLabel,
} from './sendVehicleServiceWorkflowEmail.js';

test('created service mail fills every template field from the request', () => {
    const mail = buildVehicleServiceCreatedMail({
        asset: {
            _id: 'asset-1',
            name: 'Fortuner',
            vehicleBrand: 'Toyota',
            assetId: 'VEH-014',
            plateEmirate: 'Dubai',
            plateNumber: 'A 12345',
        },
        service: {
            _id: 'svc-1',
            serviceReqNo: 'VSR-1008',
            serviceType: 'Mechanical Work',
            description: 'Engine noise',
            remark: JSON.stringify({
                initiatedAt: '2026-12-19T13:39:00.000Z',
                problemDescription: 'Engine noise while accelerating',
                requestedByName: 'Priya Shah',
            }),
        },
        requesterName: 'Priya Shah',
        adminName: 'Omar Admin',
        serviceLink: 'https://erp.example/HRM/Asset/Vehicle/details/asset-1/mechanical-work/svc-1',
    });

    assert.equal(mail.subject, 'New Vehicle Service Request – Toyota Fortuner – VSR-1008');
    assert.match(mail.html, /Dear Omar Admin/);
    assert.match(mail.html, /<strong>Priya Shah<\/strong>/);
    assert.match(mail.html, /Vehicle Name: Toyota Fortuner/);
    assert.match(mail.html, /Vehicle Number: Dubai A 12345/);
    assert.match(mail.html, /Service Number: VSR-1008/);
    assert.match(mail.html, /Asset Number: VEH-014/);
    assert.match(mail.html, /Service Type: Mechanical Work/);
    assert.match(mail.html, /Requested By: Priya Shah/);
    assert.match(mail.html, /Requested Date: 19 Dec 2026/);
    assert.match(mail.html, /Engine noise while accelerating/);
    assert.match(mail.html, /Please review the request and submit the necessary information for approval/);
    assert.match(
        mail.html,
        /https:\/\/erp\.example\/HRM\/Asset\/Vehicle\/details\/asset-1\/mechanical-work\/svc-1/,
    );
    assert.match(mail.html, /VERP – Vehicle Management System/);
});

test('created service mail uses the same template fields for every service type', () => {
    const types = ['Oil Service', 'Tire Change', 'Mechanical Work', 'Body Work', 'Accident Repair', 'Car Wash'];
    for (const serviceType of types) {
        const mail = buildVehicleServiceCreatedMail({
            asset: { name: 'Hiace', assetId: 'VEH-002', plateNumber: 'B 9' },
            service: {
                serviceReqNo: 'VSR-2',
                serviceType,
                remark: { problemDescription: `${serviceType} issue`, initiatedAt: '2026-12-19T10:00:00.000Z' },
            },
            requesterName: 'Ali',
            adminName: 'Admin',
            serviceLink: 'https://erp.example/service',
        });
        assert.match(mail.html, new RegExp(`Service Type: ${vehicleServiceEmailTypeLabel(serviceType)}`));
        assert.match(mail.html, new RegExp(`${serviceType} issue`));
        assert.match(mail.html, /Open Vehicle Service Request/);
    }
});

test('HR approval mail uses the new letter for every service type', async () => {
    const types = ['Oil Service', 'Tire Change', 'Mechanical Work', 'Body Work', 'Accident Repair', 'Car Wash'];
    for (const serviceType of types) {
        const mail = await buildVehicleServiceHrApprovalMail({
            asset: {
                _id: 'asset-1',
                name: 'Fortuner',
                vehicleBrand: 'Toyota',
                assetId: 'VEH-014',
                plateEmirate: 'Dubai',
                plateNumber: 'A 12345',
            },
            service: {
                _id: 'svc-1',
                serviceReqNo: 'VSR-1008',
                serviceType,
                attachment: 'https://files.example/quote-1.pdf',
                quotation2: 'https://files.example/quote-2.pdf',
                remark: {
                    problemDescription: 'Engine noise while accelerating',
                    requestedByName: 'Priya Shah',
                    vehicleDrivenByName: 'Ali Driver',
                    estimatedCost: 450,
                    costResponsibility: 'company',
                    companyName: 'VeRP Fleet',
                    companyShare: 450,
                    employeeShare: 0,
                    paymentMethod: 'cash',
                    adminReviewRemarks: 'Quotes checked',
                    attachmentName: 'quote-1.pdf',
                    quotation1Amount: 450,
                    quotation2Name: 'quote-2.pdf',
                    quotation2Amount: 500,
                    initiatedAt: '2026-12-19T13:39:00.000Z',
                },
            },
            requesterName: 'Priya Shah',
            serviceLink: 'https://erp.example/HRM/Asset/Vehicle/details/asset-1/mechanical-work/svc-1',
            quoteLinks: [
                { label: 'Quotation 1', name: 'quote-1.pdf', amount: 450, href: 'https://files.example/quote-1.pdf' },
                { label: 'Quotation 2', name: 'quote-2.pdf', amount: 500, href: 'https://files.example/quote-2.pdf' },
            ],
        });
        assert.equal(mail.subject, 'Seeking HR Approval for Vehicle Service – Toyota Fortuner – VSR-1008');
        assert.match(mail.html, /Dear HR,/);
        assert.match(mail.html, /Priya Shah/);
        assert.match(mail.html, /reviewed by the Vehicle Admin/);
        assert.match(mail.html, /Kindly review the service information and provide your approval/);
        assert.match(mail.html, /Vehicle Name: Toyota Fortuner/);
        assert.match(mail.html, /Estimated Service Cost: AED 450.00/);
        assert.match(mail.html, /Company Share: AED 450.00/);
        assert.match(mail.html, /Employee Share: AED 0.00/);
        assert.match(mail.html, /<a href="https:\/\/files.example\/quote-1.pdf">quote-1.pdf<\/a>/);
        assert.match(mail.html, /<a href="https:\/\/files.example\/quote-2.pdf">quote-2.pdf<\/a>/);
        assert.doesNotMatch(mail.html, />https:\/\/files.example\/quote-1.pdf</);
        assert.doesNotMatch(mail.paragraphs.join('\n'), /https:\/\/files.example\/quote-1.pdf/);
        assert.match(mail.html, /Admin Remarks/);
        assert.match(mail.html, /Quotes checked/);
        assert.match(mail.html, /https:\/\/erp.example\/HRM\/Asset\/Vehicle\/details\/asset-1\/mechanical-work\/svc-1/);
        assert.match(
            mail.html,
            /<a href="https:\/\/erp.example\/HRM\/Asset\/Vehicle\/details\/asset-1\/mechanical-work\/svc-1">https:\/\/erp.example\/HRM\/Asset\/Vehicle\/details\/asset-1\/mechanical-work\/svc-1<\/a>/,
        );
        assert.doesNotMatch(mail.html, /Hello <strong>/);
        assert.match(mail.html, new RegExp(`Service Type: ${vehicleServiceEmailTypeLabel(serviceType)}`));
    }
});

test('HR rejection mail uses the admin letter for every service type', () => {
    const types = ['Oil Service', 'Tire Change', 'Mechanical Work', 'Body Work', 'Accident Repair', 'Car Wash'];
    for (const serviceType of types) {
        const mail = buildVehicleServiceHrRejectionMail({
            asset: {
                _id: 'asset-1',
                name: 'Corolla',
                vehicleBrand: 'Toyota',
                assetId: 'VEH-014',
                plateEmirate: 'Dubai',
                plateNumber: '24936',
            },
            service: {
                _id: 'svc-1',
                serviceReqNo: 'VSR-0005',
                serviceType,
                remark: {
                    workflowReturnNote: 'add amount',
                    workflowRejectedFrom: 'hr',
                    workflowRejectedBy: 'HR Officer',
                    workflowRejectedAt: '2026-12-21T08:07:00.000Z',
                    requestedByName: 'Priya Shah',
                    problemDescription: 'Engine noise',
                    initiatedAt: '2026-12-19T13:39:00.000Z',
                },
            },
            adminName: 'Raseel Muhmmad',
            serviceLink: 'https://erp.example/HRM/Asset/Vehicle/details/asset-1/oil-service/svc-1',
        });
        assert.equal(mail.subject, 'Vehicle Service Request Rejected by HR – VSR-0005');
        assert.match(mail.html, /Dear Raseel Muhmmad,/);
        assert.match(mail.html, /Your submitted vehicle service request has been rejected by HR\./);
        assert.match(mail.html, /Vehicle Service Details/);
        assert.match(mail.html, /Vehicle Name: Toyota Corolla/);
        assert.match(mail.html, /Vehicle Number: Dubai 24936/);
        assert.match(mail.html, /Service Number: VSR-0005/);
        assert.match(mail.html, /Rejected By: HR Officer/);
        assert.match(mail.html, /Rejected Date: 21 Dec 2026/);
        assert.match(mail.html, /Rejection Reason: add amount/);
        assert.match(mail.html, /Please review the rejection reason, make the necessary corrections and resubmit the service request for HR approval\./);
        assert.match(mail.html, /Edit and Resubmit Service Request/);
        assert.match(mail.html, /https:\/\/erp.example\/HRM\/Asset\/Vehicle\/details\/asset-1\/oil-service\/svc-1/);
        assert.match(
            mail.html,
            /<a href="https:\/\/erp.example\/HRM\/Asset\/Vehicle\/details\/asset-1\/oil-service\/svc-1">https:\/\/erp.example\/HRM\/Asset\/Vehicle\/details\/asset-1\/oil-service\/svc-1<\/a>/,
        );
        assert.match(mail.html, /VERP – Vehicle Management System/);
        assert.doesNotMatch(mail.html, /Hello <strong>/);
        assert.doesNotMatch(mail.html, /for the following reason/);
    }
});

test('Accounts rejection mail uses the admin letter for every service type', () => {
    const types = ['Oil Service', 'Tire Change', 'Mechanical Work', 'Body Work', 'Accident Repair', 'Car Wash'];
    for (const serviceType of types) {
        const mail = buildVehicleServiceAccountsRejectionMail({
            asset: {
                _id: 'asset-1',
                name: 'Corolla',
                vehicleBrand: 'Toyota',
                assetId: 'VEH-014',
                plateEmirate: 'Dubai',
                plateNumber: '24936',
            },
            service: {
                _id: 'svc-1',
                serviceReqNo: 'VSR-0005',
                serviceType,
                remark: {
                    workflowReturnNote: 'correct company share',
                    workflowRejectedFrom: 'accounts',
                    workflowRejectedBy: 'Accounts Officer',
                    workflowRejectedAt: '2026-12-21T08:40:00.000Z',
                    requestedByName: 'Priya Shah',
                    problemDescription: 'Engine noise',
                    initiatedAt: '2026-12-19T13:39:00.000Z',
                    hrReviewApprovedAmount: 450,
                },
            },
            adminName: 'Raseel Muhmmad',
            serviceLink: 'https://erp.example/HRM/Asset/Vehicle/details/asset-1/oil-service/svc-1',
        });
        assert.equal(mail.subject, 'Vehicle Service Request Rejected by Accounts – VSR-0005');
        assert.match(mail.html, /Dear Raseel Muhmmad,/);
        assert.match(mail.html, /The following vehicle service request has been rejected by Accounts\./);
        assert.match(mail.html, /Vehicle Service Details/);
        assert.match(mail.html, /Vehicle Name: Toyota Corolla/);
        assert.match(mail.html, /Rejected By: Accounts Officer/);
        assert.match(mail.html, /Rejected Date: 21 Dec 2026/);
        assert.match(mail.html, /Rejected Date: 21 Dec 2026, \d{2}:\d{2}/);
        assert.match(mail.html, /Estimated Service Cost: AED 450.00/);
        assert.match(mail.html, /Rejection Reason: correct company share/);
        assert.match(mail.html, /Please review the financial information, make the necessary corrections and resubmit the service request through the approval workflow\./);
        assert.match(mail.html, /Edit and Resubmit Service Request/);
        assert.match(mail.html, /https:\/\/erp.example\/HRM\/Asset\/Vehicle\/details\/asset-1\/oil-service\/svc-1/);
        assert.match(mail.html, /VERP – Vehicle Management System/);
        assert.doesNotMatch(mail.html, /returned for correction/);
        assert.doesNotMatch(mail.html, /Hello <strong>/);
        assert.match(mail.html, new RegExp(`Service Type: ${vehicleServiceEmailTypeLabel(serviceType)}`));
    }
});

test('HR resubmit mail uses the corrected request letter for every service type', async () => {
    const types = ['Oil Service', 'Tire Change', 'Mechanical Work', 'Body Work', 'Accident Repair', 'Car Wash'];
    for (const serviceType of types) {
        const mail = await buildVehicleServiceHrResubmitMail({
            asset: {
                _id: 'asset-1',
                name: 'Corolla',
                vehicleBrand: 'Toyota',
                assetId: 'VEH-014',
                plateEmirate: 'Dubai',
                plateNumber: '24936',
            },
            service: {
                _id: 'svc-1',
                serviceReqNo: 'VSR-0005',
                serviceType,
                attachment: 'https://files.example/quote-1.pdf',
                remark: {
                    previousRejectionReason: 'add amount',
                    requestedByName: 'Priya Shah',
                    problemDescription: 'Engine noise after correction',
                    initiatedAt: '2026-12-19T13:39:00.000Z',
                    quotation1Amount: 450,
                    attachmentName: 'quote-1.pdf',
                    companyShare: 450,
                    employeeShare: 0,
                    hrResubmittedByName: 'Raseel Muhmmad',
                    hrResubmittedAt: '2026-12-21T08:20:00.000Z',
                    adminReviewRemarks: 'Added quotation amount',
                },
            },
            hrName: 'HR Officer',
            adminName: 'Raseel Muhmmad',
            serviceLink: 'https://erp.example/HRM/Asset/Vehicle/details/asset-1/oil-service/svc-1',
            quoteLinks: [
                { label: 'Quotation 1', name: 'quote-1.pdf', amount: 450, href: 'https://files.example/quote-1.pdf' },
            ],
        });
        assert.equal(mail.subject, 'Vehicle Service Request Resubmitted for HR Approval – Toyota Corolla – VSR-0005');
        assert.match(mail.html, /Dear HR Officer,/);
        assert.match(mail.html, /The previously rejected vehicle service request has been corrected and resubmitted by <strong>Raseel Muhmmad<\/strong>\./);
        assert.match(mail.html, /Kindly review the updated information and provide your approval\./);
        assert.match(mail.html, /Vehicle Service Details/);
        assert.match(mail.html, /Vehicle Name: Toyota Corolla/);
        assert.match(mail.html, /Previous Rejection Reason: add amount/);
        assert.match(mail.html, /Corrections Made: Added quotation amount/);
        assert.match(mail.html, /Revised Estimated Cost: AED 450.00/);
        assert.match(mail.html, /Company Liability: AED 450.00/);
        assert.match(mail.html, /Employee Liability: AED 0.00/);
        assert.match(mail.html, /<a href="https:\/\/files.example\/quote-1.pdf">quote-1.pdf<\/a>/);
        assert.doesNotMatch(mail.html, />https:\/\/files.example\/quote-1.pdf</);
        assert.doesNotMatch(mail.paragraphs.join('\n'), /https:\/\/files.example\/quote-1.pdf/);
        assert.match(mail.html, /Resubmitted By: Raseel Muhmmad/);
        assert.match(mail.html, /Resubmitted Date: 21 Dec 2026/);
        assert.match(mail.html, /Review Resubmitted Request/);
        assert.match(mail.html, /https:\/\/erp.example\/HRM\/Asset\/Vehicle\/details\/asset-1\/oil-service\/svc-1/);
        assert.match(mail.html, /VERP – Vehicle Management System/);
        assert.doesNotMatch(mail.html, /Seeking HR Approval/);
        assert.doesNotMatch(mail.html, /Hello <strong>/);
        assert.match(mail.html, new RegExp(`Service Type: ${vehicleServiceEmailTypeLabel(serviceType)}`));
    }
});

test('Accounts resubmit mail uses the corrected request letter for every service type', async () => {
    const types = ['Oil Service', 'Tire Change', 'Mechanical Work', 'Body Work', 'Accident Repair', 'Car Wash'];
    for (const serviceType of types) {
        const mail = await buildVehicleServiceAccountsResubmitMail({
            asset: {
                _id: 'asset-1',
                name: 'Corolla',
                vehicleBrand: 'Toyota',
                assetId: 'VEH-014',
                plateEmirate: 'Dubai',
                plateNumber: '24936',
            },
            service: {
                _id: 'svc-1',
                serviceReqNo: 'VSR-0005',
                serviceType,
                attachment: 'https://files.example/quote-1.pdf',
                remark: {
                    previousRejectionReason: 'correct company share',
                    requestedByName: 'Priya Shah',
                    problemDescription: 'Engine noise after correction',
                    initiatedAt: '2026-12-19T13:39:00.000Z',
                    quotation1Amount: 450,
                    attachmentName: 'quote-1.pdf',
                    hrReviewApprovedAmount: 450,
                    companyShare: 450,
                    employeeShare: 0,
                    accountsResubmittedByName: 'Raseel Muhmmad',
                    accountsResubmittedAt: '2026-12-21T08:20:00.000Z',
                    adminReviewRemarks: 'Corrected company share',
                },
            },
            accountsName: 'Accounts Officer',
            adminName: 'Raseel Muhmmad',
            serviceLink: 'https://erp.example/HRM/Asset/Vehicle/details/asset-1/oil-service/svc-1',
            quoteLinks: [
                { label: 'Quotation 1', name: 'quote-1.pdf', amount: 450, href: 'https://files.example/quote-1.pdf' },
            ],
        });
        assert.equal(mail.subject, 'Vehicle Service Request Resubmitted for Accounts Approval – Toyota Corolla – VSR-0005');
        assert.match(mail.html, /Dear Accounts Officer,/);
        assert.match(mail.html, /The previously rejected vehicle service request has been corrected and resubmitted by <strong>Raseel Muhmmad<\/strong>\./);
        assert.match(mail.html, /Kindly review the updated information and provide your approval\./);
        assert.match(mail.html, /Vehicle Service Details/);
        assert.match(mail.html, /Vehicle Name: Toyota Corolla/);
        assert.match(mail.html, /Previous Rejection Reason: correct company share/);
        assert.match(mail.html, /Corrections Made: Corrected company share/);
        assert.match(mail.html, /Revised Estimated Cost: AED 450.00/);
        assert.match(mail.html, /Company Liability: AED 450.00/);
        assert.match(mail.html, /Employee Liability: AED 0.00/);
        assert.match(mail.html, /Approved Quotation:/);
        assert.match(mail.html, /<a href="https:\/\/files.example\/quote-1.pdf">quote-1.pdf<\/a>/);
        assert.doesNotMatch(mail.html, />https:\/\/files.example\/quote-1.pdf</);
        assert.doesNotMatch(mail.paragraphs.join('\n'), /https:\/\/files.example\/quote-1.pdf/);
        assert.match(mail.html, /Resubmitted By: Raseel Muhmmad/);
        assert.match(mail.html, /Resubmitted Date: 21 Dec 2026/);
        assert.match(mail.html, /Review Resubmitted Request/);
        assert.match(mail.html, /https:\/\/erp.example\/HRM\/Asset\/Vehicle\/details\/asset-1\/oil-service\/svc-1/);
        assert.match(mail.html, /VERP – Vehicle Management System/);
        assert.doesNotMatch(mail.html, /Dear HR Officer,/);
        assert.doesNotMatch(mail.html, /Resubmitted for HR Approval/);
        assert.doesNotMatch(mail.html, /Hello <strong>/);
        assert.match(mail.html, new RegExp(`Service Type: ${vehicleServiceEmailTypeLabel(serviceType)}`));
    }
});

test('Accounts approval mail uses the HR-approved letter for every service type', async () => {
    const types = ['Oil Service', 'Tire Change', 'Mechanical Work', 'Body Work', 'Accident Repair', 'Car Wash'];
    for (const serviceType of types) {
        const mail = await buildVehicleServiceAccountsApprovalMail({
            asset: {
                _id: 'asset-1',
                name: 'Fortuner',
                vehicleBrand: 'Toyota',
                assetId: 'VEH-014',
                plateEmirate: 'Dubai',
                plateNumber: 'A 12345',
            },
            service: {
                _id: 'svc-1',
                serviceReqNo: 'VSR-1008',
                serviceType,
                attachment: 'https://files.example/quote-1.pdf',
                remark: {
                    problemDescription: 'Engine noise while accelerating',
                    requestedByName: 'Priya Shah',
                    vehicleDrivenByName: 'Ali Driver',
                    estimatedCost: 450,
                    companyName: 'VeRP Fleet',
                    companyShare: 300,
                    employeeShare: 150,
                    attachmentName: 'quote-1.pdf',
                    quotation1Amount: 450,
                    initiatedAt: '2026-12-19T13:39:00.000Z',
                    hrApprovedByName: 'HR Officer',
                    hrApprovedAt: '2026-12-21T07:10:00.000Z',
                    hrRemarks: 'Quote selected',
                },
            },
            accountsName: 'Accounts Officer',
            requesterName: 'Priya Shah',
            serviceLink: 'https://erp.example/HRM/Asset/Vehicle/details/asset-1/mechanical-work/svc-1',
            quoteLinks: [
                { label: 'Quotation 1', name: 'quote-1.pdf', amount: 450, href: 'https://files.example/quote-1.pdf' },
            ],
        });
        assert.equal(mail.subject, 'Seeking Accounts Approval for Vehicle Service – Toyota Fortuner – VSR-1008');
        assert.match(mail.html, /Dear Accounts Officer,/);
        assert.match(mail.html, /initiated by <strong>Priya Shah<\/strong>/);
        assert.match(mail.html, /reviewed and approved by HR/);
        assert.match(mail.html, /Please review the service cost, approved quotation and financial responsibility, and provide your approval/);
        assert.match(mail.html, /Approved Quotation:/);
        assert.match(mail.html, /Vehicle Service Details/);
        assert.match(mail.html, /Vehicle Name: Toyota Fortuner/);
        assert.match(mail.html, /Estimated Cost: AED 450.00/);
        assert.match(mail.html, /Company Name: VeRP Fleet/);
        assert.match(mail.html, /Company Liability: AED 300.00/);
        assert.match(mail.html, /Responsible Employee: Ali Driver/);
        assert.match(mail.html, /Employee Liability: AED 150.00/);
        assert.match(mail.html, /<a href="https:\/\/files.example\/quote-1.pdf">quote-1.pdf<\/a>/);
        assert.doesNotMatch(mail.html, />https:\/\/files.example\/quote-1.pdf</);
        assert.match(mail.html, /Approved By: HR Officer/);
        assert.match(mail.html, /Approved Date: 21 Dec 2026/);
        assert.match(mail.html, /HR Remarks: Quote selected/);
        assert.match(mail.html, /Review and Approve Service/);
        assert.match(mail.html, /https:\/\/erp.example\/HRM\/Asset\/Vehicle\/details\/asset-1\/mechanical-work\/svc-1/);
        assert.match(
            mail.html,
            /<a href="https:\/\/erp.example\/HRM\/Asset\/Vehicle\/details\/asset-1\/mechanical-work\/svc-1">https:\/\/erp.example\/HRM\/Asset\/Vehicle\/details\/asset-1\/mechanical-work\/svc-1<\/a>/,
        );
        assert.match(mail.html, /VERP – Vehicle Management System/);
        assert.doesNotMatch(mail.html, /Hello <strong>/);
        assert.match(mail.html, new RegExp(`Service Type: ${vehicleServiceEmailTypeLabel(serviceType)}`));
    }
});

test('schedule mail uses the Accounts approval letter for every service type', () => {
    const types = ['Oil Service', 'Tire Change', 'Mechanical Work', 'Body Work', 'Accident Repair', 'Car Wash'];
    for (const serviceType of types) {
        const mail = buildVehicleServiceScheduleMail({
            asset: {
                _id: 'asset-1',
                name: 'Corolla',
                vehicleBrand: 'Toyota',
                assetId: 'VEH-014',
                plateEmirate: 'Dubai',
                plateNumber: '24936',
            },
            service: {
                _id: 'svc-1',
                serviceReqNo: 'VSR-0005',
                serviceType,
                remark: {
                    requestedByName: 'Priya Shah',
                    problemDescription: 'Engine noise',
                    initiatedAt: '2026-12-19T13:39:00.000Z',
                    hrReviewApprovedAmount: 450,
                    companyName: 'VeRP Fleet',
                    companyShare: 300,
                    employeeShare: 150,
                    hrApprovedByName: 'HR Officer',
                    hrApprovedAt: '2026-12-21T07:10:00.000Z',
                    accountsApprovedByName: 'Accounts Officer',
                    accountsApprovedAt: '2026-12-21T08:30:00.000Z',
                    accountsRemarks: 'Shares checked',
                },
            },
            adminName: 'Raseel Muhmmad',
            serviceLink: 'https://erp.example/HRM/Asset/Vehicle/details/asset-1/oil-service/svc-1',
        });
        assert.equal(mail.subject, 'Vehicle Service Approved – Service Scheduling Required – Toyota Corolla – VSR-0005');
        assert.match(mail.html, /Dear Raseel Muhmmad,/);
        assert.match(mail.html, /The following vehicle service request has been successfully approved by HR and Accounts\./);
        assert.match(mail.html, /Please proceed with scheduling the vehicle service and notify the assigned employee\./);
        assert.match(mail.html, /Vehicle Service Details/);
        assert.match(mail.html, /Vehicle Name: Toyota Corolla/);
        assert.match(mail.html, /Approved Estimated Cost: AED 450.00/);
        assert.match(mail.html, /Company Name: VeRP Fleet/);
        assert.match(mail.html, /Company Liability: AED 300.00/);
        assert.match(mail.html, /Employee Liability: AED 150.00/);
        assert.match(mail.html, /HR Approved By: HR Officer/);
        assert.match(mail.html, /HR Approved Date: 21 Dec 2026/);
        assert.match(mail.html, /Accounts Approved By: Accounts Officer/);
        assert.match(mail.html, /Accounts Approved Date: 21 Dec 2026/);
        assert.match(mail.html, /Accounts Remarks: Shares checked/);
        assert.match(mail.html, /Please update the garage information, service start date, expected completion date and other necessary details\./);
        assert.match(mail.html, /Create Service Schedule/);
        assert.match(mail.html, /https:\/\/erp.example\/HRM\/Asset\/Vehicle\/details\/asset-1\/oil-service\/svc-1/);
        assert.match(
            mail.html,
            /<a href="https:\/\/erp.example\/HRM\/Asset\/Vehicle\/details\/asset-1\/oil-service\/svc-1">https:\/\/erp.example\/HRM\/Asset\/Vehicle\/details\/asset-1\/oil-service\/svc-1<\/a>/,
        );
        assert.match(mail.html, /VERP – Vehicle Management System/);
        assert.doesNotMatch(mail.html, /Accounts approved this vehicle service\. Please create the service schedule\./);
        assert.doesNotMatch(mail.html, /Hello <strong>/);
        assert.match(mail.html, new RegExp(`Service Type: ${vehicleServiceEmailTypeLabel(serviceType)}`));
    }
});

test('payment mail asks Accounts to complete the financial details', async () => {
    const types = ['Oil Service', 'Tire Change', 'Mechanical Work', 'Body Work', 'Accident Repair', 'Car Wash'];
    for (const serviceType of types) {
        const mail = await buildVehicleServicePaymentMail({
            asset: {
                _id: 'asset-1',
                name: 'Corolla',
                vehicleBrand: 'Toyota',
                assetId: 'VEH-014',
                plateEmirate: 'Dubai',
                plateNumber: '24936',
            },
            service: {
                _id: 'svc-1',
                serviceReqNo: 'VSR-0005',
                serviceType,
                value: 500,
                shopInvoice: 'https://files.example/asset-service-invoices/2cd2e36f-fa34-4b58-bc4d-0e47718daa4a-Delivery-Note-DO-260013.pdf',
                serviceCompletionReport: 'https://files.example/asset-service-workflow-completion/38f98ce5-6306-4817-802b-36981bd40420-Garage-Service-Report.pdf',
                remark: {
                    requestedByName: 'Priya Shah',
                    problemDescription: 'Engine noise',
                    initiatedAt: '2026-12-19T13:39:00.000Z',
                    garageName: 'Al Quoz Garage',
                    vehicleServiceCompletedAt: '2026-12-21T08:30:00.000Z',
                    hrReviewApprovedAmount: 450,
                    actualServiceCost: 500,
                    companyName: 'VeRP Fleet',
                    companyShare: 300,
                    employeeShare: 200,
                    vehicleDrivenByName: 'Ali Driver',
                    garageInvoiceName: 'Delivery-Note-DO-260013.pdf',
                    garageReportName: 'Garage-Service-Report.pdf',
                },
            },
            accountsName: 'Accounts Officer',
            requesterName: 'Priya Shah',
            serviceLink: 'https://erp.example/HRM/Asset/Vehicle/details/asset-1/oil-service/svc-1',
        });
        assert.equal(mail.subject, 'Payment and Accounts Information Required – Toyota Corolla – VSR-0005');
        assert.match(mail.html, /Dear Accounts Officer,/);
        assert.match(mail.html, /The following vehicle service has been completed successfully\./);
        assert.match(mail.html, /Please proceed with the payment, update the Accounts information and complete the necessary financial procedures\./);
        assert.match(mail.html, /Vehicle Service Details/);
        assert.match(mail.html, /Garage \/ Vendor Name: Al Quoz Garage/);
        assert.match(mail.html, /Approved Estimated Cost: AED 450.00/);
        assert.match(mail.html, /Actual Invoice Amount: AED 500.00/);
        assert.match(mail.html, /Cost Variance: AED 50.00/);
        assert.match(mail.html, /Company Name: VeRP Fleet/);
        assert.match(mail.html, /Company Liability: AED 300.00/);
        assert.match(mail.html, /Responsible Employee: Ali Driver/);
        assert.match(mail.html, /Employee Liability: AED 200.00/);
        assert.match(mail.html, /Insurance Contribution: Not applicable/);
        assert.match(mail.html, /Garage Invoice: <a href="https:\/\/files.example\/asset-service-invoices\/2cd2e36f-fa34-4b58-bc4d-0e47718daa4a-Delivery-Note-DO-260013.pdf">Delivery-Note-DO-260013.pdf<\/a>/);
        assert.doesNotMatch(mail.html, />https:\/\/files.example\/asset-service-invoices\//);
        assert.doesNotMatch(mail.paragraphs.join('\n'), /https:\/\/files.example\/asset-service-invoices\//);
        assert.match(mail.html, /Garage Report: <a href="https:\/\/files.example\/asset-service-workflow-completion\/38f98ce5-6306-4817-802b-36981bd40420-Garage-Service-Report.pdf">Garage-Service-Report.pdf<\/a>/);
        assert.match(mail.html, /Please update the vendor name, bill number, bill date, company, chart of accounts, invoice amount and payment information\./);
        assert.match(mail.html, /If employee liability is applicable, please initiate the Vehicle Damage Fine approval procedure\./);
        assert.match(mail.html, /Open Accounts &amp; Payment Section/);
        assert.match(
            mail.html,
            /<a href="https:\/\/erp.example\/HRM\/Asset\/Vehicle\/details\/asset-1\/oil-service\/svc-1">https:\/\/erp.example\/HRM\/Asset\/Vehicle\/details\/asset-1\/oil-service\/svc-1<\/a>/,
        );
        assert.match(mail.html, /VERP – Vehicle Management System/);
        assert.doesNotMatch(mail.html, /Payment Required – Completed Vehicle Service/);
        assert.match(mail.html, new RegExp(`Service Type: ${vehicleServiceEmailTypeLabel(serviceType)}`));
    }
});

test('damage fine mail asks the configured approver to review the linked fine', async () => {
    const mail = await buildVehicleServiceDamageFineMail({
        asset: {
            _id: 'asset-1',
            name: 'Corolla',
            vehicleBrand: 'Toyota',
            assetId: 'VEH-014',
            plateEmirate: 'Dubai',
            plateNumber: '24936',
        },
        service: {
            _id: 'svc-1',
            serviceReqNo: 'VSR-0005',
            serviceType: 'Accident Repair',
            shopInvoice: 'https://files.example/invoice.pdf',
            serviceCompletionReport: 'https://files.example/report.pdf',
            remark: {
                requestedByName: 'Priya Shah',
                problemDescription: 'Front bumper damage',
                initiatedAt: '2026-12-19T13:39:00.000Z',
                companyName: 'VeRP Fleet',
                invoiceAmount: 500,
                finalCompanyLiability: 300,
                finalEmployeeLiability: 200,
                accountsPaymentRemarks: 'Employee accepted the damage share',
                garageInvoiceName: 'Garage Invoice.pdf',
                garageReportName: 'Garage Report.pdf',
            },
        },
        fine: {
            fineId: 'FINE-1001',
            fineAmount: 200,
            employeeAmount: 200,
            companyName: 'VeRP Fleet',
            assignedEmployees: [{ employeeId: 'EMP-014', employeeName: 'Ali Driver' }],
        },
        approverName: 'Fine Approver',
        submittedBy: 'Accounts Officer',
        submittedAt: '2026-12-21T08:30:00.000Z',
    });

    assert.equal(mail.subject, 'Vehicle Damage Fine Approval Required – Toyota Corolla – FINE-1001');
    assert.match(mail.html, /Dear Fine Approver,/);
    assert.match(mail.html, /An employee liability has been identified during the financial processing of the following vehicle service\./);
    assert.match(mail.html, /Please review the proposed vehicle damage fine and proceed according to the existing fine approval procedure\./);
    assert.match(mail.html, /Vehicle Service Details/);
    assert.match(mail.html, /Employee Name: Ali Driver/);
    assert.match(mail.html, /Employee ID: EMP-014/);
    assert.match(mail.html, /Company Name: VeRP Fleet/);
    assert.match(mail.html, /Actual Service Cost: AED 500.00/);
    assert.match(mail.html, /Company Liability: AED 300.00/);
    assert.match(mail.html, /Employee Liability: AED 200.00/);
    assert.match(mail.html, /Proposed Fine Amount: AED 200.00/);
    assert.match(mail.html, /Fine Reference Number: FINE-1001/);
    assert.match(mail.html, /Reason for Liability: Employee accepted the damage share/);
    assert.match(mail.html, /Submitted By: Accounts Officer/);
    assert.match(mail.html, /Garage Invoice.pdf/);
    assert.match(mail.html, /Garage Report.pdf/);
    assert.match(mail.html, /Review Vehicle Damage Fine/);
    assert.match(mail.html, /\/HRM\/Fine\/FINE-1001/);
    assert.match(mail.html, /VERP – Vehicle Management System/);
});

test('closed service mail uses the Accounts closure letter', () => {
    const mail = buildVehicleServiceClosedMail({
        asset: {
            _id: 'asset-1',
            name: 'Corolla',
            vehicleBrand: 'Toyota',
            assetId: 'VEH-014',
            plateEmirate: 'Dubai',
            plateNumber: '24936',
        },
        service: {
            _id: 'svc-1',
            serviceReqNo: 'VSR-0005',
            serviceType: 'Oil Service',
            remark: {
                requestedByName: 'Priya Shah',
                problemDescription: 'Engine noise',
                initiatedAt: '2026-12-19T13:39:00.000Z',
                vendorName: 'Al Quoz Garage',
                billNumber: 'INV-88',
                billDate: '2026-12-21',
                companyName: 'VeRP Fleet',
                expenseAccountName: 'Vehicle Maintenance',
                invoiceAmount: 500,
                finalCompanyLiability: 300,
                finalEmployeeLiability: 200,
                paymentStatus: 'Paid',
                paymentReference: 'PAY-19',
                serviceCompletionVehicleDamageFineIds: ['FINE-1001'],
                accountsPaymentApprovedByName: 'Accounts Officer',
                accountsPaymentApprovedAt: '2026-12-21T09:15:00.000Z',
            },
        },
        requesterName: 'Priya Shah',
        serviceLink: 'https://erp.example/HRM/Asset/Vehicle/details/asset-1/oil-service/svc-1',
    });

    assert.equal(mail.subject, 'Vehicle Service Closed – Toyota Corolla – VSR-0005');
    assert.match(mail.html, /Dear All,/);
    assert.match(mail.html, /The following vehicle service has been successfully completed, and all required Accounts procedures have been finalized\./);
    assert.match(mail.html, /Vehicle Service Details/);
    assert.match(mail.html, /Vendor Name: Al Quoz Garage/);
    assert.match(mail.html, /Bill Number: INV-88/);
    assert.match(mail.html, /Bill Date: 21 Dec 2026/);
    assert.match(mail.html, /Company Name: VeRP Fleet/);
    assert.match(mail.html, /Chart of Accounts: Vehicle Maintenance/);
    assert.match(mail.html, /Total Invoice Amount: AED 500.00/);
    assert.match(mail.html, /Company Expense: AED 300.00/);
    assert.match(mail.html, /Employee Liability: AED 200.00/);
    assert.match(mail.html, /Insurance Contribution: Not applicable/);
    assert.match(mail.html, /Payment Status: Paid/);
    assert.match(mail.html, /Payment Reference: PAY-19/);
    assert.match(mail.html, /Vehicle Damage Fine Reference: FINE-1001/);
    assert.match(mail.html, /Accounts Completed By: Accounts Officer/);
    assert.match(mail.html, /Final Status:<\/strong> Service Closed/);
    assert.match(mail.html, /The associated Vehicle Service Task Manager record has been closed successfully\./);
    assert.match(mail.html, /View Complete Service History/);
    assert.match(
        mail.html,
        /<a href="https:\/\/erp.example\/HRM\/Asset\/Vehicle\/details\/asset-1\/oil-service\/svc-1">https:\/\/erp.example\/HRM\/Asset\/Vehicle\/details\/asset-1\/oil-service\/svc-1<\/a>/,
    );
    assert.match(mail.html, /VERP – Vehicle Management System/);
    assert.doesNotMatch(mail.html, /financially closed/);
});

const THREE_QUOTES = [
    { label: 'Quotation 1', name: 'quote-1.pdf', amount: 500, href: 'https://files.example/quote-1.pdf' },
    { label: 'Quotation 2', name: 'quote-2.pdf', amount: 450, href: 'https://files.example/quote-2.pdf' },
    { label: 'Quotation 3', name: 'quote-3.pdf', amount: 600, href: 'https://files.example/quote-3.pdf' },
];

test('Accounts approval mail shows only the HR-approved quotation', async () => {
    const mail = await buildVehicleServiceAccountsApprovalMail({
        asset: {
            _id: 'asset-1',
            name: 'Fortuner',
            vehicleBrand: 'Toyota',
            assetId: 'VEGA-VHCL-003',
            plateEmirate: 'Dubai',
            plateNumber: 'L 87926',
        },
        service: {
            _id: 'svc-1',
            serviceReqNo: 'VSR-092',
            serviceType: 'Body Work',
            attachment: 'https://files.example/quote-1.pdf',
            quotation2: 'https://files.example/quote-2.pdf',
            quotation3: 'https://files.example/quote-3.pdf',
            remark: {
                problemDescription: 'painting',
                requestedByName: 'SHAMEEM ABDUL KAREEM',
                estimatedCost: 600,
                hrReviewApprovedAmount: 600,
                companyName: 'VEGA DxB',
                companyShare: 600,
                employeeShare: 0,
                attachmentName: 'quote-1.pdf',
                quotation1Amount: 500,
                quotation2Name: 'quote-2.pdf',
                quotation2Amount: 450,
                quotation3Name: 'quote-3.pdf',
                quotation3Amount: 600,
                approvedQuotationChoice: 'q3',
                hrApprovedByName: 'Raseel Muhammad',
                hrApprovedAt: '2026-12-21T13:51:00.000Z',
                hrRemarks: 'HR approved',
            },
        },
        accountsName: 'Accounts Officer',
        requesterName: 'SHAMEEM ABDUL KAREEM',
        quoteLinks: THREE_QUOTES,
    });
    assert.match(mail.html, /Approved Quotation:/);
    assert.match(mail.html, /quote-3.pdf/);
    assert.match(mail.html, /AED 600.00/);
    assert.doesNotMatch(mail.html, /quote-1.pdf/);
    assert.doesNotMatch(mail.html, /quote-2.pdf/);
    assert.doesNotMatch(mail.html, /Quotation 1:/);
    assert.doesNotMatch(mail.html, /Quotation 2:/);
});

test('Accounts resubmit mail shows only the approved quotation', async () => {
    const mail = await buildVehicleServiceAccountsResubmitMail({
        asset: {
            _id: 'asset-1',
            name: 'Fortuner',
            vehicleBrand: 'Toyota',
            assetId: 'VEGA-VHCL-003',
            plateEmirate: 'Dubai',
            plateNumber: 'L 87926',
        },
        service: {
            _id: 'svc-1',
            serviceReqNo: 'VSR-088',
            serviceType: 'Body Work',
            attachment: 'https://files.example/quote-1.pdf',
            quotation2: 'https://files.example/quote-2.pdf',
            quotation3: 'https://files.example/quote-3.pdf',
            remark: {
                previousRejectionReason: 'return the amount',
                problemDescription: 'testing',
                requestedByName: 'Raseel Muhammad',
                hrReviewApprovedAmount: 100,
                estimatedCost: 100,
                companyShare: 100,
                employeeShare: 0,
                attachmentName: 'quote-1.pdf',
                quotation1Amount: 100,
                quotation2Name: 'quote-2.pdf',
                quotation2Amount: 199,
                quotation3Name: 'quote-3.pdf',
                quotation3Amount: 300,
                approvedQuotationChoice: 'q1',
                accountsResubmittedByName: 'NESMI SHAMSUDEEN',
                accountsResubmittedAt: '2026-12-21T11:45:00.000Z',
            },
        },
        accountsName: 'Accounts Officer',
        adminName: 'NESMI SHAMSUDEEN',
        quoteLinks: [
            { label: 'Quotation 1', name: 'quote-1.pdf', amount: 100, href: 'https://files.example/quote-1.pdf' },
            { label: 'Quotation 2', name: 'quote-2.pdf', amount: 199, href: 'https://files.example/quote-2.pdf' },
            { label: 'Quotation 3', name: 'quote-3.pdf', amount: 300, href: 'https://files.example/quote-3.pdf' },
        ],
    });
    assert.match(mail.html, /Approved Quotation:/);
    assert.match(mail.html, /quote-1.pdf/);
    assert.doesNotMatch(mail.html, /quote-2.pdf/);
    assert.doesNotMatch(mail.html, /quote-3.pdf/);
    assert.doesNotMatch(mail.html, /Updated Quotations:/);
});

test('HR resubmit mail still lists every quotation', async () => {
    const mail = await buildVehicleServiceHrResubmitMail({
        asset: {
            _id: 'asset-1',
            name: 'Corolla',
            vehicleBrand: 'Toyota',
            assetId: 'VEH-014',
            plateEmirate: 'Dubai',
            plateNumber: '24936',
        },
        service: {
            _id: 'svc-1',
            serviceReqNo: 'VSR-0005',
            serviceType: 'Body Work',
            remark: {
                previousRejectionReason: 'add amount',
                problemDescription: 'Engine noise after correction',
                quotation1Amount: 500,
                quotation2Amount: 450,
                quotation3Amount: 600,
                approvedQuotationChoice: 'q3',
            },
        },
        hrName: 'HR Officer',
        adminName: 'Raseel Muhmmad',
        quoteLinks: THREE_QUOTES,
    });
    assert.match(mail.html, /Updated Quotations:/);
    assert.match(mail.html, /quote-1.pdf/);
    assert.match(mail.html, /quote-2.pdf/);
    assert.match(mail.html, /quote-3.pdf/);
});

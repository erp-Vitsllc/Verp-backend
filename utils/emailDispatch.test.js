import test from "node:test";
import assert from "node:assert/strict";
import {
    actionOwnsEmail,
    documentLabelFromExpiryText,
    emailBelongsToDocumentExpiry,
    emailBelongsToVehicleService,
    emailShownOnVehicleServiceTask,
} from "./emailDispatch.js";

const assetId = "6a4e250d07f3e2578073aa34";

test("expiry text keeps the document name", () => {
    assert.equal(
        documentLabelFromExpiryText("Expiry follow-up required: Mulkia (Registration) (Exp: 16/10/2026)"),
        "Mulkia (Registration)",
    );
    assert.equal(
        documentLabelFromExpiryText("Expiry follow-up required: Mulkia (Registration) [Exp: 16/10/2026]"),
        "Mulkia (Registration)",
    );
});

test("a mulkia expiry task does not list the rest of the vehicle mail", () => {
    const focus = { docLabel: "Mulkia (Registration)", docType: "registration" };
    const mulkia = {
        subject: "[Reminder] Vehicle document expiry 3rd Reminder: Corolla (VEGA-VHCL-001)",
        emailType: "VehicleDocumentExpiry",
        module: "hrm.vehicle.document_expiry",
        recordId: `${assetId}:registration:doc1:3`,
        html: "<p><strong>Document:</strong> Mulkia (Registration)</p>",
    };
    const insurance = {
        subject: "[Reminder] Vehicle document expiry 2nd Reminder: Corolla (VEGA-VHCL-001)",
        emailType: "VehicleDocumentExpiry",
        recordId: `${assetId}:insurance:doc2:2`,
        html: "<p><strong>Document:</strong> Insurance Card</p>",
    };
    const service = {
        subject: "[VeRP] Vehicle service — Mechanical Work pending: VEGA-VHCL-001 — workflow",
        emailType: "workflow",
        recordId: assetId,
        html: "<p>Mechanical Work</p>",
    };
    const assignment = {
        subject: "[Action Required] New Asset Assigned to You: Corolla (VEGA-VHCL-001)",
        emailType: "assignment_pending",
        recordId: assetId,
        html: "<p>A new asset has been assigned.</p>",
    };
    const transfer = {
        subject: "[Information] Asset transferred to MUHAMMED ASHIK: Corolla (VEGA-VHCL-001)",
        emailType: "asset_transfer",
        recordId: assetId,
        html: "<p>An asset has been transferred.</p>",
    };

    assert.equal(emailBelongsToDocumentExpiry(mulkia, focus), true);
    assert.equal(emailBelongsToDocumentExpiry(insurance, focus), false);
    assert.equal(emailBelongsToDocumentExpiry(service, focus), false);
    assert.equal(emailBelongsToDocumentExpiry(assignment, focus), false);
    assert.equal(emailBelongsToDocumentExpiry(transfer, focus), false);
    assert.equal(emailBelongsToDocumentExpiry(insurance, { docLabel: "Insurance Card", docType: "insurance" }), true);
});

const yarisOil = {
    serviceRecordId: "6a51ec68dff7f8616092abb9",
    serviceReqNo: "VSR-080",
    serviceType: "Oil Service",
    assetId: "6a4e251a07f3e2578073ab2c",
    assetCode: "VEGA-VHCL-006",
    plate: "Dubai BB 67927",
    vehicleName: "Yaris 67927 Sajid",
};

test("an oil service task keeps this service mail and drops other vehicles and services", () => {
    const sameService = {
        subject: "Seeking HR Approval for Vehicle Service – TOYOTA YARIS – VSR-080",
        emailType: "workflow",
        module: "VehicleService",
        recordId: "VSR-080",
        html: "<p>Vehicle Number: Dubai BB 67927</p><p>Asset Number: VEGA-VHCL-006</p><a href=\"/HRM/Asset/Vehicle/details/6a4e251a07f3e2578073ab2c/oil-service/6a51ec68dff7f8616092abb9\">Open</a>",
    };
    const otherVehicleSameVsr = {
        subject: "New Vehicle Service Request – Corolla – VSR-080",
        emailType: "workflow",
        module: "VehicleService",
        recordId: "VSR-080",
        html: "<p>Vehicle Number: Dubai A 3456</p><p>Asset Number: VEGA-VHCL-001</p><a href=\"/HRM/Asset/Vehicle/details/6a4e250d07f3e2578073aa34/oil-service/6a51ec68dff7f8616092aaaa\">Open</a>",
    };
    const otherService = {
        subject: "New Vehicle Service Request – YARIS – VSR-071",
        emailType: "workflow",
        module: "VehicleService",
        recordId: "VSR-071",
        html: "<p>Service Type: Mechanical Work</p><p>Asset Number: VEGA-VHCL-006</p><a href=\"/HRM/Asset/Vehicle/details/6a4e251a07f3e2578073ab2c/mechanical-work/6a71c8562d69c255797ecb51\">Open</a>",
    };
    const copiedOtherVehicle = {
        ...otherVehicleSameVsr,
        recordId: "6b28bcacde6ab190472b1556",
    };
    const taskMail = {
        subject: "Task reassigned: Oil Service pending with Raseel M",
        emailType: "Task reassigned",
        module: "Task Manager",
        recordId: "6b28bcacde6ab190472b1556",
        html: "<p>The task was reassigned.</p>",
    };

    const unnamedHrReject = {
        subject: "Vehicle Service Request Rejected by HR –",
        emailType: "workflow",
        module: "VehicleService",
        recordId: yarisOil.assetId,
        html: "<p>your submitted vehicle service request for Toyota Yaris 67927 Sajid – Dubai BB 67927 has been rejected by HR</p>",
    };
    const activeYaris = { ...yarisOil, activeServiceRecordId: yarisOil.serviceRecordId };

    assert.equal(emailBelongsToVehicleService(sameService, yarisOil), true);
    assert.equal(emailBelongsToVehicleService(unnamedHrReject, activeYaris), true);
    assert.equal(emailBelongsToVehicleService(otherVehicleSameVsr, yarisOil), false);
    assert.equal(emailBelongsToVehicleService(otherService, yarisOil), false);
    assert.equal(emailShownOnVehicleServiceTask(copiedOtherVehicle, yarisOil, ["6b28bcacde6ab190472b1556"]), false);
    assert.equal(emailShownOnVehicleServiceTask(taskMail, yarisOil, ["6b28bcacde6ab190472b1556"]), true);
    assert.equal(actionOwnsEmail({
        _id: "6b28bcacde6ab190472b1556",
        requestId: yarisOil.assetId,
        requestType: "Vehicle Service Request",
        extra3: JSON.stringify({
            serviceRecordId: yarisOil.serviceRecordId,
            serviceType: "Oil Service",
            vehicleId: yarisOil.assetId,
        }),
    }, otherVehicleSameVsr, [], yarisOil), false);
});

import EmployeePassport from "../models/EmployeePassport.js";
import EmployeeVisa from "../models/EmployeeVisa.js";
import EmployeeEmiratesId from "../models/EmployeeEmiratesId.js";
import EmployeeLabourCard from "../models/EmployeeLabourCard.js";
import EmployeeMedicalInsurance from "../models/EmployeeMedicalInsurance.js";
import EmployeeDrivingLicense from "../models/EmployeeDrivingLicense.js";
import { archiveEmployeeDocument } from "./archiveEmployeeDocument.js";

/** True when a card row has a file or identity fields worth archiving on renew. */
export function employeeRenewalHasExistingCard(entry) {
    if (!entry || typeof entry !== "object") return false;
    const doc = entry.document;
    if (doc?.url || doc?.data) return true;
    return Boolean(String(entry.number || entry.provider || "").trim());
}

/** Archive superseded file on explicit renew or when replacing an existing stored card. */
export function shouldArchiveEmployeeDocumentOnRenewal({
    isRenewal,
    hasExistingDocument,
    replaceExistingCard = false,
}) {
    if (!hasExistingDocument) return false;
    return isRenewal === true || replaceExistingCard === true;
}

export async function clearLiveEmployeeDocumentSection({ employeeId, section, visaType }) {
    if (!employeeId) return;
    const sec = String(section || "").toLowerCase();
    if (sec === "passport") {
        await EmployeePassport.deleteOne({ employeeId });
        return;
    }
    if (sec === "visa") {
        const type = String(visaType || "").trim();
        if (!type) return;
        await EmployeeVisa.updateOne({ employeeId }, { $unset: { [type]: "" } });
        return;
    }
    if (sec === "emiratesid") {
        await EmployeeEmiratesId.updateOne({ employeeId }, { $unset: { emiratesId: "" } });
        return;
    }
    if (sec === "labourcard") {
        await EmployeeLabourCard.updateOne({ employeeId }, { $unset: { labourCard: "" } });
        return;
    }
    if (sec === "medicalinsurance") {
        await EmployeeMedicalInsurance.updateOne({ employeeId }, { $unset: { medicalInsurance: "" } });
        return;
    }
    if (sec === "drivinglicense") {
        await EmployeeDrivingLicense.updateOne({ employeeId }, { $unset: { drivingLicenceDetails: "" } });
    }
}

export async function archiveAndClearLiveEmployeeRenewal({
    employeeId,
    skipLive,
    isRenewal,
    hasExistingDocument,
    hasNewDocumentUpload: _hasNewDocumentUpload,
    section: _section,
    visaType: _visaType,
    archiveParams,
    replaceExistingCard = false,
}) {
    if (skipLive) {
        // Queued for HR: leave the live card exactly as it is until HR approves.
        return false;
    }
    const shouldArchive = shouldArchiveEmployeeDocumentOnRenewal({
        isRenewal,
        hasExistingDocument,
        replaceExistingCard,
    });
    if (shouldArchive && archiveParams) {
        await archiveEmployeeDocument({ employeeId, ...archiveParams });
    }
    return shouldArchive;
}

const NOT_RENEW_KIND_TO_SECTION = {
    passport: "passport",
    visa: "visa",
    emiratesid: "emiratesid",
    labourcard: "labourcard",
    medicalinsurance: "medicalinsurance",
    drivinglicense: "drivinglicense",
};

/** Drop queued profile edits for a card that was not renewed (live data is removed). */
export function stripPendingReactivationForNotRenew(employee, entry) {
    if (!employee || !entry) return;
    const kind = String(entry.kind || "").toLowerCase();
    if (kind === "manualdocument") {
        const idx = typeof entry.documentIndex === "number" ? entry.documentIndex : -1;
        employee.pendingReactivationChanges = (employee.pendingReactivationChanges || []).filter((change) => {
            if (String(change?.section || "").toLowerCase() !== "documents") return true;
            if (String(change?.changeType || "").toLowerCase() === "delete" && change?.targetIndex === idx) {
                return false;
            }
            if (
                String(change?.changeType || "").toLowerCase() === "update" &&
                change?.targetIndex === idx
            ) {
                return false;
            }
            return true;
        });
        return;
    }
    const section = NOT_RENEW_KIND_TO_SECTION[kind];
    if (!section) return;
    employee.pendingReactivationChanges = (employee.pendingReactivationChanges || []).filter((change) => {
        const changeSection = String(change?.section || "").toLowerCase();
        if (changeSection !== section) return true;
        if (kind === "visa") {
            const entryVisa = String(entry.visaType || "").toLowerCase();
            const proposedVisa = String(change?.proposedData?.visaType || "").toLowerCase();
            return entryVisa && proposedVisa ? entryVisa !== proposedVisa : false;
        }
        return false;
    });
}

/** Queued renewals must keep this flag; Old Documents archive only on explicit renew. */
export function pendingEmployeeChangeIsRenewal(change = {}) {
    if (change?.isRenewal === true) return true;
    const proposed = change?.proposedData;
    return proposed?.isRenewal === true || proposed?.isRenewalModal === true;
}

export function isEmployeeProfileLiveActive(employee = {}) {
    const profileStatus = String(employee?.profileStatus || "inactive").toLowerCase();
    const profileApprovalStatus = String(employee?.profileApprovalStatus || "draft").toLowerCase();
    return profileStatus === "active" && profileApprovalStatus === "active";
}

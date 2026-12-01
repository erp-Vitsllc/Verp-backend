/**
 * Some bells show a pending row to the current HR, Accounts, Admin, or Asset Controller
 * even when assignedTo is still the previous holder.
 * My Task uses the same rule, so that notification is also their workflow task.
 */

function noticeMeta(action) {
    const raw = action?.extra3;
    if (!raw) return {};
    if (typeof raw === "object") return raw;
    try {
        const parsed = JSON.parse(String(raw));
        return parsed && typeof parsed === "object" ? parsed : {};
    } catch {
        return {};
    }
}

function sameHolder(viewer, person) {
    if (!viewer || !person?._id) return false;
    if (viewer.employeeObjectId && String(viewer.employeeObjectId) === String(person._id)) return true;
    const left = String(viewer.employeeId || "").trim().toLowerCase();
    const right = String(person.employeeId || "").trim().toLowerCase();
    return Boolean(left && right && left === right);
}

function fleet(meta) {
    return meta?.isFleetVehicle === true || String(meta?.isFleetVehicle || "").toLowerCase() === "true";
}

/**
 * @param {object} viewer task viewer
 * @param {object} action dashboard notification
 * @param {{ hr?: object, accounts?: object, admin?: object, assetController?: object }} holders
 */
export function viewerOwnsSharedBell(viewer, action, holders = {}) {
    const status = String(action?.status || "");
    if (status !== "Pending" && status !== "On Hold") return false;
    const type = String(action?.requestType || "");
    const meta = noticeMeta(action);
    const extra1 = String(action?.extra1 || "");
    const extra2 = String(action?.extra2 || "");
    const handoverRole = String(meta.handoverViewerRole || "");

    if (sameHolder(viewer, holders.hr)) {
        if (type === "Asset Approval" && fleet(meta)) return true;
        if (type === "Vehicle Assignment Photo Review") return true;
        if (type === "Vehicle Mortgage Close") return true;
        if (type === "Vehicle Delete Request") return true;
        if (type === "Asset Assignment" && fleet(meta) && handoverRole === "actor") return true;
        if (type === "Asset Assignment Escalation" && fleet(meta)) return true;
        if (type === "Utility Entry Status Change") return true;
        if (type === "Utility Bill Payment" && /(^|\s)hr(\b)|zoho draft/i.test(extra2)) return true;
    }

    if (sameHolder(viewer, holders.admin)) {
        if (type === "Vehicle Inspection" && (
            meta.inspectionFormTask === true
            || meta.newVehicleFirstInspection === true
            || meta.activationViewerRole === "inspection_assignee"
        )) return true;
        if (type === "Asset Assignment" && handoverRole === "adminOfficer") return true;
        if (type === "Vehicle Service Request" && meta.adminOfficerServiceTrack === true) return true;
        if (type === "Vehicle Access Fuel Reminder") return true;
    }

    if (sameHolder(viewer, holders.accounts)) {
        if (type === "Utility Bill Payment Reminder") return true;
        if (type === "Utility Bill Payment" && /accounts|not paid|awaiting/i.test(extra2)) return true;
        if (type === "Vehicle Service Request") {
            const stage = String(meta.oilStage || meta.accountsStage || "");
            if (/accounts_payment|accounts_quote|pending_billing|zoho_expense/i.test(stage)) return true;
            if (/—\s*Make Payment\b|—\s*Zoho Expense\b/i.test(extra1)) return true;
        }
    }

    if (sameHolder(viewer, holders.assetController)) {
        if (type === "Asset Approval" && !fleet(meta)) return true;
        if (type === "Vehicle Value Missing" || type === "Asset Value Missing") return true;
    }

    return false;
}

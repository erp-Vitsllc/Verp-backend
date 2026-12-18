function text(value) {
    return String(value || '').trim();
}

function clickerFromActivity(remark = {}) {
    const logs = [
        ...(Array.isArray(remark.oilActivityLog) ? remark.oilActivityLog : []),
        ...(Array.isArray(remark.tireActivityLog) ? remark.tireActivityLog : []),
    ];
    const created = logs.find((row) => String(row?.type || row?.action || '').toLowerCase() === 'service_created');
    return text(created?.byName);
}

/** The person who clicked Initiate. A later admin send must not replace this name. */
export function serviceInitiatorName(remark = {}) {
    const clicker = clickerFromActivity(remark);
    const stored = text(remark.initiatedByName);
    const requested = text(remark.requestedByName);
    const sender = text(remark.detailsEnteredByName || remark.submittedByName);
    const ordered = [stored, clicker, requested].filter(Boolean);
    if (sender) {
        const other = ordered.find((name) => name.toLowerCase() !== sender.toLowerCase());
        if (other) return other;
    }
    return ordered[0] || text(remark.createdByName) || 'Employee';
}

/**
 * Initiated = the person who clicked Initiate.
 * Created = the person who entered the details on the initiate page and sent.
 * When that person is the Vehicle Admin, the send is the approval.
 */
export function adminEnteredTheServiceDetails(remark = {}) {
    if (remark.awaitingResend || remark.recalledToAdmin) return false;
    if (remark.detailsEnteredByIsAdminOfficer === true || remark.submittedByIsAdminOfficer === true) return true;
    const initiator = text(remark.initiatedByName || remark.requestedByName).toLowerCase();
    const sender = text(remark.detailsEnteredByName || remark.submittedByName).toLowerCase();
    if (remark.initiatedByAdminOfficer === true && (!sender || sender === initiator)) return true;
    return false;
}

export function serviceStartLines(remark = {}) {
    const initiator = serviceInitiatorName(remark);
    const creator = text(remark.detailsEnteredByName || remark.submittedByName || remark.createdByName) || initiator;
    const same = initiator.toLowerCase() === creator.toLowerCase();
    const adminCreated = adminEnteredTheServiceDetails({ ...remark, awaitingResend: false });
    if (adminCreated && !same) {
        return [`Initiated by ${initiator}`, `Created and approved by ${creator}`];
    }
    if (adminCreated) {
        return [`Initiated and created by ${creator}`];
    }
    const lines = [`Initiated and created by ${initiator}`];
    const approver = text(remark.adminOfficerAcceptedByName);
    if (approver) lines.push(`Approval by ${approver}`);
    return lines;
}

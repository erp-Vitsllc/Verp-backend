export function serviceSkipsHrAccounts(remark = {}) {
    const mode = String(remark?.amountMode || '').toLowerCase();
    return mode === 'warranty'
        || remark?.hrApprovalNotRequired === true
        || remark?.accountsApprovalNotRequired === true
        || String(remark?.accidentOwnerType || '').trim().toLowerCase() === 'thirdparty';
}

/** Paying services open Schedule only after HR and Accounts have both approved. */
export function scheduleBeforeApprovalMessage(remark = {}) {
    const skip = serviceSkipsHrAccounts(remark);
    if (skip) return '';
    const hrDone = Boolean(
        String(
            remark?.hrScheduleApprovedAt
            || remark?.hrApprovedAt
            || remark?.hrPaymentApprovedAt
            || remark?.hrReviewApprovedAt
            || remark?.hrOnServiceApprovedAt
            || '',
        ).trim(),
    );
    const accountsDone = Boolean(
        String(
            remark?.accountsQuoteApprovedAt
            || remark?.accountsGarageApprovedAt
            || remark?.accountsApprovedAt
            || '',
        ).trim(),
    );
    if (!hrDone || !accountsDone) {
        return 'Complete HR Approval and Accounts Approve before Schedule.';
    }
    return '';
}

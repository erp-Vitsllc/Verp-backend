/** Every vehicle service except Car Wash uses HR and Accounts. Car Wash never calls this. */
export function serviceSkipsHrAccounts() {
    return false;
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

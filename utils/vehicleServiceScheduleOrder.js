/** Every vehicle service except Car Wash uses HR and Accounts. Car Wash never calls this. */
export function serviceSkipsHrAccounts() {
    return false;
}

export function isWarrantyServicePayment(remark = {}) {
    return String(remark?.amountMode || '').toLowerCase() === 'warranty';
}

function hrApprovalDone(remark = {}) {
    return Boolean(
        String(
            remark?.hrScheduleApprovedAt
            || remark?.hrApprovedAt
            || remark?.hrPaymentApprovedAt
            || remark?.hrReviewApprovedAt
            || remark?.hrOnServiceApprovedAt
            || '',
        ).trim(),
    );
}

/** Paying services open Schedule only after HR and Accounts have both approved. Warranty needs HR only. */
export function scheduleBeforeApprovalMessage(remark = {}) {
    const skip = serviceSkipsHrAccounts(remark);
    if (skip) return '';
    const hrDone = hrApprovalDone(remark);
    if (isWarrantyServicePayment(remark)) {
        return hrDone ? '' : 'Complete HR Approval before Schedule.';
    }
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

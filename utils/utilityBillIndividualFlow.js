/**
 * One utility bill follows its own path, even when several were submitted together.
 *
 * Creator is not flowchart Accounts:
 *   Accounts approves that bill.
 *   Difference → HR approves, then Zoho.
 *   No difference → Zoho after Accounts.
 * Creator is flowchart Accounts:
 *   Difference → HR approves, then Zoho.
 *   No difference → Zoho immediately.
 * Zoho not opened → that bill stays a draft with the role that was pushing it
 * (Accounts on the direct path, HR after HR). Opened bills update on their own.
 */

/**
 * No contract on the utility → HR must approve.
 * Contract added → HR only when the actual bill is larger than the contract.
 */
export function utilityBillNeedsHr(billOrRow = {}) {
    const contract = Number(
        billOrRow.monthlyRental ?? billOrRow.contractAmount ?? billOrRow.contract ?? 0,
    );
    const actual = Number(
        billOrRow.amount ?? billOrRow.actualAmount ?? billOrRow.actual ?? 0,
    );
    if (!Number.isFinite(contract) || contract <= 0.009) return true;
    if (!Number.isFinite(actual)) return false;
    return actual - contract > 0.009;
}

export function zohoBillOpened(result, bill) {
    if (result?.opened === true) return true;
    if (result && result.ok === false && result.skipped !== true) return false;
    const status = String(bill?.zohoBillStatus || result?.zohoBillStatus || '').toLowerCase();
    return status === 'open';
}

export function individualBillOutcomeMessage({
    total = 0,
    waitingAccounts = 0,
    waitingHr = 0,
    opened = 0,
    drafted = 0,
    draftHolder = 'Accounts',
} = {}) {
    const parts = [];
    if (total) parts.push(`${total} bill(s), each with its own notification.`);
    if (waitingAccounts) parts.push(`${waitingAccounts} waiting for Accounts.`);
    if (waitingHr) parts.push(`${waitingHr} waiting for HR.`);
    if (opened) parts.push(`${opened} updated in Zoho.`);
    if (drafted) parts.push(`${drafted} stayed as a Zoho draft with ${draftHolder}.`);
    return parts.join(' ');
}

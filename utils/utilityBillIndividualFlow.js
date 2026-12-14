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

function positiveMoney(value) {
    const amount = Number(value);
    return Number.isFinite(amount) && amount > 0 ? amount : 0;
}

/**
 * The total the bill card shows: stored amount, company + employee pay, or Zoho lines.
 * A split such as 100 company + 5 employee is 105 even when `amount` was stored as 100.
 */
export function utilityBillActualAmount(billOrRow = {}) {
    const amount = Number(billOrRow.amount ?? billOrRow.actualAmount ?? billOrRow.actual);
    const paySum =
        positiveMoney(billOrRow.companyPayAmount) + positiveMoney(billOrRow.employeePayAmount);
    const lines = Array.isArray(billOrRow.zohoLineItems)
        ? billOrRow.zohoLineItems
        : Array.isArray(billOrRow.lineItems)
          ? billOrRow.lineItems
          : [];
    const linesSum = lines.reduce((sum, line) => sum + positiveMoney(line?.amount), 0);
    const candidates = [amount, paySum, linesSum].filter((value) => Number.isFinite(value) && value > 0);
    if (!candidates.length) return Number.isFinite(amount) ? amount : 0;
    return Math.max(...candidates);
}

/**
 * No contract on the utility → HR must approve.
 * Contract added → HR only when the bill total is larger than the contract.
 * The total includes the pay split and Zoho lines, and a stored negative difference.
 */
export function utilityBillNeedsHr(billOrRow = {}) {
    const contract = Number(
        billOrRow.monthlyRental ?? billOrRow.contractAmount ?? billOrRow.contract ?? 0,
    );
    if (!Number.isFinite(contract) || contract <= 0.009) return true;
    const actual = utilityBillActualAmount(billOrRow);
    if (actual - contract > 0.009) return true;
    const storedDiff = Number(billOrRow.differenceAmount ?? billOrRow.difference);
    return Number.isFinite(storedDiff) && storedDiff < -0.009;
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

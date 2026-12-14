import mongoose from 'mongoose';
import UtilityBillPayment from '../../models/UtilityBillPayment.js';
import EmployeeBasic from '../../models/EmployeeBasic.js';
import DashboardAction from '../../models/DashboardAction.js';
import { getDepartmentHOD } from '../../utils/getDepartmentHOD.js';
import { syncDashboardAction } from '../../utils/syncDashboard.js';
import { sendUtilityBillPaymentEmail, notifyUtilityBillZohoPayableParties } from '../../utils/sendUtilityBillPaymentEmail.js';
import {
    cascadeDeleteUtilityBill,
    isUtilityAdminSuperUser,
} from '../../utils/utilityBillAdminDelete.js';
import { isJwtSystemSuperUser } from '../../utils/systemSuperUser.js';
import {
    syncApprovedUtilityBillsToZoho,
    utilityBillDateFromMonth,
    resolveZohoVendorIdByProvider,
} from '../../utils/syncUtilityBillToZoho.js';
import { upsertUtilityBalancePartyExpensesFromBills, employeeIdQueryVariants } from '../../utils/upsertUtilityBalancePartyExpense.js';
import { syncApprovedUtilityBillsPaidFromZoho, utilityBillHasZohoLink } from '../../utils/markUtilityVendorBillsPaidFromZoho.js';
import Company from '../../models/Company.js';
import {
    findCurrentBatchVendorBillDuplicate,
    lookupVendorBillDuplicates,
} from '../../utils/utilityBillDuplicateCheck.js';
import { attachZohoBillNumbers } from '../../utils/attachZohoDocumentNumbers.js';
import { attachUtilityDifferencePaid } from '../../utils/utilityEmployeePortionStatus.js';
import {
    individualBillOutcomeMessage,
    utilityBillNeedsHr,
    zohoBillOpened,
} from '../../utils/utilityBillIndividualFlow.js';
import { notifyUtilityContractExceedWhatsApp } from '../../utils/sendUtilityContractExceedWhatsApp.js';

const REQUEST_TYPE = 'Utility Bill Payment';

function dubaiOpenUtilityBillMonth(refDate = new Date()) {
    const parts = new Intl.DateTimeFormat('en-CA', {
        timeZone: 'Asia/Dubai',
        year: 'numeric',
        month: '2-digit',
    }).formatToParts(refDate);
    const year = Number(parts.find((part) => part.type === 'year')?.value);
    const month = Number(parts.find((part) => part.type === 'month')?.value);
    if (!year || !month) return '';
    const prev = new Date(Date.UTC(year, month - 2, 1));
    return `${prev.getUTCFullYear()}-${String(prev.getUTCMonth() + 1).padStart(2, '0')}`;
}

function empDisplayName(emp) {
    if (!emp) return '';
    return `${emp.firstName || ''} ${emp.lastName || ''}`.trim() || emp.employeeId || 'User';
}

function computePaySplit(amount, monthlyRental, paymentBy, existingCompany = 0, existingEmployee = 0) {
    const amt = Math.max(0, Number(amount) || 0);
    const monthly = Math.max(0, Number(monthlyRental) || 0);
    if (paymentBy === 'employee_and_company') {
        return {
            companyPayAmount: Number(existingCompany) || 0,
            employeePayAmount: Number(existingEmployee) || 0,
        };
    }
    if (paymentBy === 'employee_balance' || paymentBy === 'employee') {
        const companyPayAmount = Math.min(amt, monthly);
        const employeePayAmount = Math.max(0, amt - monthly);
        return { companyPayAmount, employeePayAmount };
    }
    return { companyPayAmount: amt, employeePayAmount: 0 };
}

function attachmentPayload(attachment) {
    if (attachment?.name && attachment?.dataUrl) {
        return {
            name: String(attachment.name).slice(0, 240),
            mime: String(attachment.mime || '').slice(0, 120),
            dataUrl: String(attachment.dataUrl),
        };
    }
    return { name: '', mime: '', dataUrl: '' };
}

function attachmentIsPresent(attachment) {
    return Boolean(String(attachment?.name || '').trim());
}

async function clearZeroAmountPaymentDayReminders(bills = []) {
    const zeroBills = (Array.isArray(bills) ? bills : []).filter((bill) => {
        const amount = Number(bill?.amount);
        return Number.isFinite(amount) && amount <= 0;
    });
    if (!zeroBills.length) return;
    try {
        const { clearUtilityBillPaymentDayRemindersForBills } = await import(
            '../../utils/processUtilityBillPaymentDayReminders.js'
        );
        await clearUtilityBillPaymentDayRemindersForBills(
            zeroBills,
            'Month bill amount is zero — nothing to pay',
        );
    } catch (err) {
        console.warn(
            '[UtilityBill] zero-amount reminder clear failed:',
            err?.message || err,
        );
    }
}

async function resolveRequesterEmployee(user) {
    if (!user) return null;
    const oid = user.employeeObjectId || user.employeeId;
    if (oid) {
        const emp = await EmployeeBasic.findById(oid)
            .select('firstName lastName employeeId companyEmail workEmail personalEmail email status')
            .lean();
        if (emp) return emp;
    }
    return null;
}

function requesterDisplayName(emp, user) {
    if (emp) return empDisplayName(emp);
    return user?.name || 'User';
}

function billDetailsPath(bill) {
    const entryId = String(bill?.entryId || '').trim();
    if (!entryId) return '';
    const q = new URLSearchParams();
    const billId = bill?._id || bill?.id;
    if (billId) q.set('billId', String(billId));
    const qs = q.toString();
    return `/HRM/Asset/UtilityBills/details/${encodeURIComponent(entryId)}${qs ? `?${qs}` : ''}`;
}

function reviewPath(batchId, utilityType = '', billMonth = '', bill = null) {
    const fromBill = billDetailsPath(bill);
    if (fromBill) return fromBill;
    const q = new URLSearchParams();
    if (batchId) q.set('batchId', String(batchId));
    if (utilityType) q.set('type', String(utilityType));
    if (billMonth) q.set('billMonth', String(billMonth));
    return `/HRM/Asset/UtilityBills?${q.toString()}`;
}

function statusLabel(status, pendingWithName = '') {
    const name = String(pendingWithName || '').trim();
    if (status === 'Pending Accounts') {
        return `Verified by ${name || 'Accounts'}`;
    }
    if (status === 'Pending HR') {
        return `Approved by ${name || 'HR'}`;
    }
    // Approved by HR/Accounts workflow but Accounts has not paid yet
    if (status === 'Approved') return 'not paid';
    if (status === 'Paid') return 'paid';
    if (status === 'Rejected') return 'rejected';
    return String(status || '');
}

function decorateBill(bill) {
    if (!bill) return bill;
    const o = typeof bill.toObject === 'function' ? bill.toObject() : { ...bill };
    const accountsApprovedByName =
        o.accountsApprovedBy && typeof o.accountsApprovedBy === 'object'
            ? empDisplayName(o.accountsApprovedBy)
            : '';
    const hrApprovedByName =
        o.hrApprovedBy && typeof o.hrApprovedBy === 'object'
            ? empDisplayName(o.hrApprovedBy)
            : '';
    const actionedByName =
        o.actionedBy && typeof o.actionedBy === 'object' ? empDisplayName(o.actionedBy) : '';

    const zohoUpdatedRef = o.zohoUpdatedBy;
    const zohoUpdatedFromRef =
        zohoUpdatedRef && typeof zohoUpdatedRef === 'object'
            ? `${zohoUpdatedRef.firstName || ''} ${zohoUpdatedRef.lastName || ''}`.trim() ||
              String(zohoUpdatedRef.employeeId || '').trim()
            : '';
    const zohoUpdatedByName = zohoUpdatedFromRef || String(o.zohoUpdatedByName || '').trim();

    o.accountsApprovedByName = accountsApprovedByName;
    o.hrApprovedByName = hrApprovedByName;
    o.actionedByName = actionedByName;
    o.approvedByName = hrApprovedByName || accountsApprovedByName || actionedByName;
    o.zohoUpdatedByName = zohoUpdatedByName;
    o.statusLabel = statusLabel(o.status, o.pendingWithName);
    o.reviewPath = billDetailsPath(o) || reviewPath(o.batchId, o.utilityType, o.billMonth, o);
    o.detailsPath = o.reviewPath;
    o.zohoBillNumber = String(o.zohoBillNumber || '').trim();
    o.inZoho = utilityBillHasZohoLink(o);
    return o;
}

/** Pay By party labels selected in UI (company / employee name dropdowns). */
function payByPartyFromRow(row = {}) {
    return {
        payByCompanyId: String(row.payByCompanyId || '').trim(),
        payByCompanyName: String(row.payByCompanyName || '').trim(),
        payByEmployeeId: String(row.payByEmployeeId || '').trim(),
        payByEmployeeName: String(row.payByEmployeeName || '').trim(),
    };
}

/** True when both refs point to the same employee (ObjectId or lean doc). */
function isSameEmployee(a, b) {
    if (!a || !b) return false;
    const idA = a._id != null ? a._id : a;
    const idB = b._id != null ? b._id : b;
    if (!idA || !idB) return false;
    return String(idA) === String(idB);
}

/**
 * Creator is not flowchart Accounts: Accounts is emailed and must Approve
 * before anyone else. A difference then goes to HR; no difference goes to Zoho / Pay.
 * Creator is flowchart Accounts: existing flow — difference → HR, then Zoho;
 * no difference → Approved (awaiting Pay). No second Accounts approve after HR.
 * Never auto-marks Paid — Accounts still clicks Pay after Zoho is Open.
 *
 * needsHr: true when |contract − actual| (or a named diff share) > 0.01.
 */
function resolveStageAfterActor({
    actor,
    accounts,
    hr,
    from = 'submit',
    needsHr = true,
    hrAlreadyDone = false,
    accountsAlreadyDone = false,
}) {
    const actorIsAccounts = isSameEmployee(actor, accounts);
    const actorIsHr = isSameEmployee(actor, hr);
    const hrRequired = needsHr !== false;
    const hrDone = hrAlreadyDone === true || actorIsHr;
    const accountsDone = accountsAlreadyDone === true || actorIsAccounts;

    if (from === 'submit') {
        // Not flowchart Accounts: hold the bill for Accounts approval first.
        if (hrRequired && !hrDone && !accountsDone) {
            return {
                status: 'Pending Accounts',
                pendingRole: 'accounts',
                skipped: [],
            };
        }
        if (hrRequired && !hrDone) {
            return {
                status: 'Pending HR',
                pendingRole: 'hr',
                skipped: ['accounts'],
            };
        }
        if (hrRequired && hrDone) {
            return { status: 'Pending Accounts', pendingRole: 'accounts', skipped: ['hr'] };
        }
        // No difference — skip HR; Accounts creates the Zoho bill.
        if (actorIsAccounts) {
            return {
                status: 'Approved',
                pendingRole: 'accounts',
                skipped: ['accounts', 'hr'],
            };
        }
        return { status: 'Pending Accounts', pendingRole: 'accounts', skipped: ['hr'] };
    }

    if (from === 'accounts_approve') {
        // Next person only after Accounts approves. Difference still needs HR.
        if (hrRequired && !hrDone) {
            return { status: 'Pending HR', pendingRole: 'hr', skipped: [] };
        }
        return {
            status: 'Approved',
            pendingRole: 'accounts',
            skipped: hrRequired ? [] : ['hr'],
        };
    }

    // hr_approve: Accounts-submitted difference → Zoho. Otherwise Accounts opens Zoho.
    if (accountsDone) {
        return { status: 'Approved', pendingRole: 'accounts', skipped: ['accounts'] };
    }
    return { status: 'Pending Accounts', pendingRole: 'accounts', skipped: [] };
}

function billFirstPendingRole(bill = {}) {
    const stored = String(bill.firstPendingRole || '').trim();
    if (stored === 'hr' || stored === 'accounts') return stored;
    if (String(bill.status || '') === 'Pending HR') return 'hr';
    if (String(bill.status || '') === 'Pending Accounts' && !bill.hrApprovedBy) {
        return 'accounts';
    }
    return '';
}

function actorOwnsBill(actor, bill) {
    return isSameEmployee(actor, bill?.requestedBy);
}

/** Creator or admin may change a bill until it exists in Zoho Books. */
function actorCanMutateUtilityBill(actor, bill, { isAdmin = false } = {}) {
    if (!bill) return false;
    if (utilityBillHasZohoLink(bill)) return false;
    if (String(bill.status || '') === 'Paid') return false;
    if (isAdmin === true) return true;
    if (!actor) return false;
    return actorOwnsBill(actor, bill);
}

function actorCanCreatorResend(actor, bill, canApproveReject = false, { isAdmin = false } = {}) {
    if (canApproveReject) return false;
    if (!actorCanMutateUtilityBill(actor, bill, { isAdmin })) return false;
    const status = String(bill.status || '');
    if (status === 'Rejected') return true;
    return status === 'Pending Accounts' || status === 'Pending HR' || status === 'Approved';
}

/** Approve / Reject only for the flowchart person this stage is waiting on — not Admin, not the requester. */
function actorIsPendingStageApprover(status, accountsGate, hrGate) {
    if (status === 'Pending Accounts') return Boolean(accountsGate?.isAccounts);
    if (status === 'Pending HR') return Boolean(hrGate?.isHr);
    return false;
}

function billWasReassignedToActor(bill, inheritedIds) {
    if (!inheritedIds || !bill) return false;
    return inheritedIds.has(String(bill._id || '')) || inheritedIds.has(String(bill.batchId || ''));
}

function withBillActorFlags(bill, actor, accountsGate, hrGate, { isAdmin = false, isSuperUser = false, inheritedIds = null } = {}) {
    const decorated = decorateBill(bill);
    const inherited = billWasReassignedToActor(bill, inheritedIds);
    const canApproveReject = actorIsPendingStageApprover(bill.status, accountsGate, hrGate) || (
        inherited && ['Pending Accounts', 'Pending HR'].includes(String(bill.status || ''))
    );
    const canPay = (bill.status === 'Approved' && Boolean(accountsGate?.allowed))
        || (bill.status === 'Approved' && inherited);
    const canMutate = actorCanMutateUtilityBill(actor, bill, { isAdmin });
    return {
        ...decorated,
        canApproveReject: Boolean(canApproveReject),
        canPay: Boolean(canPay),
        canCreatorResend: actorCanCreatorResend(actor, bill, Boolean(canApproveReject), { isAdmin }),
        canEditBill: canMutate || Boolean(canApproveReject),
        canDeleteBill: Boolean(isSuperUser),
    };
}

function clearUtilityBillZohoFields(bill) {
    if (!bill) return;
    bill.zohoBillId = '';
    bill.zohoBillIds = [];
    bill.zohoBillStatus = '';
    bill.zohoSyncError = '';
    bill.zohoSyncedAt = null;
    bill.zohoUpdatedBy = null;
    bill.zohoUpdatedByName = '';
    if (Array.isArray(bill.zohoLineItems)) {
        bill.zohoLineItems.forEach((line) => {
            if (line && typeof line === 'object') line.zohoBillId = '';
        });
    }
}

function zohoSyncRecordedUpdater(result) {
    if (!result || result.ok !== true) return false;
    if (String(result.zohoBillId || '').trim()) return true;
    return (
        Array.isArray(result.zohoBillIds) &&
        result.zohoBillIds.some((id) => String(id || '').trim())
    );
}

function stampZohoUpdatedBy(bill, actor, fallbackName = '') {
    if (!bill) return false;
    const name = empDisplayName(actor) || String(fallbackName || '').trim();
    if (!actor?._id && !name) return false;
    if (actor?._id) bill.zohoUpdatedBy = actor._id;
    if (name) bill.zohoUpdatedByName = name;
    return true;
}

function applySubmitStageToBills(bills, { stage, actor, accounts, hr, needsHr, now }) {
    const accountsName = empDisplayName(accounts);
    const hrName = empDisplayName(hr);
    let pendingWithName = accountsName;
    let pendingWithRole = 'accounts';
    if (stage.status === 'Pending HR') {
        pendingWithName = hrName;
        pendingWithRole = 'hr';
    } else if (stage.status === 'Approved') {
        pendingWithName = accountsName;
        pendingWithRole = 'accounts';
    }

    for (const bill of bills) {
        clearUtilityBillZohoFields(bill);
        bill.status = stage.status;
        bill.pendingWithName = pendingWithName;
        bill.pendingWithRole = pendingWithRole;
        bill.firstPendingRole =
            stage.status === 'Pending HR'
                ? 'hr'
                : stage.status === 'Pending Accounts'
                  ? 'accounts'
                  : '';
        bill.accountsApprovedBy = null;
        bill.accountsApprovedAt = null;
        bill.hrApprovedBy = null;
        bill.hrApprovedAt = null;
        bill.actionedBy = actor?._id || null;
        bill.actionedAt = now;
        bill.comment = 'Resubmitted after rejection — sent through approval again';
        if (stage.skipped.includes('accounts')) {
            bill.accountsApprovedBy = actor?._id || null;
            bill.accountsApprovedAt = now;
            bill.comment = needsHr
                ? 'Accounts submitted difference — waiting HR; Zoho after HR approve'
                : 'Accounts step skipped (submitter is Accounts)';
        }
        if (stage.skipped.includes('hr')) {
            bill.hrApprovedBy = actor?._id || null;
            bill.hrApprovedAt = now;
            bill.comment = stage.skipped.includes('accounts')
                ? 'Accounts & HR skipped (submitter is Accounts; no difference) — Zoho / awaiting Pay'
                : needsHr
                  ? 'HR step skipped (submitter is HR) — sent to Accounts for Zoho'
                  : 'HR skipped (no difference) — sent to Accounts for Zoho';
        }
    }

    return { pendingWithName, pendingWithRole };
}

async function notifyAfterSubmitStage({
    bills,
    requester,
    requestedByName,
    accounts,
    hr,
    draftBillIds = new Set(),
}) {
    const list = Array.isArray(bills) ? bills : [];
    const first = list[0];
    if (!first) return { path: '', leanBills: [] };
    await publishIndividualBills({
        bills: list,
        accounts,
        hr,
        requester,
        requestedByName,
        actionedBy: requester?._id || null,
        comment: 'Bill submitted',
        draftBillIds,
        email: true,
    });
    const plain = typeof first.toObject === 'function' ? first.toObject() : first;
    return {
        path: reviewPath(first.batchId, first.utilityType, first.billMonth, first),
        leanBills: list.map((bill) => (typeof bill.toObject === 'function' ? bill.toObject() : bill)),
        first: plain,
    };
}

/** No contract → HR. Contract added → HR only when actual is larger than the contract. */
function billHasHrDifference(billOrRow = {}) {
    return utilityBillNeedsHr(billOrRow);
}

/** A missing contract is not a difference. */
function storedBillDifference(monthly, actual, supplied) {
    if (!(Number(monthly) > 0.009)) return 0;
    if (Number.isFinite(Number(supplied))) return Number(supplied);
    return Number(monthly) - Number(actual);
}

function batchNeedsHrApproval(billsOrRows = []) {
    return (billsOrRows || []).some((row) => billHasHrDifference(row));
}

function queueUtilityExceedWhatsApp(bills) {
    notifyUtilityContractExceedWhatsApp({ bills }).catch((err) =>
        console.warn('[UtilityExceedWhatsApp]', err?.message || err),
    );
}

function applyPaySplitToBills(bills, modeFallback = '') {
    const allowedPayBy = new Set([
        'company',
        'employee',
        'employee_and_company',
        'employee_balance',
    ]);
    let mode = String(modeFallback || bills[0]?.paymentBy || '').trim();
    if (!allowedPayBy.has(mode)) {
        mode = bills.every((b) => allowedPayBy.has(String(b.paymentBy || '')))
            ? String(bills[0].paymentBy)
            : '';
    }
    if (!mode) {
        return { ok: false, message: 'Pay by is required (company, employee, or employee and company).' };
    }
    for (const bill of bills) {
        const billMode = allowedPayBy.has(String(bill.paymentBy || ''))
            ? String(bill.paymentBy)
            : mode;
        bill.paymentBy = billMode === 'employee_balance' ? 'employee' : billMode;

        // Keep difference shares already set at submit / Accounts-HR edits (do not overwrite with full actual).
        const company = Number(bill.companyPayAmount);
        const employee = Number(bill.employeePayAmount);
        if (Number.isFinite(company) || Number.isFinite(employee)) {
            bill.companyPayAmount = Number.isFinite(company) ? company : 0;
            bill.employeePayAmount = Number.isFinite(employee) ? employee : 0;
            continue;
        }

        const split = computePaySplit(
            bill.amount,
            bill.monthlyRental,
            bill.paymentBy,
            bill.companyPayAmount,
            bill.employeePayAmount,
        );
        bill.companyPayAmount = split.companyPayAmount;
        bill.employeePayAmount = split.employeePayAmount;
    }
    return { ok: true, mode: bills[0]?.paymentBy || mode };
}

async function isActorAccountsOrAdmin(actor, reqUser) {
    const accounts = await getDepartmentHOD('accounts');
    const role = String(reqUser?.role || reqUser?.userType || '').toLowerCase();
    const isAdminUser = role.includes('admin') || role.includes('super');
    const isAccounts =
        Boolean(accounts?._id && actor?._id && String(accounts._id) === String(actor._id));
    return { accounts, isAccounts, isAdminUser, allowed: isAccounts || isAdminUser };
}

async function isActorHrOrAdmin(actor, reqUser) {
    const hr = await getDepartmentHOD('hr');
    const role = String(reqUser?.role || reqUser?.userType || '').toLowerCase();
    const isAdminUser = role.includes('admin') || role.includes('super');
    const isHr = Boolean(hr?._id && actor?._id && String(hr._id) === String(actor._id));
    return { hr, isHr, isAdminUser, allowed: isHr || isAdminUser };
}

/**
 * Same focus rules as getUtilityBillBatch — prefer the stage this actor can act on
 * so Accounts isn't blocked with "Only HR…" when Pending Accounts rows still exist.
 */
function resolveBatchStageStatus(bills = [], accountsGate, hrGate) {
    const list = Array.isArray(bills) ? bills : [];
    const focus =
        list.find((b) => b.status === 'Pending Accounts' && accountsGate?.allowed) ||
        list.find((b) => b.status === 'Pending HR' && hrGate?.allowed) ||
        list.find((b) => b.status === 'Pending Accounts') ||
        list.find((b) => b.status === 'Pending HR') ||
        list[0];
    return focus?.status || '';
}

async function syncBatchDashboard({
    batchId,
    bills,
    assignedTo,
    status = 'Pending',
    actionedBy = null,
    comment = '',
    extra2 = '',
    subjectEmployee = null,
    requestedByName = '',
}) {
    const first = bills[0];
    const total = bills.reduce((s, b) => s + (Number(b.amount) || 0), 0);
    const utilityType = first?.utilityType || 'Utility';
    const billMonth = first?.billMonth || '';
    const path = reviewPath(batchId, utilityType, billMonth, first);

    // Complete any existing pending inbox rows for this batch so the previous
    // Accounts/HR actor's notification/task goes away after they act.
    await DashboardAction.updateMany(
        { requestId: batchId, requestType: REQUEST_TYPE, status: 'Pending' },
        {
            status: status === 'Rejected' ? 'Rejected' : 'Approved',
            actionedDate: new Date(),
            actionedBy: actionedBy || null,
            comment: comment || '',
        },
    );

    // Next assignee gets a fresh Pending task (skip if final / no assignee).
    if (status !== 'Pending' || !assignedTo) {
        return;
    }

    await syncDashboardAction({
        requestId: batchId,
        requestType: REQUEST_TYPE,
        status: 'Pending',
        assignedTo,
        actionedBy,
        comment,
        subjectEmployee,
        requestedByName: requestedByName || first?.requestedByName || '',
        extra1: `${utilityType} ${billMonth || ''} — ${bills.length} bill(s) · ${total.toLocaleString()} AED`.trim(),
        extra2: extra2 || statusLabel(first?.status, first?.pendingWithName),
        extra3: JSON.stringify({
            batchId: String(batchId),
            entryId: String(first?.entryId || ''),
            billId: String(first?._id || ''),
            utilityType,
            billMonth,
            billCount: bills.length,
            stage: String(first?.status || ''),
            detailsPath: path,
            reviewPath: path,
        }),
    });
}

function billNotificationLabel(bill) {
    const account = String(bill?.accountNo || bill?.provider || 'account').trim();
    const amount = Number(bill?.amount) || 0;
    return `${bill?.utilityType || 'Utility'} ${bill?.billMonth || ''} — ${account} · ${amount.toLocaleString()} AED`
        .replace(/\s+/g, ' ')
        .trim();
}

function billTaskMeta(bill) {
    const path = reviewPath(bill?.batchId, bill?.utilityType, bill?.billMonth, bill);
    return {
        batchId: String(bill?.batchId || ''),
        entryId: String(bill?.entryId || ''),
        billId: String(bill?._id || ''),
        utilityType: bill?.utilityType || '',
        billMonth: bill?.billMonth || '',
        billCount: 1,
        individual: true,
        stage: String(bill?.status || ''),
        detailsPath: path,
        reviewPath: path,
    };
}

async function completeBillTasks(billIds, { status = 'Approved', actionedBy = null, comment = '' } = {}) {
    const ids = (Array.isArray(billIds) ? billIds : [billIds]).filter(Boolean);
    if (!ids.length) return;
    await DashboardAction.updateMany(
        { requestId: { $in: ids }, requestType: REQUEST_TYPE, status: 'Pending' },
        {
            status: status === 'Rejected' ? 'Rejected' : 'Approved',
            actionedDate: new Date(),
            actionedBy: actionedBy || null,
            comment: comment || '',
        },
    );
}

async function closeGroupedBatchTask(batchId, { actionedBy = null, comment = '' } = {}) {
    if (!batchId) return;
    await DashboardAction.updateMany(
        { requestId: batchId, requestType: REQUEST_TYPE, status: 'Pending' },
        {
            status: 'Approved',
            actionedDate: new Date(),
            actionedBy: actionedBy || null,
            comment: comment || 'Each bill has its own notification',
        },
    );
}

async function syncOneBillDashboard({
    bill,
    assignedTo,
    actionedBy = null,
    comment = '',
    extra2 = '',
    subjectEmployee = null,
    requestedByName = '',
}) {
    if (!bill?._id) return;
    await completeBillTasks([bill._id], { actionedBy, comment });
    if (!assignedTo) return;
    await syncDashboardAction({
        requestId: bill._id,
        requestType: REQUEST_TYPE,
        status: 'Pending',
        assignedTo,
        actionedBy,
        comment,
        subjectEmployee,
        requestedByName: requestedByName || bill.requestedByName || '',
        extra1: billNotificationLabel(bill),
        extra2: extra2 || statusLabel(bill.status, bill.pendingWithName),
        extra3: JSON.stringify(billTaskMeta(bill)),
    });
}

function holdBillAsZohoDraft(bill, { role, personName, actor, reason }) {
    const pendingRole = role === 'hr' ? 'hr' : 'accounts';
    bill.status = pendingRole === 'hr' ? 'Pending HR' : 'Pending Accounts';
    bill.pendingWithRole = pendingRole;
    bill.pendingWithName = personName || '';
    bill.actionedBy = actor?._id || null;
    bill.actionedAt = new Date();
    const why = String(reason || bill.zohoSyncError || 'Zoho bill was not added').trim();
    bill.comment = `Zoho draft — ${why}`.slice(0, 500);
    if (String(bill.zohoBillStatus || '').toLowerCase() !== 'open') {
        bill.zohoBillStatus = bill.zohoBillStatus || 'draft';
    }
}

async function pushBillsToZohoOrDraft(bills, {
    holdRole,
    holdName,
    accountsName,
    actor,
    openComment,
    userId = null,
    stampApproval = null,
    paymentBy = '',
} = {}) {
    const list = Array.isArray(bills) ? bills.filter(Boolean) : [];
    if (!list.length) return { opened: [], drafted: [], zohoSync: [] };
    const splitCheck = applyPaySplitToBills(list, paymentBy || list[0]?.paymentBy);
    if (!splitCheck.ok) return { error: splitCheck.message, opened: [], drafted: [], zohoSync: [] };
    const zohoSync = await syncApprovedUtilityBillsToZoho(list, { markAsOpen: true });
    const opened = [];
    const drafted = [];
    const now = new Date();
    for (let index = 0; index < list.length; index += 1) {
        const bill = list[index];
        const result = zohoSync[index];
        if (zohoSyncRecordedUpdater(result)) {
            stampZohoUpdatedBy(bill, actor);
        }
        if (zohoBillOpened(result, bill)) {
            bill.status = 'Approved';
            bill.pendingWithName = accountsName || '';
            bill.pendingWithRole = 'accounts';
            bill.comment = openComment || 'Zoho Open — awaiting Pay';
            bill.actionedBy = actor?._id || bill.actionedBy || null;
            bill.actionedAt = now;
            if (typeof stampApproval === 'function') stampApproval(bill);
            opened.push(bill);
        } else {
            holdBillAsZohoDraft(bill, {
                role: holdRole,
                personName: holdName,
                actor,
                reason: result?.message || bill.zohoSyncError,
            });
            drafted.push(bill);
        }
        await bill.save();
    }
    if (opened.length) {
        try {
            await upsertUtilityBalancePartyExpensesFromBills(opened, userId);
        } catch (balanceErr) {
            console.warn(
                '[UtilityBill] PartyExpense balance upsert failed:',
                balanceErr?.message || balanceErr,
            );
        }
    }
    return { opened, drafted, zohoSync };
}

function inboxKindForBill(bill) {
    const status = String(bill?.status || '');
    if (status === 'Pending HR') return 'pending_hr';
    if (status === 'Approved') return 'pending_pay';
    if (status === 'Rejected') return 'returned_creator';
    return 'pending_accounts';
}

async function publishIndividualBills({
    bills,
    accounts,
    hr,
    requester = null,
    requestedByName = '',
    actionedBy = null,
    comment = '',
    draftBillIds = new Set(),
    email = true,
    emailBillIds = null,
    coverBatchSiblings = true,
}) {
    const acted = (Array.isArray(bills) ? bills : []).filter(Boolean);
    if (!acted.length && !coverBatchSiblings) return;
    const emailIds = emailBillIds
        ? new Set([...emailBillIds].map((id) => String(id)))
        : new Set(acted.map((bill) => String(bill._id)));
    const batchIds = [...new Set(acted.map((bill) => String(bill.batchId || '')).filter(Boolean))];
    const queue = acted.slice();
    if (coverBatchSiblings) {
        for (const batchId of batchIds) {
            const siblings = await UtilityBillPayment.find({
                batchId,
                status: { $in: ['Pending Accounts', 'Pending HR', 'Approved'] },
            });
            for (const sibling of siblings) {
                if (!queue.some((bill) => String(bill._id) === String(sibling._id))) queue.push(sibling);
            }
        }
    }
    for (const batchId of batchIds) {
        await closeGroupedBatchTask(batchId, { actionedBy, comment });
    }
    for (const bill of queue) {
        const status = String(bill.status || '');
        if (status === 'Rejected' || status === 'Paid') {
            await completeBillTasks([bill._id], {
                status: status === 'Rejected' ? 'Rejected' : 'Approved',
                actionedBy,
                comment,
            });
            continue;
        }
        const shouldEmail = email && emailIds.has(String(bill._id));
        if (!shouldEmail) {
            const existing = await DashboardAction.findOne({
                requestId: bill._id,
                requestType: REQUEST_TYPE,
                status: 'Pending',
            })
                .select('_id')
                .lean();
            if (existing) continue;
        }
        const person = String(bill.pendingWithRole || '') === 'hr' ? hr : accounts;
        const drafted = draftBillIds.has(String(bill._id));
        const extra2 = status === 'Approved'
            ? 'not paid — awaiting Accounts payment'
            : drafted
              ? `${statusLabel(status, bill.pendingWithName || empDisplayName(person))} · Zoho draft`
              : statusLabel(status, bill.pendingWithName || empDisplayName(person));
        await syncOneBillDashboard({
            bill,
            assignedTo: person?._id || null,
            actionedBy,
            comment,
            extra2,
            subjectEmployee: requester,
            requestedByName: requestedByName || bill.requestedByName || '',
        });
        if (shouldEmail && person?._id) {
            const path = reviewPath(bill.batchId, bill.utilityType, bill.billMonth, bill);
            const plain = typeof bill.toObject === 'function' ? bill.toObject() : bill;
            await sendUtilityBillPaymentEmail({
                recipient: person,
                bill: plain,
                kind: inboxKindForBill(bill),
                batchMeta: {
                    batchId: String(bill.batchId || ''),
                    billCount: 1,
                    reviewPath: path,
                },
            });
        }
    }
}

async function releaseRejectedBills({
    batchId,
    rejectedBills,
    requester,
    accounts,
    hr,
    requestedByName = '',
    actionedBy = null,
    comment = '',
}) {
    const rejected = Array.isArray(rejectedBills) ? rejectedBills : [];
    await completeBillTasks(
        rejected.map((bill) => bill._id),
        { status: 'Rejected', actionedBy, comment },
    );
    const remaining = batchId
        ? await UtilityBillPayment.find({
            batchId,
            status: { $in: ['Pending Accounts', 'Pending HR', 'Approved'] },
        })
        : [];
    if (remaining.length) {
        await publishIndividualBills({
            bills: remaining,
            accounts,
            hr,
            requester,
            requestedByName,
            actionedBy,
            comment,
            email: false,
            coverBatchSiblings: false,
        });
    } else if (batchId) {
        await closeGroupedBatchTask(batchId, { actionedBy, comment });
    }
    if (!requester) return;
    for (const bill of rejected) {
        await sendUtilityBillPaymentEmail({
            recipient: requester,
            bill: typeof bill.toObject === 'function' ? bill.toObject() : bill,
            kind: 'returned_creator',
            batchMeta: {
                batchId: String(batchId || ''),
                billCount: 1,
                reviewPath: reviewPath(batchId, bill.utilityType, bill.billMonth, bill),
                comment,
            },
        });
    }
}

/**
 * After an individual bill in a group is edited or deleted, keep each remaining
 * bill on its own task (and without emailing).
 */
async function refreshUtilityBillBatchInbox(batchId, { comment = '' } = {}) {
    const id = String(batchId || '').trim();
    if (!id) return { remainingPending: 0 };

    const accounts = await getDepartmentHOD('accounts');
    const hr = await getDepartmentHOD('hr');
    const remaining = await UtilityBillPayment.find({
        batchId: id,
        status: { $in: ['Pending Accounts', 'Pending HR', 'Approved'] },
    }).sort({ createdAt: 1 });

    if (!remaining.length) {
        await closeGroupedBatchTask(id, {
            comment: comment || 'No remaining pending bills in this group',
        });
        return { remainingPending: 0 };
    }

    await publishIndividualBills({
        bills: remaining,
        accounts,
        hr,
        requestedByName: remaining[0]?.requestedByName || '',
        comment: comment || 'Bill list updated',
        email: false,
        coverBatchSiblings: false,
    });
    return {
        remainingPending: remaining.filter((bill) =>
            ['Pending Accounts', 'Pending HR'].includes(String(bill.status)),
        ).length,
    };
}

const OVERVIEW_BILL_FIELDS =
    '_id entryId batchId utilityType provider accountNo billNumber billMonth amount monthlyRental differenceAmount status paymentDay paymentBy payByCompanyName payByEmployeeName payByEmployeeId companyPayAmount employeePayAmount employeeDiffAmount expenseAccountId expenseAccountName partyAccountId partyAccountName partyAccountCode pendingWithName pendingWithRole zohoVendorId zohoOrganizationId zohoBillId zohoBillIds zohoBillNumber zohoBillStatus zohoLineItems.zohoBillId zohoLineItems.payBy zohoLineItems.payByEmployeeId zohoLineItems.payByEmployeeName zohoLineItems.amount createdAt';

/**
 * POST /api/UtilityBill/check-duplicates
 * Body: { items: [{ provider, billNumber, billId? }] }
 */
export async function checkUtilityBillDuplicates(req, res) {
    try {
        const items = Array.isArray(req.body?.items) ? req.body.items : [];
        const excludeIds = items
            .map((item) => String(item?.billId || item?._id || '').trim())
            .filter((id) => mongoose.Types.ObjectId.isValid(id));
        const results = await lookupVendorBillDuplicates(items, { excludeIds });
        return res.status(200).json({ results });
    } catch (err) {
        console.error('[checkUtilityBillDuplicates]', err);
        return res.status(500).json({ message: err.message || 'Failed to check duplicate bills.' });
    }
}

export async function listUtilityBillPayments(req, res) {
    try {
        const {
            entryId,
            batchId,
            utilityType,
            entryIds,
            payByEmployeeId,
            payByCompanyId,
            employeeId,
            companyId,
            occupancy,
            billMonth,
            overview,
        } = req.query;

        // Dashboard / pending cards / profile: lean list. Zoho paid sync runs after this response.
        if (String(overview || '') === '1' && !batchId) {
            const overviewFilter = {};
            if (entryId) {
                overviewFilter.entryId = String(entryId);
            } else if (entryIds) {
                const ids = String(entryIds)
                    .split(',')
                    .map((s) => s.trim())
                    .filter(Boolean);
                if (ids.length) overviewFilter.entryId = { $in: ids };
            } else if (utilityType) {
                overviewFilter.utilityType = String(utilityType).trim();
            } else if (payByEmployeeId || employeeId) {
                const partyEmployeeId = String(payByEmployeeId || employeeId || '').trim();
                const variants = await employeeIdQueryVariants(partyEmployeeId);
                const ids = variants.length ? variants : [partyEmployeeId];
                overviewFilter.$or = [
                    { payByEmployeeId: { $in: ids } },
                    { 'zohoLineItems.payByEmployeeId': { $in: ids } },
                ];
            }
            const occupancyMonth = String(billMonth || '').trim();
            if (/^\d{4}-\d{2}$/.test(occupancyMonth)) {
                overviewFilter.billMonth = occupancyMonth;
            }
            const overviewBills = await UtilityBillPayment.find(overviewFilter)
                .select(OVERVIEW_BILL_FIELDS)
                .lean();
            try {
                await attachUtilityDifferencePaid(overviewBills);
            } catch (portionErr) {
                console.warn(
                    '[listUtilityBillPayments] employee difference status failed:',
                    portionErr?.message || portionErr,
                );
            }
            res.status(200).json({ bills: overviewBills });
            const approvedLinkedIds = overviewBills
                .filter((bill) => bill?.status === 'Approved' && utilityBillHasZohoLink(bill))
                .map((bill) => bill._id);
            if (approvedLinkedIds.length) {
                setImmediate(() => {
                    syncApprovedUtilityBillsPaidFromZoho({
                        billIds: approvedLinkedIds,
                        fetchLive: false,
                    }).catch((syncErr) => {
                        console.warn(
                            '[listUtilityBillPayments] overview cache paid sync failed:',
                            syncErr?.message || syncErr,
                        );
                    });
                });
            }
            return;
        }

        if (String(occupancy || '') === '1' && !batchId) {
            const occupancyFilter = {};
            if (entryId) occupancyFilter.entryId = String(entryId);
            else if (utilityType) occupancyFilter.utilityType = String(utilityType).trim();
            else {
                return res.status(400).json({
                    message: 'occupancy list needs utilityType or entryId',
                });
            }
            const occupancyMonth = String(billMonth || '').trim();
            if (/^\d{4}-\d{2}$/.test(occupancyMonth)) {
                occupancyFilter.billMonth = occupancyMonth;
            }
            const occupancyBills = await UtilityBillPayment.find(occupancyFilter)
                .select('_id entryId billMonth status')
                .lean();
            return res.status(200).json({ bills: occupancyBills });
        }

        const actor = await resolveRequesterEmployee(req.user);
        const accountsGate = await isActorAccountsOrAdmin(actor, req.user);
        const hrGate = await isActorHrOrAdmin(actor, req.user);
        const isAdminUser = isUtilityAdminSuperUser(req);
        const isSuperUser = isJwtSystemSuperUser(req.user);
        const { findInheritedTaskActions } = await import('../../utils/reassigneeTaskPower.js');
        const inheritedUtility = await findInheritedTaskActions(req.user);
        const inheritedIds = new Set(inheritedUtility.map((row) => row.requestId));

        const withPermissions = (bill) =>
            withBillActorFlags(bill, actor, accountsGate, hrGate, {
                isAdmin: isAdminUser,
                isSuperUser,
                inheritedIds,
            });

        const syncBillsVendorPaymentFromZoho = async (bills, { entryId: syncEntryId = null } = {}) => {
            const linked = (bills || []).filter(
                (b) =>
                    (b.status === 'Approved' || b.status === 'Paid') &&
                    utilityBillHasZohoLink(b),
            );
            if (!syncEntryId && !linked.length) return bills;
            try {
                await syncApprovedUtilityBillsPaidFromZoho({
                    entryId: syncEntryId,
                    billIds: syncEntryId ? null : linked.map((b) => b._id),
                    userId: actor?._id || req.user?._id || null,
                    fetchLive: true,
                });
            } catch (syncErr) {
                console.warn(
                    '[listUtilityBillPayments] Zoho paid sync failed:',
                    syncErr?.message || syncErr,
                );
                return bills;
            }
            return null;
        };

        if (batchId) {
            let bills = await UtilityBillPayment.find({ batchId: String(batchId) })
                .sort({ createdAt: 1 })
                .lean();
            const synced = await syncBillsVendorPaymentFromZoho(bills);
            if (synced === null) {
                bills = await UtilityBillPayment.find({ batchId: String(batchId) })
                    .sort({ createdAt: 1 })
                    .lean();
            }
            const numbered = await attachZohoBillNumbers(bills, {
                persistModel: UtilityBillPayment,
                fetchLive: true,
            });
            return res.status(200).json({ bills: numbered.map(withPermissions) });
        }

        const filter = {};
        const partyEmployeeId = String(payByEmployeeId || employeeId || '').trim();
        const partyCompanyId = String(payByCompanyId || companyId || '').trim();

        if (entryId) {
            filter.entryId = String(entryId);
        } else if (entryIds) {
            const ids = String(entryIds)
                .split(',')
                .map((s) => s.trim())
                .filter(Boolean);
            if (!ids.length) {
                return res.status(400).json({ message: 'entryIds is empty' });
            }
            filter.entryId = { $in: ids };
        } else if (utilityType) {
            filter.utilityType = String(utilityType).trim();
        } else if (partyEmployeeId) {
            const variants = await employeeIdQueryVariants(partyEmployeeId);
            const ids = variants.length ? variants : [partyEmployeeId];
            filter.$or = [
                { payByEmployeeId: { $in: ids } },
                { 'zohoLineItems.payByEmployeeId': { $in: ids } },
            ];
        } else if (partyCompanyId) {
            const ids = new Set([partyCompanyId]);
            const query = /^[0-9a-fA-F]{24}$/.test(partyCompanyId)
                ? { _id: partyCompanyId }
                : { companyId: partyCompanyId };
            const company = await Company.findOne(query).select('_id companyId').lean();
            if (company?._id) ids.add(String(company._id));
            if (company?.companyId) ids.add(String(company.companyId));
            const list = [...ids];
            filter.$or = [
                { payByCompanyId: { $in: list } },
                { 'zohoLineItems.payByCompanyId': { $in: list } },
            ];
        } else {
            return res.status(400).json({
                message:
                    'entryId, entryIds, utilityType, batchId, payByEmployeeId, or payByCompanyId is required',
            });
        }

        const occupancyOnly = String(occupancy || '') === '1';
        const monthKey = String(billMonth || '').trim();
        if (/^\d{4}-\d{2}$/.test(monthKey)) {
            filter.billMonth = monthKey;
        }

        if (occupancyOnly) {
            const occupancyBills = await UtilityBillPayment.find(filter)
                .select('_id entryId billMonth status')
                .lean();
            return res.status(200).json({ bills: occupancyBills });
        }

        let bills = await UtilityBillPayment.find(filter)
            .populate('accountsApprovedBy', 'firstName lastName employeeId')
            .populate('hrApprovedBy', 'firstName lastName employeeId')
            .populate('actionedBy', 'firstName lastName employeeId')
            .populate('zohoUpdatedBy', 'firstName lastName employeeId')
            .sort({ createdAt: -1 })
            .lean();

        const syncEntryId = entryId ? String(entryId) : null;
        const synced = await syncBillsVendorPaymentFromZoho(bills, { entryId: syncEntryId });
        if (synced === null) {
            bills = await UtilityBillPayment.find(filter)
                .populate('accountsApprovedBy', 'firstName lastName employeeId')
                .populate('hrApprovedBy', 'firstName lastName employeeId')
                .populate('actionedBy', 'firstName lastName employeeId')
                .populate('zohoUpdatedBy', 'firstName lastName employeeId')
                .sort({ createdAt: -1 })
                .lean();
        }

        const numbered = await attachZohoBillNumbers(bills, {
            persistModel: UtilityBillPayment,
            fetchLive: true,
        });
        return res.status(200).json({ bills: numbered.map(withPermissions) });
    } catch (err) {
        return res.status(500).json({ message: err.message || 'Failed to load bills' });
    }
}

export async function getUtilityBillBatch(req, res) {
    try {
        const { batchId } = req.params;
        if (!mongoose.Types.ObjectId.isValid(batchId)) {
            return res.status(400).json({ message: 'Invalid batchId' });
        }

        let bills = await UtilityBillPayment.find({ batchId })
            .sort({ createdAt: 1 })
            .lean();

        // Inbox/links sometimes pass a single bill _id — resolve its batch (or return that bill alone).
        if (!bills.length) {
            const single = await UtilityBillPayment.findById(batchId).lean();
            if (single?.batchId) {
                bills = await UtilityBillPayment.find({ batchId: single.batchId })
                    .sort({ createdAt: 1 })
                    .lean();
            } else if (single) {
                bills = [single];
            }
        }

        if (!bills.length) {
            return res.status(404).json({ message: 'Batch not found' });
        }

        // Sync Vendor Payment status from Zoho for Approved/Paid bills in this batch.
        try {
            const linkedIds = bills
                .filter(
                    (b) =>
                        (b.status === 'Approved' || b.status === 'Paid') &&
                        utilityBillHasZohoLink(b),
                )
                .map((b) => b._id);
            if (linkedIds.length) {
                await syncApprovedUtilityBillsPaidFromZoho({
                    billIds: linkedIds,
                    userId: req.user?._id || null,
                    fetchLive: true,
                });
                const batchKey = bills[0]?.batchId || batchId;
                bills = await UtilityBillPayment.find(
                    mongoose.Types.ObjectId.isValid(String(batchKey))
                        ? { batchId: batchKey }
                        : { _id: { $in: bills.map((b) => b._id) } },
                )
                    .sort({ createdAt: 1 })
                    .lean();
            }
        } catch (syncErr) {
            console.warn(
                '[getUtilityBillBatch] Zoho paid sync failed:',
                syncErr?.message || syncErr,
            );
        }

        const actor = await resolveRequesterEmployee(req.user);
        const accountsGate = await isActorAccountsOrAdmin(actor, req.user);
        const hrGate = await isActorHrOrAdmin(actor, req.user);
        const { findInheritedTaskActions } = await import('../../utils/reassigneeTaskPower.js');
        const inheritedRows = await findInheritedTaskActions(req.user);
        const inheritedIds = new Set(inheritedRows.map((row) => row.requestId));
        const batchInherited = inheritedIds.has(String(batchId))
            || bills.some((bill) => billWasReassignedToActor(bill, inheritedIds));

        // Prefer a stage this user can act on (mixed-status batches after partial approve)
        const isAdmin = isUtilityAdminSuperUser(req);
        const focus =
            bills.find((b) => b.status === 'Pending Accounts' && accountsGate.allowed) ||
            bills.find((b) => b.status === 'Pending HR' && hrGate.allowed) ||
            bills.find((b) => b.status === 'Approved' && accountsGate.allowed) ||
            bills.find((b) => b.status === 'Pending Accounts') ||
            bills.find((b) => b.status === 'Pending HR') ||
            bills.find((b) => b.status === 'Approved') ||
            bills.find(
                (b) =>
                    b.status === 'Rejected' &&
                    actorCanCreatorResend(actor, b, false, { isAdmin }),
            ) ||
            bills[0];

        const stageStatus = focus.status;
        const canEditAccounts = stageStatus === 'Pending Accounts' && accountsGate.allowed;
        const canEditHr = stageStatus === 'Pending HR' && hrGate.allowed;
        const stageOpen = ['Pending Accounts', 'Pending HR'].includes(String(stageStatus || ''));
        const canEdit = Boolean(canEditAccounts || canEditHr || (batchInherited && stageOpen));
        // Approved = not paid; Accounts may Pay only when Zoho bill is Open (not Draft).
        const hasZohoDraft = bills.some(
            (b) =>
                String(b.status) === 'Approved' &&
                String(b.zohoBillStatus || '').toLowerCase() === 'draft',
        );
        const canPay =
            stageStatus === 'Approved' && (accountsGate.allowed || batchInherited) && !hasZohoDraft;
        const canApproveReject = actorIsPendingStageApprover(
            stageStatus,
            accountsGate,
            hrGate,
        ) || (batchInherited && stageOpen);
        const canCreatorResend = actorCanCreatorResend(actor, focus, canApproveReject, {
            isAdmin,
        });
        const needsZohoOpen = hasZohoDraft && (accountsGate.allowed || hrGate.allowed || batchInherited);

        const paidCount = bills.filter((b) => b.status === 'Paid').length;
        const approvedCount = bills.filter((b) => b.status === 'Approved').length;
        let batchStatusLabel = statusLabel(stageStatus, focus.pendingWithName);
        if (paidCount > 0 && approvedCount > 0) {
            batchStatusLabel = 'partially paid';
        } else if (paidCount > 0 && approvedCount === 0 && canPay === false) {
            const stillPending = bills.some((b) =>
                ['Pending Accounts', 'Pending HR'].includes(String(b.status)),
            );
            if (!stillPending) batchStatusLabel = 'paid';
        }

        const resolvedBatchId = String(focus.batchId || batchId);
        return res.status(200).json({
            batchId: resolvedBatchId,
            utilityType: focus.utilityType,
            billMonth: focus.billMonth,
            status: stageStatus,
            statusLabel: hasZohoDraft
                ? 'Zoho Draft — open before pay'
                : batchStatusLabel,
            pendingWithName: focus.pendingWithName,
            pendingWithRole: focus.pendingWithRole,
            /** Edit/approve only for the flowchart user the batch is pending with */
            canEdit,
            canApproveReject,
            canCreatorResend,
            canPay,
            needsZohoOpen,
            actorIsAccounts: Boolean(accountsGate.isAccounts || accountsGate.isAdminUser || (batchInherited && stageStatus === 'Pending Accounts')),
            actorIsHr: Boolean(hrGate.isHr || hrGate.isAdminUser || (batchInherited && stageStatus === 'Pending HR')),
            bills: (
                await attachZohoBillNumbers(bills, {
                    persistModel: UtilityBillPayment,
                    fetchLive: true,
                })
            ).map((b) =>
                withBillActorFlags(b, actor, accountsGate, hrGate, {
                    isAdmin,
                    isSuperUser: isJwtSystemSuperUser(req.user),
                    inheritedIds,
                }),
            ),
            reviewPath: reviewPath(resolvedBatchId, focus.utilityType, focus.billMonth, focus),
        });
    } catch (err) {
        console.error('[getUtilityBillBatch]', err);
        return res.status(500).json({ message: err.message || 'Failed to load batch' });
    }
}

/**
 * Submit by anyone except flowchart Accounts → Pending Accounts (email + Approve).
 * After that Approve, a difference goes to HR; no difference goes to Zoho / Pay.
 * Submit by flowchart Accounts keeps the existing flow (difference → HR, else Zoho).
 * Pay is never auto-skipped.
 */
export async function createUtilityBillBatch(req, res) {
    try {
        const { utilityType, billMonth = '', notes = '', rows = [] } = req.body || {};
        if (!utilityType || !Array.isArray(rows) || !rows.length) {
            return res.status(400).json({ message: 'utilityType and rows are required' });
        }
        const monthKey = String(billMonth || '').trim();
        if (/^\d{4}-\d{2}$/.test(monthKey)) {
            const openMonth = dubaiOpenUtilityBillMonth();
            if (openMonth && monthKey > openMonth) {
                return res.status(400).json({
                    message: "This month's bill can be added on the 1st of next month.",
                });
            }
        }

        const accounts = await getDepartmentHOD('accounts');
        if (!accounts?._id) {
            return res.status(400).json({
                message: 'Accounts responsible person is not configured in Flowchart.',
            });
        }
        const hr = await getDepartmentHOD('hr');
        if (!hr?._id) {
            return res.status(400).json({
                message: 'HR responsible person is not configured in Flowchart.',
            });
        }

        const requester = await resolveRequesterEmployee(req.user);
        const requestedByName = requesterDisplayName(requester, req.user);
        const batchId = new mongoose.Types.ObjectId();
        const accountsName = empDisplayName(accounts);
        const hrName = empDisplayName(hr);
        const now = new Date();

        const modalDuplicate = findCurrentBatchVendorBillDuplicate(rows);
        if (modalDuplicate) {
            return res.status(400).json({ message: modalDuplicate.message });
        }
        const remoteDuplicates = await lookupVendorBillDuplicates(rows);
        const remoteHit = remoteDuplicates.find((row) => row.source);
        if (remoteHit) {
            return res.status(400).json({ message: remoteHit.message });
        }

        const docs = [];
        for (const row of rows) {
            const entryId = row.entryId;
            const amt = Number(row.actualAmount ?? row.amount);
            if (!entryId || !Number.isFinite(amt) || amt < 0) {
                return res.status(400).json({ message: 'Each row needs entryId and a valid amount.' });
            }
            const monthly = Math.max(0, Number(row.contractAmount ?? row.monthlyRental) || 0);
            const diff = storedBillDifference(monthly, amt, row.difference ?? row.differenceAmount);
            const payBy = String(row.payBy || '').trim();
            const underDiff = Math.max(0, monthly - amt);
            const overage = Math.max(0, amt - monthly);
            let companyDiff = Number(row.companyDiffAmount);
            let employeeDiff = Number(row.employeeDiffAmount);
            if (!Number.isFinite(companyDiff) || !Number.isFinite(employeeDiff)) {
                if (payBy === 'company') {
                    companyDiff = underDiff;
                    employeeDiff = 0;
                } else if (payBy === 'employee' || payBy === 'employee_balance') {
                    companyDiff = 0;
                    employeeDiff = underDiff;
                } else {
                    companyDiff = 0;
                    employeeDiff = 0;
                }
            }
            // Prefer TOTAL company/employee pay amounts from the client (TOTAL bar)
            let companyAmt = Number(row.companyPayAmount);
            let employeeAmt = Number(row.employeePayAmount);
            if (!Number.isFinite(companyAmt) || !Number.isFinite(employeeAmt)) {
                const employeeOverage =
                    payBy === 'employee' || payBy === 'employee_balance' || payBy === 'employee_and_company'
                        ? overage
                        : 0;
                companyAmt = Math.max(0, amt + companyDiff - employeeOverage);
                employeeAmt = Math.max(0, employeeDiff + employeeOverage);
            }
            const paymentByStored =
                payBy === 'company' || payBy === 'employee' || payBy === 'employee_and_company'
                    ? payBy
                    : undefined;

            const provider = String(row.provider || '').trim();
            const billNumber = String(row.billNumber || '').trim();
            const expenseAccountId = String(row.expenseAccountId || '').trim();
            const expenseAccountName = String(row.expenseAccountName || '').trim();
            const partyAccountId = String(row.partyAccountId || '').trim();
            const partyAccountName = String(row.partyAccountName || '').trim();
            const partyAccountCode = String(row.partyAccountCode || '').trim();
            const rawLineItems = Array.isArray(row.lineItems)
                ? row.lineItems
                : Array.isArray(row.zohoLineItems)
                  ? row.zohoLineItems
                  : [];
            const zohoLineItems = rawLineItems
                .map((line) => {
                    const accountId = String(line?.accountId || line?.account_id || '').trim();
                    const amount = Number(line?.amount);
                    const qtyRaw = Number(line?.quantity);
                    const quantity =
                        Number.isFinite(qtyRaw) && qtyRaw > 0 ? qtyRaw : 1;
                    const rateRaw = Number(line?.rate);
                    const rate =
                        Number.isFinite(rateRaw) && rateRaw > 0
                            ? rateRaw
                            : quantity > 0 && Number.isFinite(amount)
                              ? Number((amount / quantity).toFixed(2))
                              : Number.isFinite(amount)
                                ? amount
                                : 0;
                    if (!accountId || !Number.isFinite(amount) || amount <= 0) return null;
                    const payByEmployeeId = String(line?.payByEmployeeId || '').trim();
                    const payByCompanyId = String(line?.payByCompanyId || '').trim();
                    let linePayBy = String(line?.payBy || '').trim();
                    if (linePayBy !== 'company' && linePayBy !== 'employee') {
                        linePayBy = payByEmployeeId ? 'employee' : payByCompanyId ? 'company' : '';
                    }
                    return {
                        item: String(line?.item || line?.description || '').trim(),
                        description: String(
                            line?.description || line?.item || '',
                        ).trim(),
                        accountId,
                        accountName: String(line?.accountName || '').trim(),
                        quantity,
                        amount: Number(amount.toFixed(2)),
                        rate: Number(rate.toFixed(2)),
                        payBy: linePayBy,
                        payByEmployeeId,
                        payByEmployeeName: String(line?.payByEmployeeName || '').trim(),
                        payByCompanyId,
                        payByCompanyName: String(line?.payByCompanyName || '').trim(),
                        zohoBillId: String(line?.zohoBillId || '').trim(),
                    };
                })
                .filter(Boolean);
            if (zohoLineItems.length) {
                const linesTotal = zohoLineItems.reduce((sum, line) => sum + line.amount, 0);
                if (Math.abs(linesTotal - amt) > 0.05) {
                    return res.status(400).json({
                        message: `Item line amounts for account ${row.accountNo || entryId} must equal Actual (${amt}).`,
                    });
                }
            }
            const paymentDayRaw = Number(row.paymentDay ?? row.paymentDate);
            const paymentDay =
                Number.isInteger(paymentDayRaw) && paymentDayRaw >= 1 && paymentDayRaw <= 31
                    ? paymentDayRaw
                    : null;
            const billDate =
                String(row.billDate || '').trim() ||
                utilityBillDateFromMonth(billMonth, paymentDay ?? 16);

            if (!billNumber) {
                return res.status(400).json({
                    message: `Bill number is required for account ${row.accountNo || entryId}.`,
                });
            }
            if (!attachmentIsPresent(row.attachment)) {
                return res.status(400).json({
                    message: `Upload an attachment for account ${row.accountNo || entryId}.`,
                });
            }
            if (!expenseAccountId) {
                return res.status(400).json({
                    message: 'Expense account is required to create the Zoho bill after HR approval.',
                });
            }
            // Difference Acc2 is optional. Zoho bill debit uses Account from Add more / line prices.
            if (!provider) {
                return res.status(400).json({
                    message: `Provider is required for account ${row.accountNo || entryId} (maps to Zoho vendor).`,
                });
            }
            if (!billDate) {
                return res.status(400).json({
                    message:
                        'Bill date could not be built. Set Payment Day (1–31) on the utility entry and bill month.',
                });
            }

            let zohoVendorId = String(row.zohoVendorId || '').trim();
            if (!zohoVendorId) {
                try {
                    zohoVendorId = await resolveZohoVendorIdByProvider(provider);
                } catch (vendorErr) {
                    console.warn(
                        '[createUtilityBillBatch] Zoho vendor lookup failed:',
                        vendorErr?.message || vendorErr,
                    );
                }
            }

            const needsHr = billHasHrDifference(row);
            const stage = resolveStageAfterActor({
                actor: requester,
                accounts,
                hr,
                from: 'submit',
                needsHr,
            });
            let pendingWithName = accountsName;
            let pendingWithRole = 'accounts';
            if (stage.status === 'Pending HR') {
                pendingWithName = hrName;
                pendingWithRole = 'hr';
            }

            const doc = {
                entryId: String(entryId),
                utilityType: String(utilityType).trim(),
                amount: amt,
                monthlyRental: monthly,
                billMonth: String(billMonth || ''),
                notes: String(notes || ''),
                accountNo: String(row.accountNo || ''),
                differenceAmount: diff,
                attachment: attachmentPayload(row.attachment),
                batchId,
                status: stage.status,
                pendingWithName,
                pendingWithRole,
                companyPayAmount: companyAmt,
                employeePayAmount: employeeAmt,
                companyDiffAmount: companyDiff,
                employeeDiffAmount: employeeDiff,
                provider,
                billNumber,
                billDate,
                paymentDay,
                expenseAccountId,
                expenseAccountName,
                partyAccountId,
                partyAccountName,
                partyAccountCode,
                zohoLineItems,
                zohoVendorId,
                ...payByPartyFromRow(row),
                requestedBy: requester?._id || null,
                requestedByName,
                firstPendingRole:
                    stage.status === 'Pending HR'
                        ? 'hr'
                        : stage.status === 'Pending Accounts'
                          ? 'accounts'
                          : '',
            };
            // Omit unset paymentBy — mongoose enum rejects explicit `undefined`/`''`.
            if (paymentByStored) doc.paymentBy = paymentByStored;

            // Record auto-skipped approvals when submitter is that role
            if (stage.skipped.includes('accounts')) {
                doc.accountsApprovedBy = requester?._id || null;
                doc.accountsApprovedAt = now;
                doc.comment = needsHr
                    ? 'Accounts submitted difference — waiting HR; Zoho after HR approve'
                    : 'Accounts step skipped (submitter is Accounts)';
            }
            if (stage.skipped.includes('hr')) {
                doc.hrApprovedBy = requester?._id || null;
                doc.hrApprovedAt = now;
                doc.comment = stage.skipped.includes('accounts')
                    ? 'Accounts & HR skipped (submitter is Accounts; no difference) — Zoho / awaiting Pay'
                    : needsHr
                      ? 'HR step skipped (submitter is HR) — sent to Accounts for Zoho'
                      : 'HR skipped (no difference) — sent to Accounts for Zoho';
            }

            docs.push(doc);
        }

        const bills = await UtilityBillPayment.insertMany(docs);
        queueUtilityExceedWhatsApp(bills);
        await clearZeroAmountPaymentDayReminders(bills);
        const zohoNow = bills.filter((bill) => String(bill.status) === 'Approved');
        const pushed = await pushBillsToZohoOrDraft(zohoNow, {
            holdRole: 'accounts',
            holdName: accountsName,
            accountsName,
            actor: requester,
            openComment: 'Accounts submitted — no difference — Zoho Open — awaiting Pay',
            userId: requester?._id || req.user?._id || null,
        });
        if (pushed.error) {
            for (const bill of zohoNow) {
                holdBillAsZohoDraft(bill, {
                    role: 'accounts',
                    personName: accountsName,
                    actor: requester,
                    reason: pushed.error,
                });
                await bill.save();
            }
            pushed.opened = [];
            pushed.drafted = zohoNow;
            pushed.zohoSync = [];
        }
        if (pushed.opened.length) {
            notifyUtilityBillZohoPayableParties({
                bills: pushed.opened,
                batchMeta: {
                    batchId: String(batchId),
                    billCount: pushed.opened.length,
                    reviewPath: reviewPath(batchId, utilityType, billMonth, pushed.opened[0]),
                },
            }).catch((err) =>
                console.warn(
                    '[createUtilityBillBatch] Zoho payable notify failed:',
                    err?.message || err,
                ),
            );
        }
        const draftBillIds = new Set(pushed.drafted.map((bill) => String(bill._id)));
        const notified = await notifyAfterSubmitStage({
            bills,
            requester,
            requestedByName,
            accounts,
            hr,
            draftBillIds,
        });
        const waitingAccounts = bills.filter(
            (bill) => String(bill.status) === 'Pending Accounts' && !draftBillIds.has(String(bill._id)),
        ).length;
        const waitingHr = bills.filter((bill) => String(bill.status) === 'Pending HR').length;
        const message = individualBillOutcomeMessage({
            total: bills.length,
            waitingAccounts,
            waitingHr,
            opened: pushed.opened.length,
            drafted: pushed.drafted.length,
            draftHolder: 'Accounts',
        });
        const leanBills = bills.map((bill) => (typeof bill.toObject === 'function' ? bill.toObject() : bill));
        const statuses = [...new Set(leanBills.map((bill) => String(bill.status || '')))];

        return res.status(201).json({
            batchId: String(batchId),
            bills: leanBills.map(decorateBill),
            status: statuses.length === 1 ? statuses[0] : 'Mixed',
            statusLabel: message,
            message,
            reviewPath: notified.path,
            individual: true,
            sentToAccounts: waitingAccounts > 0,
            openedCount: pushed.opened.length,
            draftedCount: pushed.drafted.length,
            sentToHrCount: waitingHr,
            zohoSync: pushed.zohoSync,
        });
    } catch (err) {
        console.error('[createUtilityBillBatch]', err);
        return res.status(500).json({ message: err.message || 'Failed to submit bills' });
    }
}

/** @deprecated single-row create — routes to batch of one */
export async function createUtilityBillPayment(req, res) {
    const body = req.body || {};
    req.body = {
        utilityType: body.utilityType,
        billMonth: body.billMonth,
        notes: body.notes,
        rows: [
            {
                entryId: body.entryId,
                actualAmount: body.amount,
                contractAmount: body.monthlyRental,
                accountNo: body.accountNo,
                differenceAmount: body.differenceAmount,
                attachment: body.attachment,
            },
        ],
    };
    return createUtilityBillBatch(req, res);
}

function applyRowEdits(bills, rowUpdates = []) {
    if (!Array.isArray(rowUpdates) || !rowUpdates.length) return;
    const byId = new Map(rowUpdates.map((r) => [String(r.billId || r._id || ''), r]));
    for (const bill of bills) {
        const patch = byId.get(String(bill._id));
        if (!patch) continue;
        if (patch.actualAmount != null || patch.amount != null) {
            const amt = Number(patch.actualAmount ?? patch.amount);
            if (Number.isFinite(amt) && amt >= 0) bill.amount = amt;
        }
        if (patch.contractAmount != null || patch.monthlyRental != null) {
            const m = Number(patch.contractAmount ?? patch.monthlyRental);
            if (Number.isFinite(m) && m >= 0) bill.monthlyRental = m;
        }
        if (patch.accountNo != null) bill.accountNo = String(patch.accountNo);
        if (patch.difference != null || patch.differenceAmount != null) {
            const d = Number(patch.difference ?? patch.differenceAmount);
            if (Number.isFinite(d)) bill.differenceAmount = d;
        } else {
            // Contract − Actual = Difference
            bill.differenceAmount = Number(bill.monthlyRental || 0) - Number(bill.amount || 0);
        }
        if (patch.attachment) {
            bill.attachment = attachmentPayload(patch.attachment);
        }
        const payBy = String(patch.payBy || patch.paymentBy || '').trim();
        if (
            payBy === 'company' ||
            payBy === 'employee' ||
            payBy === 'employee_and_company' ||
            payBy === 'employee_balance'
        ) {
            bill.paymentBy = payBy === 'employee_balance' ? 'employee' : payBy;
        }
        if (patch.payByCompanyId != null) bill.payByCompanyId = String(patch.payByCompanyId || '');
        if (patch.payByCompanyName != null) {
            bill.payByCompanyName = String(patch.payByCompanyName || '');
        }
        if (patch.payByEmployeeId != null) {
            bill.payByEmployeeId = String(patch.payByEmployeeId || '');
        }
        if (patch.payByEmployeeName != null) {
            bill.payByEmployeeName = String(patch.payByEmployeeName || '');
        }
        // Diff shares for Pay By UI
        if (patch.companyDiffAmount != null) {
            const c = Number(patch.companyDiffAmount);
            if (Number.isFinite(c)) bill.companyDiffAmount = c;
        }
        if (patch.employeeDiffAmount != null) {
            const e = Number(patch.employeeDiffAmount);
            if (Number.isFinite(e)) bill.employeeDiffAmount = e;
        }
        // Totals (TOTAL bar) — never overwrite totals with diff shares
        if (patch.companyPayAmount != null) {
            const c = Number(patch.companyPayAmount);
            if (Number.isFinite(c)) bill.companyPayAmount = c;
        }
        if (patch.employeePayAmount != null) {
            const e = Number(patch.employeePayAmount);
            if (Number.isFinite(e)) bill.employeePayAmount = e;
        }
        if (patch.expenseAccountId != null) {
            bill.expenseAccountId = String(patch.expenseAccountId || '');
        }
        if (patch.expenseAccountName != null) {
            bill.expenseAccountName = String(patch.expenseAccountName || '');
        }
        if (patch.partyAccountId != null) {
            bill.partyAccountId = String(patch.partyAccountId || '');
        }
        if (patch.partyAccountName != null) {
            bill.partyAccountName = String(patch.partyAccountName || '');
        }
        if (patch.partyAccountCode != null) {
            bill.partyAccountCode = String(patch.partyAccountCode || '');
        }
        if (patch.billNumber != null) {
            bill.billNumber = String(patch.billNumber || '').trim();
        }
        if (patch.billDate != null) {
            bill.billDate = String(patch.billDate || '').trim();
        }
        if (patch.provider != null) {
            bill.provider = String(patch.provider || '').trim();
        }
        if (Array.isArray(patch.lineItems) || Array.isArray(patch.zohoLineItems)) {
            const rawLineItems = Array.isArray(patch.lineItems)
                ? patch.lineItems
                : patch.zohoLineItems;
            const zohoLineItems = rawLineItems
                .map((line) => {
                    const accountId = String(line?.accountId || line?.account_id || '').trim();
                    const amount = Number(line?.amount);
                    const qtyRaw = Number(line?.quantity);
                    const quantity =
                        Number.isFinite(qtyRaw) && qtyRaw > 0 ? qtyRaw : 1;
                    const rateRaw = Number(line?.rate);
                    const rate =
                        Number.isFinite(rateRaw) && rateRaw > 0
                            ? rateRaw
                            : quantity > 0 && Number.isFinite(amount)
                              ? Number((amount / quantity).toFixed(2))
                              : Number.isFinite(amount)
                                ? amount
                                : 0;
                    if (!accountId || !Number.isFinite(amount) || amount <= 0) return null;
                    const payByEmployeeId = String(line?.payByEmployeeId || '').trim();
                    const payByCompanyId = String(line?.payByCompanyId || '').trim();
                    let linePayBy = String(line?.payBy || '').trim();
                    if (linePayBy !== 'company' && linePayBy !== 'employee') {
                        linePayBy = payByEmployeeId
                            ? 'employee'
                            : payByCompanyId
                              ? 'company'
                              : '';
                    }
                    return {
                        item: String(line?.item || line?.description || '').trim(),
                        description: String(line?.description || line?.item || '').trim(),
                        accountId,
                        accountName: String(line?.accountName || '').trim(),
                        quantity,
                        amount: Number(amount.toFixed(2)),
                        rate: Number(rate.toFixed(2)),
                        payBy: linePayBy,
                        payByEmployeeId,
                        payByEmployeeName: String(line?.payByEmployeeName || '').trim(),
                        payByCompanyId,
                        payByCompanyName: String(line?.payByCompanyName || '').trim(),
                        zohoBillId: '',
                    };
                })
                .filter(Boolean);
            if (zohoLineItems.length) {
                bill.zohoLineItems = zohoLineItems;
                if (!bill.expenseAccountId && zohoLineItems[0]?.accountId) {
                    bill.expenseAccountId = zohoLineItems[0].accountId;
                    bill.expenseAccountName = zohoLineItems[0].accountName || '';
                }
            }
        }

        // Zoho invalidation is handled by updateUtilityBillBatch (Accounts Edit).
    }
}

/**
 * Accounts / HR edit bill details before Pay (same fields as Add Bills).
 * Clears Zoho bill ids so sync recreates with updated expense accounts.
 */
export async function updateUtilityBillBatch(req, res) {
    try {
        const { batchId } = req.params;
        const { rows = [] } = req.body || {};
        if (!mongoose.Types.ObjectId.isValid(batchId)) {
            return res.status(400).json({ message: 'Invalid batchId' });
        }
        if (!Array.isArray(rows) || !rows.length) {
            return res.status(400).json({ message: 'rows are required' });
        }

        const actor = await resolveRequesterEmployee(req.user);
        const accountsGate = await isActorAccountsOrAdmin(actor, req.user);
        const hrGate = await isActorHrOrAdmin(actor, req.user);
        const isAdmin = isUtilityAdminSuperUser(req);
        let existingBills = await UtilityBillPayment.find({
            batchId,
            status: { $in: ['Pending Accounts', 'Pending HR', 'Approved', 'Rejected'] },
        });
        if (!existingBills.length) {
            const single = await UtilityBillPayment.findById(batchId);
            if (single?.batchId) {
                existingBills = await UtilityBillPayment.find({
                    batchId: single.batchId,
                    status: { $in: ['Pending Accounts', 'Pending HR', 'Approved', 'Rejected'] },
                });
            } else if (
                single &&
                ['Pending Accounts', 'Pending HR', 'Approved', 'Rejected'].includes(
                    String(single.status),
                )
            ) {
                existingBills = [single];
            }
        }
        if (!existingBills.length) {
            return res.status(404).json({
                message: 'No editable bills found for this batch (Paid bills cannot be edited).',
            });
        }

        const requestedIds = rows
            .map((row) => String(row.billId || row._id || '').trim())
            .filter(Boolean);
        const requestedBills = requestedIds.length
            ? existingBills.filter((bill) => requestedIds.includes(String(bill._id)))
            : [];
        if (
            requestedBills.some((bill) => String(bill.status) === 'Rejected') &&
            requestedBills.some((bill) => String(bill.status) !== 'Rejected')
        ) {
            return res.status(400).json({
                message: 'Rejected bills must be edited and sent again on their own.',
            });
        }

        const rejectedTargets = existingBills.filter(
            (bill) =>
                String(bill.status) === 'Rejected' &&
                actorCanCreatorResend(actor, bill, false, { isAdmin }) &&
                (!requestedIds.length || requestedIds.includes(String(bill._id))),
        );
        const resubmitRejected =
            rejectedTargets.length > 0 &&
            (requestedBills.length
                ? requestedBills.every((bill) => String(bill.status) === 'Rejected')
                : existingBills.every((bill) => String(bill.status) === 'Rejected'));

        if (resubmitRejected) {
            const accounts = await getDepartmentHOD('accounts');
            if (!accounts?._id) {
                return res.status(400).json({
                    message: 'Accounts responsible person is not configured in Flowchart.',
                });
            }
            const hr = await getDepartmentHOD('hr');
            if (!hr?._id) {
                return res.status(400).json({
                    message: 'HR responsible person is not configured in Flowchart.',
                });
            }

            const modalDuplicate = findCurrentBatchVendorBillDuplicate(rows);
            if (modalDuplicate) {
                return res.status(400).json({ message: modalDuplicate.message });
            }
            const remoteDuplicates = await lookupVendorBillDuplicates(rows, {
                excludeIds: rejectedTargets.map((bill) => bill._id),
            });
            const remoteHit = remoteDuplicates.find((row) => row.source);
            if (remoteHit) {
                return res.status(400).json({ message: remoteHit.message });
            }

            applyRowEdits(rejectedTargets, rows);

            const leftoverLive = existingBills.filter(
                (bill) =>
                    !rejectedTargets.some((target) => String(target._id) === String(bill._id)) &&
                    ['Pending Accounts', 'Pending HR', 'Approved'].includes(String(bill.status)),
            );
            if (leftoverLive.length) {
                const newBatchId = new mongoose.Types.ObjectId();
                for (const bill of rejectedTargets) {
                    bill.batchId = newBatchId;
                }
            }

            const originalRequesterId = rejectedTargets[0]?.requestedBy;
            const submitter =
                originalRequesterId && isSameEmployee(actor, originalRequesterId)
                    ? actor
                    : originalRequesterId
                      ? await EmployeeBasic.findById(originalRequesterId)
                            .select(
                                'firstName lastName companyEmail workEmail personalEmail email employeeId',
                            )
                            .lean()
                      : actor;
            const now = new Date();
            for (const bill of rejectedTargets) {
                const needsHr = billHasHrDifference(bill);
                const stage = resolveStageAfterActor({
                    actor: submitter || actor,
                    accounts,
                    hr,
                    from: 'submit',
                    needsHr,
                });
                applySubmitStageToBills([bill], {
                    stage,
                    actor,
                    accounts,
                    hr,
                    needsHr,
                    now,
                });
            }

            const zohoTargets = rejectedTargets.filter((bill) => String(bill.status) === 'Approved');
            for (const bill of rejectedTargets) {
                if (String(bill.status) !== 'Approved') await bill.save();
            }
            const pushed = await pushBillsToZohoOrDraft(zohoTargets, {
                holdRole: 'accounts',
                holdName: empDisplayName(accounts),
                accountsName: empDisplayName(accounts),
                actor: submitter || actor,
                openComment: 'Sent again — no difference — Zoho Open — awaiting Pay',
                userId: actor?._id || req.user?._id || null,
            });
            if (pushed.error) {
                for (const bill of zohoTargets) {
                    holdBillAsZohoDraft(bill, {
                        role: 'accounts',
                        personName: empDisplayName(accounts),
                        actor: submitter || actor,
                        reason: pushed.error,
                    });
                    await bill.save();
                }
                pushed.opened = [];
                pushed.drafted = zohoTargets;
            } else if (pushed.opened.length) {
                notifyUtilityBillZohoPayableParties({
                    bills: pushed.opened,
                    batchMeta: {
                        batchId: String(rejectedTargets[0]?.batchId || batchId),
                        billCount: pushed.opened.length,
                        reviewPath: reviewPath(
                            rejectedTargets[0]?.batchId || batchId,
                            rejectedTargets[0]?.utilityType,
                            rejectedTargets[0]?.billMonth,
                            pushed.opened[0],
                        ),
                    },
                }).catch((err) =>
                    console.warn(
                        '[updateUtilityBillBatch] Zoho payable notify failed:',
                        err?.message || err,
                    ),
                );
            }

            const requesterDoc =
                originalRequesterId && !isSameEmployee(actor, originalRequesterId)
                    ? submitter
                    : actor;
            const draftBillIds = new Set((pushed.drafted || []).map((bill) => String(bill._id)));
            queueUtilityExceedWhatsApp(rejectedTargets);
            await notifyAfterSubmitStage({
                bills: rejectedTargets,
                requester: requesterDoc,
                requestedByName: rejectedTargets[0]?.requestedByName || '',
                accounts,
                hr,
                draftBillIds,
            });

            const outBatchId = String(rejectedTargets[0]?.batchId || batchId);
            const refreshed = await UtilityBillPayment.find({
                _id: { $in: rejectedTargets.map((bill) => bill._id) },
            }).lean();
            const message = individualBillOutcomeMessage({
                total: rejectedTargets.length,
                waitingAccounts: rejectedTargets.filter((bill) => String(bill.status) === 'Pending Accounts' && !draftBillIds.has(String(bill._id))).length,
                waitingHr: rejectedTargets.filter((bill) => String(bill.status) === 'Pending HR').length,
                opened: (pushed.opened || []).length,
                drafted: draftBillIds.size,
                draftHolder: 'Accounts',
            });
            return res.status(200).json({
                batchId: outBatchId,
                updatedCount: rejectedTargets.length,
                bills: refreshed.map((b) => decorateBill(b)),
                resent: true,
                resubmitted: true,
                individual: true,
                openedCount: (pushed.opened || []).length,
                draftedCount: draftBillIds.size,
                zohoSync: pushed.zohoSync || [],
                message: message || 'Edited and sent again. Each bill has its own notification.',
            });
        }

        const liveBills = existingBills.filter((bill) => String(bill.status) !== 'Rejected');
        if (!liveBills.length) {
            return res.status(403).json({
                message:
                    'This rejected bill can be edited and sent again by the person who submitted it.',
            });
        }
        const stageStatus = resolveBatchStageStatus(
            liveBills,
            accountsGate,
            hrGate,
        );
        const { findInheritedTaskActions } = await import('../../utils/reassigneeTaskPower.js');
        const inheritedEditRows = await findInheritedTaskActions(req.user);
        const inheritedEditIds = new Set(inheritedEditRows.map((row) => row.requestId));
        const batchInherited = inheritedEditIds.has(String(batchId))
            || liveBills.some((bill) => billWasReassignedToActor(bill, inheritedEditIds));
        const canEditAccounts = (stageStatus === 'Pending Accounts' && accountsGate.allowed)
            || (stageStatus === 'Pending Accounts' && batchInherited);
        const canEditHr = (stageStatus === 'Pending HR' && hrGate.allowed)
            || (stageStatus === 'Pending HR' && batchInherited);
        const canEditApproved = (stageStatus === 'Approved' && accountsGate.allowed)
            || (stageStatus === 'Approved' && batchInherited);
        const targetPool = requestedIds.length
            ? liveBills.filter((bill) => requestedIds.includes(String(bill._id)))
            : liveBills;
        const permissionFocus = targetPool[0] || liveBills[0];
        const canMutateTargets =
            targetPool.length > 0 &&
            targetPool.every((bill) => actorCanMutateUtilityBill(actor, bill, { isAdmin }));
        const canCreatorResend = actorCanCreatorResend(
            actor,
            permissionFocus,
            canEditAccounts || canEditHr,
            { isAdmin },
        );
        if (
            !canEditAccounts &&
            !canEditHr &&
            !canEditApproved &&
            !canCreatorResend &&
            !canMutateTargets
        ) {
            return res.status(403).json({
                message:
                    permissionFocus && actorOwnsBill(actor, permissionFocus)
                        ? 'This bill cannot be edited after it is added in Zoho Books.'
                        : 'Only the person who submitted this bill (before Zoho) or the pending Accounts / HR approver can edit it.',
            });
        }

        const creatorOnly =
            (canCreatorResend || canMutateTargets) &&
            !canEditAccounts &&
            !canEditHr &&
            !canEditApproved;
        let bills = creatorOnly ? targetPool : liveBills;
        if (requestedIds.length) {
            bills = bills.filter((bill) => requestedIds.includes(String(bill._id)));
        }
        if (!bills.length) {
            return res.status(404).json({
                message: 'No editable bills found for this batch (Paid bills cannot be edited).',
            });
        }
        if (creatorOnly && bills.some((bill) => utilityBillHasZohoLink(bill))) {
            return res.status(400).json({
                message: 'This bill is already in Zoho Books and cannot be edited.',
            });
        }

        const modalDuplicate = findCurrentBatchVendorBillDuplicate(rows);
        if (modalDuplicate) {
            return res.status(400).json({ message: modalDuplicate.message });
        }
        const remoteDuplicates = await lookupVendorBillDuplicates(rows, {
            excludeIds: bills.map((bill) => bill._id),
        });
        const remoteHit = remoteDuplicates.find((row) => row.source);
        if (remoteHit) {
            return res.status(400).json({ message: remoteHit.message });
        }

        applyRowEdits(bills, rows);
        const creatorResend = Boolean(creatorOnly);
        for (const bill of bills) {
            clearUtilityBillZohoFields(bill);
            if (creatorResend) {
                bill.comment = 'Edited by creator — awaiting current approver (no email sent)';
                bill.actionedBy = actor?._id || null;
                bill.actionedAt = new Date();
            }
            await bill.save();
        }
        queueUtilityExceedWhatsApp(bills);
        await clearZeroAmountPaymentDayReminders(bills);

        if (creatorResend) {
            const inboxBatchId = String(bills[0]?.batchId || batchId || '');
            await refreshUtilityBillBatchInbox(inboxBatchId, {
                comment: 'Creator edited a bill in this group',
            });
        }

        const refreshed = await UtilityBillPayment.find({ batchId }).lean();
        return res.status(200).json({
            batchId,
            updatedCount: bills.length,
            bills: refreshed.map((b) => decorateBill(b)),
            resent: creatorResend,
            message: creatorResend
                ? 'Bill updated. Accounts is not emailed for edits.'
                : 'Bill details saved. Retry Zoho sync or Pay to store the updated bill.',
        });
    } catch (err) {
        console.error('[updateUtilityBillBatch]', err);
        return res.status(500).json({ message: err.message || 'Failed to update bills' });
    }
}

/**
 * Resolve bills to act on from selected review rows.
 * - Existing selected billIds
 * - Newly checked accounts (entryId without billId) are inserted into the batch
 * - Unchecked existing bills stay at their current stage (not rejected/approved)
 */
async function resolveSelectedBillsForRespond({
    batchId,
    allBills,
    rows,
    stageStatus,
    allowCreate = true,
}) {
    const template = allBills[0];
    if (!Array.isArray(rows) || !rows.length) {
        throw new Error('Select at least one bill.');
    }

    const selectedWithId = rows.filter((r) => r.billId || r._id);
    const selectedNew = allowCreate
        ? rows.filter((r) => !r.billId && !r._id && r.entryId)
        : [];
    const idSet = new Set(selectedWithId.map((r) => String(r.billId || r._id)));

    const existing = allBills.filter(
        (b) => b.status === stageStatus && idSet.has(String(b._id)),
    );

    const created = [];
    for (const row of selectedNew) {
        const amt = Number(row.actualAmount ?? row.amount);
        if (!Number.isFinite(amt) || amt < 0) {
            throw new Error(`Invalid actual amount for account ${row.accountNo || row.entryId}.`);
        }
        const monthly = Math.max(0, Number(row.contractAmount ?? row.monthlyRental) || 0);
        const diff = storedBillDifference(monthly, amt, row.difference ?? row.differenceAmount);
        const payBy = String(row.payBy || row.paymentBy || '').trim();
        const underDiff = Math.max(0, monthly - amt);
        const overage = Math.max(0, amt - monthly);
        let companyDiff = Number(row.companyDiffAmount);
        let employeeDiff = Number(row.employeeDiffAmount);
        if (!Number.isFinite(companyDiff) || !Number.isFinite(employeeDiff)) {
            if (payBy === 'company') {
                companyDiff = underDiff;
                employeeDiff = 0;
            } else if (payBy === 'employee' || payBy === 'employee_balance') {
                companyDiff = 0;
                employeeDiff = underDiff;
            } else {
                companyDiff = 0;
                employeeDiff = 0;
            }
        }
        let companyAmt = Number(row.companyPayAmount);
        let employeeAmt = Number(row.employeePayAmount);
        if (!Number.isFinite(companyAmt) || !Number.isFinite(employeeAmt)) {
            const employeeOverage =
                payBy === 'employee' || payBy === 'employee_balance' || payBy === 'employee_and_company'
                    ? overage
                    : 0;
            companyAmt = Math.max(0, amt + companyDiff - employeeOverage);
            employeeAmt = Math.max(0, employeeDiff + employeeOverage);
        }
        const doc = {
            entryId: String(row.entryId),
            utilityType: template.utilityType,
            amount: amt,
            monthlyRental: monthly,
            billMonth: template.billMonth || '',
            notes: template.notes || '',
            accountNo: String(row.accountNo || ''),
            differenceAmount: diff,
            attachment: attachmentPayload(row.attachment),
            batchId: template.batchId,
            status: stageStatus,
            pendingWithName: template.pendingWithName || '',
            pendingWithRole: template.pendingWithRole || '',
            companyPayAmount: companyAmt,
            employeePayAmount: employeeAmt,
            companyDiffAmount: companyDiff,
            employeeDiffAmount: employeeDiff,
            ...payByPartyFromRow(row),
            requestedBy: template.requestedBy || null,
            requestedByName: template.requestedByName || '',
            firstPendingRole: template.firstPendingRole || billFirstPendingRole(template),
        };
        if (
            payBy === 'company' ||
            payBy === 'employee' ||
            payBy === 'employee_and_company' ||
            payBy === 'employee_balance'
        ) {
            doc.paymentBy = payBy === 'employee_balance' ? 'employee' : payBy;
        }
        created.push(await UtilityBillPayment.create(doc));
    }

    const selected = [...existing, ...created];
    if (!selected.length) {
        throw new Error('Select at least one account.');
    }
    return selected;
}

/**
 * Each bill moves on its own.
 * Creator is not flowchart Accounts: Accounts approves that bill, then a difference
 * goes to HR and Zoho runs after HR. No difference goes straight to Zoho.
 * Creator is flowchart Accounts: a difference goes to HR then Zoho; otherwise Zoho now.
 * A bill Zoho does not open stays a draft with Accounts or HR. Opened bills update.
 */
export async function respondUtilityBillBatch(req, res) {
    try {
        const { batchId } = req.params;
        const { decision, comment = '', paymentBy = null, rows = [] } = req.body || {};
        const action = String(decision || '').toLowerCase();
        if (!['approve', 'reject', 'draft'].includes(action)) {
            return res.status(400).json({ message: 'decision must be approve, reject, or draft' });
        }
        if (!mongoose.Types.ObjectId.isValid(batchId)) {
            return res.status(400).json({ message: 'Invalid batchId' });
        }

        const allBills = await UtilityBillPayment.find({ batchId });
        if (!allBills.length) return res.status(404).json({ message: 'Batch not found' });

        const actor = await resolveRequesterEmployee(req.user);
        const accountsGateEarly = await isActorAccountsOrAdmin(actor, req.user);
        const hrGateEarly = await isActorHrOrAdmin(actor, req.user);

        const stageStatus = resolveBatchStageStatus(
            allBills,
            accountsGateEarly,
            hrGateEarly,
        );
        if (!['Pending Accounts', 'Pending HR'].includes(stageStatus)) {
            return res.status(400).json({
                message: `Batch is not awaiting approval (current: ${allBills[0].status}).`,
            });
        }

        let bills;
        try {
            bills = await resolveSelectedBillsForRespond({
                batchId,
                allBills,
                rows,
                stageStatus,
                allowCreate: action === 'approve' || action === 'draft',
            });
        } catch (selErr) {
            return res.status(400).json({ message: selErr.message || 'Invalid selection.' });
        }

        if (action === 'draft' && stageStatus !== 'Pending HR') {
            return res.status(400).json({
                message: 'Draft to Zoho is only available at the HR review stage.',
            });
        }

        const requester = allBills[0].requestedBy
            ? await EmployeeBasic.findById(allBills[0].requestedBy)
                  .select('firstName lastName companyEmail workEmail personalEmail email employeeId')
                  .lean()
            : null;

        const { findInheritedTaskActions } = await import('../../utils/reassigneeTaskPower.js');
        const inheritedRows = await findInheritedTaskActions(req.user);
        const inheritedIds = new Set(inheritedRows.map((row) => row.requestId));
        const batchInherited = inheritedIds.has(String(batchId))
            || allBills.some((bill) => billWasReassignedToActor(bill, inheritedIds));

        if (stageStatus === 'Pending Accounts') {
            const gate = accountsGateEarly;
            if (!gate.isAccounts && !batchInherited) {
                return res.status(403).json({
                    message: `Only Accounts (${empDisplayName(gate.accounts) || 'flowchart Accounts'}) can respond at this stage.`,
                });
            }

            if (action === 'reject') {
                // Accounts reject → return to creator (final Rejected).
                for (const bill of bills) {
                    bill.status = 'Rejected';
                    bill.pendingWithName = '';
                    bill.pendingWithRole = '';
                    bill.accountsApprovedBy = null;
                    bill.accountsApprovedAt = null;
                    bill.hrApprovedBy = null;
                    bill.hrApprovedAt = null;
                    bill.actionedBy = actor?._id || null;
                    bill.actionedAt = new Date();
                    bill.comment =
                        comment ||
                        'Rejected by Accounts — returned to creator for correction';
                    await bill.save();
                }
                const hrForReject = await getDepartmentHOD('hr');
                const rejectComment =
                    comment || 'Rejected by Accounts — returned to creator for correction';
                await releaseRejectedBills({
                    batchId,
                    rejectedBills: bills,
                    requester,
                    accounts: gate.accounts,
                    hr: hrForReject,
                    requestedByName: allBills[0].requestedByName,
                    actionedBy: actor?._id || req.user?._id,
                    comment: rejectComment,
                });
                const remaining = await UtilityBillPayment.countDocuments({
                    batchId,
                    status: 'Pending Accounts',
                });
                return res.status(200).json({
                    batchId,
                    status: remaining > 0 ? 'Pending Accounts' : 'Rejected',
                    statusLabel:
                        remaining > 0
                            ? statusLabel('Pending Accounts', empDisplayName(gate.accounts))
                            : 'returned to creator',
                    returnedTo: 'creator',
                    bills: bills.map((b) => decorateBill(b.toObject())),
                });
            }

            applyRowEdits(bills, rows);
            const hr = await getDepartmentHOD('hr');
            if (!hr?._id) {
                return res.status(400).json({
                    message: 'HR responsible person is not configured in Flowchart.',
                });
            }
            const hrName = empDisplayName(hr);
            const accountsName = empDisplayName(gate.accounts);
            const now = new Date();
            const toHr = [];
            const toZoho = [];
            for (const bill of bills) {
                const next = resolveStageAfterActor({
                    actor: actor || gate.accounts,
                    accounts: gate.accounts,
                    hr,
                    from: 'accounts_approve',
                    needsHr: billHasHrDifference(bill),
                    hrAlreadyDone: Boolean(bill.hrApprovedBy),
                });
                if (next.status === 'Pending HR') toHr.push(bill);
                else toZoho.push({ bill, skippedHr: next.skipped.includes('hr') });
            }

            for (const bill of toHr) {
                bill.status = 'Pending HR';
                bill.pendingWithName = hrName;
                bill.pendingWithRole = 'hr';
                bill.accountsApprovedBy = actor?._id || null;
                bill.accountsApprovedAt = now;
                bill.actionedBy = actor?._id || null;
                bill.actionedAt = now;
                bill.comment = comment || 'Approved by Accounts — difference — waiting HR; Zoho after HR approve';
                await bill.save();
            }

            const zohoBills = toZoho.map((row) => row.bill);
            let pushed = { opened: [], drafted: [], zohoSync: [] };
            if (zohoBills.length) {
                pushed = await pushBillsToZohoOrDraft(zohoBills, {
                    holdRole: 'accounts',
                    holdName: accountsName,
                    accountsName,
                    actor,
                    openComment: comment || 'Approved by Accounts — no difference — Zoho Open — awaiting Pay',
                    userId: actor?._id || req.user?._id || null,
                    paymentBy,
                    stampApproval: (bill) => {
                        const row = toZoho.find((item) => String(item.bill._id) === String(bill._id));
                        bill.accountsApprovedBy = actor?._id || null;
                        bill.accountsApprovedAt = now;
                        if (!bill.hrApprovedBy && row?.skippedHr) {
                            bill.hrApprovedBy = actor?._id || null;
                            bill.hrApprovedAt = now;
                        }
                    },
                });
                if (pushed.error) {
                    for (const bill of zohoBills) {
                        holdBillAsZohoDraft(bill, {
                            role: 'accounts',
                            personName: accountsName,
                            actor,
                            reason: pushed.error,
                        });
                        await bill.save();
                    }
                    pushed = { opened: [], drafted: zohoBills, zohoSync: [], error: pushed.error };
                }
            }

            if (pushed.opened.length) {
                notifyUtilityBillZohoPayableParties({
                    bills: pushed.opened,
                    batchMeta: {
                        batchId: String(batchId),
                        billCount: pushed.opened.length,
                        reviewPath: reviewPath(
                            batchId,
                            pushed.opened[0].utilityType,
                            pushed.opened[0].billMonth,
                            pushed.opened[0],
                        ),
                    },
                }).catch((err) =>
                    console.warn(
                        '[respondUtilityBillBatch] Zoho payable notify failed:',
                        err?.message || err,
                    ),
                );
            }

            const draftBillIds = new Set((pushed.drafted || []).map((bill) => String(bill._id)));
            queueUtilityExceedWhatsApp(bills);
            await publishIndividualBills({
                bills: [...toHr, ...(pushed.opened || []), ...(pushed.drafted || [])],
                accounts: gate.accounts,
                hr,
                requester,
                requestedByName: allBills[0].requestedByName,
                actionedBy: actor?._id || req.user?._id,
                comment: comment || 'Accounts reviewed each bill on its own',
                draftBillIds,
            });

            if (requester && pushed.opened.length && !isSameEmployee(requester, gate.accounts)) {
                await sendUtilityBillPaymentEmail({
                    recipient: requester,
                    bill: pushed.opened[0].toObject(),
                    kind: 'approved',
                    batchMeta: { batchId: String(batchId), billCount: pushed.opened.length },
                });
            }

            const message = individualBillOutcomeMessage({
                total: bills.length,
                waitingHr: toHr.length,
                opened: pushed.opened.length,
                drafted: (pushed.drafted || []).length,
                draftHolder: 'Accounts',
            });
            const acted = [...toHr, ...(pushed.opened || []), ...(pushed.drafted || [])];
            return res.status(200).json({
                batchId,
                status: pushed.opened.length && !toHr.length && !(pushed.drafted || []).length
                    ? 'Approved'
                    : toHr.length && !pushed.opened.length && !(pushed.drafted || []).length
                      ? 'Pending HR'
                      : (pushed.drafted || []).length && !toHr.length && !pushed.opened.length
                        ? 'Pending Accounts'
                        : 'Mixed',
                statusLabel: pushed.opened.length && !toHr.length && !(pushed.drafted || []).length
                    ? 'not paid'
                    : message,
                message,
                sentToHrCount: toHr.length,
                openedCount: pushed.opened.length,
                draftedCount: (pushed.drafted || []).length,
                zohoSync: pushed.zohoSync || [],
                bills: acted.map((bill) => decorateBill(bill.toObject())),
            });
        }

        // Pending HR
        const gate = hrGateEarly;
        if (!gate.isHr && !batchInherited) {
            const hrName = empDisplayName(gate.hr) || 'HR';
            return res.status(403).json({
                message: `Only HR (${hrName}) can respond at this stage. Open this from the HR login / HR pending inbox.`,
            });
        }

        if (action === 'draft') {
            applyRowEdits(bills, rows);
            const splitCheckDraft = applyPaySplitToBills(bills, paymentBy);
            if (!splitCheckDraft.ok) {
                return res.status(400).json({ message: splitCheckDraft.message });
            }

            for (const bill of bills) {
                bill.actionedBy = actor?._id || null;
                bill.actionedAt = new Date();
                bill.comment = comment || 'Saved as Zoho Draft by HR';
                await bill.save();
            }

            // Stay Pending HR — Accounts cannot pay until Approve opens the Zoho bill.
            const zohoSyncDraft = await syncApprovedUtilityBillsToZoho(bills, {
                markAsOpen: false,
            });
            for (let index = 0; index < bills.length; index += 1) {
                if (!zohoSyncRecordedUpdater(zohoSyncDraft[index])) continue;
                if (stampZohoUpdatedBy(bills[index], actor, req.user?.name)) {
                    await bills[index].save();
                }
            }

            const accountsForDraft = await getDepartmentHOD('accounts');
            await publishIndividualBills({
                bills,
                accounts: accountsForDraft,
                hr: gate.hr,
                requester,
                requestedByName: allBills[0].requestedByName,
                actionedBy: actor?._id || req.user?._id,
                comment: comment || 'HR saved Zoho Draft — awaiting Approve',
                draftBillIds: new Set(bills.map((bill) => String(bill._id))),
                email: false,
            });

            return res.status(200).json({
                batchId,
                status: 'Pending HR',
                statusLabel: `${statusLabel('Pending HR', empDisplayName(gate.hr))} · Zoho Draft`,
                zohoSync: zohoSyncDraft,
                bills: bills.map((b) => decorateBill(b.toObject())),
            });
        }

        if (action === 'reject') {
            // HR reject → Rejected (returned to creator).
            for (const bill of bills) {
                bill.status = 'Rejected';
                bill.pendingWithName = '';
                bill.pendingWithRole = '';
                bill.hrApprovedBy = null;
                bill.hrApprovedAt = null;
                bill.actionedBy = actor?._id || null;
                bill.actionedAt = new Date();
                bill.comment =
                    comment || 'Rejected by HR — returned to creator for correction';
                await bill.save();
            }
            const accountsForReject = await getDepartmentHOD('accounts');
            await releaseRejectedBills({
                batchId,
                rejectedBills: bills,
                requester,
                accounts: accountsForReject,
                hr: gate.hr,
                requestedByName: allBills[0].requestedByName,
                actionedBy: actor?._id || req.user?._id,
                comment: comment || 'Rejected by HR — returned to creator for correction',
            });
            const remainingHr = await UtilityBillPayment.countDocuments({
                batchId,
                status: 'Pending HR',
            });
            return res.status(200).json({
                batchId,
                status: remainingHr > 0 ? 'Pending HR' : 'Rejected',
                statusLabel:
                    remainingHr > 0
                        ? statusLabel('Pending HR', empDisplayName(gate.hr))
                        : 'returned to creator',
                returnedTo: 'creator',
                bills: bills.map((b) => decorateBill(b.toObject())),
            });
        }

        applyRowEdits(bills, rows);
        const splitCheck = applyPaySplitToBills(bills, paymentBy);
        if (!splitCheck.ok) {
            return res.status(400).json({ message: splitCheck.message });
        }

        const accounts = await getDepartmentHOD('accounts');
        if (!accounts?._id) {
            return res.status(400).json({
                message: 'Accounts responsible person is not configured in Flowchart.',
            });
        }
        const accountsNameHr = empDisplayName(accounts);
        const hrName = empDisplayName(gate.hr);
        const nowHr = new Date();
        const pushedHr = await pushBillsToZohoOrDraft(bills, {
            holdRole: 'hr',
            holdName: hrName,
            accountsName: accountsNameHr,
            actor,
            openComment: comment || 'Approved by HR — Zoho Open — awaiting Pay',
            userId: actor?._id || req.user?._id || null,
            paymentBy,
            stampApproval: (bill) => {
                bill.hrApprovedBy = actor?._id || null;
                bill.hrApprovedAt = nowHr;
                if (!bill.accountsApprovedBy) {
                    bill.accountsApprovedBy = actor?._id || null;
                    bill.accountsApprovedAt = nowHr;
                }
            },
        });
        if (pushedHr.error) {
            for (const bill of bills) {
                holdBillAsZohoDraft(bill, {
                    role: 'hr',
                    personName: hrName,
                    actor,
                    reason: pushedHr.error,
                });
                await bill.save();
            }
            pushedHr.opened = [];
            pushedHr.drafted = bills;
            pushedHr.zohoSync = [];
        }
        if (pushedHr.opened.length) {
            notifyUtilityBillZohoPayableParties({
                bills: pushedHr.opened,
                batchMeta: {
                    batchId: String(batchId),
                    billCount: pushedHr.opened.length,
                    reviewPath: reviewPath(
                        batchId,
                        pushedHr.opened[0].utilityType,
                        pushedHr.opened[0].billMonth,
                        pushedHr.opened[0],
                    ),
                },
            }).catch((err) =>
                console.warn(
                    '[respondUtilityBillBatch] Zoho payable notify failed:',
                    err?.message || err,
                ),
            );
        }
        const hrDraftIds = new Set((pushedHr.drafted || []).map((bill) => String(bill._id)));
        await publishIndividualBills({
            bills: [...(pushedHr.opened || []), ...(pushedHr.drafted || [])],
            accounts,
            hr: gate.hr,
            requester,
            requestedByName: allBills[0].requestedByName,
            actionedBy: actor?._id || req.user?._id,
            comment: comment || 'HR reviewed each bill on its own',
            draftBillIds: hrDraftIds,
        });
        if (
            requester &&
            pushedHr.opened.length &&
            !isSameEmployee(requester, actor) &&
            !isSameEmployee(requester, accounts)
        ) {
            await sendUtilityBillPaymentEmail({
                recipient: requester,
                bill: pushedHr.opened[0].toObject(),
                kind: 'approved',
                batchMeta: { batchId: String(batchId), billCount: pushedHr.opened.length },
            });
        }
        const hrMessage = individualBillOutcomeMessage({
            total: bills.length,
            opened: pushedHr.opened.length,
            drafted: (pushedHr.drafted || []).length,
            draftHolder: 'HR',
        });
        return res.status(200).json({
            batchId,
            status: pushedHr.opened.length && !(pushedHr.drafted || []).length ? 'Approved' : 'Pending HR',
            statusLabel: pushedHr.opened.length && !(pushedHr.drafted || []).length ? 'not paid' : hrMessage,
            message: hrMessage,
            openedCount: pushedHr.opened.length,
            draftedCount: (pushedHr.drafted || []).length,
            zohoSync: pushedHr.zohoSync || [],
            bills: [...(pushedHr.opened || []), ...(pushedHr.drafted || [])].map((bill) =>
                decorateBill(bill.toObject()),
            ),
        });
    } catch (err) {
        console.error('[respondUtilityBillBatch]', err);
        return res.status(500).json({ message: err.message || 'Failed to respond' });
    }
}

/** Legacy single-bill respond — wraps batch when batchId present. */
export async function respondUtilityBillPayment(req, res) {
    try {
        const bill = await UtilityBillPayment.findById(req.params.id);
        if (!bill) return res.status(404).json({ message: 'Bill not found' });
        if (bill.batchId) {
            req.params.batchId = String(bill.batchId);
            return respondUtilityBillBatch(req, res);
        }
        // Legacy orphan Pending HR bills without batch
        req.params.batchId = String(bill._id);
        bill.batchId = bill._id;
        await bill.save();
        return respondUtilityBillBatch(req, res);
    } catch (err) {
        return res.status(500).json({ message: err.message || 'Failed to respond' });
    }
}

/**
 * Accounts Pay — mark selected/approved bills Paid.
 */
export async function payUtilityBillBatch(req, res) {
    try {
        const { batchId } = req.params;
        const { billIds = [] } = req.body || {};
        if (!mongoose.Types.ObjectId.isValid(batchId)) {
            return res.status(400).json({ message: 'Invalid batchId' });
        }

        const actor = await resolveRequesterEmployee(req.user);
        const gate = await isActorAccountsOrAdmin(actor, req.user);
        const { findInheritedTaskActions } = await import('../../utils/reassigneeTaskPower.js');
        const inheritedRows = await findInheritedTaskActions(req.user);
        const inheritedIds = new Set(inheritedRows.map((row) => row.requestId));
        const selectedIds = Array.isArray(billIds) ? billIds.map((value) => String(value)) : [];
        const inheritedPay = inheritedIds.has(String(batchId))
            || selectedIds.some((value) => inheritedIds.has(value));
        if (!gate.allowed && !inheritedPay) {
            return res.status(403).json({ message: 'Only Accounts can mark bills as paid.' });
        }

        const filter = { batchId, status: 'Approved' };
        if (Array.isArray(billIds) && billIds.length) {
            filter._id = { $in: billIds };
        }
        const bills = await UtilityBillPayment.find(filter);
        if (!bills.length) {
            return res.status(400).json({ message: 'No approved bills selected to pay.' });
        }

        // Ensure each selected bill is stored in Zoho before marking Paid.
        const missingZoho = bills.filter((b) => !String(b.zohoBillId || '').trim());
        if (missingZoho.length) {
            const first = missingZoho[0];
            return res.status(400).json({
                message:
                    first?.zohoSyncError ||
                    `Zoho bill missing for ${first?.accountNo || 'selected bill'}. Sync to Zoho first, then Pay.`,
                zohoSyncError: first?.zohoSyncError || '',
                failedBillIds: missingZoho.map((b) => String(b._id)),
            });
        }

        const payFailures = [];
        for (const bill of bills) {
            // Prefer Open; if still Draft, try to open before marking Paid.
            // One bill already paid in Zoho must not stop the rest of the group.
            if (String(bill.zohoBillStatus || '').toLowerCase() !== 'open') {
                try {
                    const { syncApprovedUtilityBillToZoho } = await import(
                        '../../utils/syncUtilityBillToZoho.js'
                    );
                    const openResult = await syncApprovedUtilityBillToZoho(bill, {
                        markAsOpen: true,
                    });
                    if (zohoSyncRecordedUpdater(openResult)) {
                        stampZohoUpdatedBy(bill, actor, req.user?.name);
                    }
                    if (!openResult?.ok && !openResult?.zohoBillId) {
                        const synced = await syncApprovedUtilityBillsPaidFromZoho({
                            billIds: [bill._id],
                            userId: actor?._id || req.user?._id || null,
                            fetchLive: true,
                        });
                        if ((synced?.paidCount || 0) > 0) {
                            bill.status = 'Paid';
                            continue;
                        }
                        payFailures.push({
                            billId: String(bill._id),
                            message:
                                openResult?.message ||
                                bill.zohoSyncError ||
                                'Could not open Zoho bill before payment.',
                        });
                        continue;
                    }
                } catch (openErr) {
                    const synced = await syncApprovedUtilityBillsPaidFromZoho({
                        billIds: [bill._id],
                        userId: actor?._id || req.user?._id || null,
                        fetchLive: true,
                    });
                    if ((synced?.paidCount || 0) > 0) {
                        bill.status = 'Paid';
                        continue;
                    }
                    payFailures.push({
                        billId: String(bill._id),
                        message:
                            openErr?.message ||
                            bill.zohoSyncError ||
                            'Could not open Zoho bill before payment.',
                    });
                    continue;
                }
            }

            bill.status = 'Paid';
            bill.pendingWithName = '';
            bill.pendingWithRole = '';
            bill.paidBy = actor?._id || null;
            bill.paidAt = new Date();
            bill.actionedBy = actor?._id || null;
            bill.actionedAt = new Date();
            await bill.save();
        }

        if (!bills.some((bill) => bill.status === 'Paid') && payFailures.length) {
            return res.status(400).json({
                message: payFailures[0].message,
                zohoSyncError: payFailures[0].message,
                failedBillIds: payFailures.map((row) => row.billId),
            });
        }

        try {
            const { clearUtilityBillPaymentDayRemindersForBills } = await import(
                '../../utils/processUtilityBillPaymentDayReminders.js'
            );
            await clearUtilityBillPaymentDayRemindersForBills(
                bills,
                'Month bill paid — payment day reminder cleared',
            );
        } catch (remErr) {
            console.warn(
                '[payUtilityBillBatch] payment-day reminder clear failed:',
                remErr?.message || remErr,
            );
        }

        const remaining = await UtilityBillPayment.countDocuments({
            batchId,
            status: 'Approved',
        });
        const allInBatch = await UtilityBillPayment.find({ batchId }).lean();
        const remainingBills = allInBatch.filter((b) => b.status === 'Approved');

        const paidIds = bills
            .filter((bill) => String(bill.status) === 'Paid')
            .map((bill) => bill._id);
        await completeBillTasks(paidIds, {
            actionedBy: actor?._id || req.user?._id,
            comment: 'Paid by Accounts',
        });
        const hrForPay = await getDepartmentHOD('hr');
        if (remainingBills.length) {
            await publishIndividualBills({
                bills: remainingBills,
                accounts: gate.accounts,
                hr: hrForPay,
                requestedByName: allInBatch[0]?.requestedByName || '',
                actionedBy: actor?._id || req.user?._id,
                comment: 'Remaining bills are still not paid',
                email: false,
                coverBatchSiblings: false,
            });
        } else {
            await closeGroupedBatchTask(batchId, {
                actionedBy: actor?._id || req.user?._id,
                comment: 'Paid by Accounts',
            });
        }

        const requester = allInBatch[0]?.requestedBy
            ? await EmployeeBasic.findById(allInBatch[0].requestedBy)
                  .select('firstName lastName companyEmail workEmail personalEmail email employeeId')
                  .lean()
            : null;
        // Don't block the pay response on SMTP — hanging mail was freezing Accounts Pay Now
        if (requester) {
            sendUtilityBillPaymentEmail({
                recipient: requester,
                bill: {
                    ...bills[0].toObject(),
                    amount: bills.reduce((s, b) => s + Number(b.amount || 0), 0),
                    status: remaining === 0 ? 'Paid' : 'Approved',
                },
                kind: remaining === 0 ? 'paid' : 'partially_paid',
                batchMeta: { batchId: String(batchId), billCount: bills.length, remaining },
            }).catch((mailErr) =>
                console.error('[payUtilityBillBatch] email failed:', mailErr?.message || mailErr),
            );
        }

        return res.status(200).json({
            batchId,
            paidCount: bills.filter((bill) => bill.status === 'Paid').length,
            remainingApproved: remaining,
            bills: bills.map((b) => decorateBill(b.toObject())),
            statusLabel: remaining === 0 ? 'paid' : 'partially paid',
        });
    } catch (err) {
        console.error('[payUtilityBillBatch]', err);
        return res.status(500).json({ message: err.message || 'Failed to pay bills' });
    }
}

export async function getUtilityBillPayment(req, res) {
    try {
        let bill = await UtilityBillPayment.findById(req.params.id).lean();
        if (!bill) return res.status(404).json({ message: 'Bill not found' });

        if (
            (bill.status === 'Approved' || bill.status === 'Paid') &&
            utilityBillHasZohoLink(bill)
        ) {
            try {
                await syncApprovedUtilityBillsPaidFromZoho({
                    billIds: [bill._id],
                    userId: req.user?._id || null,
                    fetchLive: true,
                });
                bill = await UtilityBillPayment.findById(req.params.id).lean();
            } catch (syncErr) {
                console.warn(
                    '[getUtilityBillPayment] Zoho paid sync failed:',
                    syncErr?.message || syncErr,
                );
            }
        }

        const [numbered] = await attachZohoBillNumbers([bill], {
            persistModel: UtilityBillPayment,
            fetchLive: true,
        });
        const actor = await resolveRequesterEmployee(req.user);
        const accountsGate = await isActorAccountsOrAdmin(actor, req.user);
        const hrGate = await isActorHrOrAdmin(actor, req.user);
        const { findInheritedTaskActions } = await import('../../utils/reassigneeTaskPower.js');
        const inheritedRows = await findInheritedTaskActions(req.user);
        const inheritedIds = new Set(inheritedRows.map((row) => row.requestId));
        return res.status(200).json({
            bill: withBillActorFlags(numbered, actor, accountsGate, hrGate, {
                isAdmin: isUtilityAdminSuperUser(req),
                isSuperUser: isJwtSystemSuperUser(req.user),
                inheritedIds,
            }),
        });
    } catch (err) {
        return res.status(500).json({ message: err.message || 'Failed to load bill' });
    }
}

/**
 * Retry Zoho Books bill create / mark Open for Approved (not paid) rows in a batch.
 * Also opens Zoho Draft bills so Accounts can pay.
 */
export async function syncUtilityBillBatchToZoho(req, res) {
    try {
        const { batchId } = req.params;
        const found = await UtilityBillPayment.find({
            batchId,
            status: { $in: ['Approved', 'Paid', 'Pending HR', 'Pending Accounts'] },
        });
        const bills = found.filter((bill) => {
            if (String(bill.status) !== 'Pending Accounts') return true;
            return Boolean(
                String(bill.zohoBillId || '').trim() ||
                    String(bill.zohoSyncError || '').trim() ||
                    String(bill.zohoBillStatus || '').trim(),
            );
        });
        if (!bills.length) {
            return res.status(404).json({ message: 'No bills found for this batch.' });
        }

        // Re-resolve vendor when missing or prior sync failed on vendor match.
        for (const bill of bills) {
            if (bill.zohoBillId && String(bill.zohoBillStatus || '').toLowerCase() === 'open') {
                continue;
            }
            if (!bill.zohoBillId) {
                if (
                    !String(bill.zohoVendorId || '').trim() ||
                    /vendor/i.test(bill.zohoSyncError || '')
                ) {
                    bill.zohoVendorId = '';
                }
            }
        }

        const actor = await resolveRequesterEmployee(req.user);
        const zohoSync = await syncApprovedUtilityBillsToZoho(bills, { markAsOpen: true });
        for (let index = 0; index < bills.length; index += 1) {
            if (!zohoSyncRecordedUpdater(zohoSync[index])) continue;
            if (stampZohoUpdatedBy(bills[index], actor, req.user?.name)) {
                await bills[index].save();
            }
        }
        const failed = (zohoSync || []).filter((r) => r && r.ok === false && !r.skipped);
        const created = (zohoSync || []).filter(
            (r) => r && r.ok && !r.skipped && !r.opened && r.zohoBillId,
        );
        const opened = (zohoSync || []).filter((r) => r && r.ok && r.opened);
        const storedDraft = (zohoSync || []).filter(
            (r) => r && r.ok && !r.opened && String(r.zohoBillStatus || '').toLowerCase() === 'draft',
        );

        try {
            await upsertUtilityBalancePartyExpensesFromBills(
                bills,
                req.user?.employeeObjectId || req.user?._id || null,
            );
        } catch (balanceErr) {
            console.warn(
                '[syncUtilityBillBatchToZoho] PartyExpense balance upsert failed:',
                balanceErr?.message || balanceErr,
            );
        }

        const accounts = await getDepartmentHOD('accounts');
        const accountsName = empDisplayName(accounts);
        const promoted = [];
        for (const bill of bills) {
            if (!['Pending Accounts', 'Pending HR'].includes(String(bill.status))) continue;
            if (String(bill.zohoBillStatus || '').toLowerCase() !== 'open') continue;
            bill.status = 'Approved';
            bill.pendingWithName = accountsName;
            bill.pendingWithRole = 'accounts';
            bill.comment = 'Zoho Open — awaiting Pay';
            await bill.save();
            promoted.push(bill);
        }
        if (promoted.length) {
            const hr = await getDepartmentHOD('hr');
            await publishIndividualBills({
                bills: promoted,
                accounts,
                hr,
                comment: 'Zoho Open — awaiting Pay',
                email: false,
            });
        }

        const refreshed = await UtilityBillPayment.find({ batchId }).lean();

        return res.status(200).json({
            batchId,
            zohoSync,
            createdCount: created.length,
            openedCount: opened.length,
            failedCount: failed.length,
            failed: failed.map((r) => ({
                ok: false,
                message: r?.message || 'Zoho sync failed',
                zohoBillId: r?.zohoBillId || '',
            })),
            bills: refreshed.map((b) => decorateBill(b)),
            message:
                failed.length > 0
                    ? `${created.length + opened.length} synced; ${failed.length} failed. ${
                          failed[0]?.message || 'Check zohoSyncError on each bill.'
                      }`
                    : opened.length > 0
                      ? `${opened.length} Zoho bill(s) marked Open — Accounts can pay.`
                      : storedDraft.length > 0
                        ? `${storedDraft.length} Zoho bill(s) stored as Draft. Use Open Zoho bill / Pay to mark Open.`
                        : `${created.length || (zohoSync || []).filter((r) => r?.skipped).length} bill(s) ready in Zoho.`,
        });
    } catch (err) {
        console.error('[syncUtilityBillBatchToZoho]', err);
        return res.status(500).json({ message: err.message || 'Failed to sync bills to Zoho' });
    }
}

/** DELETE /api/UtilityBill/:id — Super User (admin) only. Never from Zoho Refresh. */
export async function deleteUtilityBillPayment(req, res) {
    try {
        if (!isJwtSystemSuperUser(req.user)) {
            return res.status(403).json({
                message: 'Only a Super User (admin) can delete utility bills.',
            });
        }
        const actor = await resolveRequesterEmployee(req.user);
        const bill = await UtilityBillPayment.findById(req.params.id);
        if (!bill) {
            return res.status(404).json({ message: 'Bill not found.' });
        }

        const snapshot = typeof bill.toObject === 'function' ? bill.toObject() : { ...bill };
        const status = String(bill.status || '');
        const wasSentForApproval = ['Pending Accounts', 'Pending HR', 'Approved', 'Rejected'].includes(
            status,
        );
        const batchId = bill.batchId ? String(bill.batchId) : '';
        const deletedByName =
            empDisplayName(actor) || requesterDisplayName(actor, req.user) || 'A user';

        const result = await cascadeDeleteUtilityBill(req.params.id, {
            req,
            skipArchive: false,
        });
        if (!result.ok) {
            return res.status(result.message === 'Bill not found.' ? 404 : 400).json({
                message: result.message || 'Failed to delete bill',
            });
        }

        if (batchId) {
            try {
                await refreshUtilityBillBatchInbox(batchId, {
                    comment: `${deletedByName} deleted a bill from this group`,
                });
            } catch (inboxErr) {
                console.warn(
                    '[deleteUtilityBillPayment] Inbox refresh failed:',
                    inboxErr?.message || inboxErr,
                );
            }
        }

        if (wasSentForApproval) {
            try {
                const accounts = await getDepartmentHOD('accounts');
                if (accounts?._id) {
                    const remainingPending = batchId
                        ? await UtilityBillPayment.countDocuments({
                              batchId,
                              status: { $in: ['Pending Accounts', 'Pending HR'] },
                          })
                        : 0;
                    await sendUtilityBillPaymentEmail({
                        recipient: accounts,
                        bill: snapshot,
                        kind: 'deleted',
                        batchMeta: {
                            batchId,
                            billCount: 1,
                            reviewPath: billDetailsPath({
                                entryId: snapshot.entryId,
                            }),
                            comment:
                                `${deletedByName} deleted this bill` +
                                (remainingPending > 0
                                    ? `. ${remainingPending} bill(s) remain in the group.`
                                    : '. No pending bills remain in this group.'),
                        },
                    });
                }
            } catch (mailErr) {
                console.warn(
                    '[deleteUtilityBillPayment] Delete email failed:',
                    mailErr?.message || mailErr,
                );
            }
        }

        return res.json({
            ...result,
            emailedAccounts: wasSentForApproval,
        });
    } catch (err) {
        console.error('[deleteUtilityBillPayment]', err);
        return res.status(500).json({ message: err?.message || 'Failed to delete bill' });
    }
}

/** Employee profile: portion paid via payroll Zoho, Zoho expense, or employee pay. */
export async function getUtilityEmployeePortionStatus(req, res) {
    try {
        const employeeId = String(req.body?.employeeId || req.query?.employeeId || '').trim();
        const billIds = Array.isArray(req.body?.billIds)
            ? req.body.billIds
            : String(req.body?.billIds || req.query?.billIds || '')
                  .split(',')
                  .map((id) => id.trim())
                  .filter(Boolean);
        if (!employeeId) {
            return res.status(400).json({ message: 'employeeId is required.' });
        }
        const { buildUtilityEmployeePortionStatus } = await import(
            '../../utils/utilityEmployeePortionStatus.js'
        );
        const payload = await buildUtilityEmployeePortionStatus({ employeeId, billIds });
        return res.status(200).json(payload);
    } catch (err) {
        console.error('[getUtilityEmployeePortionStatus]', err);
        return res.status(500).json({ message: err?.message || 'Failed to load utility pay status.' });
    }
}

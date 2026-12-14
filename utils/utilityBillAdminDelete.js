import UtilityEntry from '../models/UtilityEntry.js';
import UtilityBillPayment from '../models/UtilityBillPayment.js';
import UtilityBillPaymentDay from '../models/UtilityBillPaymentDay.js';
import UtilityBillPaymentDayReminderLog from '../models/UtilityBillPaymentDayReminderLog.js';
import UtilityEntryStatusChange from '../models/UtilityEntryStatusChange.js';
import UtilityEntryAssignmentHistory from '../models/UtilityEntryAssignmentHistory.js';
import UtilityEntryRevision from '../models/UtilityEntryRevision.js';
import UtilityConfig from '../models/UtilityConfig.js';
import DashboardAction from '../models/DashboardAction.js';
import { isJwtSystemSuperUser } from './systemSuperUser.js';
import { awaitAdminDeletionArchive } from './adminDeletionArchiveRun.js';
import { clearUtilityContractExpiryNotifications } from './processUtilityContractExpiryReminders.js';
import { finishWorkflowTasksForActions } from './employeeWorkflowTask.js';

const BILL_REQUEST_TYPE = 'Utility Bill Payment';
const STATUS_CHANGE_REQUEST_TYPE = 'Utility Entry Status Change';
const PAYMENT_DAY_REQUEST_TYPE = 'Utility Bill Payment Reminder';
const ACTIONABLE_BILL_STATUSES = ['Pending Accounts', 'Pending HR', 'Approved'];

function objectIdStrings(values) {
    return [
        ...new Set(
            (Array.isArray(values) ? values : [])
                .map((id) => String(id || '').trim())
                .filter((id) => /^[a-f\d]{24}$/i.test(id)),
        ),
    ];
}

export function parseUtilityBillNotificationMeta(raw) {
    if (raw == null || raw === '') return null;
    if (typeof raw === 'object') return raw;
    try {
        const parsed = JSON.parse(String(raw));
        return parsed && typeof parsed === 'object' ? parsed : null;
    } catch {
        return null;
    }
}

/**
 * A Review / Pay bell row is for one bill (requestId = that bill).
 * A group row uses the batch id and stays while any bill in the batch still needs action.
 */
export function utilityBillPaymentInboxIsOrphan(row, liveBillIds, liveBatchIds) {
    if (String(row?.requestType || '').trim() !== BILL_REQUEST_TYPE) return false;
    const meta = parseUtilityBillNotificationMeta(row?.extra3) || {};
    const requestId = String(row?.requestId || '').trim();
    const billId = String(meta.billId || '').trim();
    const bills = liveBillIds instanceof Set ? liveBillIds : new Set(liveBillIds || []);
    const batches = liveBatchIds instanceof Set ? liveBatchIds : new Set(liveBatchIds || []);
    const individual = meta.individual === true || (billId && billId === requestId);
    if (individual) return !bills.has(billId || requestId);
    const batchId = String(meta.batchId || requestId).trim();
    if (batchId && batches.has(batchId)) return false;
    if (requestId && bills.has(requestId)) return false;
    return true;
}

/** Bill id is always closed. The shared batch notice closes only when nothing is left to review. */
export function utilityBillDeleteNotificationIds({
    billId,
    batchId,
    remainingPendingReview = 0,
} = {}) {
    const ids = [];
    const bill = String(billId || '').trim();
    const batch = String(batchId || '').trim();
    if (bill) ids.push(bill);
    if (batch && Number(remainingPendingReview) <= 0 && batch !== bill) ids.push(batch);
    return [...new Set(ids)];
}

export function isUtilityAdminSuperUser(req) {
    if (isJwtSystemSuperUser(req?.user)) return true;
    const role = String(req?.user?.role || req?.user?.userType || '').toLowerCase();
    return (
        role.includes('admin') ||
        role.includes('super') ||
        req?.user?.isAdmin === true ||
        req?.user?.isAdmin === 'true' ||
        req?.user?.isAdministrator === true
    );
}

async function closePendingUtilityBillActions(filter, comment = 'Deleted by admin') {
    const pending = await DashboardAction.find({
        ...filter,
        requestType: BILL_REQUEST_TYPE,
        status: 'Pending',
    })
        .select('_id')
        .lean();
    const actionIds = pending.map((row) => row._id).filter(Boolean);
    if (!actionIds.length) return 0;
    await DashboardAction.updateMany(
        { _id: { $in: actionIds }, status: 'Pending' },
        {
            $set: {
                status: 'Approved',
                actionedDate: new Date(),
                comment,
            },
        },
    );
    try {
        await finishWorkflowTasksForActions(actionIds, {
            detail: comment,
            actorName: 'Admin',
        });
    } catch (err) {
        console.warn('[UtilityBill] closing the deleted-bill task failed:', err?.message || err);
    }
    return actionIds.length;
}

async function clearBillBatchDashboard(requestIds = []) {
    const ids = objectIdStrings(requestIds);
    if (!ids.length) return;
    await closePendingUtilityBillActions(
        { requestId: { $in: ids } },
        'Deleted by admin',
    );
}

/**
 * Drop pending Review / Pay rows whose bill was already deleted.
 * Returns a new array so callers can replace their list safely.
 */
export async function dismissOrphanedUtilityBillInboxRows(rows, parseExtra3) {
    if (!Array.isArray(rows) || !rows.length) return [];
    const parse =
        typeof parseExtra3 === 'function' ? parseExtra3 : parseUtilityBillNotificationMeta;
    const utilityRows = rows.filter(
        (row) => String(row?.requestType || '').trim() === BILL_REQUEST_TYPE,
    );
    if (!utilityRows.length) return rows.slice();

    const candidateIds = objectIdStrings(
        utilityRows.flatMap((row) => {
            const meta = parse(row.extra3) || {};
            return [row.requestId, meta.billId, meta.batchId];
        }),
    );
    const liveBills = candidateIds.length
        ? await UtilityBillPayment.find({
              status: { $in: ACTIONABLE_BILL_STATUSES },
              $or: [{ _id: { $in: candidateIds } }, { batchId: { $in: candidateIds } }],
          })
              .select('_id batchId')
              .lean()
        : [];
    const liveBillIds = new Set(liveBills.map((bill) => String(bill._id)));
    const liveBatchIds = new Set(
        liveBills.map((bill) => String(bill.batchId || '')).filter(Boolean),
    );

    const orphanIds = [];
    const kept = [];
    for (const row of rows) {
        if (!utilityBillPaymentInboxIsOrphan(row, liveBillIds, liveBatchIds)) {
            kept.push(row);
            continue;
        }
        if (row?._id) orphanIds.push(row._id);
    }

    if (orphanIds.length) {
        await closePendingUtilityBillActions(
            { _id: { $in: orphanIds } },
            'Bill was deleted — notification closed',
        );
    }
    return kept;
}

async function clearStatusChangeDashboard(statusChangeIds = []) {
    const ids = [...new Set((statusChangeIds || []).map((id) => String(id || '').trim()).filter(Boolean))];
    if (!ids.length) return;
    await DashboardAction.updateMany(
        {
            requestType: STATUS_CHANGE_REQUEST_TYPE,
            requestId: { $in: ids },
            status: 'Pending',
        },
        {
            status: 'Approved',
            actionedDate: new Date(),
            comment: 'Deleted by admin',
        },
    );
}

async function clearPaymentDayRemindersForEntry(entryId) {
    const id = String(entryId || '').trim();
    if (!id) return;
    const escape = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    await DashboardAction.updateMany(
        {
            requestType: PAYMENT_DAY_REQUEST_TYPE,
            status: 'Pending',
            extra3: { $regex: `"entryId"\\s*:\\s*"${escape(id)}"` },
        },
        {
            $set: {
                status: 'Approved',
                actionedDate: new Date(),
                comment: 'Utility account deleted — payment day reminder cleared',
            },
        },
    );
}

function plain(doc) {
    if (!doc) return null;
    if (typeof doc.toObject === 'function') return doc.toObject();
    return { ...doc };
}

/** Full snapshot for one utility account (entry + related rows). */
export async function buildUtilityEntryDeletionSnapshot(entryId) {
    const id = String(entryId || '').trim();
    if (!id) return null;

    const entry = await UtilityEntry.findById(id).lean();
    if (!entry) return null;

    const [bills, paymentDays, statusChanges, reminderLogs, assignmentHistory, detailRevisions] =
        await Promise.all([
            UtilityBillPayment.find({ entryId: id }).lean(),
            UtilityBillPaymentDay.find({ entryId: id }).lean(),
            UtilityEntryStatusChange.find({ entryId: id }).lean(),
            UtilityBillPaymentDayReminderLog.find({ entryId: id }).lean(),
            UtilityEntryAssignmentHistory.find({ entryId: id }).lean(),
            UtilityEntryRevision.find({ entryId: id }).lean(),
        ]);

    const accountNo =
        entry?.values?.accountNo ||
        bills.find((b) => b.accountNo)?.accountNo ||
        '';
    const provider = entry?.values?.provider || '';

    return {
        entry,
        bills,
        paymentDays,
        statusChanges,
        reminderLogs,
        assignmentHistory,
        detailRevisions,
        entryId: id,
        utilityType: entry.type || '',
        accountNo,
        provider,
        name: [entry.type, accountNo || provider || id].filter(Boolean).join(' — '),
    };
}

/** Delete one bill payment and clear inbox if its batch is empty / no longer pending. */
export async function cascadeDeleteUtilityBill(billId, { req, skipArchive = false } = {}) {
    const id = String(billId || '').trim();
    if (!id) return { ok: false, message: 'Bill id is required.' };

    // Zoho Accounts → Bills Refresh used to call this with skipArchive and no HTTP req.
    // That wiped ERP utility bills. Only a real ERP user request may delete them.
    if (skipArchive && !req) {
        console.warn(
            `[UtilityBill] blocked auto-delete of ${id} (Zoho refresh / no user request).`,
        );
        return {
            ok: false,
            blocked: true,
            message: 'Automatic delete of ERP utility bills is disabled.',
        };
    }

    const bill = await UtilityBillPayment.findById(id);
    if (!bill) return { ok: false, message: 'Bill not found.' };

    const billSnapshot = plain(bill);
    if (req && !skipArchive) {
        await awaitAdminDeletionArchive(req, {
            moduleName: 'Utility Bill',
            recordId: id,
            details:
                `${bill.utilityType || 'Utility'} bill` +
                (bill.billMonth ? ` (${bill.billMonth})` : '') +
                (bill.accountNo ? ` — ${bill.accountNo}` : ''),
            deletedPayload: {
                ...billSnapshot,
                entryId: bill.entryId,
                utilityType: bill.utilityType,
                accountNo: bill.accountNo,
                name: bill.accountNo || bill.utilityType || id,
            },
        });
    }

    const batchId = bill.batchId ? String(bill.batchId) : '';
    await UtilityBillPayment.deleteOne({ _id: bill._id });

    const remainingPendingReview = batchId
        ? await UtilityBillPayment.countDocuments({
              batchId,
              status: { $in: ['Pending Accounts', 'Pending HR'] },
          })
        : 0;
    await clearBillBatchDashboard(
        utilityBillDeleteNotificationIds({
            billId: bill._id,
            batchId,
            remainingPendingReview,
        }),
    );

    return { ok: true, billId: id, entryId: bill.entryId, batchId };
}

/** Delete a utility entry and all related bills / days / status changes / reminders. */
export async function cascadeDeleteUtilityEntry(entryId, { req, skipArchive = false } = {}) {
    const id = String(entryId || '').trim();
    if (!id) return { ok: false, message: 'Entry id is required.' };

    const entry = await UtilityEntry.findById(id);
    if (!entry) return { ok: false, message: 'Entry not found.' };

    const snapshot = await buildUtilityEntryDeletionSnapshot(id);
    if (req && !skipArchive && snapshot) {
        await awaitAdminDeletionArchive(req, {
            moduleName: 'Utility Entry',
            recordId: id,
            details: snapshot.name || `${entry.type} utility account`,
            deletedPayload: snapshot,
        });
    }

    const bills = snapshot?.bills || (await UtilityBillPayment.find({ entryId: id }).select('_id batchId').lean());
    const batchIds = bills.map((b) => b.batchId).filter(Boolean);
    const statusChanges =
        snapshot?.statusChanges ||
        (await UtilityEntryStatusChange.find({ entryId: id }).select('_id').lean());

    await Promise.all([
        UtilityBillPayment.deleteMany({ entryId: id }),
        UtilityBillPaymentDay.deleteMany({ entryId: id }),
        UtilityBillPaymentDayReminderLog.deleteMany({ entryId: id }),
        UtilityEntryStatusChange.deleteMany({ entryId: id }),
        UtilityEntryAssignmentHistory.deleteMany({ entryId: id }),
        UtilityEntryRevision.deleteMany({ entryId: id }),
        UtilityEntry.deleteOne({ _id: entry._id }),
        clearBillBatchDashboard([...batchIds, ...bills.map((bill) => bill._id)]),
        clearStatusChangeDashboard(statusChanges.map((s) => s._id)),
        clearUtilityContractExpiryNotifications(id, 'Utility account deleted'),
        clearPaymentDayRemindersForEntry(id),
    ]);

    return {
        ok: true,
        entryId: id,
        type: entry.type || '',
        deletedBills: bills.length,
    };
}

/** Delete every entry (and related data) for a utility type name. */
export async function cascadeDeleteEntriesByType(typeName, { req, skipArchive = false } = {}) {
    const type = String(typeName || '').trim();
    if (!type) return { ok: true, deletedEntries: 0, entrySnapshots: [] };

    const entries = await UtilityEntry.find({
        type: new RegExp(`^${type.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i'),
    })
        .select('_id')
        .lean();

    const entrySnapshots = [];
    let deletedEntries = 0;
    for (const row of entries) {
        if (!skipArchive && req) {
            const snap = await buildUtilityEntryDeletionSnapshot(row._id);
            if (snap) entrySnapshots.push(snap);
        }
        const result = await cascadeDeleteUtilityEntry(row._id, { req, skipArchive: true });
        if (result.ok) deletedEntries += 1;
    }
    return { ok: true, deletedEntries, entrySnapshots };
}

/**
 * Delete a utility type tab (config). Archives config + all related entries in one recovery row
 * (and emails Management once), then removes live data.
 */
export async function cascadeDeleteUtilityConfig(configId, { req } = {}) {
    const id = String(configId || '').trim();
    if (!id) return { ok: false, message: 'Utility id is required.' };

    const doc = await UtilityConfig.findById(id);
    if (!doc) return { ok: false, message: 'Utility not found.' };

    const type = doc.type || '';
    const { entrySnapshots, deletedEntries } = await (async () => {
        const entries = await UtilityEntry.find({
            type: new RegExp(`^${type.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i'),
        })
            .select('_id')
            .lean();
        const snaps = [];
        for (const row of entries) {
            const snap = await buildUtilityEntryDeletionSnapshot(row._id);
            if (snap) snaps.push(snap);
        }
        return { entrySnapshots: snaps, deletedEntries: entries.length };
    })();

    if (req) {
        await awaitAdminDeletionArchive(req, {
            moduleName: 'Utility Config',
            recordId: id,
            details: `Utility type “${type}”` + (deletedEntries ? ` (+ ${deletedEntries} account(s))` : ''),
            deletedPayload: {
                config: plain(doc),
                entries: entrySnapshots,
                utilityType: type,
                name: type,
            },
        });
    }

    await cascadeDeleteEntriesByType(type, { req, skipArchive: true });
    await UtilityConfig.deleteOne({ _id: doc._id });

    return { ok: true, deletedEntries, type };
}

import DashboardAction from '../models/DashboardAction.js';
import AssetItem from '../models/AssetItem.js';
import { emailFrontendUrl } from './resolveFrontendBaseUrl.js';
import { ON_LEAVE_ADVANCE_NOTICE_DAYS } from './assetOperationalFlags.js';
import { isEmployeeActiveForNotifications } from './applyEmployeeLeftUserStatus.js';
import { getDepartmentHOD } from './getDepartmentHOD.js';

const parseActionMeta = (raw) => {
    try { return JSON.parse(raw || '{}'); } catch { return {}; }
};

const isToolsParkingExpiryAction = (row, fleetIds) => {
    if (String(row?.requestType || '') !== 'Asset Leave') return false;
    const meta = parseActionMeta(row?.extra3);
    if (meta.focusCard !== 'operationalExpiry') return false;
    if (meta.parkingBatchId || (Array.isArray(meta.assetIds) && meta.assetIds.length)) return true;
    return !fleetIds.has(String(row.requestId || ''));
};

/** Close every tools parking reminder except the one Asset Controller task. */
export async function closeStrayToolsParkingExpiryTasks(keepId = null) {
    const pending = await DashboardAction.find({
        requestType: 'Asset Leave',
        status: 'Pending',
        extra3: { $regex: '"focusCard"\\s*:\\s*"operationalExpiry"', $options: 'i' },
    }).select('_id requestId requestType extra3 assignedTo').lean();
    if (!pending.length) return;
    const requestIds = [...new Set(pending.map((row) => String(row.requestId || '')).filter(Boolean))];
    const assets = requestIds.length
        ? await AssetItem.find({ _id: { $in: requestIds } }).select('plateNumber').lean()
        : [];
    const fleetIds = new Set(assets.filter((asset) => String(asset.plateNumber || '').trim()).map((asset) => String(asset._id)));
    const toolsRows = pending.filter((row) => isToolsParkingExpiryAction(row, fleetIds));
    let keeper = keepId ? String(keepId) : '';
    if (!keeper && toolsRows.length) {
        const assetController = await getDepartmentHOD('assetcontroller').catch(() => null);
        const controllerId = String(assetController?._id || '');
        const kept = toolsRows.find((row) => controllerId && String(row.assignedTo || '') === controllerId) || toolsRows[0];
        keeper = kept ? String(kept._id) : '';
    }
    const strayIds = toolsRows
        .filter((row) => !keeper || String(row._id) !== keeper)
        .map((row) => row._id);
    if (!strayIds.length) return;
    await DashboardAction.updateMany(
        { _id: { $in: strayIds } },
        {
            $set: {
                status: 'Approved',
                actionedDate: new Date(),
                comment: 'One parking task is kept for the Asset Controller.',
            },
        },
    );
}

const buildExpiryMessage = ({ kind, daysLeft, expiryDate }) => {
    const dateLabel = expiryDate.toLocaleDateString('en-GB');
    const isToday = daysLeft === 0;
    const isOverdue = daysLeft < 0;
    const overdueLabel =
        daysLeft === -1 ? '1 day overdue' : `${Math.abs(daysLeft)} days overdue`;

    if (kind === 'service') {
        if (isToday) {
            return `Service duration ends today (${dateLabel}). Extend the duration or mark the asset Live.`;
        }
        if (isOverdue) {
            return `Service duration ended ${dateLabel} — ${overdueLabel}. Extend the duration or mark the asset Live.`;
        }
        return null;
    }

    if (kind === 'leave') {
        if (daysLeft === ON_LEAVE_ADVANCE_NOTICE_DAYS || (daysLeft >= 0 && daysLeft < ON_LEAVE_ADVANCE_NOTICE_DAYS)) {
            return `Parking ends in ${daysLeft} day(s) (${dateLabel}). Extend the parking, return the asset to the store, or reassign it to another user.`;
        }
        if (isOverdue) {
            return `Parking ended ${dateLabel} — ${overdueLabel}. Extend the parking, return the asset to the store, or reassign it to another user.`;
        }
        return null;
    }

    return null;
};

/**
 * Bell / dashboard row for service or leave duration expiry (today or overdue).
 */
export async function upsertOperationalExpiryDashboardTask({
    asset,
    recipient,
    requestType,
    kind,
    expiryDate,
    daysLeft,
    subjectName = '',
}) {
    const assigneeId = recipient?._id;
    if (!assigneeId || !asset?._id) return false;
    if (!isEmployeeActiveForNotifications(recipient)) return false;

    const toolNo = String(asset?.assetId || '').trim() || 'Tool';
    const leaveComplete = kind === 'leaveComplete';
    const extra2 = leaveComplete
        ? 'Leave is complete and cannot be extended. Reassign to another employee.'
        : buildExpiryMessage({ kind, daysLeft, expiryDate });
    if (!extra2) return false;

    const isToday = daysLeft === 0;

    const extra3 = JSON.stringify({
        focusCard: 'operationalExpiry',
        kind,
        assetMongoId: String(asset._id),
        detailsPath: `${emailFrontendUrl()}/HRM/Asset/details/${asset._id}?focusCard=operationalExpiry`,
    });

    const existing = await DashboardAction.findOne({
        requestId: asset._id,
        requestType,
        status: 'Pending',
        assignedTo: assigneeId,
        extra3: { $regex: `"kind"\\s*:\\s*"${kind}"`, $options: 'i' },
    }).lean();

    const extra1 = leaveComplete
        ? `${toolNo} is complete leave take action`
        : kind === 'service'
            ? isToday
                ? `Asset Service due today — ${asset.assetId} - ${asset.name}`
                : `Asset Service overdue — ${asset.assetId} - ${asset.name}`
            : daysLeft >= 0
              ? `Parking ends in ${daysLeft} day(s) — ${asset.assetId} - ${asset.name}`
              : `Parking ended — ${asset.assetId} - ${asset.name}`;

    const holderName = `${recipient.firstName || ''} ${recipient.lastName || ''}`.trim() || 'Asset Holder';
    const payload = {
        extra1,
        extra2,
        extra3,
        subjectEmployeeId: recipient.employeeId || asset.assetId,
        subjectName: String(subjectName || '').trim() || holderName,
        requestedByName: 'System Monitor',
    };

    if (existing) {
        await DashboardAction.findByIdAndUpdate(existing._id, payload);
        return true;
    }

    await DashboardAction.create({
        assignedTo: assigneeId,
        assignedToEmpId: recipient.employeeId,
        requestId: asset._id,
        requestType,
        status: 'Pending',
        ...payload,
    });
    return true;
};

const parkingActionText = (daysLeft, dateLabel) => {
    if (daysLeft < 0) {
        return `Parking ended ${dateLabel}. Extend the parking, return the asset to the store, or reassign it to another user.`;
    }
    return `Parking ends in ${daysLeft} day(s) (${dateLabel}). Extend the parking, return the asset to the store, or reassign it to another user.`;
};

/** One open parking task for the Asset Controller. A bulk park stays one task. */
export async function upsertParkingHoldingTask({
    assets,
    recipient,
    batchId,
    expiryDate,
    daysLeft,
}) {
    const list = (Array.isArray(assets) ? assets : []).filter((asset) => asset?._id);
    const assigneeId = recipient?._id;
    if (!assigneeId || !list.length || !batchId) return false;
    if (!isEmployeeActiveForNotifications(recipient)) return false;

    const dateLabel = expiryDate.toLocaleDateString('en-GB');
    const assetIds = list.map((asset) => String(asset._id));
    const labels = list.map((asset) => `${asset.assetId || 'Tool'}${asset.name ? ` - ${asset.name}` : ''}`);
    const extra1 = list.length === 1
        ? (daysLeft < 0
            ? `Parking ended — ${labels[0]}`
            : `Parking ends in ${daysLeft} day(s) — ${labels[0]}`)
        : (daysLeft < 0
            ? `Parking ended — ${list.length} assets`
            : `Parking ends in ${daysLeft} day(s) — ${list.length} assets`);
    const extra2 = `${parkingActionText(daysLeft, dateLabel)} ${labels.join('; ')}`.slice(0, 500);
    const detailsPath = list.length === 1
        ? `${emailFrontendUrl()}/HRM/Asset/details/${list[0]._id}?focusCard=operationalExpiry`
        : `${emailFrontendUrl()}/HRM/Asset?status=OnLeave`;
    const extra3 = JSON.stringify({
        focusCard: 'operationalExpiry',
        kind: 'leave',
        parkingBatchId: String(batchId),
        assetIds,
        assetMongoId: assetIds[0],
        detailsPath,
    });
    const payload = {
        extra1,
        extra2,
        extra3,
        requestId: list[0]._id,
        subjectEmployeeId: recipient.employeeId || list[0].assetId,
        subjectName: `${recipient.firstName || ''} ${recipient.lastName || ''}`.trim() || 'Asset Controller',
        requestedByName: 'System',
        requestedDate: expiryDate,
    };

    const pending = await DashboardAction.find({
        requestType: 'Asset Leave',
        status: 'Pending',
        extra3: { $regex: '"focusCard"\\s*:\\s*"operationalExpiry"', $options: 'i' },
    }).select('_id assignedTo requestId requestType extra3').lean();

    const requestIds = [...new Set(pending.map((row) => String(row.requestId || '')).filter(Boolean))];
    const pendingAssets = requestIds.length
        ? await AssetItem.find({ _id: { $in: requestIds } }).select('plateNumber').lean()
        : [];
    const fleetIds = new Set(pendingAssets.filter((asset) => String(asset.plateNumber || '').trim()).map((asset) => String(asset._id)));
    const toolsRows = pending.filter((row) => isToolsParkingExpiryAction(row, fleetIds));
    const keep = toolsRows.find((row) => String(row.assignedTo || '') === String(assigneeId))
        || toolsRows[0]
        || null;
    if (keep) {
        await DashboardAction.findByIdAndUpdate(keep._id, { ...payload, assignedTo: assigneeId, assignedToEmpId: recipient.employeeId });
        await closeStrayToolsParkingExpiryTasks(keep._id);
        return true;
    }
    const created = await DashboardAction.create({
        assignedTo: assigneeId,
        assignedToEmpId: recipient.employeeId,
        requestType: 'Asset Leave',
        status: 'Pending',
        ...payload,
    });
    await closeStrayToolsParkingExpiryTasks(created._id);
    return true;
}

/** Close or shrink the parking task after extend, return, or reassign. */
export async function syncParkingHoldingTask(assetId) {
    if (!assetId) return;
    const pending = await DashboardAction.find({
        requestType: 'Asset Leave',
        status: 'Pending',
        extra3: { $regex: '"focusCard"\\s*:\\s*"operationalExpiry"', $options: 'i' },
    }).select('_id requestId extra3').lean();

    const id = String(assetId);
    for (const row of pending) {
        let meta = {};
        try { meta = JSON.parse(row.extra3 || '{}'); } catch { meta = {}; }
        const ids = Array.isArray(meta.assetIds) ? meta.assetIds.map(String) : [String(row.requestId || '')];
        if (!ids.includes(id) && String(row.requestId || '') !== id) continue;
        const remaining = ids.filter((assetKey) => assetKey !== id);
        if (!remaining.length) {
            await DashboardAction.updateOne(
                { _id: row._id },
                { $set: { status: 'Approved', actionedDate: new Date(), comment: 'Parking action completed.' } },
            );
            continue;
        }
        meta.assetIds = remaining;
        meta.assetMongoId = remaining[0];
        await DashboardAction.updateOne(
            { _id: row._id },
            {
                $set: {
                    extra3: JSON.stringify(meta),
                    requestId: remaining[0],
                    extra1: remaining.length === 1 ? 'Parking action — 1 asset left' : `Parking action — ${remaining.length} assets left`,
                },
            },
        );
    }
}

export async function completeOperationalExpiryDashboardTasks(assetId, kinds = ['service', 'leave']) {
    if (!assetId) return;
    const kindList = Array.isArray(kinds) ? kinds : [kinds];
    const requestTypes = [];
    if (kindList.includes('service')) requestTypes.push('Asset Overdue');
    if (kindList.includes('leave')) requestTypes.push('Asset Leave');
    if (!requestTypes.length) return;

    await DashboardAction.updateMany(
        {
            requestId: assetId,
            status: 'Pending',
            requestType: { $in: requestTypes },
            extra3: {
                $regex: `"focusCard"\\s*:\\s*"operationalExpiry"`,
                $options: 'i',
            },
        },
        {
            $set: {
                status: 'Approved',
                actionedDate: new Date(),
                comment: 'Operational duration updated.',
            },
        },
    );
}

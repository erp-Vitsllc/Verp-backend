/**
 * Fleet vehicles saved with value 0 belong in the Asset Controller vehicle inbox
 * until a real value is entered.
 */

import AssetItem from '../models/AssetItem.js';
import DashboardAction from '../models/DashboardAction.js';
import TaskManagerTask from '../models/TaskManagerTask.js';
import { getDepartmentHOD } from './getDepartmentHOD.js';
import { isFleetVehicleAsset, resolveAssetControllerEmployee } from './assetApprovalHelpers.js';
import { buildFleetVehicleMongoScope } from './fleetVehicleAssetId.js';

export const VEHICLE_ZERO_VALUE_REQUEST_TYPE = 'Vehicle Value Missing';
export const TOOLS_ZERO_VALUE_REQUEST_TYPE = 'Asset Value Missing';

function isFleetVehicle(asset) {
    return isFleetVehicleAsset(asset);
}

async function resolveAssetController() {
    const raw = await getDepartmentHOD('assetcontroller');
    if (!raw) return null;
    return resolveAssetControllerEmployee(raw);
}

const ZERO_VALUE_FILTER = {
    status: { $ne: 'Deleted' },
    $or: [
        { assetValue: { $lte: 0 } },
        { assetValue: null },
        { assetValue: { $exists: false } },
    ],
};

function vehicleCountMessage(count) {
    return `${count} number of vehicle's value is not added`;
}

function toolsCountMessage(count) {
    return `${count} number of tools value is not added`;
}

const OPEN_NOTICE = ['Pending', 'On Hold'];
const CLOSED_TASK = ['Completed', 'Cancelled', 'Rejected'];

async function closeValueReminders(ids, { status, comment }) {
    if (!ids.length) return;
    const now = new Date();
    await DashboardAction.updateMany(
        { _id: { $in: ids }, status: { $in: OPEN_NOTICE } },
        { $set: { status, actionedDate: now, comment } },
    );
    await TaskManagerTask.updateMany(
        { sourceDashboardActionId: { $in: ids }, status: { $nin: CLOSED_TASK } },
        { $set: { status: status === 'Approved' ? 'Completed' : 'Cancelled' } },
    );
}

async function replaceWithSingleCountNotice({ requestType, count, message, controller, isFleetVehicle }) {
    const pending = await DashboardAction.find({ requestType, status: { $in: OPEN_NOTICE } })
        .sort({ requestedDate: 1, createdAt: 1 })
        .select('_id assignedTo')
        .lean();

    if (!count || !controller?._id) {
        await closeValueReminders(pending.map((row) => row._id), {
            status: 'Approved',
            comment: 'Value reminder finished.',
        });
        return { ok: true, count: 0 };
    }

    const extra3 = JSON.stringify({
        zeroValueSummary: true,
        count,
        isFleetVehicle: isFleetVehicle === true,
    });
    const keeper = pending.find((row) => String(row.assignedTo) === String(controller._id)) || pending[0] || null;
    const extraIds = pending
        .filter((row) => !keeper || String(row._id) !== String(keeper._id))
        .map((row) => row._id);

    if (keeper) {
        await DashboardAction.updateOne(
            { _id: keeper._id, status: { $in: OPEN_NOTICE } },
            {
                $set: {
                    assignedTo: controller._id,
                    assignedToEmpId: controller.employeeId || '',
                    requestId: controller._id,
                    extra1: message,
                    extra2: '',
                    extra3,
                },
            },
        );
        await TaskManagerTask.updateMany(
            { sourceDashboardActionId: keeper._id, status: { $nin: CLOSED_TASK } },
            { $set: { taskName: message, description: message } },
        );
    } else {
        await DashboardAction.create({
            assignedTo: controller._id,
            assignedToEmpId: controller.employeeId || '',
            requestId: controller._id,
            requestType,
            status: 'Pending',
            subjectName: '',
            requestedByName: '',
            extra1: message,
            extra2: '',
            extra3,
        });
    }

    await closeValueReminders(extraIds, {
        status: 'Dismissed',
        comment: 'Combined into one value reminder.',
    });
    return { ok: true, count };
}

async function countZeroValueVehicles() {
    return AssetItem.countDocuments({
        $and: [
            ZERO_VALUE_FILTER,
            buildFleetVehicleMongoScope(),
            { vehicleDispositionStatus: { $nin: ['sold', 'total loss'] } },
        ],
    });
}

async function countZeroValueTools() {
    return AssetItem.countDocuments({
        $and: [
            ZERO_VALUE_FILTER,
            { $nor: [buildFleetVehicleMongoScope()] },
        ],
    });
}

/** Pending while any matching asset still has no value. */
export async function zeroValueReminderStatus(requestType) {
    const type = String(requestType || '');
    if (type === VEHICLE_ZERO_VALUE_REQUEST_TYPE) {
        return (await countZeroValueVehicles()) > 0 ? 'Pending' : 'Completed';
    }
    if (type === TOOLS_ZERO_VALUE_REQUEST_TYPE) {
        return (await countZeroValueTools()) > 0 ? 'Pending' : 'Completed';
    }
    return '';
}

export async function syncZeroAssetValueVehicleNotification() {
    const [count, controller] = await Promise.all([
        countZeroValueVehicles(),
        resolveAssetController(),
    ]);
    return replaceWithSingleCountNotice({
        requestType: VEHICLE_ZERO_VALUE_REQUEST_TYPE,
        count,
        message: vehicleCountMessage(count),
        controller,
        isFleetVehicle: true,
    });
}

export async function syncZeroAssetValueToolsNotification() {
    const [count, controller] = await Promise.all([
        countZeroValueTools(),
        resolveAssetController(),
    ]);
    return replaceWithSingleCountNotice({
        requestType: TOOLS_ZERO_VALUE_REQUEST_TYPE,
        count,
        message: toolsCountMessage(count),
        controller,
        isFleetVehicle: false,
    });
}

/** Route a saved asset into the single vehicle or tools value reminder. */
export async function syncZeroAssetValueNotification(asset) {
    if (!asset?._id) return { ok: false, skipped: true };
    if (isFleetVehicle(asset)) return syncZeroAssetValueVehicleNotification();
    return syncZeroAssetValueToolsNotification();
}

export async function syncAllZeroAssetValueVehicleNotifications() {
    try {
        return await syncZeroAssetValueVehicleNotification();
    } catch (err) {
        console.error('[syncAllZeroAssetValueVehicleNotifications]', err?.message || err);
        return { ok: false };
    }
}

export async function syncAllZeroAssetValueToolsNotifications() {
    try {
        return await syncZeroAssetValueToolsNotification();
    } catch (err) {
        console.error('[syncAllZeroAssetValueToolsNotifications]', err?.message || err);
        return { ok: false };
    }
}

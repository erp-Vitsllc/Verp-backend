import AssetItem from '../models/AssetItem.js';
import DashboardAction from '../models/DashboardAction.js';
import TaskManagerTask from '../models/TaskManagerTask.js';
import { reconcileVehicleExpiryNotifications } from '../utils/vehicleExpiryNotificationHelpers.js';

/** Pending vehicle expiry tasks for the profile bells, same idea as employee expiry-tasks. */
export const getVehicleExpiryTasks = async (req, res) => {
    try {
        const asset = await AssetItem.findById(req.params.id).populate('typeId', 'name');
        if (!asset) {
            return res.status(404).json({ message: 'Asset not found', tasks: [] });
        }

        try {
            await reconcileVehicleExpiryNotifications(asset);
        } catch (expiryErr) {
            console.warn('[getVehicleExpiryTasks] reconcile failed:', expiryErr?.message || expiryErr);
        }

        const ownerOr = [{ requestId: asset._id }];
        if (asset.assetId) ownerOr.push({ subjectEmployeeId: asset.assetId });

        const actions = await DashboardAction.find({
            status: { $in: ['Pending', 'On Hold'] },
            requestType: 'Vehicle Document Expiry Reminder',
            $or: ownerOr,
        })
            .select('_id extra1 extra2 requestType requestId taskNumber subjectEmployeeId')
            .lean()
            .maxTimeMS(8000);

        const overlays = actions.length
            ? await TaskManagerTask.find({
                  sourceDashboardActionId: { $in: actions.map((row) => row._id) },
                  status: { $nin: ['Completed', 'Cancelled', 'Rejected'] },
              })
                  .select('sourceDashboardActionId taskNumber')
                  .lean()
            : [];
        const overlayByAction = new Map(
            overlays.map((row) => [String(row.sourceDashboardActionId), row]),
        );
        const tasks = actions.map((action) => {
            const overlay = overlayByAction.get(String(action._id));
            return {
                actionId: String(action._id),
                taskNumber: overlay?.taskNumber || action.taskNumber || '',
                label: String(action.extra1 || '').trim(),
                requestType: action.requestType || '',
            };
        });
        return res.status(200).json({ tasks });
    } catch (error) {
        console.error('Vehicle expiry tasks:', error);
        return res.status(500).json({ message: 'Failed to load document tasks', tasks: [] });
    }
};

import DashboardAction from '../models/DashboardAction.js';
import TaskManagerTask from '../models/TaskManagerTask.js';

const FINISHED_DETAIL = 'The document was renewed or marked not renewed, so this expiry reminder is finished.';

export function mongoIdList(values) {
    const out = [];
    const seen = new Set();
    for (const value of values || []) {
        const text = String(value || '').trim();
        if (!/^[a-fA-F0-9]{24}$/.test(text) || seen.has(text)) continue;
        seen.add(text);
        out.push(text);
    }
    return out;
}

async function completeTasksAndNotices(tasks, actionIds, detail) {
    const rows = (tasks || []).filter((task) => task?._id);
    const ids = mongoIdList(actionIds);
    if (!rows.length && !ids.length) return 0;

    const now = new Date();
    const text = String(detail || '').trim() || FINISHED_DETAIL;
    if (rows.length) {
        await TaskManagerTask.updateMany(
            { _id: { $in: rows.map((task) => task._id) }, status: { $nin: ['Completed', 'Cancelled'] } },
            {
                $set: { status: 'Completed' },
                $push: {
                    history: {
                        event: 'Completed',
                        detail: text,
                        actorName: 'System',
                        createdAt: now,
                    },
                },
            },
        );
    }

    const noticeRequestIds = mongoIdList(
        rows.flatMap((task) =>
            (task?.closeRequest?.reassignmentNotices || []).map((notice) => notice?.requestId),
        ),
    );
    if (noticeRequestIds.length) {
        await DashboardAction.updateMany(
            { requestId: { $in: noticeRequestIds }, requestType: 'Task Manager', status: 'Pending' },
            { $set: { status: 'Dismissed', actionedDate: now } },
        );
    }

    const needles = [
        ...new Set([...ids, ...rows.map((task) => String(task._id || '')).filter(Boolean)]),
    ];
    if (!needles.length) return rows.length;
    await DashboardAction.updateMany(
        {
            requestType: 'Task Manager',
            status: 'Pending',
            $or: needles.map((id) => ({ extra3: { $regex: id } })),
        },
        { $set: { status: 'Dismissed', actionedDate: now } },
    );
    return rows.length;
}

/**
 * Finish the reminder without deleting it.
 * The task page reads the dashboard row for the short name, request date, and module.
 * Pending bells only read Pending and On Hold, so Approved drops the reminder.
 */
export async function retireExpiryDashboardActions(actionIds = [], detail = '') {
    const ids = mongoIdList(actionIds);
    if (!ids.length) return 0;
    await DashboardAction.updateMany(
        { _id: { $in: ids }, status: { $in: ['Pending', 'On Hold'] } },
        { $set: { status: 'Approved', actionedDate: new Date() } },
    );
    return finishTasksForRemovedExpiryActions(ids, detail);
}

/**
 * A renewed or not-renewed document closes the expiry task and its notices.
 * The pending bell reads those rows, so leaving the task open keeps the reminder.
 */
export async function finishTasksForRemovedExpiryActions(actionIds = [], detail = '') {
    const ids = mongoIdList(actionIds);
    if (!ids.length) return 0;

    const tasks = await TaskManagerTask.find({
        sourceDashboardActionId: { $in: ids },
        status: { $nin: ['Completed', 'Cancelled'] },
    })
        .select('_id closeRequest.reassignmentNotices')
        .lean();

    return completeTasksAndNotices(tasks, ids, detail);
}

/** Close expiry tasks that no longer have a live notification. */
export async function completeExpiryTasks(tasks, detail = '') {
    return completeTasksAndNotices(tasks, [], detail);
}

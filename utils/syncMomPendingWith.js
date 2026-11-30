import WorkOrder from '../models/WorkOrder.js';
import { momRowIdOf } from './momRow.js';

function personName(person) {
    return [person?.firstName, person?.lastName].filter(Boolean).join(' ').trim();
}

/** A Task Manager reassignment of a MOM row task updates that row's pending with. */
export async function syncMomPendingWithAssignee(action, assignee) {
    const rowId = momRowIdOf(action);
    if (String(action?.requestType || '') !== 'Work Order MOM' || !rowId || !action?.requestId || !assignee?._id) return;
    const order = await WorkOrder.findById(action.requestId);
    if (!order?.mom?.length) return;
    const name = personName(assignee) || String(assignee.employeeId || '').trim();
    let changed = false;
    for (const row of order.mom) {
        if (String(row?.id || '') !== rowId || row.taskStatus !== 'pending') continue;
        if (String(row.pendingWithId || '') === String(assignee._id) && String(row.pendingWithName || '') === name) return;
        row.pendingWithId = String(assignee._id);
        row.pendingWithName = name;
        changed = true;
    }
    if (!changed) return;
    order.markModified('mom');
    await order.save();
}

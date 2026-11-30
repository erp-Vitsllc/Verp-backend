import WorkOrder from '../models/WorkOrder.js';

function plain(value) {
    if (value && typeof value.toObject === 'function') return value.toObject();
    return value && typeof value === 'object' ? { ...value } : value;
}

function mapTables(tables, itemId, removed) {
    let changed = false;
    const next = [];
    for (const table of Array.isArray(tables) ? tables : []) {
        const source = plain(table) || {};
        const rows = [];
        for (const raw of Array.isArray(source.rows) ? source.rows : []) {
            const row = plain(raw) || {};
            const matches = row?.kind !== 'header'
                && String(row?.itemId || '') === itemId
                && (row.purchaserItemStatus === 'pending' || row.purchaserItemStatus === 'rejected');
            if (!matches) {
                rows.push(row);
                continue;
            }
            changed = true;
            if (removed) continue;
            rows.push({ ...row, purchaserItemStatus: 'approved' });
        }
        if (removed && !rows.some((row) => row?.kind !== 'header')) continue;
        next.push({ ...source, rows });
    }
    return { tables: next, changed };
}

/** Keep the actual BOQ in step with the item page. Approving the item releases the BOQ row. Rejecting it removes that row. */
export async function syncBoqPendingItem(itemId, { removed = false } = {}) {
    const id = String(itemId || '').trim();
    if (!id) return;
    const orders = await WorkOrder.find({
        $or: [
            { 'actualBoq.tables.rows.itemId': id },
            { 'actualBoq.updates.tables.rows.itemId': id },
        ],
    });
    for (const order of orders) {
        const main = mapTables(order.actualBoq?.tables, id, removed);
        const updates = Array.isArray(order.actualBoq?.updates) ? order.actualBoq.updates : [];
        let updatesChanged = false;
        const nextUpdates = updates.map((update) => {
            const mapped = mapTables(update?.tables, id, removed);
            if (!mapped.changed) return plain(update);
            updatesChanged = true;
            return { ...(plain(update) || {}), tables: mapped.tables };
        });
        if (!main.changed && !updatesChanged) continue;
        if (main.changed) order.actualBoq.tables = main.tables;
        if (updatesChanged) order.actualBoq.updates = nextUpdates;
        order.markModified('actualBoq');
        await order.save();
    }
}

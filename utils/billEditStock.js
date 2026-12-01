export function roundBillQty(value) {
    return Math.round(Number(value) * 100) / 100;
}

// A posted bill already put its quantity into stock. Editing it has to put
// that quantity back into the check: on-hand stock plus the quantity still
// on the bill must cover the quantity the bill originally added.
// Same quantity and increases pass. A decrease passes only when the units
// being removed are still on hand.
export function billEditStockBlocked(previous, nextTotals) {
    if (!previous?.totals || !previous.availableByItem || !nextTotals) return true;
    for (const [id, oldQty] of previous.totals) {
        const available = previous.availableByItem.has(id) ? Number(previous.availableByItem.get(id)) : null;
        if (available == null || !Number.isFinite(available)) return true;
        const nextQty = Number(nextTotals.get(id) || 0);
        const onHand = Math.max(0, available);
        if (roundBillQty(onHand + nextQty) < roundBillQty(Number(oldQty) || 0)) return true;
    }
    return false;
}

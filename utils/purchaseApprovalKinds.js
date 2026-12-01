export const PURCHASE_APPROVAL_TYPE = 'Purchase Approval';

export const PURCHASE_APPROVAL_LABELS = {
    category: 'Category',
    subcategory: 'Subcategory',
    brand: 'Brand',
    item: 'Item',
    vendor: 'Vendor',
    vendorContact: 'Vendor contact',
    delivery: 'Delivery',
    customer: 'Customer',
    customerContact: 'Customer contact',
};

export function isPurchaseApprovalKind(kind) {
    return Object.prototype.hasOwnProperty.call(PURCHASE_APPROVAL_LABELS, kind);
}

export function purchaseApprovalLabel(kind) {
    return PURCHASE_APPROVAL_LABELS[kind] || 'Record';
}

/** Sentence on the purchase officer bell and task for a held add or edit. */
export function purchaseApprovalWaitingText(row = {}) {
    const label = purchaseApprovalLabel(row.kind);
    const title = row.title || label;
    const verb = row?.payload?.action === 'update' ? 'edited' : 'added';
    const who = row.requestedByName || 'An employee';
    return `${who} ${verb} ${label.toLowerCase()} "${title}" and it is waiting for your approval.`;
}

export function purchaseApprovalPath(kind, { parentId = '', approvalId = '' } = {}) {
    const parent = String(parentId || '').trim();
    const query = approvalId ? `?approvalId=${encodeURIComponent(approvalId)}` : '';
    if (kind === 'vendor' || kind === 'vendorContact') {
        const base = kind === 'vendorContact' && parent
            ? `/inventory/vendor-management/${parent}`
            : '/inventory/vendor-management';
        return `${base}${query}`;
    }
    if (kind === 'customer' || kind === 'customerContact') {
        const base = kind === 'customerContact' && parent
            ? `/CRM/Customer/${parent}`
            : '/CRM/Customer';
        return `${base}${query}`;
    }
    if (kind === 'delivery') return `/inventory/delivery${query}`;
    return `/inventory/item-master${query}`;
}

export function requiredRejectReason(value) {
    const reason = String(value || '').replace(/\s+/g, ' ').trim();
    if (!reason) {
        const error = new Error('A reject reason is required.');
        error.status = 400;
        throw error;
    }
    return reason.slice(0, 500);
}

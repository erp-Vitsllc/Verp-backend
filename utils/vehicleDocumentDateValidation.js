const REQUIRES_EXPIRY_TYPES = new Set(['registration', 'insurance', 'warranty']);

const normType = (value) => String(value || '').toLowerCase().trim();

const parseDate = (value) => {
    if (value == null || String(value).trim() === '') return null;
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? null : date;
};

const startOfDay = (date) => {
    const next = new Date(date);
    next.setHours(0, 0, 0, 0);
    return next;
};

/** Employee-style date rules for vehicle cards and documents. */
export function validateVehicleDocumentDates({
    type,
    issueDate,
    expiryDate,
    requireCardExpiry = false,
} = {}) {
    const docType = normType(type);
    if (docType.includes(' attachment')) return null;
    if (requireCardExpiry && REQUIRES_EXPIRY_TYPES.has(docType) && !parseDate(expiryDate)) {
        return 'Expiry date is required';
    }
    if (expiryDate != null && String(expiryDate).trim() !== '' && !parseDate(expiryDate)) {
        return 'Expiry Date must be a valid date';
    }
    const issue = parseDate(issueDate);
    const expiry = parseDate(expiryDate);
    if (issue && expiry && startOfDay(expiry) <= startOfDay(issue)) {
        return 'Expiry Date must be after Issue Date';
    }
    return null;
}

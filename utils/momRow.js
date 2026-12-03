export function momRowIdOf(action) {
    try {
        return String(JSON.parse(action?.extra3 || '{}')?.momRowId || '').trim();
    } catch {
        return '';
    }
}

/** Days after the completion date. A missing or future date is 0. */
export function momAgingDays(completionDate, todayKey) {
    const date = String(completionDate || '').slice(0, 10);
    const today = String(todayKey || '').slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !/^\d{4}-\d{2}-\d{2}$/.test(today)) return 0;
    if (date >= today) return 0;
    const start = Date.parse(`${date}T00:00:00Z`);
    const end = Date.parse(`${today}T00:00:00Z`);
    if (!Number.isFinite(start) || !Number.isFinite(end)) return 0;
    return Math.max(0, Math.round((end - start) / 86400000));
}

/** A MOM can be completed only after it has been submitted at least once. */
export function momWasSubmitted(status) {
    return status === 'pending' || status === 'approved' || status === 'rejected';
}

/**
 * Rows the workflow may show.
 * A saved draft stays off the workflow until the MOM is submitted.
 * Orders submitted before drafts were split keep their current MOM until the next save.
 */
export function workflowMomRows(order) {
    if (order?.momPublishedReady) return Array.isArray(order.momPublished) ? order.momPublished : [];
    if (momWasSubmitted(order?.momStatus) && order?.momReady) return Array.isArray(order?.mom) ? order.mom : [];
    return null;
}

/** Complete is available on the completion date and after it. */
export function momCompletionIsDue(completionDate, todayKey) {
    const date = String(completionDate || '').slice(0, 10);
    const today = String(todayKey || '').slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !/^\d{4}-\d{2}-\d{2}$/.test(today)) return false;
    return date <= today;
}

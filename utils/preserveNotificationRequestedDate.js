/**
 * Keep the original notification time. Updates may change assignee or copy,
 * but requestedDate is written only when the row is first created.
 */
export function preserveRequestedDateUpdate(fields = {}, requestedDate = new Date()) {
    const { requestedDate: incoming, ...rest } = fields || {};
    return {
        $set: rest,
        $setOnInsert: { requestedDate: incoming || requestedDate },
    };
}

export function inboxStoredTimes(row = {}) {
    return {
        requestedDate: row?.requestedDate || row?.createdAt || null,
        createdAt: row?.createdAt || null,
    };
}

/** Latest time this employee profile was sent for HR activation. */
export function latestProfileSubmitAt(employee = {}) {
    const steps = Array.isArray(employee?.profileWorkflow) ? employee.profileWorkflow : [];
    for (let index = steps.length - 1; index >= 0; index -= 1) {
        const step = steps[index];
        if (String(step?.status || "").toLowerCase() === "submitted" && step?.assignedAt) {
            return step.assignedAt;
        }
    }
    const last = steps[steps.length - 1];
    return last?.assignedAt || null;
}

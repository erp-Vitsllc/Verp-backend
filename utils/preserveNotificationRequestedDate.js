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

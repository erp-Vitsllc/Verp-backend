import { MOM_LPO_ROW_ID } from './momLpoRow.js';

export function plainMomRow(row) {
    const source = row?.toObject ? row.toObject() : (row || {});
    return {
        id: String(source.id || ''),
        kind: String(source.kind || ''),
        title: String(source.title || ''),
        taskName: String(source.taskName || ''),
        assigneeId: String(source.assigneeId || ''),
        assigneeName: String(source.assigneeName || ''),
        completionDate: String(source.completionDate || '').slice(0, 10),
        taskStatus: String(source.taskStatus || ''),
        pendingWithId: String(source.pendingWithId || ''),
        pendingWithName: String(source.pendingWithName || ''),
        rejectReason: String(source.rejectReason || ''),
    };
}

export function momContentRows(rows) {
    return (Array.isArray(rows) ? rows : [])
        .map((row) => plainMomRow(row))
        .filter((row) => row.id && row.id !== MOM_LPO_ROW_ID)
        .filter((row) => (row.kind === 'header' ? row.title : row.taskName));
}

function editableSignature(row) {
    if (row.kind === 'header') return `header:${row.title}`;
    return [row.taskName, row.assigneeId, row.assigneeName, row.completionDate].join('\u0000');
}

/** Rows that were added, or whose name, assignee, or date changed. */
export function changedMomRows(previous, next) {
    const prior = new Map(momContentRows(previous).map((row) => [row.id, row]));
    const changes = [];
    for (const row of momContentRows(next)) {
        const old = prior.get(row.id);
        if (!old || editableSignature(old) !== editableSignature(row)) changes.push(row);
    }
    return changes;
}

export function revisionLabel(number) {
    const value = Number(number) || 1;
    return value <= 1 ? 'MOM' : `MOM ${value}`;
}

/** The full approved MOM, with later approved revisions applied on top. */
export function approvedMomBaseline(revisions) {
    const approved = (Array.isArray(revisions) ? revisions : [])
        .filter((row) => row?.status === 'approved')
        .slice()
        .sort((left, right) => (Number(left?.number) || 0) - (Number(right?.number) || 0));
    if (!approved.length) return [];
    const rows = momContentRows(approved[0].rows);
    const index = new Map(rows.map((row, at) => [row.id, at]));
    for (const revision of approved.slice(1)) {
        for (const row of momContentRows(revision.rows)) {
            const at = index.get(row.id);
            if (at == null) {
                index.set(row.id, rows.length);
                rows.push(row);
            } else {
                rows[at] = row;
            }
        }
    }
    return rows;
}

export function nextRevisionNumber(revisions) {
    const numbers = (Array.isArray(revisions) ? revisions : []).map((row) => Number(row?.number) || 0);
    return Math.max(1, ...numbers, 0) + 1;
}

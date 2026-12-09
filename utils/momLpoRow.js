export const MOM_LPO_ROW_ID = 'mom-lpo';

export function lpoModeLabel(mode) {
    if (mode === 'received') return 'Received';
    if (mode === 'not_required') return 'Not required';
    return 'Required';
}

export function momLpoTaskName(mode) {
    return `LPO (${lpoModeLabel(mode)})`;
}

export function momLpoDate(order) {
    const rows = Array.isArray(order?.lpos) ? order.lpos : [];
    const saved = rows
        .map((row) => String(row?.lpoDate || '').slice(0, 10))
        .find((date) => /^\d{4}-\d{2}-\d{2}$/.test(date));
    if (saved) return saved;
    const approval = String(order?.lpoApproval?.lpoDate || '').slice(0, 10);
    if (/^\d{4}-\d{2}-\d{2}$/.test(approval)) return approval;
    if ((order?.lpoMode || 'required') !== 'not_required') return '';
    const confirmation = String(order?.confirmationDate || '').slice(0, 10);
    return /^\d{4}-\d{2}-\d{2}$/.test(confirmation) ? confirmation : '';
}

export function momLpoAssignee(order, people = {}) {
    const mode = order?.lpoMode || 'required';
    if (mode === 'required') {
        return {
            assigneeId: String(people.accountsId || ''),
            assigneeName: String(people.accountsName || '').trim() || 'Accounts',
        };
    }
    const salespersonId = String(order?.salespersonId || '');
    const salespersonName = String(order?.salespersonName || '').trim();
    if (salespersonId || salespersonName) {
        return { assigneeId: salespersonId, assigneeName: salespersonName };
    }
    return {
        assigneeId: String(order?.createdBy || ''),
        assigneeName: String(order?.createdByName || '').trim(),
    };
}

/** Completed when the LPO task is finished, or when that step was already done with no open follow-up. */
export function momLpoCompleted(order, tasksFinished) {
    if (tasksFinished === false) return false;
    if (tasksFinished === true) return true;
    const mode = order?.lpoMode || 'required';
    if (String(order?.lpoFollowUp || '')) return false;
    if (mode === 'received') return Boolean(momLpoDate(order));
    if (mode === 'not_required') {
        return Boolean(
            String(order?.supportingNote || '').trim()
            || String(order?.supportingDocument?.name || '').trim(),
        );
    }
    return Boolean(order?.lpoLocked);
}

export function buildMomLpoRow(order, people = {}, tasksFinished = null) {
    const mode = order?.lpoMode || 'required';
    const assignee = momLpoAssignee(order, people);
    const completed = momLpoCompleted(order, tasksFinished);
    return {
        id: MOM_LPO_ROW_ID,
        kind: '',
        title: '',
        taskName: momLpoTaskName(mode),
        assigneeId: assignee.assigneeId,
        assigneeName: assignee.assigneeName,
        completionDate: momLpoDate(order),
        taskStatus: completed ? 'completed' : '',
        pendingWithId: '',
        pendingWithName: completed ? 'Completed' : '',
        rejectReason: '',
    };
}

function sameLpoRow(current, next) {
    if (!current) return false;
    return ['taskName', 'assigneeId', 'assigneeName', 'completionDate', 'taskStatus', 'pendingWithName']
        .every((key) => String(current[key] || '') === String(next[key] || ''));
}

/** Insert the LPO row at the top, or refresh it where it already sits. */
export function placeMomLpoRow(rows, next) {
    const list = (Array.isArray(rows) ? rows : []).map((row) => (
        row?.toObject ? row.toObject() : { ...row }
    ));
    const index = list.findIndex((row) => String(row?.id || '') === MOM_LPO_ROW_ID);
    if (index === -1) return { rows: [next, ...list], changed: true };
    if (sameLpoRow(list[index], next)) return { rows: list, changed: false };
    const copy = list.slice();
    copy[index] = { ...list[index], ...next, id: MOM_LPO_ROW_ID };
    return { rows: copy, changed: true };
}

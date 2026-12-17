/**
 * Task Manager workflow rows for one vehicle service.
 * Each person who received the task is kept, in the order they received it.
 * The next person is whoever acted after them, or the current assignee.
 */

function clean(value) {
    return String(value || '').trim().replace(/\s*\([^)]*\)\s*$/, '').trim();
}

function timeOf(value) {
    const time = new Date(value || 0).getTime();
    return Number.isNaN(time) ? 0 : time;
}

function parseRemark(service) {
    if (!service?.remark) return {};
    if (typeof service.remark === 'object') return { ...service.remark };
    try {
        const parsed = JSON.parse(service.remark);
        return parsed && typeof parsed === 'object' ? parsed : {};
    } catch {
        return {};
    }
}

function serviceIdFromExtra3(extra3) {
    let value = extra3;
    for (let i = 0; i < 2; i += 1) {
        if (value && typeof value === 'object') return String(value.serviceRecordId || '').trim();
        const raw = String(value || '').trim();
        if (!raw) return '';
        try {
            value = JSON.parse(raw);
        } catch {
            const match = raw.match(/"serviceRecordId"\s*:\s*"([a-fA-F0-9]{24})"/);
            return match ? match[1] : '';
        }
    }
    if (value && typeof value === 'object') return String(value.serviceRecordId || '').trim();
    return '';
}

function actionOf(item) {
    const type = String(item?.type || item?.action || item?.event || '').toLowerCase();
    if (type === 'hr_approved' || type === 'accounts_approved' || type.endsWith('_approved') || type === 'approve' || type === 'approved') {
        return 'approve';
    }
    if (type === 'reject' || type === 'rejected') return 'reject';
    return '';
}

function stageOf(item, action) {
    const stage = String(item?.stage || '').toLowerCase();
    if (stage) return stage;
    const type = String(item?.type || '').toLowerCase();
    if (type.includes('hr')) return 'pending_hr';
    if (type.includes('account')) return 'pending_accounts';
    if (action === 'approve' && /hr/i.test(item?.note || '')) return 'pending_hr';
    if (action === 'approve' && /account/i.test(item?.note || '')) return 'pending_accounts';
    return '';
}

function collectRows(history, activity) {
    const rows = [];
    for (const item of [...(history || []), ...(activity || [])]) {
        const action = actionOf(item);
        const byName = clean(item?.byName || item?.actorName);
        const at = item?.at || item?.createdAt || null;
        if (!action || !byName || !timeOf(at)) continue;
        rows.push({
            action,
            byName,
            at,
            stage: stageOf(item, action),
            note: clean(item?.note || item?.detail),
        });
    }
    rows.sort((left, right) => timeOf(left.at) - timeOf(right.at));
    const kept = [];
    for (const row of rows) {
        const prior = [...kept].reverse().find((item) => item.action === row.action && item.byName.toLowerCase() === row.byName.toLowerCase());
        if (prior && Math.abs(timeOf(row.at) - timeOf(prior.at)) < 2 * 60 * 1000) continue;
        kept.push(row);
    }
    return kept;
}

function nextPerson(rows, index, currentAssignee) {
    const actor = rows[index].byName.toLowerCase();
    for (let cursor = index + 1; cursor < rows.length; cursor += 1) {
        if (rows[cursor].byName.toLowerCase() !== actor) return rows[cursor].byName;
    }
    const current = clean(currentAssignee);
    if (current && current.toLowerCase() !== actor) return current;
    return '';
}

/**
 * History events the task workflow already understands:
 * Created, Approved ("Sent to …"), and Rejected ("Returned to …").
 */
export function vehicleServiceAssignmentEvents({ history = [], activity = [], currentAssignee = '' } = {}) {
    const rows = collectRows(history, activity);
    const first = rows[0]?.byName || clean(currentAssignee);
    if (!first) return [];
    const events = [{
        event: 'Created',
        detail: `Created and assigned to ${first}.`,
        actorName: first,
        createdAt: rows[0]?.at || null,
    }];
    rows.forEach((row, index) => {
        const next = nextPerson(rows, index, currentAssignee);
        if (row.action === 'approve') {
            events.push({
                event: 'Approved',
                actorName: row.byName,
                detail: next ? `${row.byName} accepted. Sent to ${next}.` : `${row.byName} accepted.`,
                createdAt: row.at,
            });
            return;
        }
        events.push({
            event: 'Rejected',
            actorName: row.byName,
            detail: next
                ? `${row.byName} rejected this task. Returned to ${next}. ${row.note}`.trim()
                : `${row.byName} rejected this task. ${row.note}`.trim(),
            createdAt: row.at,
        });
    });
    return events;
}

export function vehicleServiceHistorySources(asset, service) {
    const serviceId = String(service?._id || '');
    const active = asset?.activeServiceWorkflow || {};
    const activeMatches = String(active.serviceRecordId || '') === serviceId;
    const snapshot = service?.workflowSnapshot || {};
    const activeHistory = activeMatches && Array.isArray(active.history) ? active.history : [];
    const snapshotHistory = Array.isArray(snapshot.history) ? snapshot.history : [];
    const remark = parseRemark(service);
    return {
        history: activeHistory.length >= snapshotHistory.length ? activeHistory : snapshotHistory,
        activity: [
            ...(Array.isArray(remark.oilActivityLog) ? remark.oilActivityLog : []),
            ...(Array.isArray(remark.tireActivityLog) ? remark.tireActivityLog : []),
        ],
    };
}

export { serviceIdFromExtra3 };

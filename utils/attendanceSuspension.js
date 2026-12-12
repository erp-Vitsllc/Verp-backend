import EmployeeBasic from "../models/EmployeeBasic.js";

function shiftDateKey(dateKey, deltaDays) {
    const [year, month, day] = String(dateKey).split('-').map(Number);
    const dt = new Date(Date.UTC(year, month - 1, day + deltaDays, 12, 0, 0));
    const y = dt.getUTCFullYear();
    const m = String(dt.getUTCMonth() + 1).padStart(2, '0');
    const d = String(dt.getUTCDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
}

/** Attendance account stage. A suspended employee cannot apply for a loan, advance, or reward. */
export function isAttendanceAccountSuspended(employee) {
    return String(employee?.attendanceAccountStatus || '').trim().toLowerCase() === 'suspended';
}

export function suspensionWindow(employee) {
    if (String(employee?.attendanceAccountStatus || 'active').trim().toLowerCase() !== 'suspended') {
        return null;
    }
    const mode = String(employee?.attendanceSuspension?.mode || '').trim().toLowerCase();
    const fromDate = String(employee?.attendanceSuspension?.fromDate || '').trim();
    const untilDate = String(employee?.attendanceSuspension?.untilDate || '').trim();
    const description = String(employee?.attendanceSuspension?.description || '').trim();
    const permanent = mode === 'permanent' || (mode !== 'range' && !untilDate);
    if (permanent) {
        return {
            permanent: true,
            fromDate: /^\d{4}-\d{2}-\d{2}$/.test(fromDate) ? fromDate : '',
            untilDate: '',
            description,
        };
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(fromDate) || !/^\d{4}-\d{2}-\d{2}$/.test(untilDate)) return null;
    if (untilDate < fromDate) return null;
    return { permanent: false, fromDate, untilDate, description };
}

export function isAttendanceSuspendedOn(employee, dateKey) {
    const window = suspensionWindow(employee);
    const day = String(dateKey || '').trim();
    if (!window || !/^\d{4}-\d{2}-\d{2}$/.test(day)) return false;
    if (window.permanent) return !window.fromDate || day >= window.fromDate;
    return day >= window.fromDate && day <= window.untilDate;
}

export function suspendedAttendanceView(employee, dateKey) {
    const window = suspensionWindow(employee);
    const name = [employee?.firstName, employee?.lastName].filter(Boolean).join(' ').trim();
    return {
        date: dateKey,
        employeeMongoId: String(employee?._id || ''),
        employeeId: employee?.employeeId || '',
        employeeName: name,
        statusKey: 'suspended',
        statusLabel: 'Suspended',
        reason: window?.description || 'Attendance suspended',
        timeIn: '',
        timeOut: '',
        attendanceSuspended: true,
    };
}

/** Replace days inside the suspension window. Stored attendance rows are left unchanged. */
export function overlaySuspendedAttendance(records, employee, from, to) {
    const window = suspensionWindow(employee);
    const list = Array.isArray(records) ? records : [];
    if (!window) return list;
    const windowStart = window.permanent ? (window.fromDate || from) : window.fromDate;
    const start = from && from > windowStart ? from : windowStart;
    const end = window.permanent
        ? to
        : (to && to < window.untilDate ? to : window.untilDate);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(start) || !/^\d{4}-\d{2}-\d{2}$/.test(end) || end < start) {
        return list;
    }
    const covered = new Set();
    const next = list.map((row) => {
        const day = String(row?.date || '').trim();
        if (window.fromDate && day < window.fromDate) return row;
        if (!window.permanent && day > window.untilDate) return row;
        if (day < start || day > end) return row;
        covered.add(day);
        return suspendedAttendanceView(employee, day);
    });
    for (let day = start; day <= end; day = shiftDateKey(day, 1)) {
        if (!covered.has(day)) next.push(suspendedAttendanceView(employee, day));
    }
    return next;
}

export function emptyAttendanceSuspension() {
    return {
        mode: "",
        fromDate: "",
        untilDate: "",
        description: "",
        suspendedAt: null,
        suspendedByName: "",
        attachments: [],
    };
}

/** Write a queued attendance suspension after Flowchart HR approves it. */
export async function applyQueuedAttendanceSuspension(employeeId, proposedData) {
    const status = String(proposedData?.attendanceAccountStatus || "").trim().toLowerCase() === "suspended"
        ? "suspended"
        : "active";
    const source = proposedData?.attendanceSuspension || {};
    const attendanceSuspension = status === "suspended"
        ? {
            mode: String(source.mode || "").trim().toLowerCase() === "permanent" ? "permanent" : "range",
            fromDate: String(source.fromDate || "").trim(),
            untilDate: String(source.mode || "").trim().toLowerCase() === "permanent"
                ? ""
                : String(source.untilDate || "").trim(),
            description: String(source.description || "").trim(),
            suspendedAt: source.suspendedAt || new Date(),
            suspendedByName: String(source.suspendedByName || "").trim(),
            attachments: Array.isArray(source.attachments) ? source.attachments : [],
        }
        : emptyAttendanceSuspension();

    await EmployeeBasic.updateOne(
        { employeeId },
        { $set: { attendanceAccountStatus: status, attendanceSuspension } },
    );
}

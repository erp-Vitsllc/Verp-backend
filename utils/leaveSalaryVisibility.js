import SalaryEnrollment from '../models/SalaryEnrollment.js';
import SalaryHistoricalProfile from '../models/SalaryHistoricalProfile.js';

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const YEAR_MONTH = /^\d{4}-\d{2}$/;

export function isDateKey(value) {
    return ISO_DATE.test(String(value || '').trim());
}

function pad2(value) {
    return String(value).padStart(2, '0');
}

/**
 * Live salary processing start date.
 * Prefers a stored ISO date; otherwise salary start month + processing day (1–28).
 */
export function processingStartFromEnrollment(enrollment) {
    if (!enrollment) return '';
    const salaryDate = String(enrollment.salaryDate || enrollment.processDate || '').trim();
    if (ISO_DATE.test(salaryDate)) return salaryDate;
    const fromMonth = String(enrollment.fromMonth || '').trim();
    if (!YEAR_MONTH.test(fromMonth)) return '';
    const dayNum = Number(salaryDate);
    const day = Number.isInteger(dayNum) && dayNum >= 1 && dayNum <= 28 ? dayNum : 1;
    return `${fromMonth}-${pad2(day)}`;
}

export function resolveSalaryProcessingStartDate({ verpStartDate, enrollment } = {}) {
    const verp = String(verpStartDate || '').trim();
    if (ISO_DATE.test(verp)) return verp;
    return processingStartFromEnrollment(enrollment);
}

export function processingMonthFromStart(value) {
    const raw = String(value || '').trim();
    if (ISO_DATE.test(raw) || YEAR_MONTH.test(raw)) return raw.slice(0, 7);
    return String(value?.fromMonth || '').trim();
}

/**
 * When salary processing starts in the contract joining month, live attendance
 * opens on the stored day (the enrollment day, or the joining date if later).
 * Any other month still opens on the 1st.
 */
export function joiningMonthProcessingStart(verpStartDate, joiningDate) {
    const verp = String(verpStartDate || '').trim();
    const joining = String(joiningDate || '').trim();
    const monthStart = firstOfProcessingMonth(verp);
    if (!isDateKey(verp) || !isDateKey(joining)) return monthStart;
    if (verp.slice(0, 7) !== joining.slice(0, 7)) return monthStart;
    if (verp < joining) return joining;
    return verp;
}

/** Attendance always opens on the 1st of the salary processing month. */
export function firstOfProcessingMonth(value) {
    const month = processingMonthFromStart(value);
    if (!YEAR_MONTH.test(month)) return '';
    return `${month}-01`;
}

export const NOT_REGISTERED_STATUS_KEY = 'not_registered';
export const NOT_REGISTERED_STATUS_LABEL = 'Not Registered';

/**
 * First live attendance day. VERP start is the attendance start.
 * A later joining date still waits until the employee has joined.
 */
export function attendanceRegisteredFrom(processingStart, joiningDate) {
    const startRaw = String(processingStart || '').trim();
    const joining = String(joiningDate || '').trim();
    const start = isDateKey(startRaw) ? startRaw : firstOfProcessingMonth(startRaw);
    if (!isDateKey(start)) return '';
    if (isDateKey(joining) && joining > start) return joining;
    return start;
}

/** Days in the attendance-start month before that start date are not registered. */
export function isNotRegisteredAttendanceDate(dateKey, registeredFrom) {
    const date = String(dateKey || '').trim();
    const start = String(registeredFrom || '').trim();
    if (!isDateKey(date) || !isDateKey(start)) return false;
    return date.slice(0, 7) === start.slice(0, 7) && date < start;
}

function employeeDisplayName(employee) {
    return [employee?.firstName, employee?.lastName].filter(Boolean).join(' ').trim()
        || String(employee?.employeeName || employee?.name || '').trim();
}

export function notRegisteredAttendanceRecord(employee, dateKey) {
    return {
        date: String(dateKey || '').trim(),
        employeeMongoId: String(employee?._id || employee?.employeeMongoId || employee?.id || ''),
        employeeId: String(employee?.employeeId || '').trim(),
        employeeName: employeeDisplayName(employee),
        statusKey: NOT_REGISTERED_STATUS_KEY,
        statusLabel: NOT_REGISTERED_STATUS_LABEL,
        timeIn: '',
        timeOut: '',
        reason: '',
        historical: false,
        notRegistered: true,
    };
}

function nextDateKey(dateKey) {
    if (!isDateKey(dateKey)) return '';
    const [year, month, day] = dateKey.split('-').map(Number);
    const next = new Date(Date.UTC(year, month - 1, day + 1));
    return `${next.getUTCFullYear()}-${pad2(next.getUTCMonth() + 1)}-${pad2(next.getUTCDate())}`;
}

/** Replace stored marks on not-registered days with the Not Registered status. */
export function overlayNotRegisteredAttendance(records, employee, from, to, registeredFrom) {
    const start = String(registeredFrom || '').trim();
    const rangeFrom = String(from || '').trim();
    const rangeTo = String(to || '').trim();
    const kept = (Array.isArray(records) ? records : []).filter(
        (row) => !isNotRegisteredAttendanceDate(row?.date, start),
    );
    if (!isDateKey(start) || !isDateKey(rangeFrom) || !isDateKey(rangeTo) || rangeFrom > rangeTo) {
        return kept;
    }
    const extras = [];
    let cursor = rangeFrom;
    while (cursor && cursor <= rangeTo) {
        if (isNotRegisteredAttendanceDate(cursor, start)) {
            extras.push(notRegisteredAttendanceRecord(employee, cursor));
        }
        cursor = nextDateKey(cursor);
    }
    return [...kept, ...extras].sort((left, right) => String(left?.date || '').localeCompare(String(right?.date || '')));
}

export function daysUntilDateKey(fromKey, toKey) {
    if (!isDateKey(fromKey) || !isDateKey(toKey)) return 0;
    const [y1, m1, d1] = fromKey.split('-').map(Number);
    const [y2, m2, d2] = toKey.split('-').map(Number);
    const diff = Math.round(
        (Date.UTC(y2, m2 - 1, d2) - Date.UTC(y1, m1 - 1, d1)) / 86400000,
    );
    return Math.max(0, diff);
}

export function daysUntilProcessingStart(todayKey, processingStart) {
    const raw = String(processingStart || '').trim();
    const start = isDateKey(raw) ? raw : firstOfProcessingMonth(raw);
    return daysUntilDateKey(todayKey, start);
}

/** Live attendance opens on the attendance start day. */
export function isAttendanceDateOpen(dateKey, processingStart) {
    const start = isDateKey(processingStart) ? String(processingStart).trim() : firstOfProcessingMonth(processingStart);
    if (!isDateKey(dateKey) || !isDateKey(start)) return false;
    return dateKey >= start;
}

/**
 * Check-in opens on the attendance start day.
 * When VERP starts in the contract joining month, that day is the joining/VERP day.
 * A later VERP month still opens on the 1st.
 */
export function isAttendanceCheckInOpen(todayKey, processingStartDate) {
    if (!isDateKey(todayKey) || !isDateKey(processingStartDate)) return false;
    return todayKey >= processingStartDate;
}

/** Map of enrolled employee mongo id → first live attendance date (yyyy-MM-01). */
export async function loadAttendanceOpenStartByMongoId(employees) {
    const list = Array.isArray(employees) ? employees : [];
    const visibility = await loadEnrolledLeaveVisibilityByMongoId(list);
    const codes = [...new Set(list.map((emp) => String(emp?.employeeId || '').trim()).filter(Boolean))];
    const profiles = codes.length
        ? await SalaryHistoricalProfile.find({ employeeId: { $in: codes } })
              .select('employeeId contractJoiningDate')
              .lean()
              .maxTimeMS(12000)
        : [];
    const joinByCode = new Map(
        (profiles || []).map((row) => [
            String(row.employeeId || '').trim(),
            String(row.contractJoiningDate || '').trim(),
        ]),
    );
    const starts = new Map();
    for (const emp of list) {
        const mongoId = String(emp?._id || '');
        const start = visibility.get(mongoId);
        if (!start) continue;
        const joining =
            joinByCode.get(String(emp?.employeeId || '').trim()) ||
            String(emp?.dateOfJoining || emp?.joiningDate || '').trim().slice(0, 10);
        const openFrom = attendanceRegisteredFrom(start, joining) || firstOfProcessingMonth(start);
        if (openFrom) starts.set(mongoId, openFrom);
    }
    return starts;
}

export function formatProcessingMonthLabel(monthKey) {
    const key = processingMonthFromStart(monthKey);
    if (!YEAR_MONTH.test(key)) return '';
    const [year, month] = key.split('-').map(Number);
    return new Intl.DateTimeFormat('en-US', {
        month: 'long',
        year: 'numeric',
        timeZone: 'UTC',
    }).format(new Date(Date.UTC(year, month - 1, 1)));
}

export function formatProcessingDateLabel(value) {
    const raw = String(value || '').trim();
    if (ISO_DATE.test(raw)) {
        const [year, month, day] = raw.split('-').map(Number);
        return new Intl.DateTimeFormat('en-GB', {
            day: 'numeric',
            month: 'long',
            year: 'numeric',
            timeZone: 'UTC',
        }).format(new Date(Date.UTC(year, month - 1, day)));
    }
    return formatProcessingMonthLabel(raw);
}

export function salaryOpensFromMessage(monthKey, todayKey = '') {
    const raw = String(monthKey || '').trim();
    const start = isDateKey(raw) ? raw : firstOfProcessingMonth(raw) || raw;
    const label = formatProcessingDateLabel(start);
    if (!label) return '';
    const days = todayKey ? daysUntilProcessingStart(todayKey, start) : 0;
    if (days > 0) {
        return `Your attendance will start on ${label}. ${days} day${days === 1 ? '' : 's'} remaining`;
    }
    return `Your attendance will start on ${label}`;
}

export function isSalaryMonthOpen(compareMonth, processingMonth) {
    const current = processingMonthFromStart(compareMonth);
    const start = processingMonthFromStart(processingMonth);
    if (!YEAR_MONTH.test(start)) return true;
    if (!YEAR_MONTH.test(current)) return false;
    return current >= start;
}

const AUTO_MIDNIGHT_UNAUTHORIZED = 'No punch-in or punch-out (auto at midnight)';

/** Midnight job row: no punches, created because the day had no attendance. */
export function isSystemAutoUnauthorizedLeave(row) {
    if (String(row?.statusKey || '').trim() !== 'unauthorized_leave') return false;
    if (String(row?.timeIn || '').trim() || String(row?.timeOut || '').trim()) return false;
    return String(row?.reason || '').trim() === AUTO_MIDNIGHT_UNAUTHORIZED;
}

/**
 * Start-month days before attendance opens are not registered, so no mark on those days counts.
 * In earlier months, automatic unauthorized leave before the start date stays hidden,
 * and a hand-marked row on an earlier date stays.
 */
export function keepAttendanceForProcessingStart(row, processingStart) {
    const start = String(processingStart || '').trim();
    if (!isDateKey(start)) return true;
    const date = String(row?.date || '').trim();
    if (!isDateKey(date) || date >= start) return true;
    if (isNotRegisteredAttendanceDate(date, start)) return false;
    return !isSystemAutoUnauthorizedLeave(row);
}

/** Live leave days before the salary processing start date stay hidden. */
export function isLeaveDateVisible(dateKey, processingStartDate) {
    if (!isDateKey(dateKey) || !isDateKey(processingStartDate)) return false;
    return dateKey >= processingStartDate;
}

export function leaveRangeTouchesVisiblePeriod(fromKey, toKey, processingStartDate) {
    const start = isDateKey(fromKey) ? fromKey : '';
    const end = isDateKey(toKey) ? toKey : start;
    if (!start || !isDateKey(processingStartDate)) return false;
    return end >= processingStartDate;
}

export function isEmployeeLeaveDateVisible(employeeMongoId, dateKey, visibilityByMongoId) {
    const start = visibilityByMongoId?.get(String(employeeMongoId || ''));
    if (start === undefined) return false;
    return isLeaveDateVisible(dateKey, start);
}

export function isEmployeeLeaveRangeVisible(employeeMongoId, fromKey, toKey, visibilityByMongoId) {
    const start = visibilityByMongoId?.get(String(employeeMongoId || ''));
    if (start === undefined) return false;
    return leaveRangeTouchesVisiblePeriod(fromKey, toKey, start);
}

export function leaveVisibilityByEmployeeId(employees, visibilityByMongoId) {
    const byCode = new Map();
    for (const emp of employees || []) {
        const start = visibilityByMongoId?.get(String(emp?._id || ''));
        if (start === undefined) continue;
        const code = String(emp?.employeeId || '').trim();
        if (code) byCode.set(code, start);
    }
    return byCode;
}

export function resolveLeaveVisibilityStart(entry, byMongoId, byEmployeeId) {
    const mongoId = String(entry?.employeeMongoId || '').trim();
    const code = String(entry?.employeeId || '').trim();
    if (mongoId && byMongoId?.has(mongoId)) return byMongoId.get(mongoId);
    if (code && byEmployeeId?.has(code)) return byEmployeeId.get(code);
    return undefined;
}

export function isLeaveEntryVisible(entry, byMongoId, byEmployeeId) {
    const start = resolveLeaveVisibilityStart(entry, byMongoId, byEmployeeId);
    if (start === undefined) return false;
    return isLeaveDateVisible(entry?.date, start);
}

export function isLeaveRangeEntryVisible(entry, fromKey, toKey, byMongoId, byEmployeeId) {
    const start = resolveLeaveVisibilityStart(entry, byMongoId, byEmployeeId);
    if (start === undefined) return false;
    return leaveRangeTouchesVisiblePeriod(fromKey, toKey, start);
}

/**
 * Enrolled employees only. Map key is EmployeeBasic mongo id; value is salary processing start (yyyy-MM-dd).
 */
export async function loadEnrolledLeaveVisibilityByMongoId(employees) {
    const list = Array.isArray(employees) ? employees : [];
    const codes = [
        ...new Set(list.map((emp) => String(emp?.employeeId || '').trim()).filter(Boolean)),
    ];
    if (!codes.length) return new Map();

    const [enrollments, profiles] = await Promise.all([
        SalaryEnrollment.find({ employeeId: { $in: codes } })
            .select('employeeId fromMonth salaryDate processDate')
            .lean()
            .maxTimeMS(12000),
        SalaryHistoricalProfile.find({ employeeId: { $in: codes } })
            .select('employeeId verpStartDate')
            .lean()
            .maxTimeMS(12000),
    ]);

    const enrollmentByCode = new Map(
        (enrollments || []).map((row) => [String(row.employeeId || '').trim(), row]),
    );
    const verpByCode = new Map(
        (profiles || []).map((row) => [
            String(row.employeeId || '').trim(),
            String(row.verpStartDate || '').trim(),
        ]),
    );

    const visible = new Map();
    for (const emp of list) {
        const code = String(emp?.employeeId || '').trim();
        const mongoId = String(emp?._id || '');
        if (!code || !mongoId) continue;
        const enrollment = enrollmentByCode.get(code);
        if (!enrollment) continue;
        const start = resolveSalaryProcessingStartDate({
            verpStartDate: verpByCode.get(code),
            enrollment,
        });
        if (!isDateKey(start)) continue;
        visible.set(mongoId, start);
    }
    return visible;
}

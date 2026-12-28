import mongoose from 'mongoose';
import Attendance from '../../models/Attendance.js';
import AttendanceChangeRequest from '../../models/AttendanceChangeRequest.js';
import EmployeeBasic from '../../models/EmployeeBasic.js';
import EmployeePersonal from '../../models/EmployeePersonal.js';
import Loan from '../../models/Loan.js';
import Reward from '../../models/Reward.js';
import Fine from '../../models/Fine.js';
import AssetItem from '../../models/AssetItem.js';
import EmployeeSalary from '../../models/EmployeeSalary.js';
import UtilityBillPayment from '../../models/UtilityBillPayment.js';
import { listProfileEmployeeTasks } from '../stats/getTaskManagerNotifications.js';
import { isCompanyShellEmployee } from '../../utils/attendanceEmployeeFilters.js';
import { resolveEmployeeFinePayableAmount } from '../../utils/finePayableAmount.js';
import { normalizeStaffTypeKey } from '../../utils/workLocationHelpers.js';
import { payLocationFromEmployee } from '../../utils/workPayLocation.js';
import {
    getScheduledEmailTimeZone,
    getZonedParts,
} from '../../utils/scheduleDailyAtMidnight.js';
import { hasPermission } from '../../services/permissionService.js';
import { isReqUserSystemSuperUser } from '../../utils/systemSuperUser.js';
import { isAttendanceSuspendedOn, overlaySuspendedAttendance } from '../../utils/attendanceSuspension.js';
import { signOrKeepAttachmentUrl } from '../../utils/s3Upload.js';
import {
    buildLeaveBalances,
    leavePolicyEntitlements,
    loadOffDateSet,
    resolveEmployeePayrollPolicy,
    shiftDateKey,
    sickCycleBounds,
} from '../../utils/employeeLeavePolicy.js';
import {
    applyOverlayCounts,
    applyOverlayCountsToBalances,
    lastOverlayAnnualLeaveDate,
    loadHistoricalLeaveProfile,
    overlayHistoricalLeave,
} from '../../utils/historicalLeaveAttendanceOverlay.js';
import { loadCurrentLeaveCycleEligibility } from '../../utils/loadLeaveTicketEntitlement.js';
import { laterDateKey } from '../../utils/currentLeaveCycle.js';
import { leaveStatusKeyForCount } from '../../utils/flexibleAttendance.js';
import {
    attendanceRegisteredFrom,
    keepAttendanceForProcessingStart,
    loadEnrolledLeaveVisibilityByMongoId,
} from '../../utils/leaveSalaryVisibility.js';
import {
    fineIsVisibleToEmployee,
    loanIsVisibleToEmployee,
    rewardIsVisibleToEmployee,
    utilityBillIsVisibleToEmployee,
} from '../../utils/employeeFinancialVisibility.js';
import { ATTENDANCE_CHANGE_OPEN_STAGES } from '../../utils/attendanceChangeApproval.js';
import { buildSalaryPreparationPending, leaveCardMatchesOpenRequest } from '../../utils/salaryPreparationPending.js';
import { loadEmployeeMonthPayFigures } from '../../utils/employeeMonthPayFigures.js';
import { SalarySlipError } from '../../utils/buildSalarySlipPayload.js';
import { getDepartmentHOD } from '../../utils/getDepartmentHOD.js';
import {
    loadUtilityPortionContext,
    unpaidEmployeePortionOnSalaryMonth,
} from '../../utils/utilityEmployeePortionStatus.js';

const LEAVE_STATUS_KEYS = new Set([
    'on_leave',
    'sick_leave',
    'compoff_leave',
    'authorized_leave',
    'unauthorized_leave',
    'late_arrived',
    'early_go',
    'mispunch',
]);

const STATUS_LABELS = {
    on_leave: 'Annual leave',
    sick_leave: 'Sick leave',
    compoff_leave: 'Comp off leave',
    authorized_leave: 'Authorized leave',
    unauthorized_leave: 'Unauthorized leave',
    late_arrived: 'Late arrival',
    early_go: 'Early go',
    mispunch: 'Mispunch',
    on_office: 'Present',
    work_from_home: 'Work from home',
};

const YEAR_CARD_LEAVE_STATUS = {
    sick: 'sick_leave',
    sick_leave: 'sick_leave',
    authorized: 'authorized_leave',
    authorized_leave: 'authorized_leave',
    unauthorized: 'unauthorized_leave',
    unauthorized_leave: 'unauthorized_leave',
    annual: 'on_leave',
    on_leave: 'on_leave',
    compoff: 'compoff_leave',
    compoff_leave: 'compoff_leave',
};

function emptyYearCardUsed() {
    return {
        on_leave: 0,
        sick_leave: 0,
        authorized_leave: 0,
        unauthorized_leave: 0,
        compoff_leave: 0,
        late_early: 0,
        mispunch: 0,
    };
}

function leaveRecordDayCount(row) {
    const actual = Number(row?.actualDays);
    if (Number.isFinite(actual) && actual > 0) return actual;
    const eligible = Number(row?.eligibleWorkingDays);
    if (Number.isFinite(eligible) && eligible > 0) return eligible;
    const calendar = Number(row?.calendarDays);
    if (Number.isFinite(calendar) && calendar > 0) return calendar;
    return 0;
}

function inclusiveDateCount(from, to) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to) || to < from) return 0;
    const [fromYear, fromMonth, fromDay] = from.split('-').map(Number);
    const [toYear, toMonth, toDay] = to.split('-').map(Number);
    return Math.round((Date.UTC(toYear, toMonth - 1, toDay) - Date.UTC(fromYear, fromMonth - 1, fromDay)) / 86400000) + 1;
}

/** Stored leave days that fall on or before `throughDate`. A future day is not used. */
function elapsedLeaveDays(from, to, storedDays, throughDate) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(throughDate)) return storedDays;
    if (from > throughDate) return 0;
    const end = to > throughDate ? throughDate : to;
    const span = inclusiveDateCount(from, to);
    const elapsed = inclusiveDateCount(from, end);
    if (!(elapsed > 0)) return 0;
    if (!(span > 0) || storedDays >= span) return elapsed;
    return Math.max(0, Math.round((storedDays * elapsed) / span));
}

function leaveRecordFromDate(row) {
    return String(row?.fromDate || row?.startDate || '').trim();
}

function coverLeaveDates(covered, statusKey, from, to) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(from)) return;
    const end = /^\d{4}-\d{2}-\d{2}$/.test(to) && to >= from ? to : from;
    let cursor = from;
    let guard = 0;
    while (cursor && cursor <= end && guard < 400) {
        covered[statusKey].add(cursor);
        cursor = shiftDateKey(cursor, 1);
        guard += 1;
    }
}

/**
 * Card totals for the dropdown year only.
 * A leave row counts when its period start year is that year.
 * Attendance days in that year are added once, and not again when the same
 * date is already inside a counted leave period.
 */
export function buildAttendanceYearCard({
    year,
    profile,
    attendanceRecords = [],
    annualUnlocked = false,
    annualGrant = 0,
    sickAllowed = 0,
    requestStats = {},
    throughDate = '',
} = {}) {
    const selectedYear = Number(year) || 0;
    const yearPrefix = `${selectedYear}-`;
    const cap = /^\d{4}-\d{2}-\d{2}$/.test(String(throughDate || '')) ? String(throughDate) : '';
    const used = emptyYearCardUsed();
    const covered = {
        on_leave: new Set(),
        sick_leave: new Set(),
        authorized_leave: new Set(),
        unauthorized_leave: new Set(),
        compoff_leave: new Set(),
    };
    const seen = new Set();
    const manualRows = [
        ...(Array.isArray(profile?.leaveRecords) ? profile.leaveRecords : []),
        ...(Array.isArray(profile?.annualLeaveRecords) ? profile.annualLeaveRecords : []).map((row) => ({
            ...row,
            leaveType: row?.leaveType || 'annual',
            fromDate: row?.fromDate || row?.startDate,
            toDate: row?.toDate || row?.endDate,
        })),
    ];

    for (const row of manualRows) {
        const statusName = String(row?.status || '').trim().toLowerCase();
        if (statusName === 'cancelled' || statusName === 'rejected') continue;
        const statusKey = YEAR_CARD_LEAVE_STATUS[String(row?.leaveType || '').trim().toLowerCase()];
        if (!statusKey) continue;
        const from = leaveRecordFromDate(row);
        if (!from.startsWith(yearPrefix)) continue;
        const to = String(row?.toDate || row?.endDate || from).trim();
        const days = cap ? elapsedLeaveDays(from, to, leaveRecordDayCount(row), cap) : leaveRecordDayCount(row);
        if (days <= 0) continue;
        const identity = `${statusKey}|${from}|${to}|${days}`;
        if (seen.has(identity)) continue;
        seen.add(identity);
        used[statusKey] += days;
        coverLeaveDates(covered, statusKey, from, cap && to > cap ? cap : to);
    }

    let office = 0;
    let wfh = 0;
    for (const row of attendanceRecords || []) {
        const date = String(row?.date || '').trim();
        if (!date.startsWith(yearPrefix)) continue;
        if (cap && date > cap) continue;
        const statusKey = leaveStatusKeyForCount(row);
        if (statusKey === 'on_office') {
            office += 1;
            continue;
        }
        if (statusKey === 'work_from_home') {
            wfh += 1;
            continue;
        }
        if (statusKey === 'late_arrived' || statusKey === 'early_go') {
            used.late_early += 1;
            continue;
        }
        if (statusKey === 'mispunch') {
            used.mispunch += 1;
            continue;
        }
        if (!covered[statusKey]) continue;
        if (covered[statusKey].has(date)) continue;
        covered[statusKey].add(date);
        used[statusKey] += 1;
    }

    const pendingOf = (key) => Number(requestStats?.[key]?.request) || 0;
    const absent =
        used.on_leave +
        used.sick_leave +
        used.authorized_leave +
        used.unauthorized_leave +
        used.compoff_leave;

    return {
        year: selectedYear,
        annualUnlocked: Boolean(annualUnlocked),
        annualGrant: Math.max(0, Number(annualGrant) || 0),
        sickAllowed: Math.max(0, Number(sickAllowed) || 0),
        used,
        office,
        wfh,
        absent,
        pending: {
            authorized_leave: pendingOf('authorized_leave'),
            unauthorized_leave: pendingOf('unauthorized_leave'),
            compoff_leave: pendingOf('compoff_leave'),
            late_early: pendingOf('late_early'),
            mispunch: pendingOf('mispunch'),
        },
        mispunchPresent: Number(requestStats?.mispunch?.present) || 0,
    };
}

async function resolveViewerEmployee(req) {
    if (req.user?.employeeObjectId) {
        const byOid = await EmployeeBasic.findById(req.user.employeeObjectId)
            .select('_id employeeId')
            .lean();
        if (byOid) return byOid;
    }
    if (req.user?.employeeId) {
        return EmployeeBasic.findOne({ employeeId: req.user.employeeId })
            .select('_id employeeId')
            .lean();
    }
    return null;
}

async function canViewHrProfile(req) {
    if (await isReqUserSystemSuperUser(req.user)) return true;
    const userId = req.user?.id;
    if (!userId) return false;
    return (
        (await hasPermission(userId, 'hrm_leave', 'view')) ||
        (await hasPermission(userId, 'hrm_attendance', 'view'))
    );
}

export async function canAccessEmployeeAttendanceProfile(req, targetMongoId) {
    if (await canViewHrProfile(req)) return true;
    const viewer = await resolveViewerEmployee(req);
    if (!viewer?._id) return false;
    const target = await EmployeeBasic.findById(targetMongoId).select('primaryReportee').lean();
    if (!target?.primaryReportee) return false;
    return String(target.primaryReportee) === String(viewer._id);
}

function employeeName(emp) {
    return [emp?.firstName, emp?.lastName].filter(Boolean).join(' ').trim();
}

function pad2(value) {
    return String(value).padStart(2, '0');
}

function toDateKey(value) {
    if (!value) return '';
    if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}/.test(value)) return value.slice(0, 10);
    const date = value instanceof Date ? value : new Date(value);
    if (Number.isNaN(date.getTime())) return '';
    return `${date.getUTCFullYear()}-${pad2(date.getUTCMonth() + 1)}-${pad2(date.getUTCDate())}`;
}

function formatDayMonthLong(dateKey) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dateKey)) return '';
    const [year, month, day] = dateKey.split('-').map(Number);
    return new Date(Date.UTC(year, month - 1, day)).toLocaleDateString('en-GB', {
        day: 'numeric',
        month: 'long',
        timeZone: 'UTC',
    });
}

function formatDayMonthShort(dateKey) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dateKey)) return '';
    const [year, month, day] = dateKey.split('-').map(Number);
    return new Date(Date.UTC(year, month - 1, day)).toLocaleDateString('en-GB', {
        day: 'numeric',
        month: 'short',
        timeZone: 'UTC',
    });
}

function isLeapYear(year) {
    return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

function nextBirthdayDateKey(dobKey, dubai) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dobKey)) return '';
    const [, month, rawDay] = dobKey.split('-').map(Number);
    const dayForYear = (year) => (month === 2 && rawDay === 29 && !isLeapYear(year) ? 28 : rawDay);
    const todayKey = `${dubai.year}-${pad2(dubai.month)}-${pad2(dubai.day)}`;
    let year = dubai.year;
    let key = `${year}-${pad2(month)}-${pad2(dayForYear(year))}`;
    if (key < todayKey) {
        year += 1;
        key = `${year}-${pad2(month)}-${pad2(dayForYear(year))}`;
    }
    return key;
}

function yearsOfServiceLabel(joinKey, dubai) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(joinKey)) return '';
    const [joinYear, joinMonth, joinDay] = joinKey.split('-').map(Number);
    let months = (dubai.year - joinYear) * 12 + (dubai.month - joinMonth);
    if (dubai.day < joinDay) months -= 1;
    if (months < 0) months = 0;
    const years = Math.floor(months / 12);
    const rest = months % 12;
    const yearText = years === 1 ? '1 year' : `${years} years`;
    const monthText = rest === 1 ? '1 month' : `${rest} months`;
    if (years === 0) return monthText;
    if (rest === 0) return yearText;
    return `${yearText}, ${monthText}`;
}

function emptyAppliedCounts() {
    return {
        on_leave: 0,
        sick_leave: 0,
        compoff_leave: 0,
        authorized_leave: 0,
        unauthorized_leave: 0,
        late_arrived: 0,
        early_go: 0,
        mispunch: 0,
        work_from_home: 0,
    };
}

function emptyRequestBucket() {
    return { total: 0, request: 0, approved: 0, rejected: 0, present: 0 };
}

function emptyRequestStats() {
    return {
        on_leave: emptyRequestBucket(),
        sick_leave: emptyRequestBucket(),
        compoff_leave: emptyRequestBucket(),
        authorized_leave: emptyRequestBucket(),
        unauthorized_leave: emptyRequestBucket(),
        late_arrived: emptyRequestBucket(),
        early_go: emptyRequestBucket(),
        mispunch: emptyRequestBucket(),
        work_from_home: emptyRequestBucket(),
    };
}

function yellowSourceKey(row) {
    const previous = String(row?.previousStatusKey || '').trim();
    if (previous === 'early_go' || previous === 'mispunch' || previous === 'late_arrived') return previous;
    const status = String(row?.statusKey || '').trim();
    if (status === 'early_go' || status === 'mispunch' || status === 'late_arrived') return status;
    return 'late_arrived';
}

const APPLIED_LEAVE_REQUEST_KINDS = new Set(['leave', 'future_leave', 'future_annual']);

function isAppliedLeaveRequest(row) {
    const kind = String(row?.leaveRequestKind || '').trim();
    if (!APPLIED_LEAVE_REQUEST_KINDS.has(kind)) return false;
    const decision = String(row?.leaveRequestStatus || '').trim();
    return decision === 'pending' || decision === 'approved' || decision === 'rejected';
}

function requestedCountKey(row) {
    const kind = String(row?.leaveRequestKind || '').trim();
    if (kind === 'future_annual') return 'on_leave';
    if (kind === 'future_late') return 'late_arrived';
    if (kind === 'future_early') return 'early_go';
    if (kind === 'yellow' || String(row?.requestedStatusKey || '').trim() === 'on_office') {
        return yellowSourceKey(row);
    }
    const requested = String(row?.requestedStatusKey || '').trim();
    if (requested && Object.prototype.hasOwnProperty.call(emptyAppliedCounts(), requested)) {
        return requested;
    }
    const status = String(row?.statusKey || '').trim();
    if (status && Object.prototype.hasOwnProperty.call(emptyAppliedCounts(), status)) return status;
    return '';
}

function combineRequestBuckets(...buckets) {
    const out = emptyRequestBucket();
    for (const bucket of buckets) {
        out.total += Number(bucket?.total) || 0;
        out.request += Number(bucket?.request) || 0;
        out.approved += Number(bucket?.approved) || 0;
        out.rejected += Number(bucket?.rejected) || 0;
        out.present += Number(bucket?.present) || 0;
    }
    return out;
}

const LEAVE_DAY_BUCKETS = new Set([
    'on_leave',
    'sick_leave',
    'authorized_leave',
    'unauthorized_leave',
    'compoff_leave',
]);

function inclusiveSpanDays(fromKey, toKey) {
    const from = String(fromKey || '').trim().slice(0, 10);
    const to = String(toKey || '').trim().slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to) || to < from) return 0;
    const [fromYear, fromMonth, fromDay] = from.split('-').map(Number);
    const [toYear, toMonth, toDay] = to.split('-').map(Number);
    const ms = Date.UTC(toYear, toMonth - 1, toDay) - Date.UTC(fromYear, fromMonth - 1, fromDay);
    const days = Math.round(ms / 86400000) + 1;
    return days > 0 ? days : 0;
}

/** Leave days of one request inside the period. A 15-day request counts as 15, not as 1 request. */
export function leaveRequestDayCount(row, windowFrom = '', windowTo = '') {
    const part = String(row?.leaveRequestDayPart || '');
    let from = String(row?.leaveRequestFromDate || row?.date || '').trim().slice(0, 10);
    let to = String(row?.leaveRequestToDate || row?.date || from).trim().slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(from)) return 0;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(to) || to < from) to = from;
    const start = String(windowFrom || '').trim().slice(0, 10);
    const end = String(windowTo || '').trim().slice(0, 10);
    if (/^\d{4}-\d{2}-\d{2}$/.test(start) && to < start) return 0;
    if (/^\d{4}-\d{2}-\d{2}$/.test(end) && from > end) return 0;
    if (/^\d{4}-\d{2}-\d{2}$/.test(start) && from < start) from = start;
    if (/^\d{4}-\d{2}-\d{2}$/.test(end) && to > end) to = end;
    let days = inclusiveSpanDays(from, to);
    if (part === 'half') days *= 0.5;
    if (part === 'quarter') days *= 0.25;
    const doubled = String(row?.requestedStatusKey || row?.statusKey || '') === 'authorized_leave'
        && Number(row?.leaveDeductionTimes) === 2;
    return doubled ? days * 2 : days;
}

function tallyRequestStats(records = [], window = {}) {
    const stats = emptyRequestStats();
    const groups = new Map();
    for (const row of records) {
        if (!isAppliedLeaveRequest(row)) continue;
        const decision = String(row?.leaveRequestStatus || '').trim();
        const bucket = requestedCountKey(row);
        if (!bucket || !stats[bucket]) continue;
        const groupId =
            String(row?.leaveRequestGroupId || '').trim() || `${row?.date || ''}-${bucket}`;
        const seenKey = `${groupId}|${bucket}`;
        const days = LEAVE_DAY_BUCKETS.has(bucket)
            ? leaveRequestDayCount(row, window.from, window.to)
            : 1;
        const prev = groups.get(seenKey) || { bucket, decision, days: 0, present: 0 };
        if (days > prev.days) prev.days = days;
        if (decision === 'pending') prev.decision = 'pending';
        else if (prev.decision !== 'pending' && decision) prev.decision = decision;
        if (
            decision === 'approved' &&
            (bucket === 'mispunch' || bucket === 'late_arrived' || bucket === 'early_go')
        ) {
            const now = String(row?.statusKey || '').trim();
            if (now === 'on_office' || now === 'work_from_home') prev.present += 1;
        }
        groups.set(seenKey, prev);
    }
    for (const group of groups.values()) {
        const entry = stats[group.bucket];
        entry.total += group.days;
        if (group.decision === 'pending') entry.request += group.days;
        if (group.decision === 'approved') entry.approved += group.days;
        if (group.decision === 'rejected') entry.rejected += group.days;
        entry.present += group.present;
    }
    stats.late_early = combineRequestBuckets(stats.late_arrived, stats.early_go);
    return stats;
}

async function findNextBirthday(dubai) {
    const [personals, basics] = await Promise.all([
        EmployeePersonal.find({ dateOfBirth: { $exists: true, $ne: null } })
            .select('employeeId dateOfBirth')
            .lean(),
        EmployeeBasic.find({ status: { $ne: 'Left User' } })
            .select('employeeId firstName lastName')
            .lean(),
    ]);
    const byCode = new Map(
        (basics || []).map((row) => [String(row.employeeId || '').trim(), row]),
    );
    const upcoming = (personals || [])
        .map((row) => {
            const emp = byCode.get(String(row.employeeId || '').trim());
            if (!emp) return null;
            const dobKey = toDateKey(row.dateOfBirth);
            const nextKey = nextBirthdayDateKey(dobKey, dubai);
            if (!nextKey) return null;
            return {
                name: employeeName(emp) || emp.employeeId,
                dateKey: nextKey,
                dateLabel: formatDayMonthShort(nextKey),
            };
        })
        .filter(Boolean)
        .sort((a, b) => String(a.dateKey).localeCompare(String(b.dateKey)));
    const next = upcoming[0];
    if (!next) return null;
    return { name: next.name, dateLabel: next.dateLabel, dateKey: next.dateKey };
}

function nextDateKey(dateKey) {
    const [y, m, d] = String(dateKey).split('-').map(Number);
    const dt = new Date(Date.UTC(y, m - 1, d + 1, 12, 0, 0));
    return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, '0')}-${String(dt.getUTCDate()).padStart(2, '0')}`;
}

function daysBetweenInclusive(from, to) {
    if (!from || !to || to < from) return 0;
    let count = 0;
    for (let c = from; c <= to; c = nextDateKey(c)) count += 1;
    return count;
}

function formatDayMonthYear(dateKey) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dateKey)) return '';
    const [year, month, day] = dateKey.split('-').map(Number);
    return new Date(Date.UTC(year, month - 1, day)).toLocaleDateString('en-GB', {
        day: '2-digit',
        month: 'short',
        year: 'numeric',
        timeZone: 'UTC',
    });
}

function formatMonthYear(dateKey) {
    if (/^\d{4}-\d{2}$/.test(dateKey)) {
        const [year, month] = dateKey.split('-').map(Number);
        return new Date(Date.UTC(year, month - 1, 1)).toLocaleDateString('en-GB', {
            month: 'long',
            year: 'numeric',
            timeZone: 'UTC',
        });
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dateKey)) return '';
    const [year, month] = dateKey.split('-').map(Number);
    return new Date(Date.UTC(year, month - 1, 1)).toLocaleDateString('en-GB', {
        month: 'long',
        year: 'numeric',
        timeZone: 'UTC',
    });
}

function optionalRuleNumber(value) {
    if (value == null || value === '') return null;
    const number = Number(value);
    return Number.isFinite(number) ? number : null;
}

function publicDeductionRule(row) {
    if (!row || typeof row !== 'object') return null;
    const minutes = optionalRuleNumber(row.minutes);
    const events = optionalRuleNumber(row.events);
    const deduct = String(row.deduct || '').trim().toLowerCase();
    const title = String(row.title || '').trim();
    if (!title && !deduct && minutes == null && events == null) return null;
    return {
        title,
        minutes,
        events: events != null && events > 0 ? events : null,
        deduct,
    };
}

function daysAgoLabel(fromKey, todayKey) {
    const days = daysBetweenInclusive(fromKey, todayKey) - 1;
    if (days <= 0) return 'Today';
    if (days === 1) return '1 day';
    return `${days} days`;
}

function daysAgoCount(fromKey, todayKey) {
    return Math.max(0, daysBetweenInclusive(fromKey, todayKey) - 1);
}

function taskAgingBuckets(items) {
    const counts = [0, 0, 0, 0, 0];
    for (const item of items) {
        const days = Number(item.daysAgo) || 0;
        if (days <= 7) counts[0] += 1;
        else if (days <= 10) counts[1] += 1;
        else if (days <= 20) counts[2] += 1;
        else if (days <= 30) counts[3] += 1;
        else counts[4] += 1;
    }
    return [
        { label: '1 week', count: counts[0], color: '#22C55E' },
        { label: '10 days', count: counts[1], color: '#6366F1' },
        { label: '20 days', count: counts[2], color: '#F59E0B' },
        { label: '30 days', count: counts[3], color: '#FB923C' },
        { label: 'More', count: counts[4], color: '#EF4444' },
    ];
}

function pickSalary(salaryDoc) {
    const extra = (salaryDoc?.additionalAllowances || []).reduce(
        (sum, row) => sum + (Number(row?.amount) || 0),
        0,
    );
    const basic = Number(salaryDoc?.basic ?? salaryDoc?.basicSalary) || 0;
    const monthly = Number(salaryDoc?.monthlySalary) || Number(salaryDoc?.totalSalary) || 0;
    const otherFromParts =
        (Number(salaryDoc?.houseRentAllowance) || 0) +
        (Number(salaryDoc?.otherAllowance) || 0) +
        extra;
    const other = monthly > 0 ? Math.max(0, roundMoney(monthly - basic)) : roundMoney(otherFromParts);
    return {
        basic: roundMoney(basic),
        other,
        monthlySalary: roundMoney(monthly),
        totalSalary: roundMoney(Number(salaryDoc?.totalSalary) || monthly),
        monthlySalaryAed: roundMoney(Number(salaryDoc?.monthlySalaryAed) || 0),
    };
}

function salaryHistorySortKey(row) {
    return toDateKey(row?.fromDate) || String(row?.month || '');
}

function mapSalaryHistoryItems(history) {
    if (!Array.isArray(history) || !history.length) return [];
    return [...history]
        .sort((a, b) => salaryHistorySortKey(b).localeCompare(salaryHistorySortKey(a)))
        .map((row, index) => {
            const fromKey = toDateKey(row?.fromDate);
            const toKey = toDateKey(row?.toDate);
            return {
                id: String(row?._id || `salary-${fromKey || index}`),
                month: String(row?.month || '').trim(),
                fromDate: fromKey,
                toDate: toKey,
                dateLabel: formatDayMonthYear(fromKey) || String(row?.month || '').trim(),
                toLabel: toKey ? formatDayMonthYear(toKey) : 'Current',
                basic: roundMoney(row?.basic),
                total: roundMoney(row?.totalSalary),
            };
        });
}

function mapIncrementItems(history) {
    if (!Array.isArray(history) || history.length < 2) return [];
    const sorted = [...history].sort((a, b) =>
        salaryHistorySortKey(a).localeCompare(salaryHistorySortKey(b)),
    );
    const items = [];
    for (let i = 1; i < sorted.length; i += 1) {
        const current = sorted[i];
        const previous = sorted[i - 1];
        const amount = roundMoney(
            (Number(current?.totalSalary) || 0) - (Number(previous?.totalSalary) || 0),
        );
        if (amount <= 0) continue;
        const dateKey = toDateKey(current?.fromDate);
        items.push({
            id: String(current?._id || `inc-${dateKey || i}`),
            amount,
            dateKey,
            dateLabel: formatDayMonthYear(dateKey) || String(current?.month || '').trim(),
            fromTotal: roundMoney(previous?.totalSalary),
            toTotal: roundMoney(current?.totalSalary),
        });
    }
    return items.reverse();
}

function pickLatestIncrement(history) {
    return mapIncrementItems(history)[0] || null;
}

function roundMoney(value) {
    return Math.round((Number(value) || 0) * 100) / 100;
}

function remainingLoanPayments(item, outstanding, total) {
    const duration = Math.max(1, Number(item.originalDuration || item.duration) || 1);
    if (outstanding <= 0.01) return 0;
    const monthly = total / duration;
    if (monthly <= 0.01) return duration;
    return Math.min(duration, Math.max(1, Math.ceil(outstanding / monthly - 1e-6)));
}

/** Employee recovery paid vs loan/advance principal — not Zoho disbursement fields. */
function mapLoanFinancialItem(item) {
    const total = roundMoney(item.amount);
    const repaid = roundMoney(item.repaidAmount ?? item.paidAmount);
    const paid = roundMoney(item.paidAmount);
    const outstanding = Math.max(0, roundMoney(total - repaid));
    const createdKey = toDateKey(item.createdAt);
    return {
        id: String(item._id),
        code: item.loanId || (item.type === 'Advance' ? 'Advance' : 'Loan'),
        reason: String(item.reason || '').trim(),
        total,
        paid,
        outstanding,
        remainingPayments: remainingLoanPayments(item, outstanding, total),
        status: item.approvalStatus || item.status || '',
        dateLabel: formatDayMonthYear(createdKey),
    };
}

/** Employee payable share and employee-side recovery — not vendor/Zoho bill totals. */
function mapFineFinancialItem(item, employeeCode) {
    const total = roundMoney(resolveEmployeeFinePayableAmount(item, employeeCode));
    if (total <= 0) return null;

    const entry = (item.assignedEmployees || []).find((ae) => ae.employeeId === employeeCode);
    const paidRaw = parseFloat(entry?.paidAmount ?? item.paidAmount ?? 0) || 0;
    const paid = roundMoney(Math.min(paidRaw, total));

    const createdKey = toDateKey(item.createdAt);
    return {
        id: String(item._id),
        code: item.fineId || 'Fine',
        type: item.fineType || item.subCategory || item.category || 'Fine',
        total,
        paid,
        outstanding: Math.max(0, roundMoney(total - paid)),
        status: item.fineStatus || '',
        dateLabel: formatDayMonthYear(createdKey),
    };
}

function mapUtilityExcess(bills) {
    let outstanding = 0;
    let latest = null;
    for (const bill of bills || []) {
        const amount = Number(bill?.employeePortionOutstanding) || 0;
        if (amount <= 0.009) continue;
        outstanding += amount;
        if (!latest) latest = bill;
    }
    return {
        outstanding: roundMoney(outstanding),
        utilityType: String(latest?.utilityType || '').trim(),
        billMonth: String(latest?.billMonth || '').trim(),
        billMonthLabel: formatMonthYear(String(latest?.billMonth || '').trim()),
    };
}

function mapUtilityItems(bills) {
    return (bills || [])
        .map((bill) => {
            const amount = roundMoney(Number(bill?.employeePortionOutstanding) || 0);
            const month = String(bill?.billMonth || '').trim();
            return {
                id: String(bill._id),
                utilityType: String(bill?.utilityType || '').trim(),
                billMonth: month,
                billMonthLabel: formatMonthYear(month),
                amount,
                status: 'Not Paid',
            };
        })
        .filter((row) => row.amount > 0.009);
}

/**
 * GET /api/Leave/employees/:id/attendance-profile/access
 */
export async function getEmployeeAttendanceProfileAccess(req, res) {
    try {
        const id = String(req.params.id || '').trim();
        if (!mongoose.Types.ObjectId.isValid(id)) {
            return res.status(400).json({ message: 'Invalid employee id.' });
        }
        const allowed = await canAccessEmployeeAttendanceProfile(req, id);
        return res.status(200).json({ canAccess: allowed });
    } catch (error) {
        console.error('[getEmployeeAttendanceProfileAccess]', error);
        return res.status(500).json({ message: error.message || 'Failed to check access.' });
    }
}

/**
 * GET /api/Leave/employees/:id/month-pay?month=YYYY-MM
 * Same slip figures and running total for every account that can open this employee.
 */
export async function getEmployeeMonthPay(req, res) {
    try {
        if (mongoose.connection.readyState !== 1) {
            return res.status(503).json({ message: 'Database not connected.' });
        }

        const id = String(req.params.id || '').trim();
        if (!mongoose.Types.ObjectId.isValid(id)) {
            return res.status(400).json({ message: 'Invalid employee id.' });
        }

        const allowed = await canAccessEmployeeAttendanceProfile(req, id);
        if (!allowed) {
            return res.status(403).json({ message: 'Only HR or the primary reportee can view this profile.' });
        }

        const employee = await EmployeeBasic.findById(id)
            .select('_id employeeId dateOfJoining joiningDate')
            .lean();
        if (!employee || isCompanyShellEmployee(employee)) {
            return res.status(404).json({ message: 'Employee not found.' });
        }

        const payload = await loadEmployeeMonthPayFigures(employee, req.query.month || req.query.monthKey);
        if (!payload.monthKey) {
            return res.status(400).json({ message: 'Salary month is required.' });
        }
        return res.json(payload);
    } catch (error) {
        const status = error instanceof SalarySlipError ? error.statusCode : 500;
        console.error('[getEmployeeMonthPay]', error);
        return res.status(status).json({ message: error.message || 'Failed to load month pay.' });
    }
}

/**
 * GET /api/Leave/employees/:id/attendance-profile
 */
export async function getEmployeeAttendanceProfile(req, res) {
    try {
        if (mongoose.connection.readyState !== 1) {
            return res.status(503).json({ message: 'Database not connected.' });
        }

        const id = String(req.params.id || '').trim();
        if (!mongoose.Types.ObjectId.isValid(id)) {
            return res.status(400).json({ message: 'Invalid employee id.' });
        }

        const allowed = await canAccessEmployeeAttendanceProfile(req, id);
        if (!allowed) {
            return res.status(403).json({ message: 'Only HR or the primary reportee can view this profile.' });
        }

        const dubai = getZonedParts(new Date(), getScheduledEmailTimeZone());
        const year = Number(req.query.year) || dubai.year;
        const from = `${year}-01-01`;
        const to = `${year}-12-31`;
        const todayKey = `${dubai.year}-${String(dubai.month).padStart(2, '0')}-${String(dubai.day).padStart(2, '0')}`;

        const employee = await EmployeeBasic.findById(id)
            .select(
                '_id employeeId firstName lastName staffType profilePicture salary salaryDetails dateOfJoining joiningDate designation role department status profileStatus primaryReportee attendanceAccountStatus attendanceSuspension workLocation workingFromCountry workingFromCountryCode salaryCurrency workTimeZone',
            )
            .populate('primaryReportee', 'firstName lastName employeeId')
            .lean();
        if (!employee || isCompanyShellEmployee(employee)) {
            return res.status(404).json({ message: 'Employee not found.' });
        }

        const employeeMongoId = String(employee._id);
        const employeeCode = String(employee.employeeId || '').trim();
        const utilityCodePattern = employeeCode
            ? new RegExp(`^${employeeCode.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i')
            : null;
        const staffType = normalizeStaffTypeKey(employee.staffType) || 'office';

        const [records, loans, rewards, fines, assets, personal, policy, offSet, nextBirthday, salaryDoc, utilityBills, historicalProfile, requestRows] =
            await Promise.all([
            Attendance.find({ employeeMongoId, date: { $gte: from, $lte: to } })
                .select(
                    'date statusKey statusLabel reason timeIn timeOut flexibleFromOtDate attachmentName attachmentKey leavePayType leaveDayFraction leaveRequestDayPart leaveRequestSession leaveDeductionTimes leaveRequestReason leaveRequestStatus requestedStatusKey requestedStatusLabel previousStatusKey leaveRequestKind leaveRequestGroupId leaveRequestFromDate leaveRequestToDate leaveRequestedAt leaveRequestTimeOut hourAdjustStatus hourAdjustKind hourAdjustMode hoursTaken hoursMax hoursApproved deductionWaived',
                )
                .sort({ date: -1 })
                .lean(),
            Loan.find({
                $or: [{ employeeObjectId: employee._id }, { employeeId: employeeCode }],
                status: { $ne: 'Draft' },
            })
                .select('type loanId amount paidAmount repaidAmount duration originalDuration reason status approvalStatus createdAt')
                .sort({ createdAt: -1 })
                .limit(20)
                .lean(),
            Reward.find({ employeeId: employeeCode, rewardStatus: { $ne: 'Draft' } })
                .select('rewardId rewardType amount rewardStatus approvalStatus awardedDate createdAt')
                .sort({ createdAt: -1 })
                .limit(20)
                .lean(),
            Fine.find({ 'assignedEmployees.employeeId': employeeCode, fineStatus: { $ne: 'Draft' } })
                .select(
                    'fineId fineType fineStatus responsibleFor fineAmount totalFineAmount employeeAmount companyAmount serviceCharge discount isGroupView assignedEmployees paidAmount createdAt',
                )
                .sort({ createdAt: -1 })
                .limit(20)
                .lean(),
            AssetItem.find({
                assignedTo: employee._id,
                status: { $nin: ['Draft', 'Rejected', 'Returned', 'End of Life', 'Unassigned'] },
            })
                .select('assetId name status plateNumber')
                .sort({ updatedAt: -1 })
                .limit(30)
                .lean(),
            EmployeePersonal.findOne({ employeeId: employeeCode }).select('dateOfBirth').lean(),
            resolveEmployeePayrollPolicy(employee),
            loadOffDateSet({ staffType, from, to }),
            findNextBirthday(dubai),
            EmployeeSalary.findOne({ employeeId: employeeCode })
                .select(
                    '-offerLetter.data -salaryHistory.attachment.data -salaryHistory.offerLetter.data -salaryHistory.attachment.url -salaryHistory.offerLetter.url',
                )
                .lean(),
            UtilityBillPayment.find({
                status: { $in: ['Approved', 'Paid'] },
                $or: [
                    ...(utilityCodePattern
                        ? [
                            { payByEmployeeId: utilityCodePattern },
                            { 'zohoLineItems.payByEmployeeId': utilityCodePattern },
                        ]
                        : []),
                    { payByEmployeeId: employeeMongoId },
                    { 'zohoLineItems.payByEmployeeId': employeeMongoId },
                ],
            })
                .select(
                    'utilityType billMonth employeePayAmount payByEmployeeId paymentBy status createdAt zohoLineItems.payByEmployeeId zohoLineItems.amount billNumber accountNo',
                )
                .sort({ billMonth: -1, createdAt: -1 })
                .limit(30)
                .lean(),
            loadHistoricalLeaveProfile(employeeCode),
            Attendance.find({
                employeeMongoId,
                leaveRequestStatus: { $in: ['pending', 'approved', 'rejected'] },
                leaveRequestKind: { $in: [...APPLIED_LEAVE_REQUEST_KINDS] },
                $or: [
                    { date: { $gte: from, $lte: to } },
                    { leaveRequestFromDate: { $gte: from, $lte: to } },
                    { leaveRequestToDate: { $gte: from, $lte: to } },
                ],
            })
                .select(
                    'date statusKey leaveRequestStatus requestedStatusKey previousStatusKey leaveRequestKind leaveRequestGroupId leaveRequestFromDate leaveRequestToDate leaveRequestDayPart leaveDeductionTimes leaveRequestedAt',
                )
                .lean()
                .maxTimeMS(12000),
        ]);

        const processingVisibility = await loadEnrolledLeaveVisibilityByMongoId([employee]);
        const processingStart = attendanceRegisteredFrom(
            processingVisibility.get(employeeMongoId) || '',
            historicalProfile?.contractJoiningDate || employee.dateOfJoining || employee.joiningDate,
        ) || processingVisibility.get(employeeMongoId) || '';
        const attendanceRows = (records || []).filter((row) =>
            keepAttendanceForProcessingStart(row, processingStart),
        );

        const counts = {
            on_leave: 0,
            sick_leave: 0,
            compoff_leave: 0,
            authorized_leave: 0,
            unauthorized_leave: 0,
            late_arrived: 0,
            early_go: 0,
            mispunch: 0,
            on_office: 0,
            work_from_home: 0,
            authorized_leave_paid: 0,
            authorized_leave_unpaid: 0,
        };

        const events = [];
        const appliedCounts = emptyAppliedCounts();
        const appliedGroups = new Set();
        const requestStats = tallyRequestStats(requestRows, { from, to });
        let lastAnnualLeaveDate = '';

        for (const row of attendanceRows) {
            const storedKey = String(row.statusKey || '').trim();
            const key = leaveStatusKeyForCount(row);
            const nextDayCompOff = key === 'compoff_leave' && storedKey !== 'compoff_leave';
            if (counts[key] != null) counts[key] += 1;
            if (key === 'authorized_leave') {
                counts.authorized_leave_unpaid += 1;
            }
            if (key === 'on_leave' && row.date > lastAnnualLeaveDate) {
                lastAnnualLeaveDate = row.date;
            }
            if (isAppliedLeaveRequest(row) && String(row.leaveRequestStatus || '').trim() === 'pending') {
                const appliedKey = requestedCountKey(row);
                const groupId =
                    String(row.leaveRequestGroupId || '').trim() ||
                    `${row.date}-${appliedKey || key}`;
                if (appliedKey && !appliedGroups.has(groupId)) {
                    appliedGroups.add(groupId);
                    appliedCounts[appliedKey] += LEAVE_DAY_BUCKETS.has(appliedKey)
                        ? leaveRequestDayCount(row, from, to)
                        : 1;
                }
            }
            if (LEAVE_STATUS_KEYS.has(key)) {
                events.push({
                    id: `${row.date}-${key}`,
                    date: row.date,
                    statusKey: key,
                    statusLabel: nextDayCompOff
                        ? 'Comp Off Leave'
                        : key === 'authorized_leave'
                          ? 'Authorized Leave'
                          : row.statusLabel || STATUS_LABELS[key] || key,
                    reason: nextDayCompOff
                        ? String(row.reason || '').trim() || 'Next day attendance'
                        : String(row.reason || row.leaveRequestReason || '').trim(),
                    attachmentName: String(row.attachmentName || '').trim(),
                    leavePayType: key === 'authorized_leave' ? 'unpaid' : String(row.leavePayType || '').trim(),
                    timeIn: String(row.timeIn || '').trim(),
                    timeOut: String(row.timeOut || '').trim(),
                    leaveDayFraction: Number(row.leaveDayFraction) || 0,
                    leaveRequestDayPart: String(row.leaveRequestDayPart || '').trim(),
                    leaveDeductionTimes: Number(row.leaveDeductionTimes) || 0,
                    leaveRequestFromDate: String(row.leaveRequestFromDate || '').trim(),
                    leaveRequestToDate: String(row.leaveRequestToDate || '').trim(),
                    leaveRequestGroupId: String(row.leaveRequestGroupId || '').trim(),
                    leaveRequestStatus: String(row.leaveRequestStatus || '').trim(),
                    requestedStatusKey: String(row.requestedStatusKey || '').trim(),
                });
            }
        }

        const overlay = overlayHistoricalLeave(historicalProfile, {
            from,
            to,
            includeCountOnly: true,
        });
        const existingEventDates = new Set(events.map((event) => `${event.date}|${event.statusKey}`));
        for (const row of overlay.calendarRecords) {
            const key = `${row.date}|${row.statusKey}`;
            if (existingEventDates.has(key)) continue;
            existingEventDates.add(key);
            events.push({
                id: row._id,
                date: row.date,
                statusKey: row.statusKey,
                statusLabel: row.statusLabel || STATUS_LABELS[row.statusKey] || row.statusKey,
                reason: String(row.reason || 'Salary enrollment').trim(),
                attachmentName: '',
                leavePayType: '',
                historical: true,
            });
        }
        const fileByDate = new Map();
        for (const row of attendanceRows) {
            const key = String(row.attachmentKey || '').trim();
            if (key) fileByDate.set(String(row.date || ''), key);
        }
        await Promise.all(events.map(async (event) => {
            const key = fileByDate.get(String(event.date || ''));
            if (!key) return;
            event.attachmentUrl = (await signOrKeepAttachmentUrl(key)) || '';
        }));
        Object.assign(counts, applyOverlayCounts(counts, overlay.extraCounts));
        lastAnnualLeaveDate = lastOverlayAnnualLeaveDate(overlay.entries, lastAnnualLeaveDate);

        const leaveCycle = await loadCurrentLeaveCycleEligibility({
            employee,
            profile: historicalProfile,
            policy,
            attendanceRecords: attendanceRows,
        });
        lastAnnualLeaveDate = laterDateKey(lastAnnualLeaveDate, leaveCycle.lastAnnualLeaveEnd);

        const yearPresentDays =
            counts.on_office +
            counts.work_from_home +
            counts.late_arrived +
            counts.early_go +
            counts.mispunch;
        const enrollPresentDays = Number(leaveCycle.presentDays);
        const presentDays = Number.isFinite(enrollPresentDays) ? enrollPresentDays : yearPresentDays;

        const pieFrom = leaveCycle.cycleStart || lastAnnualLeaveDate || from;
        const pieTo = todayKey > to ? to : todayKey;
        const periodDays = daysBetweenInclusive(pieFrom, pieTo);

        const periodRecords = attendanceRows.filter((r) => r.date >= pieFrom && r.date <= pieTo);
        let periodPresent = 0;
        let periodAnnual = 0;
        let periodOtherLeave = 0;
        for (const row of periodRecords) {
            const key = String(row.statusKey || '');
            if (['on_office', 'work_from_home', 'late_arrived', 'early_go', 'mispunch'].includes(key)) {
                periodPresent += 1;
            } else if (key === 'on_leave') periodAnnual += 1;
            else if (LEAVE_STATUS_KEYS.has(key)) periodOtherLeave += 1;
        }
        let periodRest = Math.max(0, periodDays - periodPresent - periodAnnual - periodOtherLeave);

        const entitlements = leavePolicyEntitlements(policy);
        const lastHolidayEnd = leaveCycle.lastAnnualLeaveEnd || lastAnnualLeaveDate;
        const cycleBounds = sickCycleBounds({
            lastAnnualLeaveEnd: lastHolidayEnd,
        });
        const nextHolidayStart =
            [...attendanceRows, ...(overlay.calendarRecords || [])]
                .filter(
                    (row) =>
                        String(row.statusKey || '') === 'on_leave' &&
                        (!lastHolidayEnd || String(row.date || '') > lastHolidayEnd),
                )
                .map((row) => String(row.date || '').trim())
                .filter(Boolean)
                .sort()[0] || '';
        let priorCycleRecords = [];
        if (cycleBounds.start && cycleBounds.start < from) {
            const priorTo = shiftDateKey(from, -1);
            const priorOverlay = overlayHistoricalLeave(historicalProfile, {
                from: cycleBounds.start,
                to: priorTo,
                includeCountOnly: false,
            });
            priorCycleRecords = await Attendance.find({
                employeeMongoId,
                date: { $gte: cycleBounds.start, $lt: from },
                statusKey: { $in: [...LEAVE_STATUS_KEYS] },
            })
                .select('date statusKey reason timeIn timeOut leaveRequestStatus requestedStatusKey leaveRequestGroupId')
                .lean()
                .maxTimeMS(12000);
            priorCycleRecords = [
                ...(priorCycleRecords || []).filter((row) =>
                    keepAttendanceForProcessingStart(row, processingStart),
                ),
                ...(priorOverlay.calendarRecords || []),
            ];
        }
        const balanceByDate = new Map();
        for (const row of [
            ...priorCycleRecords,
            ...attendanceRows,
            ...(overlay.calendarRecords || []).filter((row) => LEAVE_STATUS_KEYS.has(String(row.statusKey || ''))),
        ]) {
            const date = String(row?.date || '').trim();
            if (!date || balanceByDate.has(date)) continue;
            balanceByDate.set(date, row);
        }
        const takenThrough = shiftDateKey(todayKey, -1);
        const { types: rawLeaveBalances, sandwichRows, overflowSickDates } = buildLeaveBalances({
            records: [...balanceByDate.values()],
            entitlements,
            offSet,
            from,
            to,
            lastAnnualLeaveEnd: lastHolidayEnd,
            nextAnnualLeaveStart: nextHolidayStart,
            takenThrough,
        });
        const countOnlyExtra = {};
        for (const entry of overlay.entries || []) {
            if (!entry?.countOnly) continue;
            const key = String(entry.statusKey || '');
            if (key === 'sick_leave') continue;
            countOnlyExtra[key] = (Number(countOnlyExtra[key]) || 0) + (Number(entry.days) || 0);
        }
        const leaveBalances = applyOverlayCountsToBalances(rawLeaveBalances, countOnlyExtra);
        const enrollUsed = leaveCycle.usedElapsed || leaveCycle.used || {};
        const enrollAttendance = leaveCycle.attendance || {};
        const cycleRequiredDays =
            Number(leaveCycle.requiredPresentDays) ||
            Number(entitlements.requiredPresentDays) ||
            Number(leaveCycle.remainingDays || 0) + Number(leaveCycle.eligibleDays || 0);
        const cycleTowardDays = Number(leaveCycle.eligibleDays) || 0;
        const cycleCompleted = Number(leaveCycle.completedCycles) || 0;
        // Still filling this 300-day stretch (e.g. 139 / 300) — do not grant 30 days.
        const annualGrantUnlocked =
            cycleCompleted > 0 && !(cycleRequiredDays > 0 && cycleTowardDays > 0 && cycleTowardDays < cycleRequiredDays);
        const annualEligible = annualGrantUnlocked;
        const yearUsedThrough = year > dubai.year
            ? shiftDateKey(`${year}-01-01`, -1)
            : year < dubai.year
              ? `${year}-12-31`
              : takenThrough;
        const yearCard = buildAttendanceYearCard({
            year,
            profile: historicalProfile,
            attendanceRecords: attendanceRows,
            annualUnlocked: annualGrantUnlocked,
            annualGrant: Number(entitlements.annualAllowedDays) || 0,
            sickAllowed:
                entitlements.sickAllowedDays != null && entitlements.sickAllowedDays !== ''
                    ? Number(entitlements.sickAllowedDays) || 0
                    : Number(entitlements.allowedSickLeaveDaysPerYear) || 0,
            requestStats,
            throughDate: yearUsedThrough,
        });
        for (const statusKey of [
            'on_leave',
            'sick_leave',
            'authorized_leave',
            'unauthorized_leave',
            'compoff_leave',
        ]) {
            const row = leaveBalances[statusKey];
            if (!row) continue;
            const taken =
                statusKey === 'compoff_leave'
                    ? Number(counts.compoff_leave) || 0
                    : statusKey === 'sick_leave' || statusKey === 'authorized_leave'
                      ? Number(row.taken) || 0
                      : Number(enrollUsed[statusKey]) || Number(row.taken) || 0;
            const allowed =
                statusKey === 'on_leave' && !annualEligible
                    ? 0
                    : row.allowed != null
                      ? row.allowed
                      : statusKey === 'sick_leave'
                        ? entitlements.sickAllowedDays
                        : statusKey === 'on_leave'
                          ? entitlements.annualAllowedDays
                          : null;
            const multiplier = Number(row.multiplier) || 1;
            leaveBalances[statusKey] = {
                ...row,
                taken,
                allowed,
                remaining: allowed == null ? null : Math.max(0, Number(allowed) - taken),
                deductionDays: Number((taken * multiplier).toFixed(2)),
            };
        }
        const overflowSet = new Set(overflowSickDates || []);
        for (const extra of sandwichRows) {
            if (counts[extra.statusKey] != null) counts[extra.statusKey] += 1;
            events.push({
                id: `sandwich-${extra.date}-${extra.statusKey}`,
                date: extra.date,
                statusKey: extra.statusKey,
                statusLabel: `${STATUS_LABELS[extra.statusKey] || extra.statusKey} (sandwich)`,
                reason:
                    extra.statusKey === 'authorized_leave' && overflowSet.has(extra.date)
                        ? 'Counted as authorized leave after sick leave allowance was used'
                        : 'Counted under sandwich leave salary policy',
                attachmentName: '',
                leavePayType: '',
                sandwich: true,
            });
            if (extra.date >= pieFrom && extra.date <= pieTo) {
                if (extra.statusKey === 'on_leave') periodAnnual += 1;
                else periodOtherLeave += 1;
                periodRest = Math.max(0, periodRest - 1);
            }
        }
        for (const event of events) {
            if (event.statusKey !== 'sick_leave' || !overflowSet.has(event.date) || event.sandwich) continue;
            if (counts.sick_leave > 0) counts.sick_leave -= 1;
            counts.authorized_leave += 1;
            event.statusKey = 'authorized_leave';
            event.statusLabel = 'Authorized leave (sick allowance used)';
            event.reason = event.reason
                ? `${event.reason} · Converted after sick leave allowance`
                : 'Converted from sick leave after the allowance from last annual leave was used';
        }
        const requiredPresentDays = leaveCycle.requiredPresentDays || entitlements.requiredPresentDays;
        const airTicketRequiredDays = leaveCycle.airTicketRequiredDays || entitlements.airTicketRequiredDays;
        const sickRemaining = leaveBalances.sick_leave?.remaining;
        const joinKey = toDateKey(employee.dateOfJoining || employee.joiningDate);
        const dobKey = toDateKey(personal?.dateOfBirth);
        const isActive =
            String(employee.status || '') !== 'Left User' &&
            String(employee.profileStatus || '').toLowerCase() !== 'inactive';
        const reportsTo = employeeName(employee.primaryReportee);

        const loanItems = (loans || []).filter((l) => l.type === 'Loan' && loanIsVisibleToEmployee(l));
        const advanceItems = (loans || []).filter((l) => l.type === 'Advance' && loanIsVisibleToEmployee(l));
        const approvedRewards = (rewards || []).filter((r) => rewardIsVisibleToEmployee(r));
        const approvedFines = (fines || []).filter((f) => fineIsVisibleToEmployee(f, employeeCode));
        const approvedUtilityBills = (utilityBills || []).filter((bill) => utilityBillIsVisibleToEmployee(bill));
        const utilityContext = await loadUtilityPortionContext(
            [employeeCode, employeeMongoId],
            approvedUtilityBills,
        );
        for (const bill of approvedUtilityBills) {
            const billId = String(bill._id || '');
            bill.employeePortionOutstanding = unpaidEmployeePortionOnSalaryMonth({
                bill,
                employeeIds: utilityContext.employeeIds,
                payments: utilityContext.payments,
                partyExpense: utilityContext.expenseByBill.get(billId) || null,
                payrollZohoMonths: utilityContext.payrollZohoMonths,
                zohoExpenseMatched: utilityContext.zohoMatched.has(billId),
            });
        }
        const salary = pickSalary(salaryDoc);
        const increment = pickLatestIncrement(salaryDoc?.salaryHistory);
        const utility = mapUtilityExcess(approvedUtilityBills);
        const prepParty = employeeCode
            ? {
                  $or: [{ employeeMongoId }, { employeeId: employeeCode }],
              }
            : { employeeMongoId };
        const [prepAttendance, prepChanges, hrHod] = await Promise.all([
            Attendance.find({
                $and: [
                    prepParty,
                    {
                        $or: [
                            { leaveRequestStatus: 'pending' },
                            { hourAdjustStatus: 'pending' },
                            { flexibleOtStatus: 'pending' },
                        ],
                    },
                ],
            })
                .select(
                    'date employeeMongoId employeeName leaveRequestStatus requestedStatusKey leaveRequestKind leaveRequestGroupId leaveRequestFromDate leaveRequestToDate leaveRequestedAt hourAdjustStatus hoursApproved flexibleOtStatus flexibleOtApprovedHours createdAt',
                )
                .lean()
                .maxTimeMS(12000),
            AttendanceChangeRequest.find({
                ...prepParty,
                stage: { $in: ATTENDANCE_CHANGE_OPEN_STAGES },
            })
                .select(
                    'date employeeMongoId stage action proposed previous requestedByName reporteeName hrName staffType createdAt',
                )
                .lean()
                .maxTimeMS(8000),
            getDepartmentHOD('hr').catch(() => null),
        ]);
        const pendingHrRequests = buildSalaryPreparationPending({
            attendanceRows: prepAttendance,
            changeRows: prepChanges,
            reportsTo,
            hrName: employeeName(hrHod),
            staffType,
            todayKey,
            yearFrom: from,
            yearTo: to,
        });
        const moneyWaiting = (value) => {
            const status = String(value || '').trim();
            if (!status || /draft|reject|cancel/i.test(status)) return '';
            return /pending/i.test(status) ? status : '';
        };
        const waitingParty = (status) => {
            if (/accounts|payment/i.test(status)) return 'Accounts';
            if (/authorization/i.test(status)) return 'Authorization';
            return 'HR';
        };
        const pushMoneyPending = (row) => {
            const createdKey = toDateKey(row.createdAt);
            pendingHrRequests.push({
                id: row.id,
                title: row.title,
                subtitle: row.subtitle,
                appliedKey: row.appliedKey,
                status: row.status,
                owner: waitingParty(row.status),
                fromDate: createdKey,
                toDate: createdKey,
                dateKey: createdKey,
                dateLabel: formatDayMonthYear(createdKey),
                badge: daysAgoLabel(createdKey, todayKey),
                daysAgo: daysAgoCount(createdKey, todayKey),
                spanAllMonths: true,
                href: row.href,
            });
        };
        for (const item of loans || []) {
            const status = moneyWaiting(item.approvalStatus) || moneyWaiting(item.status);
            if (!status) continue;
            const kind = item.type === 'Advance' ? 'Advance' : 'Loan';
            pushMoneyPending({
                id: `${kind.toLowerCase()}-${item._id}`,
                title: `${kind} request`,
                subtitle: item.loanId || kind,
                appliedKey: kind.toLowerCase(),
                status,
                href: `/HRM/LoanAndAdvance/${item._id}`,
                createdAt: item.createdAt,
            });
        }
        for (const item of rewards || []) {
            const status = moneyWaiting(item.rewardStatus) || moneyWaiting(item.approvalStatus);
            if (!status) continue;
            pushMoneyPending({
                id: `reward-${item._id}`,
                title: 'Reward request',
                subtitle: [item.rewardId, item.rewardType].filter(Boolean).join(' · ') || 'Reward',
                appliedKey: 'reward',
                status,
                href: `/HRM/Reward/${item._id}`,
                createdAt: item.createdAt,
            });
        }
        for (const item of fines || []) {
            const assignee = (item.assignedEmployees || []).find((entry) => entry.employeeId === employeeCode);
            const status = moneyWaiting(item.fineStatus) || moneyWaiting(assignee?.approvalStatus);
            if (!status) continue;
            pushMoneyPending({
                id: `fine-${item._id}`,
                title: 'Fine request',
                subtitle: [item.fineId, item.fineType].filter(Boolean).join(' · ') || 'Fine',
                appliedKey: 'fine',
                status,
                href: `/HRM/Fine/${item._id}`,
                createdAt: item.createdAt,
            });
        }
        for (const bill of utilityBills || []) {
            const status = String(bill.status || '');
            if (status !== 'Pending HR' && status !== 'Pending Accounts') continue;
            const createdKey = toDateKey(bill.createdAt);
            pendingHrRequests.push({
                id: `utility-${bill._id}`,
                title: 'Utility bill clarification',
                subtitle: [bill.utilityType, formatMonthYear(String(bill.billMonth || '').trim())]
                    .filter(Boolean)
                    .join(' - ') || 'Utility bill',
                appliedKey: 'utility',
                dateLabel: formatDayMonthYear(createdKey),
                badge: daysAgoLabel(createdKey, todayKey),
                daysAgo: daysAgoCount(createdKey, todayKey),
            });
        }
        const employeeTasks = await listProfileEmployeeTasks({
            employeeId: employeeMongoId,
            employeeCode,
            employeeName: employeeName(employee),
            limit: 200,
        });
        const viewer = await resolveViewerEmployee(req);
        const ownView = Boolean(viewer?._id) && String(viewer._id) === String(employeeMongoId);
        const seenLeave = new Set(
            pendingHrRequests.map((row) => `${row.fromDate || ''}|${row.toDate || ''}|${String(row.title || '').toLowerCase()}`),
        );
        const extraLeave = [];
        for (const card of employeeTasks.leaveCards || []) {
            // Salary preparation belongs to the employee the leave is for.
            // The person who filed it, and anyone it was reassigned to, do not get it on their profile.
            if (card.reassigned || !card.ownRequest) continue;
            if (!leaveCardMatchesOpenRequest(card, {
                attendanceRows: prepAttendance,
                changeRows: prepChanges,
            })) continue;
            const requestId = String(card.requestId || '').trim();
            const sameRequest = requestId && pendingHrRequests.some((row) => {
                const id = String(row.id || '');
                return id === `leave-${requestId}` || id === `leave-task-${requestId}`;
            });
            const sameDates = card.fromDate && pendingHrRequests.some((row) =>
                String(row.id || '').startsWith('leave') &&
                row.fromDate === card.fromDate &&
                row.toDate === card.toDate,
            );
            if (sameRequest || sameDates) continue;
            const key = `${card.fromDate || ''}|${card.toDate || ''}|${String(card.title || '').toLowerCase()}`;
            if (seenLeave.has(key)) continue;
            seenLeave.add(key);
            extraLeave.push(card);
        }
        if (extraLeave.length) pendingHrRequests.unshift(...extraLeave);
        const salaryPending = pendingHrRequests;
        const workTasks = employeeTasks.tasks;
        const rawPhoto = employee.profilePicture || '';
        const profilePicture = rawPhoto.startsWith('data:')
            ? rawPhoto
            : (await signOrKeepAttachmentUrl(rawPhoto)) || rawPhoto;
        const attendanceSuspending = isAttendanceSuspendedOn(employee, todayKey);
        const displayEvents = overlaySuspendedAttendance(events, employee, from, to).map((row) => {
            if (String(row?.statusKey || '') !== 'suspended') return row;
            return {
                id: `${row.date}-suspended`,
                date: row.date,
                statusKey: 'suspended',
                statusLabel: 'Suspended',
                reason: row.reason || 'Attendance suspended',
                attachmentName: '',
                leavePayType: '',
                historical: false,
            };
        });

        return res.status(200).json({
            year,
            employee: {
                _id: employeeMongoId,
                employeeId: employeeCode,
                name: employeeName(employee),
                staffType,
                profilePicture,
                designation: String(employee.designation || employee.role || '').trim(),
                department: String(employee.department || '').trim(),
                status: String(employee.status || '').trim(),
                profileStatus: String(employee.profileStatus || '').trim(),
                isActive,
                attendanceSuspending,
                attendanceAccountStatus: String(employee.attendanceAccountStatus || 'active'),
                attendanceSuspension: employee.attendanceSuspension || null,
                dateOfJoining: joinKey,
                salaryProcessingStart: attendanceRegisteredFrom(
                    processingStart,
                    historicalProfile?.contractJoiningDate || joinKey,
                ) || '',
                dateOfBirth: dobKey,
                birthdayLabel: formatDayMonthLong(dobKey),
                yearsOfServiceLabel: yearsOfServiceLabel(joinKey, dubai),
                reportsTo,
                reportsToEmployeeId: String(employee.primaryReportee?.employeeId || '').trim(),
                ...payLocationFromEmployee({
                    workLocation: employee.workLocation || salaryDoc?.workLocation,
                    workingFromCountry: employee.workingFromCountry || salaryDoc?.workingFromCountry,
                    workingFromCountryCode: employee.workingFromCountryCode || salaryDoc?.workingFromCountryCode,
                    salaryCurrency: employee.salaryCurrency || salaryDoc?.salaryCurrency,
                    workTimeZone: employee.workTimeZone || salaryDoc?.workTimeZone,
                }),
            },
            nextBirthday,
            summary: {
                presentDays,
                yearPresentDays,
                historicalWorkingDays: Number(leaveCycle.historicalWorkingDays) || 0,
                liveWorkingDays: Number(leaveCycle.liveWorkingDays) || 0,
                absentDays:
                    Number(enrollAttendance.absent) ||
                    (Number(enrollUsed.on_leave) || 0) +
                        (Number(enrollUsed.sick_leave) || 0) +
                        (Number(enrollUsed.authorized_leave) || 0) +
                        (Number(enrollUsed.unauthorized_leave) || 0) +
                        (Number(enrollUsed.compoff_leave) || 0),
                enrollAttendance: {
                    office: Number(enrollAttendance.office) || presentDays,
                    wfh: Number(enrollAttendance.wfh) || 0,
                    absent:
                        Number(enrollAttendance.absent) ||
                        (Number(enrollUsed.on_leave) || 0) +
                            (Number(enrollUsed.sick_leave) || 0) +
                            (Number(enrollUsed.authorized_leave) || 0) +
                            (Number(enrollUsed.unauthorized_leave) || 0) +
                            (Number(enrollUsed.compoff_leave) || 0),
                    late: Number(enrollAttendance.late) || 0,
                    early: Number(enrollAttendance.early) || 0,
                    mispunch: Number(enrollAttendance.mispunch) || 0,
                },
                counts,
                appliedCounts,
                requestStats,
                yearCard,
                lastAnnualLeaveDate,
            },
            annualLeave: {
                eligible: annualEligible,
                leaveEligible: annualEligible,
                grantUnlocked: annualGrantUnlocked,
                grantDays: annualGrantUnlocked ? entitlements.annualAllowedDays || 0 : 0,
                completedCycles: cycleCompleted,
                presentDays: leaveCycle.eligibleDays,
                requiredPresentDays,
                eligibleDays: leaveCycle.eligibleDays,
                leaveSalaryDays: leaveCycle.leaveSalaryDays,
                remainingDays: leaveCycle.remainingDays,
                sickDays: leaveBalances.sick_leave?.allowed,
                sickRemaining,
                sickEnabled: entitlements.sickEnabled,
                airTicketEligible: leaveCycle.airTicketEligible,
                airTicketRequiredDays,
                lastAnnualLeaveDate: leaveCycle.lastAnnualLeaveEnd || lastAnnualLeaveDate,
                cycleStart: leaveCycle.cycleStart,
                period: 'year',
                pieFrom,
                pieTo,
                pie: [
                    { key: 'present', label: 'Present', value: periodPresent, color: '#22C55E' },
                    { key: 'annual', label: 'Annual leave', value: periodAnnual, color: '#6366F1' },
                    { key: 'other_leave', label: 'Other leave', value: periodOtherLeave, color: '#F59E0B' },
                    { key: 'other', label: 'Other / off', value: periodRest, color: '#CBD5E1' },
                ].filter((s) => s.value > 0),
            },
            leaveBalances,
            leavePolicy: {
                annualAllowedDays: entitlements.annualAllowedDays,
                annualPeriod: entitlements.annualPeriod || 'year',
                sickEnabled: entitlements.sickEnabled,
                sickAllowedDays: entitlements.sickAllowedDays,
                allowedSickLeaveDaysPerYear: entitlements.allowedSickLeaveDaysPerYear,
                sickPeriod: entitlements.sickPeriod,
                sandwichLeave: entitlements.sandwichLeave,
                authorizedDeductionDays: entitlements.multipliers.authorized,
                unauthorizedDeductionDays: entitlements.multipliers.unauthorized,
                leaveSalaryWorkingDays: entitlements.airTicketRequiredDays,
                lateRule: publicDeductionRule(
                    (policy?.lateInRules || [])[0] || (policy?.lateOutRules || [])[0],
                ),
                extraLateRules: (policy?.extraLateRules || []).map(publicDeductionRule).filter(Boolean),
                missedPunchRule: publicDeductionRule(policy?.missedPunchRule),
            },
            events: displayEvents,
            financial: {
                salary,
                salaryHistory: mapSalaryHistoryItems(salaryDoc?.salaryHistory),
                increment,
                increments: mapIncrementItems(salaryDoc?.salaryHistory),
                loans: loanItems.map(mapLoanFinancialItem),
                advances: advanceItems.map(mapLoanFinancialItem),
                rewards: approvedRewards.map((r) => ({
                    id: String(r._id),
                    code: r.rewardId || 'Reward',
                    type: r.rewardType || 'Reward',
                    amount: Number(r.amount) || 0,
                    status: r.rewardStatus || '',
                    dateLabel: formatMonthYear(toDateKey(r.awardedDate || r.createdAt)),
                })),
                fines: approvedFines
                    .map((f) => mapFineFinancialItem(f, employeeCode))
                    .filter(Boolean),
                utility,
                utilityItems: mapUtilityItems(approvedUtilityBills),
                assets: (assets || []).map((a) => ({
                    id: String(a._id),
                    code: a.plateNumber || a.assetId || a.name || 'Asset',
                    status: a.status || '',
                })),
            },
            requests: {
                pending: salaryPending,
                ownView,
                hrPendingCount: salaryPending.length,
                workTasks,
                workTaskPendingCount: employeeTasks.pendingCount,
                workflowActiveIndex: salaryPending.length ? 1 : 3,
                taskAging: taskAgingBuckets(salaryPending),
            },
        });
    } catch (error) {
        console.error('[getEmployeeAttendanceProfile]', error);
        return res.status(500).json({ message: error.message || 'Failed to load attendance profile.' });
    }
}

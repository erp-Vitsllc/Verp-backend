import mongoose from 'mongoose';
import Attendance from '../../models/Attendance.js';
import AttendanceChangeRequest from '../../models/AttendanceChangeRequest.js';
import { ATTENDANCE_CHANGE_OPEN_STAGES } from '../../utils/attendanceChangeApproval.js';
import DashboardAction from '../../models/DashboardAction.js';
import EmployeeBasic from '../../models/EmployeeBasic.js';
import EmployeeHubRequest from '../../models/EmployeeHubRequest.js';
import TaskManagerTask from '../../models/TaskManagerTask.js';
import {
    isCompanyShellEmployee,
    REAL_EMPLOYEE_MONGO_FILTER,
} from '../../utils/attendanceEmployeeFilters.js';
import {
    isEmployeeLeaveDateVisible,
    isLeaveEntryVisible,
    isLeaveRangeEntryVisible,
    leaveVisibilityByEmployeeId,
    loadEnrolledLeaveVisibilityByMongoId,
} from '../../utils/leaveSalaryVisibility.js';
import {
    loadHistoricalLeaveProfile,
    loadHistoricalLeaveProfilesByEmployeeId,
    overlayAttendanceRowsForEmployee,
} from '../../utils/historicalLeaveAttendanceOverlay.js';
import {
    getScheduledEmailTimeZone,
    getZonedParts,
} from '../../utils/scheduleDailyAtMidnight.js';
import { listActiveWorkLocations, normalizeStaffTypeKey } from '../../utils/workLocationHelpers.js';
import { leaveStatusKeyForCount, nextDayCompOffMatch } from '../../utils/flexibleAttendance.js';
import { decideLeaveRequestInternal } from '../attendanceController.js';
import { checkEmployeeLeaveAllowance, resolveEmployeePayrollPolicy, resolveSickOverflowStatuses } from '../../utils/employeeLeavePolicy.js';
import { hasPermission } from '../../services/permissionService.js';
import { listPendingHubInboxItems } from '../../utils/employeeHubRequestInbox.js';
import { isReqUserSystemSuperUser } from '../../utils/systemSuperUser.js';
import {
    buildAssigneeClauses,
    resolveDashboardAssigneeContext,
} from '../../utils/resolveDashboardAssigneeContext.js';
import { loadTaskManagerInboxItems } from '../../utils/taskManagerModule.js';
import { dubaiTodayKey, selectOpenLeaveBellItems } from '../../utils/leaveBellVisibility.js';
import { dismissDecidedLeaveBells } from '../../utils/dismissDecidedLeaveBells.js';
import { syncDashboardAction } from '../../utils/syncDashboard.js';
import { ensureLeaveRequestTasks } from '../../utils/ensureOpenLeaveAttendanceTasks.js';
import {
    LEAVE_DASHBOARD_REQUEST_TYPE,
    leaveDashboardRequestObjectId,
    notifyLeaveRequestApprover,
} from '../../utils/notifyLeaveDashboardRequest.js';
import { resolveFlowchartHrEmployee } from '../../utils/resolveFlowchartHrEmployee.js';
import {
    approvalWaitsOnLoggedInEmployee,
    displayedLeaveApprovalStage,
    inferLeaveApprovalStage,
    LEAVE_STAGE_HR,
    LEAVE_STAGE_REPORTEE,
    leaveApprovalPersonName,
    leaveApproverCanDecide,
    openingLeaveApprovalStage,
    TWO_STEP_LEAVE_KINDS,
} from '../../utils/leaveRequestApproval.js';
import { isRequestUserDesignatedFlowchartHr } from '../../utils/isDesignatedFlowchartHr.js';
import {
    flowchartHrMayOverrideLeaveRules,
    leaveGroupIsApproved,
} from '../../utils/flowchartHrLeaveOverride.js';
import { findInheritedTaskActions, viewerInheritsRequestAction } from '../../utils/reassigneeTaskPower.js';
import { calcWorkingDays, dateEmployeeReachesWorkingDays, dubaiDateKey, loadCurrentLeaveCycleEligibility } from '../../utils/loadLeaveTicketEntitlement.js';
import { loadGroupAnnualLeaveCap } from '../../utils/groupAnnualLeaveCap.js';
import { annualLeaveRequestBlock, loadAnnualLeaveAllowance } from '../../utils/annualLeaveAllowance.js';
import { buildAnnualLeaveCalendar, buildAnnualLeaveSelectionMessage } from '../../utils/annualLeaveCalendar.js';
import { addDays } from '../../utils/salaryHistoricalCalculations.js';
import {
    reopenApprovedLeaveRecords,
    settleFulfilledLeaveRows,
} from '../../utils/leaveRequestSettlement.js';
import { reopenExistingLeaveRequestTask } from '../../utils/reopenLeaveRequestTask.js';

const LEAVE_TRACK_KEYS = [
    'authorized_leave',
    'unauthorized_leave',
    'sick_leave',
    'compoff_leave',
    'on_leave',
];

function trackStatusKeysForLeaveType(leaveType) {
    const raw = String(leaveType || 'all').trim().toLowerCase();
    const map = {
        sick: 'sick_leave',
        sick_leave: 'sick_leave',
        authorized: 'authorized_leave',
        authorize: 'authorized_leave',
        authorized_leave: 'authorized_leave',
        unauthorized: 'unauthorized_leave',
        unauthorized_leave: 'unauthorized_leave',
        compoff: 'compoff_leave',
        comp_off: 'compoff_leave',
        'comp-off': 'compoff_leave',
        compoff_leave: 'compoff_leave',
        annual: 'on_leave',
        on_leave: 'on_leave',
    };
    const key = map[raw];
    return key ? [key] : LEAVE_TRACK_KEYS;
}

const LEAVE_TRACK_META = {
    authorized_leave: { label: 'Auth', fullLabel: 'Authorized Leave' },
    unauthorized_leave: { label: 'Unauth', fullLabel: 'Unauthorized Leave' },
    sick_leave: { label: 'Sick', fullLabel: 'Sick Leave' },
    compoff_leave: { label: 'Comp Off', fullLabel: 'Comp Off Leave' },
    on_leave: { label: 'Annual', fullLabel: 'Annual Leave' },
};

const PENDING_LEAVE_KINDS = TWO_STEP_LEAVE_KINDS;

const MONTH_LABELS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function shiftYearMonth(year, month, deltaMonths) {
    const index = Number(year) * 12 + (Number(month) - 1) + Number(deltaMonths || 0);
    const nextYear = Math.floor(index / 12);
    const nextMonth = (index % 12) + 1;
    return { year: nextYear, month: nextMonth };
}

function lastDateKeyOfMonth(year, month) {
    const lastDay = new Date(Number(year), Number(month), 0).getDate();
    return `${year}-${String(month).padStart(2, '0')}-${String(lastDay).padStart(2, '0')}`;
}

function rollingTrackWindow(dubai) {
    const endYear = Number(dubai.year);
    const endMonth = Number(dubai.month);
    const start = shiftYearMonth(endYear, endMonth, -11);
    return {
        from: `${start.year}-${String(start.month).padStart(2, '0')}-01`,
        to: lastDateKeyOfMonth(endYear, endMonth),
        startYear: start.year,
        startMonth: start.month,
        endYear,
        endMonth,
        rangeLabel: `${MONTH_LABELS[start.month - 1]} ${start.year} – ${MONTH_LABELS[endMonth - 1]} ${endYear}`,
    };
}

function monthPeriodRows(fromYear, fromMonth, toYear, toMonth) {
    const rows = [];
    let year = Number(fromYear);
    let month = Number(fromMonth);
    while (year < toYear || (year === toYear && month <= toMonth)) {
        rows.push({
            periodKey: `${year}-${String(month).padStart(2, '0')}`,
            label: MONTH_LABELS[month - 1],
        });
        const next = shiftYearMonth(year, month, 1);
        year = next.year;
        month = next.month;
        if (rows.length > 24) break;
    }
    return rows;
}

function locationGroupsForCounts(locCounts, catalog, locationLabel) {
    const seen = new Set();
    const groups = [];
    for (const loc of catalog) {
        seen.add(loc.key);
        groups.push({
            key: loc.key,
            label: loc.label || loc.key,
            total: locCounts.get(loc.key) || 0,
        });
    }
    for (const [key, total] of locCounts.entries()) {
        if (seen.has(key)) continue;
        groups.push({
            key,
            label: locationLabel.get(key) || key,
            total,
        });
    }
    return groups;
}

function teamTrackPeriodRow({ label, periodKey, monthCounts, locCounts, catalog, locationLabel, items = [] }) {
    const counts = monthCounts || {};
    return {
        month: label,
        monthKey: periodKey,
        total: Object.values(counts).reduce((sum, value) => sum + (Number(value) || 0), 0),
        groups: locationGroupsForCounts(locCounts || new Map(), catalog, locationLabel),
        items,
        authorizedLeave: counts.authorized_leave || 0,
        unauthorizedLeave: counts.unauthorized_leave || 0,
        sickLeave: counts.sick_leave || 0,
        compoffLeave: counts.compoff_leave || 0,
        annualLeave: counts.on_leave || 0,
    };
}

function addDaysToDateKey(dateKey, deltaDays) {
    const [year, month, day] = String(dateKey).split('-').map(Number);
    const dt = new Date(Date.UTC(year, month - 1, day + Number(deltaDays || 0), 12));
    const y = dt.getUTCFullYear();
    const m = String(dt.getUTCMonth() + 1).padStart(2, '0');
    const d = String(dt.getUTCDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
}

function weekStartKey(dateKey) {
    const [year, month, day] = String(dateKey).split('-').map(Number);
    const dt = new Date(Date.UTC(year, month - 1, day, 12));
    return addDaysToDateKey(dateKey, -dt.getUTCDay());
}

const WEEKDAY_SHORT = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

function weekdayIndex(dateKey) {
    const [year, month, day] = String(dateKey).split('-').map(Number);
    return new Date(Date.UTC(year, month - 1, day, 12)).getUTCDay();
}

function formatShortDay(dateKey) {
    const day = Number(String(dateKey).slice(8));
    const monthName = MONTH_LABELS[Number(String(dateKey).slice(5, 7)) - 1] || '';
    return `${day} ${monthName}`;
}

function currentWeekRangeLabel(fromKey, toKey) {
    const fromYear = String(fromKey).slice(0, 4);
    const toYear = String(toKey).slice(0, 4);
    if (fromKey === toKey) return `${formatShortDay(fromKey)} ${toYear}`;
    if (fromKey.slice(0, 7) === toKey.slice(0, 7)) {
        return `${Number(fromKey.slice(8))}–${formatShortDay(toKey)} ${toYear}`;
    }
    if (fromYear === toYear) return `${formatShortDay(fromKey)} – ${formatShortDay(toKey)}`;
    return `${formatShortDay(fromKey)} ${fromYear} – ${formatShortDay(toKey)} ${toYear}`;
}

function currentWeekDayRows(todayKey) {
    const start = weekStartKey(todayKey);
    const rows = [];
    let cursor = start;
    while (cursor <= todayKey && rows.length < 7) {
        const dayNum = Number(cursor.slice(8));
        const weekday = WEEKDAY_SHORT[weekdayIndex(cursor)] || '';
        rows.push({
            periodKey: cursor,
            label: `${weekday} ${dayNum}`,
            from: cursor,
            to: cursor,
        });
        cursor = addDaysToDateKey(cursor, 1);
    }
    return rows;
}

function monthFourWeekRows(monthKey, todayKey) {
    const [year, month] = String(monthKey).split('-').map(Number);
    if (!year || !month) return [];
    const prefix = `${year}-${String(month).padStart(2, '0')}`;
    const lastDay = Number(lastDateKeyOfMonth(year, month).slice(8));
    const spans = [
        [1, 7],
        [8, 14],
        [15, 21],
        [22, lastDay],
    ];
    return spans.map(([startDay, endDay], index) => {
        const from = `${prefix}-${String(startDay).padStart(2, '0')}`;
        const naturalTo = `${prefix}-${String(Math.min(endDay, lastDay)).padStart(2, '0')}`;
        const to = naturalTo < todayKey ? naturalTo : todayKey;
        const open = from <= to;
        return {
            periodKey: `${prefix}-W${index + 1}`,
            label: `Week ${index + 1}`,
            from: open ? from : '',
            to: open ? to : '',
        };
    });
}

function leaveTypeLabel(record) {
    const kind = String(record.leaveRequestKind || '').trim();
    const previous = String(record.previousStatusLabel || '').toLowerCase();
    if (kind === 'future_early') return 'Early Out';
    if (kind === 'future_late' || kind === 'past_late') return 'Late In';
    if (kind === 'yellow') {
        if (previous.includes('early')) return 'Early Out';
        if (previous.includes('late')) return 'Late In';
        return 'Miss Punch';
    }
    const requested = String(record.requestedStatusLabel || record.statusLabel || '').trim();
    const key = String(record.requestedStatusKey || record.statusKey || '').trim();
    const labels = {
        sick_leave: 'Sick Leave',
        on_leave: 'Annual Leave',
        authorized_leave: 'Authorize Leave',
        unauthorized_leave: 'Unauthorized Leave',
        compoff_leave: 'Comp Off Leave',
    };
    if (labels[key]) return labels[key];
    if (requested) return requested;
    return 'Leave Request';
}

function formatDisplayDate(dateKey) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(dateKey || ''))) return dateKey || '—';
    const [year, month, day] = dateKey.split('-').map(Number);
    const date = new Date(year, month - 1, day);
    return date.toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' });
}

function requestedTime(value) {
    if (!value) return 0;
    const time = new Date(value).getTime();
    return Number.isNaN(time) ? 0 : time;
}

function formatRequestedDate(value) {
    const time = requestedTime(value);
    if (!time) return '';
    const parts = getZonedParts(new Date(time));
    const month = String(parts.month).padStart(2, '0');
    const day = String(parts.day).padStart(2, '0');
    return formatDisplayDate(`${parts.year}-${month}-${day}`);
}

/** When the request was sent. Older rows only have the record's created time. */
function requestStamp(row) {
    return row?.leaveRequestedAt || row?.createdAt || null;
}

function formatEndDateLabel(record) {
    const fromDate = record.leaveRequestFromDate || record.date;
    const toDate = record.leaveRequestToDate || record.date;

    if (record.leaveRequestDayPart === 'half' || record.leaveRequestDayPart === 'quarter') {
        const name = record.leaveRequestDayPart === 'quarter' ? 'Quarter day' : 'Half day';
        const side = record.leaveRequestSession === 'pm' ? 'PM' : record.leaveRequestSession === 'am' ? 'AM' : '';
        const work = record.leaveRequestTimeIn && record.leaveRequestTimeOut
            ? `work ${record.leaveRequestTimeIn}–${record.leaveRequestTimeOut}`
            : '';
        return [name, side, work].filter(Boolean).join(' · ');
    }

    if (fromDate && toDate && fromDate !== toDate) {
        return formatDisplayDate(toDate);
    }

    if (record.leaveRequestDayPart === 'half') return 'Half day';
    if (record.leaveRequestDayPart === 'quarter') return 'Quarter day';
    return formatDisplayDate(toDate || record.date);
}

function requestStatusMeta(status) {
    const raw = String(status || 'pending').trim().toLowerCase();
    if (raw === 'approved') return { status: 'Approved', statusKey: 'approved' };
    if (raw === 'rejected') return { status: 'Rejected', statusKey: 'rejected' };
    return { status: 'Pending', statusKey: 'pending' };
}

function groupPendingRows(rows) {
    const groups = new Map();

    for (const row of rows) {
        const groupKey =
            String(row.leaveRequestGroupId || '').trim() ||
            `${row.employeeMongoId}-${row.leaveRequestFromDate || row.date}-${row.leaveRequestToDate || row.date}-${row.requestedStatusKey || ''}`;
        const meta = requestStatusMeta(row.leaveRequestStatus);

        if (!groups.has(groupKey)) {
            groups.set(groupKey, {
                id: String(row._id),
                leaveRequestGroupId: String(row.leaveRequestGroupId || '').trim(),
                attendanceIds: [],
                employeeMongoId: String(row.employeeMongoId || ''),
                employeeId: row.employeeId || '',
                name: row.employeeName || 'Employee',
                leaveType: leaveTypeLabel(row),
                startDate: formatDisplayDate(row.leaveRequestFromDate || row.date),
                endDate: formatEndDateLabel(row),
                startDateKey: row.leaveRequestFromDate || row.date,
                endDateKey: row.leaveRequestToDate || row.date,
                status: meta.status,
                statusKey: meta.statusKey,
                requestedStatusKey: row.requestedStatusKey || row.statusKey || '',
                leaveRequestKind: row.leaveRequestKind || 'leave',
                leaveApprovalStage: String(row.leaveApprovalStage || '').trim(),
                annualLeaveNotEligible: Boolean(row.annualLeaveNotEligible),
                reason: String(row.leaveRequestReason || row.reason || '').trim(),
                attachmentName: String(row.attachmentName || '').trim(),
                timeIn: row.leaveRequestTimeIn || row.timeIn || '',
                timeOut: row.leaveRequestTimeOut || row.timeOut || '',
                leaveDeductionChoice: row.leaveDeductionChoice === 'waived' ? 'waived' : 'authorized',
                leaveRequestedHours: row.leaveRequestedHours,
                requestedAt: requestStamp(row),
                requestedDate: formatRequestedDate(requestStamp(row)),
                sortAt: requestStamp(row) || row.leaveDecidedAt || row.date || '',
            });
        }

        const group = groups.get(groupKey);
        group.attendanceIds.push(String(row._id));
        if (row.annualLeaveNotEligible) group.annualLeaveNotEligible = true;
        if (!group.reason) {
            group.reason = String(row.leaveRequestReason || row.reason || '').trim();
        }
        if (!group.attachmentName) {
            group.attachmentName = String(row.attachmentName || '').trim();
        }
        if (!group.timeIn && (row.leaveRequestTimeIn || row.timeIn)) {
            group.timeIn = row.leaveRequestTimeIn || row.timeIn || '';
        }
        if (!group.timeOut && (row.leaveRequestTimeOut || row.timeOut)) {
            group.timeOut = row.leaveRequestTimeOut || row.timeOut || '';
        }
        if (String(row._id) < String(group.id)) {
            group.id = String(row._id);
        }
        if (meta.statusKey === 'pending') {
            group.status = 'Pending';
            group.statusKey = 'pending';
            group.leaveApprovalStage = String(row.leaveApprovalStage || group.leaveApprovalStage || '').trim();
            group.leaveRequestKind = row.leaveRequestKind || group.leaveRequestKind;
        }
        const sortAt = requestStamp(row) || row.leaveDecidedAt || '';
        if (sortAt && (!group.sortAt || String(sortAt) > String(group.sortAt))) {
            group.sortAt = sortAt;
        }
        const requestedAt = requestedTime(requestStamp(row));
        const currentRequested = requestedTime(group.requestedAt);
        if (requestedAt && (!currentRequested || requestedAt < currentRequested)) {
            group.requestedAt = requestStamp(row);
            group.requestedDate = formatRequestedDate(requestStamp(row));
        }
    }

    return Array.from(groups.values()).sort((a, b) => {
        const pendingRank = (row) => (row.statusKey === 'pending' ? 0 : 1);
        const rank = pendingRank(a) - pendingRank(b);
        if (rank !== 0) return rank;
        return String(b.startDateKey || '').localeCompare(String(a.startDateKey || ''));
    });
}

async function resolveLeaveHrFlags(req) {
    const userId = req.user?._id || req.user?.id;
    const isSuper = await isReqUserSystemSuperUser(req.user);
    const isFlowchartHr = await isRequestUserDesignatedFlowchartHr(req);
    const canView = Boolean(userId && (await hasPermission(userId, 'hrm_leave', 'view')));
    const canEdit = Boolean(
        isSuper ||
            (userId &&
                ((await hasPermission(userId, 'hrm_leave', 'edit')) ||
                    (await hasPermission(userId, 'hrm_leave', 'create')))),
    );
    // Edit and Return to request: flowchart HR assignee or admin super user only.
    // Delete: admin super user only.
    const canReviseLeave = Boolean(isSuper || isFlowchartHr);
    const canDeleteLeave = Boolean(isSuper);
    return {
        userId,
        canEdit,
        isHr: Boolean(isSuper || canView || canEdit),
        isSuper,
        isFlowchartHr,
        canReviseLeave,
        canDeleteLeave,
    };
}

async function resolveActorEmployee(req) {
    const selectFields = '_id employeeId firstName lastName companyEmail workEmail email staffType';

    if (req.user?.employeeObjectId) {
        const employee = await EmployeeBasic.findById(req.user.employeeObjectId)
            .select(selectFields)
            .lean();
        if (employee) return employee;
    }

    if (req.user?.employeeId) {
        const employee = await EmployeeBasic.findOne({ employeeId: req.user.employeeId })
            .select(selectFields)
            .lean();
        if (employee) return employee;
    }

    const emailCandidates = [req.user?.companyEmail, req.user?.email]
        .map((value) => String(value || '').trim().toLowerCase())
        .filter(Boolean);

    if (emailCandidates.length) {
        const employee = await EmployeeBasic.findOne({
            $or: [
                { companyEmail: { $in: emailCandidates } },
                { workEmail: { $in: emailCandidates } },
                { email: { $in: emailCandidates } },
            ],
        })
            .select(selectFields)
            .lean();
        if (employee) return employee;
    }

    return null;
}

function slashDate(value) {
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(value || '').trim());
    if (!match) return '';
    return `${match[2]}/${match[3]}/${match[1]}`;
}

function serializeAnnualLeaveEligibility(cycle = {}) {
    const requiredDays = Math.max(
        0,
        Number(cycle.requiredPresentDays) || Number(cycle.requiredDays) || 0,
    );
    const rawAccumulated = Number(cycle.accumulatedDays);
    const eligibleDays = Math.max(
        0,
        Number.isFinite(rawAccumulated) ? rawAccumulated : Number(cycle.eligibleDays) || 0,
    );
    return {
        lastAnnualLeaveEnd: String(cycle.lastAnnualLeaveEnd || '').trim(),
        lastAnnualLeaveDays: Math.max(
            0,
            Number(cycle.leaveSalaryDays) || Number(cycle.lastAnnualLeaveDays) || 0,
        ),
        eligibleDays,
        requiredDays,
        notEligible: requiredDays > 0 && requiredDays > eligibleDays,
    };
}

export async function loadAnnualLeaveEligibilityForEmployee(employee, { from = '', to = '' } = {}) {
    if (!employee?._id) {
        return {
            ...serializeAnnualLeaveEligibility(),
            cycleNotEligible: false,
            groupCap: null,
            calendar: null,
        };
    }
    const policy = await resolveEmployeePayrollPolicy(employee);
    const historicalProfile = await loadHistoricalLeaveProfile(employee.employeeId);
    const today = dubaiDateKey();
    const markFrom = addDays(today, -120) || today;
    const markTo = addDays(today, 800) || today;
    const [attendanceRecords, groupCap, allowance] = await Promise.all([
        Attendance.find({
            employeeMongoId: String(employee._id),
            statusKey: 'on_leave',
        })
            .select('date statusKey')
            .lean()
            .maxTimeMS(8000),
        loadGroupAnnualLeaveCap({ employee, from, to, markFrom, markTo }),
        loadAnnualLeaveAllowance({ employee, profile: historicalProfile, policy }),
    ]);
    const cycle = await loadCurrentLeaveCycleEligibility({
        employee,
        profile: historicalProfile,
        policy,
        attendanceRecords,
    });
    const serialized = serializeAnnualLeaveEligibility(cycle);
    let eligibleOn = '';
    if (serialized.notEligible) {
        const need = Math.max(0, Math.ceil(serialized.requiredDays - serialized.eligibleDays));
        try {
            eligibleOn = await dateEmployeeReachesWorkingDays({
                workingDaysNeeded: need,
                staffType: employee.staffType,
            });
        } catch (error) {
            console.error('[annual eligibility date]', error);
            eligibleOn = '';
        }
    }
    const allowanceBlock = annualLeaveRequestBlock(allowance, { from, to });
    const calendarCore = buildAnnualLeaveCalendar({
        windows: allowance?.windows || [],
        allowedDays: allowance?.allowedDays,
        cycleDays: allowance?.cycleDays,
        today,
        remainingDays: allowance?.remainingDays,
    });
    const calendar = {
        ...calendarCore,
        yellowSpans: groupCap?.yellowSpans || [],
        cappedDates: groupCap?.cappedDates || [],
        ownLeaveDates: groupCap?.ownLeaveDates || [],
        groupLabel: groupCap?.groupLabel || '',
        maxAllowed: groupCap?.maxAllowed ?? null,
        maxPercent: groupCap?.maxPercent ?? null,
    };
    return {
        ...serialized,
        eligibleOn,
        cycleNotEligible: false,
        allowance,
        allowanceBlock,
        groupCap,
        calendar,
        allowanceBlocked: !allowanceBlock.ok,
        notEligible: !allowanceBlock.ok || Boolean(groupCap?.over),
    };
}

/**
 * GET /api/Leave/employees/:id/annual-eligibility
 */
export async function getEmployeeAnnualLeaveEligibility(req, res) {
    try {
        if (mongoose.connection.readyState !== 1) {
            return res.status(503).json({ message: 'Database not connected.' });
        }
        const employeeMongoId = String(req.params?.id || '').trim();
        if (!employeeMongoId || !mongoose.Types.ObjectId.isValid(employeeMongoId)) {
            return res.status(400).json({ message: 'Valid employee id is required.' });
        }
        const employee = await EmployeeBasic.findById(employeeMongoId)
            .select('_id employeeId firstName lastName staffType contractJoiningDate dateOfJoining')
            .lean();
        if (!employee || isCompanyShellEmployee(employee)) {
            return res.status(404).json({ message: 'Employee not found.' });
        }
        const actor = await resolveActorEmployee(req);
        const isSelf = actor?._id && String(actor._id) === String(employee._id);
        if (!isSelf) {
            const userId = req.user?._id || req.user?.id;
            const canView = Boolean(userId && (await hasPermission(userId, 'hrm_leave', 'view')));
            if (!canView) {
                return res.status(403).json({ message: 'You can only check your own annual leave eligibility.' });
            }
        }
        const from = String(req.query?.from || req.query?.startDate || '').trim();
        const to = String(req.query?.to || req.query?.endDate || '').trim();
        const eligibility = await loadAnnualLeaveEligibilityForEmployee(employee, { from, to });
        let selectionMessage = '';
        if (/^\d{4}-\d{2}-\d{2}$/.test(from) && /^\d{4}-\d{2}-\d{2}$/.test(to) && to >= from) {
            const requestSpan = await calcWorkingDays({
                from,
                to,
                staffType: employee.staffType,
            });
            selectionMessage = buildAnnualLeaveSelectionMessage({
                calendar: eligibility.calendar,
                allowance: eligibility.allowance,
                groupCap: eligibility.groupCap,
                from,
                to,
                requestedDates: requestSpan.workingDateKeys || [],
            });
        }
        return res.status(200).json({
            message: 'Annual leave eligibility fetched successfully',
            ...eligibility,
            selectionMessage,
        });
    } catch (error) {
        console.error('[getEmployeeAnnualLeaveEligibility]', error);
        return res.status(500).json({ message: error.message || 'Failed to fetch annual leave eligibility.' });
    }
}

/**
 * GET /api/Leave/pending-requests?year=YYYY|all
 * All pending leave requests for active employees (HR Leave dashboard).
 */
export async function getLeavePendingRequests(req, res) {
    try {
        if (mongoose.connection.readyState !== 1) {
            return res.status(503).json({ message: 'Database not connected.' });
        }

        const yearRaw = String(req.query.year || '').trim().toLowerCase();
        const requestedYear = Number(req.query.year);
        const year =
            yearRaw === 'all'
                ? null
                : Number.isInteger(requestedYear) && requestedYear >= 2000 && requestedYear <= 2100
                  ? requestedYear
                  : null;
        const yearFrom = year ? `${year}-01-01` : '';
        const yearTo = year ? `${year}-12-31` : '';

        const activeEmployees = await EmployeeBasic.find({
            profileStatus: 'active',
            status: { $ne: 'Left User' },
            employeeId: { $ne: 'VEGA-HR-0000' },
            ...REAL_EMPLOYEE_MONGO_FILTER,
        })
            .select('_id employeeId firstName lastName primaryReportee staffType')
            .lean()
            .maxTimeMS(12000);

        const realEmployees = (activeEmployees || []).filter((row) => !isCompanyShellEmployee(row));
        const visibility = await loadEnrolledLeaveVisibilityByMongoId(realEmployees);
        const visibilityByCode = leaveVisibilityByEmployeeId(realEmployees, visibility);
        const allEmployeeIds = realEmployees.map((row) => String(row._id)).filter(Boolean);
        const allCodes = realEmployees
            .map((row) => String(row.employeeId || '').trim())
            .filter(Boolean);
        const employeeIds = allEmployeeIds.filter((id) => visibility.has(id));
        const enrolledCodes = realEmployees
            .filter((row) => visibility.has(String(row._id)))
            .map((row) => String(row.employeeId || '').trim())
            .filter(Boolean);

        if (!allEmployeeIds.length) {
            return res.status(200).json({
                message: 'Leave pending requests fetched successfully',
                year: yearRaw === 'all' ? 'all' : year,
                count: 0,
                items: [],
            });
        }

        const yearDateFilter = year
            ? {
                  $or: [
                      { leaveRequestFromDate: { $gte: yearFrom, $lte: yearTo } },
                      {
                          $and: [
                              {
                                  $or: [
                                      { leaveRequestFromDate: { $exists: false } },
                                      { leaveRequestFromDate: null },
                                      { leaveRequestFromDate: '' },
                                  ],
                              },
                              { date: { $gte: yearFrom, $lte: yearTo } },
                          ],
                      },
                  ],
              }
            : {};

        const pendingPartyFilter = {
            $or: [
                { employeeMongoId: { $in: allEmployeeIds } },
                ...(allCodes.length ? [{ employeeId: { $in: allCodes } }] : []),
            ],
        };
        const decidedPartyFilter = employeeIds.length
            ? {
                  $or: [
                      { employeeMongoId: { $in: employeeIds } },
                      ...(enrolledCodes.length ? [{ employeeId: { $in: enrolledCodes } }] : []),
                  ],
              }
            : null;

        const pendingFilter = {
            leaveRequestKind: { $in: PENDING_LEAVE_KINDS },
            leaveRequestStatus: 'pending',
            employeeName: { $not: /\(company\)\s*$/i },
            $and: [pendingPartyFilter, ...(year ? [yearDateFilter] : [])],
        };

        const [pendingRows, decidedRows] = await Promise.all([
            Attendance.find(pendingFilter)
                .sort({ leaveRequestedAt: -1, date: -1 })
                .limit(1500)
                .lean()
                .maxTimeMS(12000),
            decidedPartyFilter
                ? Attendance.find({
                      leaveRequestKind: { $in: PENDING_LEAVE_KINDS },
                      leaveRequestStatus: { $in: ['approved', 'rejected'] },
                      employeeName: { $not: /\(company\)\s*$/i },
                      $and: [decidedPartyFilter, ...(year ? [yearDateFilter] : [])],
                  })
                      .sort({ leaveDecidedAt: -1, leaveRequestedAt: -1, date: -1 })
                      .limit(1500)
                      .lean()
                      .maxTimeMS(12000)
                : [],
        ]);

        const openRows = await settleFulfilledLeaveRows(pendingRows || []);
        const visibleRows = [...openRows, ...(decidedRows || [])].filter((row) => {
            if (isCompanyShellEmployee(row.employeeName) || isCompanyShellEmployee(row)) {
                return false;
            }
            if (String(row.leaveRequestStatus || '').toLowerCase() === 'pending') return true;
            const fromKey = row.leaveRequestFromDate || row.date;
            const toKey = row.leaveRequestToDate || row.date;
            return isLeaveRangeEntryVisible(
                row,
                fromKey,
                toKey,
                visibility,
                visibilityByCode,
            );
        });

        const requestItems = groupPendingRows(visibleRows);
        const coveredPending = new Set(
            requestItems
                .filter((item) => item.statusKey === 'pending')
                .map((item) => `${item.employeeMongoId}|${item.startDateKey}|${item.requestedStatusKey}`),
        );
        const changeRows = await AttendanceChangeRequest.find({
            stage: { $in: ['pending_reportee', 'pending_hr', 'pending_requester'] },
            action: { $in: ['mark', 'hour_adjust', 'flexible_ot'] },
            employeeMongoId: { $in: allEmployeeIds },
            ...(year ? { date: { $gte: yearFrom, $lte: yearTo } } : {}),
        })
            .sort({ createdAt: -1 })
            .limit(500)
            .lean()
            .maxTimeMS(8000);
        const changeStageByCover = new Map();
        const leaveChangeStatuses = new Set([
            'sick_leave',
            'authorized_leave',
            'on_leave',
            'compoff_leave',
            'unauthorized_leave',
            'mispunch',
            'late_arrived',
            'early_go',
        ]);
        for (const change of changeRows || []) {
            const proposed = change.proposed || {};
            const action = String(change.action || '');
            const nextDay = action === 'flexible_ot' && proposed.confirmNextDay === true;
            const statusKey = String(
                nextDay
                    ? 'on_office'
                    : proposed.statusKey || proposed.hourAdjustKind || (action === 'flexible_ot' ? 'flexible_ot' : ''),
            ).trim();
            if (action !== 'flexible_ot' && action !== 'hour_adjust' && !leaveChangeStatuses.has(statusKey)) continue;
            const date = String((nextDay && proposed.targetDate) || change.date || '').trim();
            const cover = `${change.employeeMongoId}|${date}|${statusKey}`;
            const stage = String(change.stage || '');
            if (stage === 'pending_hr') {
                if (!changeStageByCover.has(cover)) changeStageByCover.set(cover, stage);
                const dayKey = `${change.employeeMongoId}|${date}`;
                if (!changeStageByCover.has(dayKey)) changeStageByCover.set(dayKey, stage);
            }
            if (coveredPending.has(cover)) continue;
            const leaveType = nextDay
                ? 'Next day attendance'
                : action === 'flexible_ot'
                    ? 'OT'
                    : action === 'hour_adjust' && /mispunch/i.test(statusKey)
                        ? 'Miss Punch'
                        : leaveTypeLabel({
                            requestedStatusKey: statusKey,
                            requestedStatusLabel: proposed.statusLabel || '',
                            leaveRequestKind: proposed.hourAdjustKind ? 'yellow' : 'leave',
                        });
            requestItems.push({
                id: String(change._id),
                changeRequestId: String(change._id),
                requestAction: action,
                staffType: change.staffType || '',
                attendanceIds: proposed.attendanceId ? [String(proposed.attendanceId)] : [],
                employeeMongoId: String(change.employeeMongoId || ''),
                employeeId: change.employeeId || '',
                name: change.employeeName || 'Employee',
                leaveType,
                startDate: formatDisplayDate(date),
                endDate: formatDisplayDate(date),
                startDateKey: date,
                endDateKey: date,
                status: 'Pending',
                statusKey: 'pending',
                requestedStatusKey: statusKey,
                leaveRequestKind: 'leave',
                leaveApprovalStage: stage === 'pending_hr' ? LEAVE_STAGE_HR : LEAVE_STAGE_REPORTEE,
                annualLeaveNotEligible: false,
                reason: String(proposed.reason || '').trim(),
                attachmentName: String(proposed.attachmentName || '').trim(),
                timeIn: proposed.timeIn || '',
                timeOut: proposed.timeOut || '',
                requestedAt: change.createdAt || null,
                requestedDate: formatRequestedDate(change.createdAt),
                sortAt: change.createdAt || date,
            });
        }

        const actor = await resolveActorEmployee(req);
        const hrFlags = await resolveLeaveHrFlags(req);
        const isHr = hrFlags.isHr;
        const actorId = actor?._id ? String(actor._id) : '';
        const reporteeByMongoId = new Map(
            realEmployees.map((emp) => [String(emp._id), String(emp.primaryReportee || '')]),
        );
        const staffTypeByMongoId = new Map(
            realEmployees.map((emp) => [String(emp._id), String(emp.staffType || '').trim()]),
        );
        const staffTypeByCode = new Map(
            realEmployees
                .filter((emp) => String(emp.employeeId || '').trim())
                .map((emp) => [String(emp.employeeId).trim(), String(emp.staffType || '').trim()]),
        );
        const reporteeIds = [
            ...new Set(
                [...reporteeByMongoId.values()].filter((id) => mongoose.Types.ObjectId.isValid(id)),
            ),
        ];
        const [reporteePeople, hrResolved] = await Promise.all([
            reporteeIds.length
                ? EmployeeBasic.find({ _id: { $in: reporteeIds } })
                      .select('firstName lastName')
                      .lean()
                : [],
            resolveFlowchartHrEmployee(),
        ]);
        const hrEmployee = hrResolved?.employee || null;
        const hrId = hrEmployee?._id ? String(hrEmployee._id) : '';
        const hrName = leaveApprovalPersonName(hrEmployee) || 'HR';
        const reporteeNameById = new Map(
            (reporteePeople || []).map((person) => [String(person._id), leaveApprovalPersonName(person)]),
        );
        const powerIds = [];
        for (const item of requestItems) {
            if (item.id) powerIds.push(item.id);
            if (item.changeRequestId) powerIds.push(item.changeRequestId);
            if (item.leaveRequestGroupId) powerIds.push(item.leaveRequestGroupId);
            for (const attendanceId of item.attendanceIds || []) powerIds.push(attendanceId);
        }
        const inheritedRows = await findInheritedTaskActions(req.user, powerIds);
        const inheritedIds = new Set(inheritedRows.map((row) => row.requestId));

        const items = requestItems
            .map((item) => {
                const reporteeId = reporteeByMongoId.get(String(item.employeeMongoId)) || '';
                const staffType =
                    staffTypeByMongoId.get(String(item.employeeMongoId)) ||
                    staffTypeByCode.get(String(item.employeeId || '').trim()) ||
                    '';
                const storedStage =
                    item.statusKey === 'pending'
                        ? inferLeaveApprovalStage(item, { reporteeId, hrId })
                        : '';
                const cover = `${item.employeeMongoId}|${item.startDateKey}|${item.requestedStatusKey}`;
                const dayKey = `${item.employeeMongoId}|${item.startDateKey}`;
                const approvalStage =
                    item.statusKey === 'pending'
                        ? displayedLeaveApprovalStage(
                            storedStage,
                            changeStageByCover.get(cover) || changeStageByCover.get(dayKey),
                        )
                        : '';
                const inherited = [
                    item.id,
                    item.changeRequestId,
                    item.leaveRequestGroupId,
                    ...(item.attendanceIds || []),
                ].some((value) => value && inheritedIds.has(String(value)));
                const canDecide =
                    item.statusKey === 'pending' &&
                    (inherited ||
                        leaveApproverCanDecide({
                            stage: approvalStage,
                            actorId,
                            reporteeId,
                            hrId,
                        }));
                const pendingWithName =
                    approvalStage === LEAVE_STAGE_HR
                        ? hrName
                        : approvalStage
                          ? reporteeNameById.get(reporteeId) || 'Primary reportee'
                          : '';
                return {
                    ...item,
                    staffType,
                    approvalStage,
                    pendingWithName,
                    canDecide,
                    canEdit: hrFlags.canReviseLeave,
                    canMaintain: hrFlags.canReviseLeave,
                    canDelete: hrFlags.canDeleteLeave,
                    viewerIsFlowchartHr: hrFlags.isFlowchartHr,
                };
            })
            .sort((a, b) => {
                const pendingRank = (row) => (row.statusKey === 'pending' ? 0 : 1);
                const rank = pendingRank(a) - pendingRank(b);
                if (rank !== 0) return rank;
                const decideRank = (row) => (row.canDecide ? 0 : 1);
                const decide = decideRank(a) - decideRank(b);
                if (decide !== 0) return decide;
                return String(b.startDateKey || '').localeCompare(String(a.startDateKey || ''));
            });

        return res.status(200).json({
            message: 'Leave requests fetched successfully',
            year: yearRaw === 'all' ? 'all' : year,
            count: items.length,
            canApproveAll: isHr,
            canEditAll: hrFlags.canEdit,
            items,
        });
    } catch (error) {
        console.error('[getLeavePendingRequests]', error);
        return res.status(500).json({
            message: error.message || 'Failed to fetch leave pending requests.',
        });
    }
}

/**
 * POST /api/Leave/pending-requests/decide
 * Body: { attendanceId, decision: 'approved'|'rejected', approvedStatusKey?, leavePayType? }
 */
export async function decideLeavePendingRequest(req, res) {
    try {
        if (mongoose.connection.readyState !== 1) {
            return res.status(503).json({ message: 'Database not connected.' });
        }

        const actor = await resolveActorEmployee(req);
        if (!actor) {
            return res.status(404).json({ message: 'No linked employee profile found for this user.' });
        }

        const hrFlags = await resolveLeaveHrFlags(req);

        const attendanceId = String(req.body?.attendanceId || '').trim();
        const decision = String(req.body?.decision || '').trim().toLowerCase();
        const approvedStatusKey = String(req.body?.approvedStatusKey || '').trim();
        const leavePayType = '';

        if (!attendanceId) {
            return res.status(400).json({ message: 'attendanceId is required.' });
        }
        if (decision !== 'approved' && decision !== 'rejected' && decision !== 'updated') {
            return res.status(400).json({ message: 'decision must be approved or rejected.' });
        }

        const pendingRecord = await Attendance.findById(attendanceId).lean();
        const resolvedApprovedKey =
            approvedStatusKey ||
            String(pendingRecord?.requestedStatusKey || '').trim();

        const rejecting = decision === 'rejected';
        const result = await decideLeaveRequestInternal({
            attendanceId,
            decision,
            approvedStatusKey: rejecting ? '' : resolvedApprovedKey,
            leavePayType,
            timeIn: rejecting ? '' : req.body?.timeIn,
            timeOut: rejecting ? '' : req.body?.timeOut,
            rejectReason: req.body?.rejectReason || req.body?.reason,
            deductionChoice: rejecting ? '' : req.body?.deductionChoice,
            requestedHours: rejecting ? null : req.body?.requestedHours,
            actor,
            hrBypass: hrFlags.canEdit,
        });

        if (!result.ok) {
            return res.status(result.status || 400).json({ message: result.message });
        }

        return res.status(200).json({
            message: result.updated
                ? 'The request was updated.'
                : result.advanced
                ? `Accepted. This request is now pending with ${result.pendingWithName || 'HR'}.`
                : decision === 'approved'
                  ? 'Leave request approved successfully.'
                  : 'Leave request rejected successfully.',
            advanced: Boolean(result.advanced),
            pendingWithName: result.pendingWithName || '',
            record: result.record,
        });
    } catch (error) {
        console.error('[decideLeavePendingRequest]', error);
        return res.status(500).json({
            message: error.message || 'Failed to decide leave request.',
        });
    }
}

const LEAVE_APPROVAL_CHANGE_STATUSES = new Set([
    'sick_leave',
    'authorized_leave',
    'on_leave',
    'compoff_leave',
    'unauthorized_leave',
    'mispunch',
    'late_arrived',
    'early_go',
]);

function leaveApprovalChangeFacts(change) {
    const proposed = change?.proposed || {};
    const action = String(change?.action || '');
    const nextDay = action === 'flexible_ot' && proposed.confirmNextDay === true;
    const statusKey = String(
        nextDay
            ? 'on_office'
            : proposed.statusKey || proposed.hourAdjustKind || (action === 'flexible_ot' ? 'flexible_ot' : ''),
    ).trim();
    const date = String((nextDay && proposed.targetDate) || change?.date || '').trim();
    return { action, proposed, nextDay, statusKey, date };
}

/** The Leave Approval box lists these attendance changes next to leave requests. */
function changeBelongsOnLeaveApproval(change) {
    const { action, statusKey } = leaveApprovalChangeFacts(change);
    if (!['mark', 'hour_adjust', 'flexible_ot'].includes(action)) return false;
    if (action === 'flexible_ot' || action === 'hour_adjust') return true;
    return LEAVE_APPROVAL_CHANGE_STATUSES.has(statusKey);
}

function requestIsInherited(ids, inheritedIds) {
    return (ids || []).some((id) => id && inheritedIds.has(String(id)));
}

/**
 * GET /api/Leave/dashboard/pending-inbox
 * Pending leave requests waiting on this employee (or ?targetUserId= for Team Performance).
 */
export async function getLeavePendingInbox(req, res) {
    try {
        if (mongoose.connection.readyState !== 1) {
            return res.status(503).json({ message: 'Database not connected.' });
        }

        const ctx = await resolveDashboardAssigneeContext(req);
        if (!ctx.ok) {
            return res.status(ctx.status || 401).json({
                message: ctx.message || 'Unauthorized',
                count: 0,
                items: [],
            });
        }

        let actor = ctx.employee;
        if (!actor) actor = await resolveActorEmployee(req);
        if (!actor) {
            return res.status(200).json({
                message: 'Leave pending inbox fetched successfully',
                count: 0,
                items: [],
            });
        }

        const hubItems = await listPendingHubInboxItems({
            assigneeIds: [actor._id],
            kinds: ['leave'],
        });

        const actorId = String(actor._id);
        const reportees = await EmployeeBasic.find({ primaryReportee: actor._id })
            .select('_id')
            .lean();
        const reporteeIds = (reportees || []).map((row) => String(row._id)).filter(Boolean);
        const hrResolved = await resolveFlowchartHrEmployee();
        const hrId = hrResolved?.employee?._id ? String(hrResolved.employee._id) : '';
        const actorIsHr = Boolean(hrId) && actorId === hrId;
        const inheritedRows = await findInheritedTaskActions(req.user).catch(() => []);
        const inheritedIds = new Set(
            (inheritedRows || []).map((row) => String(row.requestId || '')).filter(Boolean),
        );
        const inheritedObjectIds = [...inheritedIds].filter((id) => mongoose.Types.ObjectId.isValid(id));
        const waitingOnActor = [];
        if (reporteeIds.length) {
            waitingOnActor.push({ employeeMongoId: { $in: reporteeIds } });
        }
        if (actorIsHr) {
            waitingOnActor.push({ leaveApprovalStage: LEAVE_STAGE_HR });
            const unassigned = await EmployeeBasic.find({
                profileStatus: 'active',
                status: { $ne: 'Left User' },
                $or: [{ primaryReportee: null }, { primaryReportee: { $exists: false } }],
            })
                .select('_id')
                .limit(2000)
                .lean();
            const unassignedIds = (unassigned || []).map((row) => String(row._id)).filter(Boolean);
            if (unassignedIds.length) {
                waitingOnActor.push({ employeeMongoId: { $in: unassignedIds } });
            }
        }
        if (inheritedObjectIds.length) {
            waitingOnActor.push({ _id: { $in: inheritedObjectIds } });
            waitingOnActor.push({ leaveRequestGroupId: { $in: inheritedObjectIds } });
        }

        let grouped = [];
        let pendingLeaveRows = [];
        let reporteeByMongoId = new Map(reporteeIds.map((id) => [id, actorId]));
        if (waitingOnActor.length) {
            const rows = await Attendance.find({
                leaveRequestStatus: 'pending',
                leaveRequestKind: { $in: PENDING_LEAVE_KINDS },
                employeeName: { $not: /\(company\)\s*$/i },
                $or: waitingOnActor,
            })
                .sort({ leaveRequestedAt: -1, date: -1 })
                .limit(800)
                .lean();

            const openRows = await settleFulfilledLeaveRows(rows || []);
            const peopleIds = [...new Set((openRows || []).map((row) => String(row.employeeMongoId || '')).filter(Boolean))];
            if (peopleIds.length) {
                const people = await EmployeeBasic.find({ _id: { $in: peopleIds } })
                    .select('_id primaryReportee')
                    .lean();
                reporteeByMongoId = new Map(
                    (people || []).map((person) => [String(person._id), String(person.primaryReportee || '')]),
                );
            }
            const leaveRows = (openRows || []).filter((row) => {
                if (isCompanyShellEmployee(row.employeeName) || isCompanyShellEmployee(row)) return false;
                if (!PENDING_LEAVE_KINDS.includes(String(row.leaveRequestKind || '').trim())) return false;
                const reporteeId = reporteeByMongoId.get(String(row.employeeMongoId || '')) || '';
                return approvalWaitsOnLoggedInEmployee({
                    actorId,
                    reporteeId,
                    hrId,
                    approvalStage: row.leaveApprovalStage,
                    inherited: requestIsInherited([row._id, row.leaveRequestGroupId], inheritedIds),
                });
            });
            pendingLeaveRows = leaveRows;
            grouped = groupPendingRows(leaveRows).filter((item) => item.statusKey === 'pending');
        }

        const attendanceItems = grouped.map((group) => {
            const rangeLabel =
                group.startDateKey && group.endDateKey && group.startDateKey !== group.endDateKey
                    ? `${group.startDateKey} → ${group.endDateKey}`
                    : group.startDateKey || '';
            const summary = `${group.leaveType} request for ${rangeLabel || group.startDate}`;
            return {
                id: group.id,
                dashboardActionId: group.id,
                requestType: 'Employee Leave Request',
                requestObjectId: group.id,
                employeeMongoId: group.employeeMongoId,
                employeeId: group.employeeId,
                subjectName: group.name,
                startDate: group.startDate,
                endDate: group.endDate,
                startDateKey: group.startDateKey,
                endDateKey: group.endDateKey,
                requestedStatusKey: group.requestedStatusKey,
                leaveType: group.leaveType,
                leaveRequestKind: group.leaveRequestKind,
                reason: group.reason || '',
                attachmentName: group.attachmentName || '',
                status: 'Pending',
                extra1: group.startDateKey,
                extra2: summary,
                extra3: JSON.stringify({
                    attendanceId: group.id,
                    employeeMongoId: group.employeeMongoId,
                    from: group.startDateKey,
                    to: group.endDateKey,
                    requestedStatusKey: group.requestedStatusKey,
                    leaveRequestKind: group.leaveRequestKind,
                    leaveDashboard: true,
                    approvalStage: group.leaveApprovalStage || '',
                    canDecide: true,
                }),
                message: summary,
                requestedDate: group.sortAt || null,
            };
        });

        const coveredPending = new Set(
            grouped
                .filter((item) => item.statusKey === 'pending')
                .map((item) => `${item.employeeMongoId}|${item.startDateKey}|${item.requestedStatusKey}`),
        );
        const changeOr = [];
        if (reporteeIds.length) changeOr.push({ employeeMongoId: { $in: reporteeIds } });
        changeOr.push({ reporteeId: actor._id });
        if (actorIsHr) changeOr.push({ stage: 'pending_hr' });
        if (inheritedObjectIds.length) changeOr.push({ _id: { $in: inheritedObjectIds } });
        const changeRows = await AttendanceChangeRequest.find({
            stage: { $in: ['pending_reportee', 'pending_hr', 'pending_requester'] },
            action: { $in: ['mark', 'hour_adjust', 'flexible_ot'] },
            $or: changeOr,
        })
            .sort({ createdAt: -1 })
            .limit(500)
            .lean();
        const changeEmployeeIds = [...new Set(
            (changeRows || []).map((row) => String(row.employeeMongoId || '')).filter((id) => !reporteeByMongoId.has(id)),
        )];
        if (changeEmployeeIds.length) {
            const changePeople = await EmployeeBasic.find({ _id: { $in: changeEmployeeIds } })
                .select('_id primaryReportee')
                .lean();
            for (const person of changePeople || []) {
                reporteeByMongoId.set(String(person._id), String(person.primaryReportee || ''));
            }
        }
        const changeItems = [];
        for (const change of changeRows || []) {
            if (isCompanyShellEmployee(change.employeeName) || isCompanyShellEmployee(change)) continue;
            if (!changeBelongsOnLeaveApproval(change)) continue;
            const facts = leaveApprovalChangeFacts(change);
            const cover = `${change.employeeMongoId}|${facts.date}|${facts.statusKey}`;
            if (coveredPending.has(cover)) continue;
            const reporteeId = reporteeByMongoId.get(String(change.employeeMongoId || '')) || '';
            const forcedStage = change.stage === 'pending_hr' ? LEAVE_STAGE_HR : LEAVE_STAGE_REPORTEE;
            const inherited = requestIsInherited(
                [change._id, change.proposed?.attendanceId],
                inheritedIds,
            );
            if (!approvalWaitsOnLoggedInEmployee({
                actorId,
                reporteeId,
                hrId,
                approvalStage: forcedStage,
                inherited,
            })) continue;
            const leaveType = facts.nextDay
                ? 'Next day attendance'
                : facts.action === 'flexible_ot'
                    ? 'OT'
                    : facts.action === 'hour_adjust' && /mispunch/i.test(facts.statusKey)
                        ? 'Miss Punch'
                        : leaveTypeLabel({
                            requestedStatusKey: facts.statusKey,
                            requestedStatusLabel: facts.proposed.statusLabel || '',
                            leaveRequestKind: facts.proposed.hourAdjustKind ? 'yellow' : 'leave',
                        });
            const summary = `${leaveType} request for ${facts.date}`;
            changeItems.push({
                id: String(change._id),
                dashboardActionId: String(change._id),
                requestType: 'Employee Leave Request',
                requestObjectId: String(change._id),
                employeeMongoId: String(change.employeeMongoId || ''),
                employeeId: change.employeeId || '',
                subjectName: change.employeeName || 'Employee',
                startDateKey: facts.date,
                endDateKey: facts.date,
                requestedStatusKey: facts.statusKey,
                leaveType,
                leaveRequestKind: 'leave',
                reason: String(facts.proposed.reason || '').trim(),
                attachmentName: String(facts.proposed.attachmentName || '').trim(),
                status: 'Pending',
                extra1: facts.date,
                extra2: summary,
                extra3: JSON.stringify({
                    changeRequestId: String(change._id),
                    attendanceId: String(change._id),
                    employeeMongoId: String(change.employeeMongoId || ''),
                    from: facts.date,
                    to: facts.date,
                    requestedStatusKey: facts.statusKey,
                    leaveDashboard: true,
                    approvalStage: forcedStage,
                    canDecide: true,
                }),
                message: summary,
                requestedDate: change.createdAt || null,
                createdAt: change.createdAt || null,
            });
        }

        const hubMapped = hubItems.map((item) => {
            let meta = {};
            try {
                meta =
                    typeof item.extra3 === 'string'
                        ? JSON.parse(item.extra3 || '{}')
                        : item.extra3 && typeof item.extra3 === 'object'
                          ? item.extra3
                          : {};
            } catch {
                meta = {};
            }
            return {
                ...item,
                extra3: JSON.stringify({ ...meta, leaveDashboard: true, hubRequest: true }),
            };
        });

        const taskItems = await loadTaskManagerInboxItems(
            buildAssigneeClauses(
                [...new Set([...(ctx.relevantIds || []), actor._id].filter(Boolean))],
                ctx.employeeIdCode || actor.employeeId,
            ),
            'leave',
        );
        try {
            await ensureLeaveRequestTasks({
                leaveRows: pendingLeaveRows,
                hubItems,
            });
        } catch (taskError) {
            console.error('[getLeavePendingInbox] request task sync', taskError);
        }
        const otherItems = await keepOpenLeaveBellItems([...hubMapped, ...taskItems]);
        const items = [...attendanceItems, ...changeItems, ...otherItems];
        return res.status(200).json({
            message: 'Leave pending inbox fetched successfully',
            count: items.length,
            items,
        });
    } catch (error) {
        console.error('[getLeavePendingInbox]', error);
        return res.status(500).json({
            message: error.message || 'Failed to fetch pending leave requests.',
        });
    }
}

function leaveBellRange(row) {
    const from = String(row?.leaveRequestFromDate || row?.date || '').slice(0, 10);
    const to = String(row?.leaveRequestToDate || row?.date || from).slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to)) return null;
    return {
        employeeMongoId: String(row.employeeMongoId || ''),
        from,
        to,
    };
}

/** Pending requests only. Accepted, rejected, and deleted requests stay off the bell. */
async function keepOpenLeaveBellItems(items) {
    const list = Array.isArray(items) ? items : [];
    const employeeIds = [...new Set(
        list.map((item) => String(item?.employeeMongoId || '').trim()).filter((id) => mongoose.Types.ObjectId.isValid(id)),
    )];
    let pendingRanges = [];
    let decidedRanges = [];
    if (employeeIds.length) {
        const today = dubaiTodayKey();
        const rows = await Attendance.find({
            employeeMongoId: { $in: employeeIds },
            leaveRequestStatus: { $in: ['pending', 'approved', 'rejected'] },
            date: { $gte: shiftDateKey(today, -500), $lte: shiftDateKey(today, 500) },
        })
            .select('employeeMongoId date leaveRequestFromDate leaveRequestToDate leaveRequestStatus')
            .lean();
        pendingRanges = rows.filter((row) => row.leaveRequestStatus === 'pending').map(leaveBellRange).filter(Boolean);
        decidedRanges = rows
            .filter((row) => row.leaveRequestStatus === 'approved' || row.leaveRequestStatus === 'rejected')
            .map(leaveBellRange)
            .filter(Boolean);
    }
    return selectOpenLeaveBellItems(list, { pendingRanges, decidedRanges });
}

function shiftDateKey(dateKey, days) {
    const [year, month, day] = String(dateKey).split('-').map(Number);
    const next = new Date(Date.UTC(year, month - 1, day + days));
    return `${next.getUTCFullYear()}-${String(next.getUTCMonth() + 1).padStart(2, '0')}-${String(next.getUTCDate()).padStart(2, '0')}`;
}

function nextDateKey(dateKey) {
    const [year, month, day] = String(dateKey).split('-').map(Number);
    const next = new Date(year, month - 1, day + 1);
    return `${next.getFullYear()}-${String(next.getMonth() + 1).padStart(2, '0')}-${String(next.getDate()).padStart(2, '0')}`;
}

/** Inclusive calendar days from fromKey to toKey (holidays included). */
function countInclusiveDays(fromKey, toKey) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(fromKey) || !/^\d{4}-\d{2}-\d{2}$/.test(toKey) || toKey < fromKey) {
        return 0;
    }
    let count = 0;
    for (let cursor = fromKey; cursor <= toKey; cursor = nextDateKey(cursor)) {
        count += 1;
        if (count > 366) break;
    }
    return count;
}

function dateKeysInRange(fromKey, toKey) {
    const keys = [];
    if (!/^\d{4}-\d{2}-\d{2}$/.test(fromKey) || !/^\d{4}-\d{2}-\d{2}$/.test(toKey) || toKey < fromKey) {
        return keys;
    }
    for (let cursor = fromKey; cursor <= toKey; cursor = nextDateKey(cursor)) {
        keys.push(cursor);
        if (keys.length > 366) break;
    }
    return keys;
}

function employeeDisplayName(emp) {
    return [emp?.firstName, emp?.lastName].filter(Boolean).join(' ').trim();
}

const LEAVE_APPLY_SPECS = {
    annual: {
        kind: 'future_annual',
        requestedStatusKey: 'on_leave',
        requestedStatusLabel: 'Annual Leave',
        leaveType: 'annual',
    },
    authorized: {
        kind: 'future_leave',
        requestedStatusKey: 'authorized_leave',
        requestedStatusLabel: 'Authorized Leave',
        leaveType: 'authorized',
    },
    unauthorized: {
        kind: 'leave',
        requestedStatusKey: 'unauthorized_leave',
        requestedStatusLabel: 'Unauthorized Leave',
        leaveType: 'unauthorized',
    },
    sick: {
        kind: 'leave',
        requestedStatusKey: 'sick_leave',
        requestedStatusLabel: 'Sick Leave',
        leaveType: 'sick',
    },
    compoff: {
        kind: 'leave',
        requestedStatusKey: 'compoff_leave',
        requestedStatusLabel: 'Comp Off Leave',
        leaveType: 'compoff',
    },
};

const APPLY_LEAVE_TYPES = new Set(['annual', 'authorized']);

function resolveLeaveApplySpec(leaveType, dayCount, { restrictToApplyTypes = false } = {}) {
    const raw = String(leaveType || '')
        .trim()
        .toLowerCase()
        .replace(/[\s-]+/g, '_');
    const aliases = {
        annual: 'annual',
        on_leave: 'annual',
        authorized: 'authorized',
        authorize: 'authorized',
        authorized_leave: 'authorized',
        unauthorized: 'unauthorized',
        unauthorized_leave: 'unauthorized',
        sick: 'sick',
        sick_leave: 'sick',
        compoff: 'compoff',
        comp_off: 'compoff',
        compoff_leave: 'compoff',
    };
    const mapped = aliases[raw];
    if (restrictToApplyTypes && mapped && !APPLY_LEAVE_TYPES.has(mapped)) {
        return null;
    }
    if (mapped && LEAVE_APPLY_SPECS[mapped]) return LEAVE_APPLY_SPECS[mapped];
    return dayCount < 5 ? LEAVE_APPLY_SPECS.authorized : LEAVE_APPLY_SPECS.annual;
}

async function findLeaveApplyConflict(employeeMongoId, from, to, excludeGroupId = '', excludeRecordIds = []) {
    const rows = await Attendance.find({
        employeeMongoId: String(employeeMongoId),
        date: { $gte: from, $lte: to },
    })
        .lean()
        .maxTimeMS(12000);

    const excludeIds = new Set((excludeRecordIds || []).map((id) => String(id)));

    for (const row of rows || []) {
        if (excludeIds.has(String(row._id))) continue;
        if (excludeGroupId && String(row.leaveRequestGroupId || '') === String(excludeGroupId)) {
            continue;
        }
        if (
            row.leaveRequestStatus === 'pending'
            || String(row.hourAdjustStatus || '') === 'pending'
            || String(row.flexibleOtStatus || '') === 'pending'
        ) {
            return `A request is already pending for ${row.date}.`;
        }
        if (
            (row.leaveRequestStatus === 'approved' || row.approvalStatus === 'approved') &&
            LEAVE_TRACK_KEYS.includes(String(row.statusKey || ''))
        ) {
            return `${row.date} already has approved leave.`;
        }
    }
    const change = await AttendanceChangeRequest.findOne({
        employeeMongoId: String(employeeMongoId),
        date: { $gte: from, $lte: to },
        stage: { $in: ATTENDANCE_CHANGE_OPEN_STAGES },
    })
        .select('date')
        .lean();
    if (change?.date) return `A request is already pending for ${change.date}.`;
    return '';
}

async function revertLeaveAttendanceRecord(record) {
    if (!record) return;

    const requestStatus = String(record.leaveRequestStatus || '').trim();
    const statusKey = String(record.statusKey || '').trim();
    const isTrackedLeave = LEAVE_TRACK_KEYS.includes(statusKey);
    if (requestStatus !== 'pending' && requestStatus !== 'approved' && !isTrackedLeave) {
        return;
    }

    const prevKey = String(record.previousStatusKey || 'not_marked');
    const hadNoClock = !String(record.timeIn || '').trim();
    if (hadNoClock && (!prevKey || prevKey === 'not_marked')) {
        await Attendance.deleteOne({ _id: record._id });
        return;
    }

    record.statusKey = prevKey || 'not_marked';
    record.statusLabel =
        record.previousStatusLabel || (prevKey === 'not_marked' ? 'Upcoming' : record.statusLabel);
    record.leaveRequestStatus = '';
    record.leaveRequestKind = '';
    record.requestedStatusKey = '';
    record.requestedStatusLabel = '';
    record.leaveRequestFromDate = '';
    record.leaveRequestToDate = '';
    record.leaveRequestGroupId = '';
    record.leaveApprovalStage = '';
    record.leaveRequestedAt = null;
    record.leaveDecidedAt = null;
    record.leaveDecidedBy = null;
    record.leaveRequestReason = '';
    record.leaveRequestDayPart = '';
    record.leaveRequestTimeIn = '';
    record.leaveRequestTimeOut = '';
    record.approvalStatus = '';
    record.leavePayType = '';
    await record.save();
}

async function revertPendingAttendanceRecord(record) {
    await revertLeaveAttendanceRecord(record);
}

async function writePendingLeaveDay({
    dateKey,
    employee,
    spec,
    from,
    to,
    groupId,
    requestedAt,
    markedBy,
    reason,
    annualLeaveNotEligible = false,
    leaveApprovalStage = '',
    approvedNow = false,
    decidedBy = null,
}) {
    const employeeName = employeeDisplayName(employee) || 'Employee';
    let record = await Attendance.findOne({
        date: dateKey,
        employeeMongoId: String(employee._id),
    });

    if (!record) {
        record = new Attendance({
            date: dateKey,
            employeeMongoId: String(employee._id),
            employeeId: employee.employeeId || '',
            employeeName,
            statusKey: 'not_marked',
            statusLabel: 'Upcoming',
        });
    }

    const sameGroup = Boolean(groupId) && String(record.leaveRequestGroupId || '') === String(groupId);
    if (!sameGroup) {
        record.previousStatusKey = record.statusKey || 'not_marked';
        record.previousStatusLabel = record.statusLabel || 'Upcoming';
    }

    record.employeeId = employee.employeeId || record.employeeId || '';
    record.employeeName = employeeName;
    record.requestedStatusKey = spec.requestedStatusKey;
    record.requestedStatusLabel = spec.requestedStatusLabel;
    record.leaveRequestKind = spec.kind;
    record.leaveRequestStatus = approvedNow ? 'approved' : 'pending';
    record.leaveApprovalStage = approvedNow ? '' : leaveApprovalStage || record.leaveApprovalStage || '';
    record.leaveRequestDayPart = 'full';
    record.leaveRequestTimeIn = '';
    record.leaveRequestTimeOut = '';
    record.leaveRequestFromDate = from;
    record.leaveRequestToDate = to;
    record.leaveRequestGroupId = groupId;
    record.leaveRequestedAt = requestedAt;
    record.leaveDecidedAt = approvedNow ? record.leaveDecidedAt || new Date() : null;
    record.leaveDecidedBy = approvedNow ? decidedBy || record.leaveDecidedBy || null : null;
    record.leaveRequestReason = reason;
    record.annualLeaveNotEligible = Boolean(annualLeaveNotEligible);
    record.approvalStatus = '';
    record.leavePayType = '';
    record.markedBy = markedBy;
    if (approvedNow) {
        record.statusKey = spec.requestedStatusKey;
        record.statusLabel = spec.requestedStatusLabel;
    }
    await record.save();
    return record;
}

async function loadEditableLeaveGroup(attendanceId) {
    if (!attendanceId || !mongoose.Types.ObjectId.isValid(attendanceId)) return null;

    const seed = await Attendance.findById(attendanceId);
    if (!seed) return null;

    const groupId = String(seed.leaveRequestGroupId || '').trim();
    if (groupId) {
        const records = await Attendance.find({
            leaveRequestGroupId: groupId,
            employeeMongoId: seed.employeeMongoId,
        }).sort({ date: 1 });
        return { groupId, records: records.length ? records : [seed] };
    }

    const from = seed.leaveRequestFromDate || seed.date;
    const to = seed.leaveRequestToDate || seed.date;
    const statusKey = String(seed.requestedStatusKey || seed.statusKey || '').trim();
    const records = await Attendance.find({
        employeeMongoId: seed.employeeMongoId,
        date: { $gte: from, $lte: to },
        $or: [
            { _id: seed._id },
            { leaveRequestStatus: { $in: ['pending', 'approved', 'rejected'] } },
            ...(statusKey ? [{ statusKey }] : []),
        ],
    }).sort({ date: 1 });

    return { groupId: '', records: records.length ? records : [seed] };
}

async function loadPendingLeaveGroup(attendanceId) {
    const group = await loadEditableLeaveGroup(attendanceId);
    if (!group) return null;
    const pending = (group.records || []).filter(
        (row) => String(row.leaveRequestStatus || '') === 'pending',
    );
    if (!pending.length) return null;
    return { ...group, records: pending };
}

async function markLeaveRecordsRejected(records, actor, rejectReason = '') {
    for (const record of records || []) {
        const prevKey = String(record.previousStatusKey || 'not_marked');
        const hadNoClock = !String(record.timeIn || '').trim();
        if (hadNoClock && (!prevKey || prevKey === 'not_marked')) {
            record.statusKey = 'not_marked';
            record.statusLabel = 'Upcoming';
        } else {
            record.statusKey = prevKey || record.statusKey;
            record.statusLabel = record.previousStatusLabel || record.statusLabel;
        }
        record.leaveRequestStatus = 'rejected';
        record.leaveRejectReason = String(rejectReason || '').trim();
        record.leaveDecidedAt = new Date();
        record.leaveDecidedBy = actor?._id || null;
        record.approvalStatus = '';
        await record.save();
    }
}

/**
 * POST /api/Leave/apply
 * Create a pending leave request, or update + approve an existing pending request.
 * Body: { employeeId, from, to, leaveType?, leavePayType?, attendanceId?, approve? }
 */
export async function applyLeaveRange(req, res) {
    try {
        if (mongoose.connection.readyState !== 1) {
            return res.status(503).json({ message: 'Database not connected.' });
        }

        const employeeMongoId = String(req.body?.employeeId || req.body?.employeeMongoId || '').trim();
        const from = String(req.body?.from || req.body?.fromDate || '').trim();
        const to = String(req.body?.to || req.body?.toDate || '').trim();
        const leavePayType = '';
        const attendanceId = String(req.body?.attendanceId || req.body?.approvalId || '').trim();
        const shouldApprove =
            req.body?.approve === true ||
            String(req.body?.approve || '').trim().toLowerCase() === 'true';
        const shouldReject =
            req.body?.reject === true ||
            String(req.body?.reject || '').trim().toLowerCase() === 'true';
        const hrFlags = await resolveLeaveHrFlags(req);
        const wantsHrOverride =
            req.body?.hrOverride === true ||
            String(req.body?.hrOverride || '').trim().toLowerCase() === 'true';
        const hrOverride = wantsHrOverride ? await isRequestUserDesignatedFlowchartHr(req) : false;
        if (wantsHrOverride && !hrOverride) {
            return res.status(403).json({
                message: 'Only the designated Flowchart HR user can override leave validations.',
            });
        }
        const sendToHr =
            req.body?.sendToHr === true ||
            String(req.body?.sendToHr || '').trim().toLowerCase() === 'true';

        if (shouldReject) {
            const rejectReason = String(req.body?.rejectReason || req.body?.reason || '').trim();
            if (!rejectReason) {
                return res.status(400).json({ message: 'Reject reason is required.' });
            }
            if (!attendanceId) {
                return res.status(400).json({ message: 'attendanceId is required to reject leave.' });
            }
            if (!hrFlags.canEdit) {
                return res.status(403).json({ message: 'Only HR can reject leave from this form.' });
            }

            const existingGroup = await loadEditableLeaveGroup(attendanceId);
            if (!existingGroup?.records?.length) {
                return res.status(400).json({ message: 'No leave request found to reject.' });
            }

            const actor = await resolveActorEmployee(req);
            if (!actor) {
                return res.status(404).json({ message: 'No linked employee profile found for this user.' });
            }

            const pendingSeed = existingGroup.records.find(
                (row) => String(row.leaveRequestStatus || '') === 'pending',
            );
            if (pendingSeed) {
                const result = await decideLeaveRequestInternal({
                    attendanceId: String(pendingSeed._id),
                    decision: 'rejected',
                    rejectReason,
                    actor,
                    hrBypass: hrFlags.isHr,
                });
                if (!result.ok) {
                    return res.status(result.status || 400).json({ message: result.message });
                }
            } else {
                await markLeaveRecordsRejected(existingGroup.records, actor, rejectReason);
                const seed = existingGroup.records[0];
                await syncDashboardAction({
                    requestId: leaveDashboardRequestObjectId(seed.leaveRequestGroupId, seed._id),
                    requestType: LEAVE_DASHBOARD_REQUEST_TYPE,
                    assignedTo: actor._id,
                    status: 'Rejected',
                    subjectEmployee: {
                        _id: seed.employeeMongoId,
                        employeeId: seed.employeeId,
                        firstName: seed.employeeName,
                    },
                    actionedBy: actor._id,
                    extra1: seed.date,
                    extra2: seed.requestedStatusLabel || seed.statusLabel || 'Leave',
                });
            }

            return res.status(200).json({
                message: 'Leave request rejected.',
                leaveRequestStatus: 'rejected',
                attendanceId,
            });
        }

        if (!employeeMongoId || !mongoose.Types.ObjectId.isValid(employeeMongoId)) {
            return res.status(400).json({ message: 'Valid employeeId is required.' });
        }
        if (
            !/^\d{4}-\d{2}-\d{2}$/.test(from) ||
            !/^\d{4}-\d{2}-\d{2}$/.test(to) ||
            to < from
        ) {
            return res.status(400).json({ message: 'Valid from and to dates (yyyy-MM-dd) are required.' });
        }

        const employee = await EmployeeBasic.findById(employeeMongoId)
            .select(
                '_id employeeId firstName lastName status profileStatus companyEmail workEmail email primaryReportee staffType',
            )
            .populate(
                'primaryReportee',
                'firstName lastName employeeId companyEmail workEmail email',
            )
            .lean();

        if (!employee || isCompanyShellEmployee(employee)) {
            return res.status(404).json({ message: 'Employee not found.' });
        }

        const visibility = await loadEnrolledLeaveVisibilityByMongoId([employee]);
        const processingStart = visibility.get(String(employee._id)) || '';

        const dayCount = countInclusiveDays(from, to);
        if (dayCount < 1) {
            return res.status(400).json({ message: 'Selected date range is empty.' });
        }

        const spec = resolveLeaveApplySpec(req.body?.leaveType || req.body?.leaveMode, dayCount, {
            restrictToApplyTypes: !attendanceId,
        });
        if (!spec) {
            return res.status(400).json({
                message: 'Leave type must be Annual Leave or Authorized Leave.',
            });
        }
        const annualEligibility =
            spec.requestedStatusKey === 'on_leave'
                ? await loadAnnualLeaveEligibilityForEmployee(employee, { from, to })
                : null;
        const designatedHr = hrOverride || (await isRequestUserDesignatedFlowchartHr(req));
        if (!designatedHr && annualEligibility && spec.requestedStatusKey === 'on_leave') {
            const requestSpan = await calcWorkingDays({
                from,
                to,
                staffType: employee.staffType,
            });
            const selectionMessage = buildAnnualLeaveSelectionMessage({
                calendar: annualEligibility.calendar,
                allowance: annualEligibility.allowance,
                groupCap: annualEligibility.groupCap,
                from,
                to,
                requestedDates: requestSpan.workingDateKeys || [],
                processingStart,
            });
            if (selectionMessage) {
                return res.status(400).json({
                    notEligible: true,
                    allowanceBlocked: Boolean(annualEligibility.allowanceBlocked),
                    ...annualEligibility,
                    selectionMessage,
                    message: `${selectionMessage} For more, contact HR.`,
                });
            }
        }
        const escalateIneligibleAnnual = Boolean(
            spec.requestedStatusKey === 'on_leave' &&
                sendToHr &&
                annualEligibility?.notEligible &&
                !hrOverride,
        );
        const existingGroup = attendanceId ? await loadEditableLeaveGroup(attendanceId) : null;
        if (attendanceId && !existingGroup) {
            return res.status(400).json({ message: 'No leave request found to update.' });
        }

        const existingIsSettled = Boolean(
            existingGroup?.records?.some((row) =>
                ['approved', 'rejected'].includes(String(row.leaveRequestStatus || '')),
            ) ||
                existingGroup?.records?.some((row) =>
                    LEAVE_TRACK_KEYS.includes(String(row.statusKey || '')),
                ),
        );
        if (existingGroup && existingIsSettled && !hrFlags.canReviseLeave) {
            return res.status(403).json({
                message: 'Only the flowchart HR or an admin super user can edit this leave.',
            });
        }
        if (existingGroup && !existingIsSettled && !hrFlags.canReviseLeave) {
            const actor = await resolveActorEmployee(req);
            const flowchartHr = await isRequestUserDesignatedFlowchartHr(req);
            const hrResolvedForEdit = flowchartHr ? null : await resolveFlowchartHrEmployee();
            const hrIdForEdit = hrResolvedForEdit?.employee?._id
                ? String(hrResolvedForEdit.employee._id)
                : '';
            const reporteeIdForEdit = String(
                employee?.primaryReportee?._id || employee?.primaryReportee || '',
            );
            const seed =
                (existingGroup.records || []).find(
                    (row) => String(row.leaveRequestStatus || '') === 'pending',
                ) || existingGroup.records?.[0];
            const stage = inferLeaveApprovalStage(seed, {
                reporteeId: reporteeIdForEdit,
                hrId: hrIdForEdit,
            });
            const inheritedEdit = await viewerInheritsRequestAction(req.user, seed?._id)
                || await viewerInheritsRequestAction(req.user, seed?.leaveRequestGroupId);
            const allowed =
                flowchartHr ||
                inheritedEdit ||
                leaveApproverCanDecide({
                    stage,
                    actorId: actor?._id,
                    reporteeId: reporteeIdForEdit,
                    hrId: hrIdForEdit,
                });
            if (!allowed) {
                return res.status(403).json({
                    message: 'Only HR or the assigned approver can edit this request.',
                });
            }
        }

        const revisingApprovedLeave = leaveGroupIsApproved(existingGroup?.records);
        const hrMayOverride = flowchartHrMayOverrideLeaveRules({
            hrOverride,
            designatedHr,
            revisingApprovedLeave,
        });
        if (!hrMayOverride && processingStart && from < processingStart) {
            return res.status(400).json({
                message: `Leave cannot start before this employee's salary processing date (${processingStart}).`,
            });
        }
        if (!hrMayOverride && spec.leaveType === 'authorized' && dayCount > 3) {
            return res.status(400).json({
                message:
                    'Maximum 3 days of authorized leave are allowed. For more information, please contact your HOD.',
            });
        }
        // An approved leave edited by flowchart HR stays approved. The employee
        // calendar, coworker, and balance checks do not send it back to pending.
        const directApprove = Boolean(
            (hrOverride && spec.requestedStatusKey === 'on_leave' && !escalateIneligibleAnnual) ||
                (hrMayOverride && revisingApprovedLeave),
        );
        const approveNow = (shouldApprove && !escalateIneligibleAnnual) || directApprove;
        const noteIneligible = escalateIneligibleAnnual && !directApprove;

        const excludeGroupId = existingGroup?.groupId || '';
        const excludeRecordIds = (existingGroup?.records || []).map((row) => String(row._id));
        const conflict = hrMayOverride
            ? ''
            : await findLeaveApplyConflict(
                  String(employee._id),
                  from,
                  to,
                  excludeGroupId,
                  excludeRecordIds,
              );
        if (conflict) {
            return res.status(400).json({ message: conflict });
        }

        const allowanceError = hrMayOverride || noteIneligible
            ? ''
            : await checkEmployeeLeaveAllowance(employee, {
                  statusKey: spec.requestedStatusKey,
                  extraDates: dateKeysInRange(from, to),
                  excludeGroupId,
              });
        if (allowanceError) {
            return res.status(400).json({ message: allowanceError });
        }

        if (existingGroup?.records?.length) {
            const previousEmployeeId = String(existingGroup.records[0].employeeMongoId || '');
            const employeeChanged = previousEmployeeId !== String(employee._id);
            const nextDateSet = new Set(dateKeysInRange(from, to));

            for (const record of existingGroup.records) {
                if (employeeChanged || !nextDateSet.has(record.date)) {
                    await revertLeaveAttendanceRecord(record);
                }
            }
        }

        const groupId =
            existingGroup?.groupId &&
            String(existingGroup.records?.[0]?.employeeMongoId || '') === String(employee._id)
                ? existingGroup.groupId
                : new mongoose.Types.ObjectId().toString();
        const markedBy = req.user?.id || null;
        const priorRequestedAt = revisingApprovedLeave
            ? (existingGroup?.records || []).map((row) => row.leaveRequestedAt).find(Boolean)
            : null;
        const requestedAt = priorRequestedAt || new Date();
        const editor = directApprove && revisingApprovedLeave ? await resolveActorEmployee(req) : null;
        const ineligibleNotes = [];
        if (noteIneligible && annualEligibility?.cycleNotEligible) {
            ineligibleNotes.push(
                `Not eligible for leave (${annualEligibility.eligibleDays}/${annualEligibility.requiredDays})`,
            );
        }
        if (noteIneligible && annualEligibility?.groupCap?.over) {
            const cap = annualEligibility.groupCap;
            ineligibleNotes.push(
                `Group annual leave cap ${cap.taken}/${cap.maxAllowed} in ${cap.groupLabel || 'group'}`,
            );
        }
        const reason = `${spec.requestedStatusLabel} request (${dayCount} day${dayCount === 1 ? '' : 's'})${
            ineligibleNotes.length
                ? ` · ${ineligibleNotes.join(' · ')}`
                : hrMayOverride
                  ? ' · HR override'
                  : ''
        }`;
        const rangeDates = dateKeysInRange(from, to);
        let specByDate = null;
        if (spec.requestedStatusKey === 'sick_leave') {
            specByDate = await resolveSickOverflowStatuses(employee, rangeDates, { excludeGroupId });
        }
        const hrResolved = await resolveFlowchartHrEmployee();
        const hrEmployee = hrResolved?.employee || null;
        const reporteeId = String(employee?.primaryReportee?._id || employee?.primaryReportee || '');
        const hrId = hrEmployee?._id ? String(hrEmployee._id) : '';
        const pendingSeed = (existingGroup?.records || []).find(
            (row) => String(row.leaveRequestStatus || '') === 'pending',
        );
        const approvalStage = pendingSeed
            ? inferLeaveApprovalStage(pendingSeed, { reporteeId, hrId })
            : openingLeaveApprovalStage(reporteeId, hrId);
        const stageApprover = approvalStage === LEAVE_STAGE_HR ? hrEmployee : employee.primaryReportee;
        if (!approveNow && !stageApprover?._id) {
            return res.status(400).json({
                message:
                    approvalStage === LEAVE_STAGE_HR
                        ? hrResolved?.message || 'HR is not configured in the Flowchart.'
                        : 'Primary reportee is required before requesting leave.',
            });
        }
        const saved = [];

        for (const dateKey of rangeDates) {
            const dayStatus = specByDate?.get(dateKey);
            const daySpec = dayStatus === 'authorized_leave' ? LEAVE_APPLY_SPECS.authorized : spec;
            const record = await writePendingLeaveDay({
                dateKey,
                employee,
                spec: daySpec,
                from,
                to,
                groupId,
                requestedAt,
                markedBy,
                reason:
                    dayStatus === 'authorized_leave'
                        ? `${reason} · Sick allowance used`
                        : reason,
                annualLeaveNotEligible: noteIneligible,
                leaveApprovalStage: approvalStage,
                approvedNow: directApprove,
                decidedBy: editor?._id || null,
            });
            saved.push(record);
        }

        if (directApprove) {
            const dayWord = dayCount === 1 ? 'day' : 'days';
            return res.status(200).json({
                message: revisingApprovedLeave
                    ? `${spec.requestedStatusLabel} updated for ${dayCount} ${dayWord}.`
                    : ineligibleNotes.length
                      ? `Annual leave approved. ${ineligibleNotes.join(' ')}`
                      : `Annual leave approved for ${dayCount} ${dayWord}.`,
                from,
                to,
                dayCount,
                statusKey: spec.requestedStatusKey,
                statusLabel: spec.requestedStatusLabel,
                leaveType: spec.leaveType,
                leaveRequestStatus: 'approved',
                annualLeaveNotEligible: Boolean(ineligibleNotes.length),
                attendanceId: saved[0] ? String(saved[0]._id) : '',
                count: saved.length,
            });
        }

        if (!approveNow) {
            const approvalAttendanceId = saved.reduce((min, row) => {
                const id = String(row?._id || '');
                return !min || (id && id < min) ? id : min;
            }, '');
            try {
                await notifyLeaveRequestApprover({
                    employee,
                    approver: stageApprover,
                    stage: approvalStage,
                    from,
                    to,
                    attendanceId: approvalAttendanceId || saved[0]?._id,
                    groupId,
                    requestedLabel: spec.requestedStatusLabel,
                    requestedStatusKey: spec.requestedStatusKey,
                    leaveRequestKind: spec.kind,
                    reason,
                });
            } catch (notifyError) {
                console.warn('[applyLeaveRange] leave notify failed:', notifyError?.message || notifyError);
            }

            const pendingWithName =
                approvalStage === LEAVE_STAGE_HR
                    ? leaveApprovalPersonName(hrEmployee) || 'HR'
                    : leaveApprovalPersonName(employee.primaryReportee) || 'Primary reportee';
            return res.status(200).json({
                message: escalateIneligibleAnnual
                    ? `Annual leave sent to ${pendingWithName}. This employee is not eligible for leave.`
                    : `${spec.requestedStatusLabel} request is pending with ${pendingWithName}.`,
                approvalStage,
                pendingWithName,
                from,
                to,
                dayCount,
                statusKey: spec.requestedStatusKey,
                statusLabel: spec.requestedStatusLabel,
                leaveType: spec.leaveType,
                leaveRequestStatus: 'pending',
                annualLeaveNotEligible: escalateIneligibleAnnual,
                attendanceId: saved[0] ? String(saved[0]._id) : '',
                count: saved.length,
                records: saved.map((row) => ({
                    id: String(row._id),
                    date: row.date,
                    statusKey: row.requestedStatusKey,
                    statusLabel: row.requestedStatusLabel,
                    leaveRequestStatus: row.leaveRequestStatus,
                })),
            });
        }

        const actor = await resolveActorEmployee(req);
        if (!actor) {
            return res.status(404).json({ message: 'No linked employee profile found for this user.' });
        }

        const result = await decideLeaveRequestInternal({
            attendanceId: String(saved[0]._id),
            decision: 'approved',
            approvedStatusKey: spec.requestedStatusKey,
            leavePayType,
            actor,
            hrBypass: hrFlags.isHr,
        });

        if (!result.ok) {
            return res.status(result.status || 400).json({ message: result.message });
        }

        return res.status(200).json({
            message: result.advanced
                ? `Accepted. This request is now pending with ${result.pendingWithName || 'HR'}.`
                : `${spec.requestedStatusLabel} approved for ${dayCount} day${
                      dayCount === 1 ? '' : 's'
                  }.`,
            advanced: Boolean(result.advanced),
            pendingWithName: result.pendingWithName || '',
            from,
            to,
            dayCount,
            statusKey: spec.requestedStatusKey,
            statusLabel: spec.requestedStatusLabel,
            leaveType: spec.leaveType,
            leaveRequestStatus: result.advanced ? 'pending' : 'approved',
            attendanceId: String(saved[0]._id),
            count: saved.length,
            record: result.record,
        });
    } catch (error) {
        console.error('[applyLeaveRange]', error);
        return res.status(500).json({
            message: error.message || 'Failed to apply leave.',
        });
    }
}

/**
 * POST /api/Leave/pending-requests/return
 * Put an approved leave back to a pending request and restore those attendance days.
 */
export async function returnLeaveRequest(req, res) {
    try {
        if (mongoose.connection.readyState !== 1) {
            return res.status(503).json({ message: 'Database not connected.' });
        }

        const hrFlags = await resolveLeaveHrFlags(req);
        if (!hrFlags.canReviseLeave) {
            return res.status(403).json({
                message: 'Only the flowchart HR or an admin super user can return a leave to a request.',
            });
        }

        const attendanceId = String(req.body?.attendanceId || req.body?.approvalId || '').trim();
        if (!attendanceId || !mongoose.Types.ObjectId.isValid(attendanceId)) {
            return res.status(400).json({ message: 'attendanceId is required.' });
        }

        const group = await loadEditableLeaveGroup(attendanceId);
        const approved = (group?.records || []).filter(
            (row) => String(row.leaveRequestStatus || '') === 'approved',
        );
        if (!approved.length) {
            return res.status(404).json({ message: 'No approved leave found to return.' });
        }

        const reopened = await reopenApprovedLeaveRecords(approved);
        const seed = reopened[0];
        const from = seed.leaveRequestFromDate || seed.date;
        const to = seed.leaveRequestToDate || reopened[reopened.length - 1]?.date || seed.date;
        const employee = await EmployeeBasic.findById(seed.employeeMongoId)
            .select('_id employeeId firstName lastName companyEmail workEmail email primaryReportee staffType')
            .populate('primaryReportee', 'firstName lastName employeeId companyEmail workEmail email')
            .lean();

        if (employee) {
            const hrResolved = await resolveFlowchartHrEmployee();
            const hrEmployee = hrResolved?.employee || null;
            const reporteeId = String(employee.primaryReportee?._id || employee.primaryReportee || '');
            const hrId = hrEmployee?._id ? String(hrEmployee._id) : '';
            const approvalStage = openingLeaveApprovalStage(reporteeId, hrId);
            const approver = approvalStage === LEAVE_STAGE_HR ? hrEmployee : employee.primaryReportee;
            for (const record of reopened) {
                record.leaveApprovalStage = approvalStage;
                await record.save();
            }
            const groupId = seed.leaveRequestGroupId || group?.groupId || '';
            try {
                await reopenExistingLeaveRequestTask({
                    requestIds: [
                        leaveDashboardRequestObjectId(groupId, seed._id),
                        groupId,
                        ...reopened.map((row) => row._id),
                    ],
                    approver: approver?._id ? approver : null,
                    employee,
                    stage: approvalStage,
                    from,
                    to,
                    attendanceId: String(seed._id),
                    groupId,
                    requestedLabel: seed.requestedStatusLabel || seed.statusLabel || 'Leave',
                    requestedStatusKey: seed.requestedStatusKey || '',
                    leaveRequestKind: seed.leaveRequestKind || 'leave',
                });
            } catch (taskError) {
                console.warn('[returnLeaveRequest] task reopen failed:', taskError?.message || taskError);
            }
        }

        return res.status(200).json({
            message: 'Leave returned to a request. Attendance for those days is back, and the existing task is open again.',
            attendanceId: String(seed._id),
            leaveRequestStatus: 'pending',
            count: reopened.length,
        });
    } catch (error) {
        console.error('[returnLeaveRequest]', error);
        return res.status(500).json({
            message: error.message || 'Failed to return this leave to a request.',
        });
    }
}

function readInboxMeta(value) {
    if (!value) return {};
    if (typeof value === 'object') return value;
    try {
        return JSON.parse(String(value));
    } catch {
        return {};
    }
}

function objectIdList(values) {
    return [...new Set((values || []).map((value) => String(value || '').trim()).filter((id) => mongoose.Types.ObjectId.isValid(id)))];
}

/** Drop the leave request's tasks and every bell row that points at it. */
async function purgeLeaveRequestArtifacts(records = [], extraIds = []) {
    const requestIds = new Set(objectIdList(extraIds));
    for (const record of records) {
        const groupId = String(record.leaveRequestGroupId || '').trim();
        const requestId = leaveDashboardRequestObjectId(groupId, record._id);
        if (mongoose.Types.ObjectId.isValid(String(requestId))) requestIds.add(String(requestId));
        if (mongoose.Types.ObjectId.isValid(String(record._id))) requestIds.add(String(record._id));
        if (mongoose.Types.ObjectId.isValid(groupId)) requestIds.add(groupId);
    }
    const idList = [...requestIds];
    if (!idList.length) return;

    const matchers = [{ requestId: { $in: idList } }];
    for (const id of idList) {
        matchers.push({ extra3: new RegExp(`"attendanceId":"${id}"`) });
        matchers.push({ extra3: new RegExp(`"leaveRequestGroupId":"${id}"`) });
    }
    const actions = await DashboardAction.find({
        $or: matchers,
        requestType: {
            $in: [LEAVE_DASHBOARD_REQUEST_TYPE, 'Attendance Leave Request', 'Employee Request Resend', 'Task Manager'],
        },
    })
        .select('_id')
        .lean();
    const actionIds = actions.map((row) => row._id);
    const tasks = actionIds.length
        ? await TaskManagerTask.find({ sourceDashboardActionId: { $in: actionIds } }).select('_id closeRequest').lean()
        : [];
    const taskIds = tasks.map((task) => task._id);
    const noticeIds = [];
    for (const task of tasks) {
        for (const notice of task.closeRequest?.reassignmentNotices || []) {
            if (mongoose.Types.ObjectId.isValid(String(notice?.requestId || ''))) noticeIds.push(notice.requestId);
        }
    }
    const bellOr = [];
    if (taskIds.length || noticeIds.length) bellOr.push({ requestId: { $in: [...taskIds, ...noticeIds] } });
    for (const taskId of taskIds) {
        const id = String(taskId);
        bellOr.push({ extra3: new RegExp(`"taskManagerId":"${id}"`) });
        bellOr.push({ extra3: new RegExp(`"taskKey":"(?:manual-)?${id}"`) });
    }
    if (bellOr.length) {
        await DashboardAction.deleteMany({ requestType: 'Task Manager', $or: bellOr });
    }
    if (taskIds.length) await TaskManagerTask.deleteMany({ _id: { $in: taskIds } });
    if (actionIds.length) await DashboardAction.deleteMany({ _id: { $in: actionIds } });
    await DashboardAction.deleteMany({
        requestId: { $in: idList },
        requestType: { $in: [LEAVE_DASHBOARD_REQUEST_TYPE, 'Attendance Leave Request', 'Employee Request Resend'] },
    });
    for (const record of records) {
        await dismissDecidedLeaveBells({
            employeeMongoId: record.employeeMongoId,
            from: record.leaveRequestFromDate || record.date,
            to: record.leaveRequestToDate || record.date,
            attendanceIds: [record._id],
            groupId: record.leaveRequestGroupId,
            outcome: 'Dismissed',
        });
    }
}

/**
 * POST /api/Leave/dashboard/pending-inbox/delete
 * Admin super user deletes a bell item, its task, and the request behind it.
 */
export async function deleteLeaveInboxItem(req, res) {
    try {
        if (mongoose.connection.readyState !== 1) {
            return res.status(503).json({ message: 'Database not connected.' });
        }
        if (!(await isReqUserSystemSuperUser(req.user))) {
            return res.status(403).json({ message: 'Only an admin super user can delete this request.' });
        }

        const item = req.body?.item && typeof req.body.item === 'object' ? req.body.item : req.body || {};
        const meta = readInboxMeta(item.extra3);
        const requestType = String(item.requestType || item.type || '').trim();
        const hub = Boolean(item.hubRequest || meta.hubRequest);

        if (requestType === 'Task Manager' || meta.taskManager) {
            const key = String(item.dashboardActionId || item.id || item.requestObjectId || '').trim();
            const { eraseTaskByKey } = await import('../stats/taskManagerTaskActions.js');
            const result = await eraseTaskByKey(key);
            if (!result.ok) {
                return res.status(result.status || 400).json({ message: result.message || 'Task not found.' });
            }
            return res.status(200).json({
                message: 'Deleted. The task, its notification, and the request were removed.',
            });
        }

        if (hub) {
            const hubId = String(item.requestObjectId || item.id || item.dashboardActionId || '').trim();
            if (mongoose.Types.ObjectId.isValid(hubId)) {
                await EmployeeHubRequest.deleteOne({ _id: hubId });
                await DashboardAction.deleteMany({ requestId: hubId });
            }
        }

        const attendanceId = String(
            meta.attendanceId || (!hub && (item.id || item.requestObjectId || item.dashboardActionId)) || '',
        ).trim();
        const group = mongoose.Types.ObjectId.isValid(attendanceId)
            ? await loadEditableLeaveGroup(attendanceId)
            : null;
        let records = (group?.records || []).filter((row) => {
            const status = String(row.leaveRequestStatus || '').trim();
            return status === 'pending' || status === 'approved' || status === 'rejected';
        });
        const groupId = String(meta.leaveRequestGroupId || group?.groupId || '').trim();
        if (!records.length && groupId) {
            records = await Attendance.find({
                leaveRequestGroupId: groupId,
                leaveRequestStatus: { $in: ['pending', 'approved', 'rejected'] },
            });
        }
        if (!records.length && !hub) {
            return res.status(404).json({ message: 'No leave request found to delete.' });
        }

        await purgeLeaveRequestArtifacts(records, [attendanceId, groupId, item.dashboardActionId, item.requestObjectId]);
        for (const record of records) {
            if (record.leaveRequestReason && record.reason === record.leaveRequestReason) {
                record.reason = '';
            }
            await revertLeaveAttendanceRecord(record);
        }

        return res.status(200).json({
            message: 'Deleted. The task, its notification, and the request were removed.',
            count: records.length,
        });
    } catch (error) {
        console.error('[deleteLeaveInboxItem]', error);
        return res.status(500).json({
            message: error.message || 'Failed to delete this request.',
        });
    }
}

/**
 * POST /api/Leave/pending-requests/remove
 * Admin super user removes an approved or pending leave request and clears it from those attendance days.
 */
export async function removeLeaveRequest(req, res) {
    try {
        if (mongoose.connection.readyState !== 1) {
            return res.status(503).json({ message: 'Database not connected.' });
        }

        const hrFlags = await resolveLeaveHrFlags(req);
        if (!hrFlags.canDeleteLeave) {
            return res.status(403).json({ message: 'Only an admin super user can delete a leave request.' });
        }

        const attendanceId = String(req.body?.attendanceId || req.body?.approvalId || '').trim();
        if (!attendanceId || !mongoose.Types.ObjectId.isValid(attendanceId)) {
            return res.status(400).json({ message: 'attendanceId is required.' });
        }

        const group = await loadEditableLeaveGroup(attendanceId);
        const records = (group?.records || []).filter((row) => {
            const status = String(row.leaveRequestStatus || '').trim();
            return status === 'pending' || status === 'approved';
        });
        if (!records.length) {
            return res.status(404).json({ message: 'No leave request found to remove.' });
        }

        for (const record of records) {
            if (record.leaveRequestReason && record.reason === record.leaveRequestReason) {
                record.reason = '';
            }
        }
        await purgeLeaveRequestArtifacts(records, [attendanceId, group.groupId]);
        for (const record of records) {
            await revertLeaveAttendanceRecord(record);
        }

        return res.status(200).json({
            message: 'Leave request removed. Those days are no longer marked as leave.',
            attendanceId,
            count: records.length,
        });
    } catch (error) {
        console.error('[removeLeaveRequest]', error);
        return res.status(500).json({
            message: error.message || 'Failed to remove leave request.',
        });
    }
}

/**
 * GET /api/Leave/team-track?year=YYYY|all&bucket=week|month&month=YYYY-MM
 * Leave-day totals for the team (approved leave marks), through today.
 * bucket=week: Sunday of the current week through today, one bar per day.
 * bucket=month with month: that month as Week 1–4 (1–7, 8–14, 15–21, 22–end).
 * year=all: rolling 12 months ending at the current month.
 * year=YYYY: January–December of that year.
 */
export async function getLeaveTeamTrack(req, res) {
    try {
        if (mongoose.connection.readyState !== 1) {
            return res.status(503).json({ message: 'Database not connected.' });
        }

        const dubai = getZonedParts(new Date(), getScheduledEmailTimeZone());
        const yearRaw = String(req.query.year || '').trim().toLowerCase();
        const isAll = yearRaw === 'all';
        const requestedYear = Number(req.query.year);
        const year = isAll
            ? 'all'
            : Number.isInteger(requestedYear) && requestedYear >= 2000 && requestedYear <= 2100
              ? requestedYear
              : dubai.year;

        const todayKey = `${dubai.year}-${String(dubai.month).padStart(2, '0')}-${String(dubai.day).padStart(2, '0')}`;
        const bucket = String(req.query.bucket || 'month').trim().toLowerCase() === 'week' ? 'week' : 'month';
        const monthKey = /^\d{4}-\d{2}$/.test(String(req.query.month || '').trim())
            ? String(req.query.month).trim()
            : '';
        const groupFilter = String(req.query.group || '').trim().toLowerCase();
        const employeeFilter = String(req.query.employeeId || '').trim();

        const [activeEmployees, locationRows] = await Promise.all([
            EmployeeBasic.find({
                profileStatus: 'active',
                status: { $ne: 'Left User' },
                employeeId: { $ne: 'VEGA-HR-0000' },
                ...REAL_EMPLOYEE_MONGO_FILTER,
            })
                .select('_id employeeId staffType firstName lastName')
                .lean()
                .maxTimeMS(12000),
            listActiveWorkLocations(),
        ]);

        const realEmployees = (activeEmployees || []).filter((row) => !isCompanyShellEmployee(row));
        const visibility = await loadEnrolledLeaveVisibilityByMongoId(realEmployees);
        const visibilityByCode = leaveVisibilityByEmployeeId(realEmployees, visibility);
        const locationByMongoId = new Map();
        const locationByCode = new Map();
        const nameByMongoId = new Map();
        const nameByCode = new Map();
        for (const emp of realEmployees) {
            const loc = normalizeStaffTypeKey(emp.staffType);
            const mongoId = String(emp._id);
            const name = [emp.firstName, emp.lastName].filter(Boolean).join(' ').trim();
            locationByMongoId.set(mongoId, loc);
            nameByMongoId.set(mongoId, name);
            const code = String(emp.employeeId || '').trim();
            if (code) {
                locationByCode.set(code, loc);
                nameByCode.set(code, name);
            }
        }
        const catalog = (locationRows || []).length
            ? locationRows
            : [
                  { key: 'office', label: 'Office' },
                  { key: 'site', label: 'Site' },
              ];
        const locationLabel = new Map(catalog.map((row) => [row.key, row.label || row.key]));
        const employeeIds = realEmployees
            .map((row) => String(row._id))
            .filter((id) => visibility.has(id));
        const enrolledCodes = realEmployees
            .filter((row) => visibility.has(String(row._id)))
            .map((row) => String(row.employeeId || '').trim())
            .filter(Boolean);

        const rolling = isAll ? rollingTrackWindow(dubai) : null;
        const rangeFrom = isAll ? rolling.from : `${year}-01-01`;
        const rangeTo = isAll ? rolling.to : `${year}-12-31`;
        const weekFrom = weekStartKey(todayKey);
        let from;
        let to;
        if (bucket === 'week') {
            from = weekFrom;
            to = todayKey;
        } else {
            from = monthKey ? `${monthKey}-01` : rangeFrom;
            const monthEnd = monthKey
                ? lastDateKeyOfMonth(Number(monthKey.slice(0, 4)), Number(monthKey.slice(5, 7)))
                : rangeTo;
            const cappedEnd = monthEnd < todayKey ? monthEnd : todayKey;
            to = cappedEnd < rangeTo ? cappedEnd : rangeTo;
        }
        const hasTrackRange = from <= to;

        const trackStatusKeys = trackStatusKeysForLeaveType(req.query.leaveType);
        const trackStatusKeySet = new Set(trackStatusKeys);
        const leaveRows =
            !hasTrackRange || employeeIds.length === 0
                ? []
                : await Attendance.find({
                      $and: [
                          {
                              $or: [
                                  { employeeMongoId: { $in: employeeIds } },
                                  ...(enrolledCodes.length ? [{ employeeId: { $in: enrolledCodes } }] : []),
                              ],
                          },
                          { date: { $gte: from, $lte: to } },
                          {
                              $or: [
                                  { statusKey: { $in: trackStatusKeys } },
                                  ...(trackStatusKeySet.has('compoff_leave') ? nextDayCompOffMatch().$or : []),
                              ],
                          },
                      ],
                  })
                      .select(
                          'employeeMongoId employeeId employeeName date statusKey requestedStatusKey leaveRequestStatus flexibleFromOtDate timeIn timeOut',
                      )
                      .lean()
                      .maxTimeMS(12000);

        const totalsByPeriod = new Map();
        const groupsByPeriod = new Map();
        const itemsByPeriod = new Map();
        const countedDays = new Set();
        const periodRows = bucket === 'week'
            ? currentWeekDayRows(todayKey)
            : monthKey
              ? monthFourWeekRows(monthKey, todayKey)
              : (isAll
                    ? monthPeriodRows(rolling.startYear, rolling.startMonth, rolling.endYear, rolling.endMonth)
                    : MONTH_LABELS.map((label, index) => ({
                          label,
                          periodKey: `${year}-${String(index + 1).padStart(2, '0')}`,
                      }))
              ).filter((period) => period.periodKey <= todayKey.slice(0, 7));

        const periodForDate = (dateKey) => {
            if (bucket === 'week' || monthKey) {
                return (
                    periodRows.find(
                        (period) => period.from && dateKey >= period.from && dateKey <= period.to,
                    ) || null
                );
            }
            const key = dateKey.slice(0, 7);
            return periodRows.find((period) => period.periodKey === key) || null;
        };

        const addTrackDay = (row, employee) => {
            const dateKey = String(row?.date || '');
            let statusKey = leaveStatusKeyForCount(row);
            const requestedKey = String(row?.requestedStatusKey || '').trim();
            const requestStatus = String(row?.leaveRequestStatus || '').trim();
            if (
                statusKey === 'unauthorized_leave' &&
                requestStatus === 'approved' &&
                ['on_leave', 'authorized_leave', 'sick_leave'].includes(requestedKey)
            ) {
                statusKey = requestedKey;
            }
            if (!trackStatusKeySet.has(statusKey)) return;
            if (!dateKey || !statusKey || dateKey > todayKey) return;
            const mongoId = String(row.employeeMongoId || employee?._id || '');
            const code = String(row.employeeId || employee?.employeeId || '').trim();
            const dayKey = `${mongoId || code}|${dateKey}`;
            if (countedDays.has(dayKey)) return;
            if (
                !isEmployeeLeaveDateVisible(mongoId, dateKey, visibility) &&
                !isLeaveEntryVisible({ ...row, employeeMongoId: mongoId, employeeId: code, date: dateKey }, visibility, visibilityByCode)
            ) {
                return;
            }
            const monthOfDay = dateKey.slice(0, 7);
            const processingStart =
                visibility.get(mongoId) || visibilityByCode.get(code);
            if (processingStart && String(processingStart).slice(0, 7) > monthOfDay) return;
            const locKey =
                locationByMongoId.get(mongoId) ||
                locationByCode.get(code) ||
                'office';
            if (groupFilter && groupFilter !== 'all' && locKey !== groupFilter) return;
            if (
                employeeFilter &&
                mongoId !== employeeFilter &&
                code !== employeeFilter
            ) {
                return;
            }
            const period = periodForDate(dateKey);
            if (!period) return;
            countedDays.add(dayKey);
            const periodKey = period.periodKey;
            if (!totalsByPeriod.has(periodKey)) totalsByPeriod.set(periodKey, {});
            const periodCounts = totalsByPeriod.get(periodKey);
            periodCounts[statusKey] = (periodCounts[statusKey] || 0) + 1;
            if (!groupsByPeriod.has(periodKey)) groupsByPeriod.set(periodKey, new Map());
            const locCounts = groupsByPeriod.get(periodKey);
            locCounts.set(locKey, (locCounts.get(locKey) || 0) + 1);
            if (!itemsByPeriod.has(periodKey)) itemsByPeriod.set(periodKey, []);
            itemsByPeriod.get(periodKey).push({
                employeeMongoId: mongoId,
                employeeName: row.employeeName || nameByMongoId.get(mongoId) || nameByCode.get(code) || 'Employee',
                leaveType: LEAVE_TRACK_META[statusKey]?.fullLabel || statusKey,
                date: dateKey,
                groupKey: locKey,
                groupLabel: locationLabel.get(locKey) || locKey,
            });
        };

        for (const row of leaveRows || []) {
            addTrackDay(row);
        }

        const historicalProfiles = await loadHistoricalLeaveProfilesByEmployeeId(enrolledCodes);
        for (const emp of realEmployees) {
            if (!visibility.has(String(emp._id))) continue;
            const overlayRows = overlayAttendanceRowsForEmployee({
                profile: historicalProfiles.get(String(emp.employeeId || '').trim()),
                employee: emp,
                from,
                to,
                statusKeys: trackStatusKeySet,
            });
            for (const row of overlayRows) {
                addTrackDay(
                    {
                        ...row,
                        employeeMongoId: String(emp._id),
                        employeeId: emp.employeeId,
                        employeeName: nameByMongoId.get(String(emp._id)) || '',
                    },
                    emp,
                );
            }
        }

        const months = periodRows.map((period) =>
            teamTrackPeriodRow({
                label: period.label,
                periodKey: period.periodKey,
                monthCounts: totalsByPeriod.get(period.periodKey) || {},
                locCounts: groupsByPeriod.get(period.periodKey) || new Map(),
                catalog,
                locationLabel,
                items: (itemsByPeriod.get(period.periodKey) || []).sort(
                    (a, b) => a.date.localeCompare(b.date) || a.employeeName.localeCompare(b.employeeName),
                ),
            }),
        );

        return res.status(200).json({
            message: 'Leave team track fetched successfully',
            year,
            from,
            to,
            today: todayKey,
            bucket,
            rangeLabel: bucket === 'week'
                ? currentWeekRangeLabel(weekFrom, todayKey)
                : isAll
                  ? rolling.rangeLabel
                  : String(year),
            months,
            series: Object.entries(LEAVE_TRACK_META).map(([statusKey, meta]) => ({
                statusKey,
                dataKey:
                    statusKey === 'authorized_leave'
                        ? 'authorizedLeave'
                        : statusKey === 'unauthorized_leave'
                          ? 'unauthorizedLeave'
                          : statusKey === 'sick_leave'
                            ? 'sickLeave'
                            : statusKey === 'compoff_leave'
                              ? 'compoffLeave'
                              : 'annualLeave',
                label: meta.label,
                fullLabel: meta.fullLabel,
            })),
        });
    } catch (error) {
        console.error('[getLeaveTeamTrack]', error);
        return res.status(500).json({
            message: error.message || 'Failed to fetch leave team track.',
        });
    }
}

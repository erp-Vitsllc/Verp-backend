import EmployeeBasic from '../models/EmployeeBasic.js';
import SalaryEnrollment from '../models/SalaryEnrollment.js';
import {
    buildSalarySlipPayload,
    monthKeyOf,
    salarySlipPayrollFigures,
} from './buildSalarySlipPayload.js';
import {
    joiningMonthProcessingStart,
    loadEnrolledLeaveVisibilityByMongoId,
} from './leaveSalaryVisibility.js';
import { currentSalaryMonthKey, salaryYearMonth } from './salaryEnrollmentStartMonth.js';
import { getScheduledEmailTimeZone, getZonedParts } from './scheduleDailyAtMidnight.js';

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

export function money2(value) {
    return Math.round((Number(value) || 0) * 100) / 100;
}

function pad2(value) {
    return String(value).padStart(2, '0');
}

export function shiftDateKey(dateKey, days) {
    const raw = String(dateKey || '').trim();
    if (!ISO_DATE.test(raw)) return '';
    const [year, month, day] = raw.split('-').map(Number);
    const next = new Date(Date.UTC(year, month - 1, day + Number(days || 0)));
    return `${next.getUTCFullYear()}-${pad2(next.getUTCMonth() + 1)}-${pad2(next.getUTCDate())}`;
}

export function monthEndKey(monthKey) {
    const key = monthKeyOf(monthKey);
    if (!key) return '';
    const [year, month] = key.split('-').map(Number);
    return `${key}-${pad2(new Date(Date.UTC(year, month, 0)).getUTCDate())}`;
}

export function dubaiTodayKey(now = new Date()) {
    const dubai = getZonedParts(now, getScheduledEmailTimeZone());
    return `${dubai.year}-${pad2(dubai.month)}-${pad2(dubai.day)}`;
}

function joiningMonthOpenDate(joinKey, processingStart) {
    const join = String(joinKey || '').trim();
    const start = String(processingStart || '').trim();
    if (!ISO_DATE.test(join) || !ISO_DATE.test(start)) return '';
    if (start.slice(0, 7) !== join.slice(0, 7) || start < join) return '';
    return start;
}

/** Same month window the employee page already uses: joining/processing start through yesterday. */
export function countStartForMonth(monthKey, joinKey, processingStart) {
    const open = joiningMonthOpenDate(joinKey, processingStart);
    if (open.startsWith(monthKey) && open > `${monthKey}-01`) return open;
    const join = String(joinKey || '').trim();
    if (join.startsWith(monthKey) && join > `${monthKey}-01`) return join;
    return `${monthKey}-01`;
}

export function countEndForMonth(monthKey, todayKey) {
    const end = monthEndKey(monthKey);
    if (!end) return '';
    if (monthKey < todayKey.slice(0, 7)) return end;
    if (monthKey > todayKey.slice(0, 7)) return '';
    const yesterday = shiftDateKey(todayKey, -1);
    if (!yesterday || yesterday < `${monthKey}-01`) return '';
    return yesterday < end ? yesterday : end;
}

export function elapsedMonthDays(countFrom, countTo) {
    if (!ISO_DATE.test(countFrom) || !ISO_DATE.test(countTo) || countTo < countFrom) return 0;
    const [y1, m1, d1] = countFrom.split('-').map(Number);
    const [y2, m2, d2] = countTo.split('-').map(Number);
    return Math.round((Date.UTC(y2, m2 - 1, d2) - Date.UTC(y1, m1 - 1, d1)) / 86400000) + 1;
}

function toDateKey(value) {
    if (!value) return '';
    if (typeof value === 'string' && ISO_DATE.test(value.slice(0, 10))) return value.slice(0, 10);
    const date = value instanceof Date ? value : new Date(value);
    if (Number.isNaN(date.getTime())) return '';
    return `${date.getUTCFullYear()}-${pad2(date.getUTCMonth() + 1)}-${pad2(date.getUTCDate())}`;
}

function escapeRegex(value) {
    return String(value || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Running accumulated salary from the saved slip figures.
 * Closed months use the slip net. The current month uses the same share,
 * additions, and deductions the employee page already applied.
 */
export function accumulatedFromSlipFigures({
    figures,
    monthKey,
    currentMonth,
    elapsedDays,
    calendarDays,
}) {
    const monthly = Number(figures?.monthlySalary) || 0;
    if (!(monthly > 0)) return 0;
    if (monthKey < currentMonth) return Math.max(0, money2(figures?.netSalary));
    const share = calendarDays > 0 ? elapsedDays / calendarDays : 0;
    return Math.max(
        0,
        money2(monthly * share + (Number(figures?.extra) || 0) - (Number(figures?.deduction) || 0)),
    );
}

async function loadSalarySlipEnrollment(employeeId) {
    const emp = await EmployeeBasic.findOne({ employeeId }).select('employeeId').lean();
    const code = String(emp?.employeeId || employeeId).trim();
    const enrollment = await SalaryEnrollment.findOne({
        employeeId: new RegExp(`^${escapeRegex(code)}$`, 'i'),
    })
        .select('fromMonth')
        .lean();
    return {
        code,
        enrolled: Boolean(enrollment),
        fromMonth: salaryYearMonth(enrollment?.fromMonth),
    };
}

export async function loadEmployeeMonthPayFigures(employee, monthValue, now = new Date()) {
    const monthKey = monthKeyOf(monthValue);
    if (!employee || !monthKey) {
        return { monthKey, figures: null };
    }

    const employeeCode = String(employee.employeeId || '').trim();
    const gate = await loadSalarySlipEnrollment(employeeCode);
    const currentMonth = currentSalaryMonthKey(now);
    const start = salaryYearMonth(gate.fromMonth);
    if (!gate.enrolled || (start && monthKey < start) || (currentMonth && monthKey > currentMonth)) {
        return { monthKey, figures: null };
    }

    const slip = await buildSalarySlipPayload({ employeeId: gate.code || employeeCode, monthKey });
    const figures = salarySlipPayrollFigures(slip);
    const todayKey = dubaiTodayKey(now);
    const joinKey = toDateKey(employee.dateOfJoining || employee.joiningDate);
    const visibility = await loadEnrolledLeaveVisibilityByMongoId([employee]);
    const processingStart = joiningMonthProcessingStart(
        visibility.get(String(employee._id)) || '',
        joinKey,
    );
    const countFrom = countStartForMonth(monthKey, joinKey, processingStart);
    const countTo = countEndForMonth(monthKey, todayKey);
    const calendarDays = Number(monthEndKey(monthKey).slice(-2)) || 0;
    const elapsedDays = elapsedMonthDays(countFrom, countTo);
    const accumulated = accumulatedFromSlipFigures({
        figures,
        monthKey,
        currentMonth,
        elapsedDays,
        calendarDays,
    });
    const monthly = Number(figures.monthlySalary) || 0;

    return {
        monthKey,
        figures: {
            ...figures,
            accumulated,
            accumulatedPct: monthly > 0 ? Math.round((accumulated / monthly) * 10000) / 100 : 0,
            elapsedMonthDays: elapsedDays,
            calendarDays,
            countFrom,
            countTo,
            monthClosed: monthKey < currentMonth,
        },
    };
}

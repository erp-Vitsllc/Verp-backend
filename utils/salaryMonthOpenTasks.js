import crypto from 'crypto';
import mongoose from 'mongoose';
import DashboardAction from '../models/DashboardAction.js';
import EmployeeBasic from '../models/EmployeeBasic.js';
import PayrollSettings from '../models/PayrollSettings.js';
import SalaryEnrollment from '../models/SalaryEnrollment.js';
import SalaryHistoricalProfile from '../models/SalaryHistoricalProfile.js';
import SalaryMonthDmf from '../models/SalaryMonthDmf.js';
import SalaryMonthPayment from '../models/SalaryMonthPayment.js';
import TaskManagerTask from '../models/TaskManagerTask.js';
import { REAL_EMPLOYEE_MONGO_FILTER, isCompanyShellEmployee } from './attendanceEmployeeFilters.js';
import { isPlaceholderEmployeeId } from './employeeIdPrefix.js';
import { finishEmployeeWorkflowTasks } from './employeeWorkflowTask.js';
import { getDepartmentHOD } from './getDepartmentHOD.js';
import { monthPayrollProcessStatusLabel } from './salaryDmfApproval.js';
import {
    currentSalaryMonthKey,
    enrollmentCoversSalaryMonth,
    salaryRegisterMonthRange,
    salaryYearMonth,
} from './salaryEnrollmentStartMonth.js';
import { salaryMonthPaymentLabel } from './salarySlotRules.js';
import { syncDashboardAction } from './syncDashboard.js';

export const SALARY_MONTH_OPEN = 'Salary Month Open';

const MONTH_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function personKey(value) {
    return String(value || '').trim().replace(/\s+/g, '').toUpperCase();
}

function monthRowLabel(ym) {
    const match = /^(\d{4})-(\d{2})$/.exec(String(ym || ''));
    if (!match) return String(ym || '');
    const short = MONTH_SHORT[Number(match[2]) - 1];
    return short ? `1 ${short} ${match[1]}` : String(ym);
}

function activePayrollEmployee(emp) {
    if (!emp || isCompanyShellEmployee(emp) || isPlaceholderEmployeeId(emp.employeeId)) return false;
    if (String(emp.status || '') === 'Left User') return false;
    return String(emp.profileStatus || '').trim().toLowerCase() === 'active';
}

function employeeWorkedInMonth(emp, ym, currentYm) {
    const join = salaryYearMonth(emp?.dateOfJoining);
    if (join && join > ym) return false;
    if (String(emp?.status || '') === 'Left User') {
        if (ym >= currentYm) return false;
        const exit = salaryYearMonth(emp?.noticeRequest?.exitDate);
        if (exit && exit < ym) return false;
    }
    return true;
}

/** A salary row stays open until the process is Processed and the payment is Paid. */
export function salaryMonthNeedsWork({ processStatus, paymentStatus } = {}) {
    const process = String(processStatus || '').trim().toLowerCase();
    const payment = String(paymentStatus || '').trim().toLowerCase();
    return !(process === 'processed' && payment === 'paid');
}

export function salaryMonthOpenRequestId(monthKey) {
    const hex = crypto.createHash('sha256').update(`salary-month-open:${monthKey}`).digest('hex').slice(0, 24);
    return new mongoose.Types.ObjectId(hex);
}

export function salaryMonthOpenCopy(row = {}) {
    const label = monthRowLabel(row.monthKey);
    const process = String(row.processStatus || 'Pending').trim() || 'Pending';
    const payment = String(row.paymentStatus || 'Not paid').trim() || 'Not paid';
    return {
        extra1: `${label} — complete the salary process and payment`,
        extra2: `Process ${process} · Payment ${payment}`,
    };
}

/** Same month rows as the salary list, without year or employee filters. */
export async function listSalaryRegisterStatuses(now = new Date()) {
    const payroll = await PayrollSettings.findOne({ key: 'default' })
        .select('hiddenSalaryMonths')
        .lean();
    const hidden = new Set(
        (payroll?.hiddenSalaryMonths || []).map((value) => String(value || '').trim()).filter(Boolean),
    );
    const [enrollments, lockedProfiles] = await Promise.all([
        SalaryEnrollment.find({}).select('employeeId fromMonth processDate salaryDate').lean(),
        SalaryHistoricalProfile.find({ workflowStatus: 'locked' }).select('employeeId verpStartDate').lean(),
    ]);
    const periods = [];
    for (const row of enrollments || []) {
        const from = salaryYearMonth(row.fromMonth);
        if (from) periods.push(from);
    }
    for (const row of lockedProfiles || []) {
        const from = salaryYearMonth(row.verpStartDate);
        if (from) periods.push(from);
    }
    const startYm = periods.sort()[0] || '';
    const monthKeys = salaryRegisterMonthRange({ earliestPeriodYm: startYm, now }).filter((ym) => !hidden.has(ym));
    if (!monthKeys.length) return [];

    const currentMonth = currentSalaryMonthKey(now);

    const ids = [...new Set((enrollments || []).map((row) => String(row.employeeId || '').trim()).filter(Boolean))];
    const people = ids.length
        ? await EmployeeBasic.find({ employeeId: { $in: ids }, ...REAL_EMPLOYEE_MONGO_FILTER })
            .select('employeeId status profileStatus dateOfJoining noticeRequest.exitDate')
            .lean()
        : [];
    const peopleByCode = new Map((people || []).map((emp) => [personKey(emp.employeeId), emp]));
    const [dmfRows, slotRows] = await Promise.all([
        SalaryMonthDmf.find({ monthKey: { $in: monthKeys } }).select('monthKey dmfApproval').lean(),
        SalaryMonthPayment.find({ monthKey: { $in: monthKeys } }).select('monthKey status employeeIds').lean(),
    ]);
    const dmfByMonth = new Map((dmfRows || []).map((row) => [String(row.monthKey), row.dmfApproval]));
    const slotsByMonth = new Map();
    for (const slot of slotRows || []) {
        const key = String(slot.monthKey || '');
        if (!slotsByMonth.has(key)) slotsByMonth.set(key, []);
        slotsByMonth.get(key).push(slot);
    }

    return monthKeys.map((monthKey) => {
        const enrolledIds = [];
        const seen = new Set();
        for (const row of enrollments || []) {
            const key = personKey(row.employeeId);
            if (!key || seen.has(key) || !enrollmentCoversSalaryMonth(row, monthKey)) continue;
            const emp = peopleByCode.get(key);
            if (!emp || !activePayrollEmployee(emp) || !employeeWorkedInMonth(emp, monthKey, currentMonth)) continue;
            seen.add(key);
            enrolledIds.push(String(emp.employeeId || '').trim());
        }
        return {
            monthKey,
            processStatus: monthPayrollProcessStatusLabel(dmfByMonth.get(monthKey)),
            paymentStatus: salaryMonthPaymentLabel({
                enrolledIds,
                slots: slotsByMonth.get(monthKey) || [],
            }),
        };
    });
}

async function closeSalaryMonthOpen(requestId) {
    await syncDashboardAction({
        requestId,
        requestType: SALARY_MONTH_OPEN,
        status: 'Approved',
        comment: 'The salary process is complete and the payment is paid.',
    });
    await finishEmployeeWorkflowTasks(requestId, SALARY_MONTH_OPEN, {
        taskStatus: 'Completed',
        event: 'Completed',
        detail: 'The salary process is complete and the payment is paid.',
        actorName: 'Accounts',
    });
}

async function refreshSalaryMonthTask(action, accounts, copy) {
    if (!action?._id) return;
    const name = `${accounts.firstName || ''} ${accounts.lastName || ''}`.trim();
    const tasks = await TaskManagerTask.find({
        sourceDashboardActionId: action._id,
        status: { $ne: 'Cancelled' },
    });
    const open = tasks.find((task) => !['Completed', 'Rejected'].includes(String(task.status || '')));
    const keep = open || tasks[0];
    if (!keep) return;
    keep.status = 'Pending';
    keep.taskType = 'System Task';
    keep.taskName = copy.extra1;
    keep.description = copy.extra2;
    keep.assignee = accounts._id;
    keep.assigneeEmpId = accounts.employeeId || keep.assigneeEmpId || '';
    if (name) keep.assigneeName = name;
    await keep.save();
}

let syncing = null;

/** One Accounts bell and one system task for each salary row that is not processed and paid. */
export async function syncSalaryMonthOpenTasks() {
    if (syncing) return syncing;
    syncing = runSalaryMonthOpenTasks().finally(() => {
        syncing = null;
    });
    return syncing;
}

async function runSalaryMonthOpenTasks() {
    const accounts = await getDepartmentHOD('accounts');
    if (!accounts?._id) return { opened: 0, closed: 0 };
    const months = await listSalaryRegisterStatuses();
    const liveIds = new Set(months.map((row) => String(salaryMonthOpenRequestId(row.monthKey))));
    const pending = await DashboardAction.find({
        requestType: SALARY_MONTH_OPEN,
        status: 'Pending',
    }).select('_id requestId extra1 extra2 assignedTo').lean();
    const pendingByRequest = new Map(pending.map((row) => [String(row.requestId), row]));
    const pendingIds = pending.map((row) => row._id);
    const openTasks = pendingIds.length
        ? await TaskManagerTask.find({
            sourceDashboardActionId: { $in: pendingIds },
            status: { $in: ['Pending', 'In Progress'] },
        }).select('sourceDashboardActionId taskName description assignee').lean()
        : [];
    const taskByAction = new Map(openTasks.map((task) => [String(task.sourceDashboardActionId), task]));
    let closed = 0;
    for (const row of pending) {
        if (liveIds.has(String(row.requestId))) continue;
        await closeSalaryMonthOpen(row.requestId);
        closed += 1;
    }
    let opened = 0;
    for (const row of months) {
        const requestId = salaryMonthOpenRequestId(row.monthKey);
        const existing = pendingByRequest.get(String(requestId));
        if (!salaryMonthNeedsWork(row)) {
            if (existing) {
                await closeSalaryMonthOpen(requestId);
                closed += 1;
            }
            continue;
        }
        const copy = salaryMonthOpenCopy(row);
        const task = existing ? taskByAction.get(String(existing._id)) : null;
        const actionMatches = existing
            && String(existing.extra1 || '') === copy.extra1
            && String(existing.extra2 || '') === copy.extra2
            && String(existing.assignedTo || '') === String(accounts._id);
        const taskMatches = task
            && String(task.taskName || '') === copy.extra1
            && String(task.description || '') === copy.extra2
            && String(task.assignee || '') === String(accounts._id);
        if (actionMatches && taskMatches) {
            opened += 1;
            continue;
        }
        const href = `/HRM/Salary/${encodeURIComponent(row.monthKey)}`;
        await syncDashboardAction({
            requestId,
            requestType: SALARY_MONTH_OPEN,
            assignedTo: accounts._id,
            status: 'Pending',
            requestedByName: 'Accounts',
            subjectName: monthRowLabel(row.monthKey),
            extra1: copy.extra1,
            extra2: copy.extra2,
            extra3: JSON.stringify({ path: href, href, monthKey: row.monthKey }),
        });
        const action = await DashboardAction.findOne({
            requestId,
            requestType: SALARY_MONTH_OPEN,
            status: 'Pending',
        }).select('_id').lean();
        await refreshSalaryMonthTask(action, accounts, copy);
        opened += 1;
    }
    return { opened, closed };
}

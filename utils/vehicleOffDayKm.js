import mongoose from 'mongoose';
import nodemailer from 'nodemailer';
import DashboardAction from '../models/DashboardAction.js';
import EmployeeBasic from '../models/EmployeeBasic.js';
import Holiday from '../models/Holiday.js';
import TaskManagerTask from '../models/TaskManagerTask.js';
import User from '../models/User.js';
import VehicleOffDayKmUse from '../models/VehicleOffDayKmUse.js';
import WorkingTime from '../models/WorkingTime.js';
import Fine from '../models/Fine.js';
import { activeProjectCoordinator } from './employeeWorkflowTask.js';
import { resolveEmployeeEmail } from './resolveEmployeeEmail.js';
import { sendErpEmail } from './emailDispatch.js';
import { withFrontendPath } from './resolveFrontendBaseUrl.js';
import { ensureAttachmentPersistedToS3 } from './s3Upload.js';
import { syncDraftFineSubmitTask } from './fineStageAuth.js';

export const VEHICLE_OFF_DAY_KM_TYPE = 'Vehicle Off Day Km';
const WEEKDAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
const MAX_BILL_BYTES = 5 * 1024 * 1024;
const UNINFORMED_REASON = 'The vehicle ran on a weekend or holiday without being informed.';

function personName(person) {
    return `${person?.firstName || ''} ${person?.lastName || ''}`.trim();
}

function sameEmployee(user, employee) {
    if (!user || !employee?._id) return false;
    if (user.employeeObjectId && String(user.employeeObjectId) === String(employee._id)) return true;
    const left = String(user.employeeId || '').trim().toLowerCase();
    const right = String(employee.employeeId || '').trim().toLowerCase();
    return Boolean(left && right && left === right);
}

function mailTransport() {
    const emailUser = process.env.EMAIL_USER?.trim();
    const emailPass = process.env.EMAIL_PASS?.trim();
    if (!emailUser || !emailPass) return null;
    return nodemailer.createTransport({
        host: 'smtp.office365.com',
        port: 587,
        secure: false,
        auth: { user: emailUser, pass: emailPass },
    });
}

function escapeHtml(value) {
    return String(value ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
}

function dateLabel(dateKey) {
    const [year, month, day] = String(dateKey || '').split('-');
    if (!year || !month || !day) return dateKey || '';
    return `${day}/${month}/${year}`;
}

function amount(value) {
    const number = Number(value);
    return Number.isFinite(number) ? number.toFixed(2) : '0.00';
}

function whoOf(event) {
    const name = String(event?.employeeName || '').trim();
    if (name && name.toLowerCase() !== 'unassigned') return name;
    return String(event?.plate || '').trim() || 'This user';
}

function pdfBytes(data) {
    const raw = String(data || '').replace(/^data:.*?;base64,/, '').replace(/\s/g, '');
    if (!raw) return 0;
    const padding = raw.endsWith('==') ? 2 : raw.endsWith('=') ? 1 : 0;
    return Math.floor((raw.length * 3) / 4) - padding;
}

export async function loadOffDayCalendar(monthKey) {
    const key = String(monthKey || '').trim();
    const [working, holidays] = await Promise.all([
        WorkingTime.findOne({ key: 'default' }).select('office').lean(),
        /^\d{4}-\d{2}$/.test(key)
            ? Holiday.find({ date: { $regex: `^${key}-\\d{2}$` } }).select('date').lean()
            : [],
    ]);
    const week = working?.office && typeof working.office === 'object' ? working.office : null;
    const offWeek = new Set();
    if (!week) {
        offWeek.add(0);
        offWeek.add(6);
    } else {
        WEEKDAYS.forEach((name, index) => {
            if (week[name]?.isOffDay) offWeek.add(index);
        });
    }
    return {
        offWeek,
        holidays: new Set((holidays || []).map((row) => String(row.date || '').trim()).filter(Boolean)),
    };
}

export function dateIsOffDay(dateKey, calendar) {
    const [year, month, day] = String(dateKey || '').split('-').map(Number);
    if (!year || !month || !day || !calendar) return false;
    if (calendar.holidays?.has(dateKey)) return true;
    return calendar.offWeek?.has(new Date(year, month - 1, day).getDay()) === true;
}

async function upsertOffDayTask(action, coordinator, title, description) {
    if (!action?._id || !coordinator?.employee?._id) return;
    const employee = coordinator.employee;
    const assigneeName = String(coordinator.name || '').trim();
    const rows = await TaskManagerTask.find({ sourceDashboardActionId: action._id }).sort({ updatedAt: -1 });
    const open = rows.find((row) => !['Completed', 'Rejected', 'Cancelled'].includes(String(row.status || '')));
    if (open) {
        open.taskType = 'System Task';
        open.priority = 'High';
        open.taskName = title;
        open.description = description;
        open.assignee = employee._id;
        open.assigneeEmpId = employee.employeeId || '';
        open.assigneeName = assigneeName;
        open.requestedByName = 'System';
        await open.save();
        return;
    }
    if (rows.length) return;
    await TaskManagerTask.create({
        sourceDashboardActionId: action._id,
        taskType: 'System Task',
        priority: 'High',
        taskName: title,
        description,
        assignee: employee._id,
        assigneeEmpId: employee.employeeId || '',
        assigneeName,
        completionDate: new Date(),
        requestedByName: 'System',
        status: 'Pending',
        history: [{
            event: 'Created',
            detail: description,
            actorName: 'System',
            createdAt: new Date(),
        }],
    });
}

async function mailCoordinator(coordinator, event, monthKey) {
    const resolved = resolveEmployeeEmail(coordinator?.employee);
    const email = String(resolved?.email || '').trim();
    if (!email) return;
    const href = withFrontendPath(`/HRM/Asset/Vehicle?access=kilometers&monthKey=${monthKey}`);
    const html = `
        <p>Hello ${escapeHtml(coordinator.name || 'there')},</p>
        <p><strong>${escapeHtml(whoOf(event))}</strong> used the vehicle on a weekend or holiday.</p>
        <p>${escapeHtml(event.plate || 'Vehicle')} on ${escapeHtml(dateLabel(event.date))} used ${escapeHtml(amount(event.km))} km.</p>
        <p><a href="${escapeHtml(href)}">Open Kilometers Updates</a></p>
    `;
    await sendErpEmail({
        transporter: mailTransport(),
        from: `"VeRP Notifications" <${process.env.EMAIL_USER?.trim() || 'noreply@verp.cloud'}>`,
        to: email,
        subject: `${whoOf(event)} weekend or holiday kilometer check`,
        html,
        dedupeKey: `vehicle-off-day-km|${event.vehicleId}|${event.date}`,
        module: 'vehicle',
        emailType: 'VehicleOffDayKm',
        recordId: String(event.vehicleId || ''),
        metadata: { subjectCategory: 'action' },
    });
}

/** One project-coordinator check per vehicle day that has kilometers on a weekend or holiday. */
export async function syncVehicleOffDayKmNotices({ monthKey, events = [] } = {}) {
    const key = String(monthKey || '').trim();
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(key)) return { created: 0 };
    const coordinator = await activeProjectCoordinator();
    const employee = coordinator?.employee;
    if (!employee?._id) return { created: 0, reason: 'no_coordinator' };

    const wanted = new Map();
    for (const event of events) {
        const date = String(event?.date || '').trim();
        const vehicleId = String(event?.vehicleId || '').trim();
        if (!date.startsWith(`${key}-`) || !mongoose.Types.ObjectId.isValid(vehicleId)) continue;
        if (!(Number(event.km) > 0)) continue;
        wanted.set(`${vehicleId}|${date}`, {
            ...event,
            vehicleId,
            date,
            plate: String(event.plate || '').trim(),
            employeeName: String(event.employeeName || '').trim(),
            employeeId: String(event.employeeId || '').trim(),
        });
    }

    const existing = await DashboardAction.find({
        requestType: VEHICLE_OFF_DAY_KM_TYPE,
        extra2: { $regex: `^${key}-\\d{2}$` },
    });
    const staleIds = existing
        .filter((row) => row.status === 'Pending' && !wanted.has(`${row.requestId}|${row.extra2}`))
        .map((row) => row._id);
    if (staleIds.length) {
        await DashboardAction.updateMany(
            { _id: { $in: staleIds } },
            { $set: { status: 'Dismissed', comment: 'This day no longer has weekend or holiday kilometers', actionedDate: new Date() } },
        );
        await TaskManagerTask.updateMany(
            { sourceDashboardActionId: { $in: staleIds }, status: { $nin: ['Completed', 'Cancelled', 'Rejected'] } },
            { $set: { status: 'Cancelled' } },
        );
    }

    const byKey = new Map(existing.map((row) => [`${row.requestId}|${row.extra2}`, row]));
    let created = 0;
    for (const event of wanted.values()) {
        const title = `${whoOf(event)} weekend or holiday kilometer check`;
        const description = `${event.plate || 'Vehicle'} on ${dateLabel(event.date)} used ${amount(event.km)} km on a weekend or holiday.`;
        const extra3 = JSON.stringify({
            module: 'vehicle',
            isFleetVehicle: true,
            date: event.date,
            monthKey: key,
            plate: event.plate || '',
            km: Number(event.km) || 0,
            employeeName: whoOf(event),
            detailsPath: `/HRM/Asset/Vehicle?access=kilometers&monthKey=${key}`,
        });
        let action = byKey.get(`${event.vehicleId}|${event.date}`);
        if (action && ['Approved', 'Rejected'].includes(String(action.status || ''))) continue;
        if (action) {
            if (action.status === 'Dismissed') {
                action.status = 'Pending';
                action.comment = '';
                action.actionedDate = null;
            }
            action.extra1 = title;
            action.extra3 = extra3;
            action.subjectName = whoOf(event);
            action.assignedTo = employee._id;
            action.assignedToEmpId = employee.employeeId || '';
            action.requestedByName = 'System';
            await action.save();
        } else {
            action = await DashboardAction.create({
                assignedTo: employee._id,
                assignedToEmpId: employee.employeeId || '',
                requestId: event.vehicleId,
                requestType: VEHICLE_OFF_DAY_KM_TYPE,
                status: 'Pending',
                requestedByName: 'System',
                subjectName: whoOf(event),
                extra1: title,
                extra2: event.date,
                extra3,
            });
            created += 1;
        }
        await upsertOffDayTask(action, coordinator, title, description);
        await mailCoordinator(coordinator, event, key).catch((error) => {
            console.warn('[off day km email]', error?.message || error);
        });
    }
    return { created };
}

export async function viewerIsActiveProjectCoordinator(user) {
    const coordinator = await activeProjectCoordinator();
    return sameEmployee(user, coordinator?.employee);
}

async function savePetrolBill(bill) {
    const name = String(bill?.name || 'petrol-bill.pdf').trim();
    const mimeType = String(bill?.mimeType || bill?.type || '').trim().toLowerCase();
    const data = bill?.data;
    if (!data) return { error: 'Add the petrol bill PDF.' };
    if (mimeType !== 'application/pdf' && !name.toLowerCase().endsWith('.pdf')) {
        return { error: 'The petrol bill must be a PDF.' };
    }
    if (pdfBytes(data) > MAX_BILL_BYTES) return { error: 'The petrol bill must be 5 MB or smaller.' };
    const saved = await ensureAttachmentPersistedToS3(
        { name, mimeType: 'application/pdf', data },
        { folder: 'vehicle-off-day-bills', fileName: name, resourceType: 'raw' },
    );
    if (!saved?.url && !saved?.publicId) return { error: 'The petrol bill could not be saved.' };
    return { bill: saved };
}

async function nextFineNumber() {
    const fines = await Fine.find({ fineId: /VEGA-(FINE|FNE)-(\d+)/i }).select('fineId').lean();
    let maxNum = 0;
    fines.forEach((row) => {
        const match = String(row.fineId || '').match(/VEGA-(FINE|FNE)-(\d+)/i);
        const num = match ? parseInt(match[2], 10) : 0;
        if (num > maxNum) maxNum = num;
    });
    return `VEGA-FINE-${String(maxNum + 1).padStart(4, '0')}`;
}

function driverCodeOf(event) {
    const code = String(event?.employeeId || '').trim();
    if (!code || code.toLowerCase().startsWith('company:')) return '';
    return code;
}

async function draftUninformedFine({ coordinator, event, reason }) {
    const fineId = await nextFineNumber();
    const user = coordinator?.employee?.employeeId
        ? await User.findOne({ employeeId: coordinator.employee.employeeId }).select('_id name').lean()
        : null;
    const driverCode = driverCodeOf(event);
    const driver = driverCode
        ? await EmployeeBasic.findOne({ employeeId: driverCode }).select('firstName lastName company').populate('company', 'name').lean()
        : null;
    const driverName = personName(driver) || whoOf(event);
    const fine = await Fine.create({
        fineId,
        category: 'Violation',
        subCategory: 'Other Fines',
        fineType: 'Other Fines',
        fineStatus: 'Draft',
        fineAmount: 0,
        totalFineAmount: 0,
        employeeAmount: 0,
        companyAmount: 0,
        description: reason,
        remarks: reason,
        awardedDate: new Date(`${event.date}T00:00:00`),
        vehicleId: event.plate || '',
        assetName: event.plate || '',
        assetObjectId: mongoose.Types.ObjectId.isValid(String(event.vehicleId)) ? event.vehicleId : null,
        company: driver?.company?._id || null,
        companyName: driver?.company?.name || '',
        responsibleFor: driverCode ? 'Employee' : null,
        assignedEmployees: driverCode ? [{
            employeeId: driverCode,
            employeeName: driverName,
            daysWorked: 0,
            individualAmount: 0,
        }] : [],
        createdBy: user?._id || null,
    });
    await syncDraftFineSubmitTask(fine, {
        creatorId: coordinator.employee._id,
        requesterName: coordinator.name,
    });
    return fine;
}

/**
 * Project coordinator classifies one weekend or holiday kilometer day.
 * Uninformed personal use drafts an Other Fines row for that coordinator.
 */
export async function submitOffDayKmUse({ user, event, body }) {
    const coordinator = await activeProjectCoordinator();
    if (!sameEmployee(user, coordinator?.employee)) {
        return { ok: false, status: 403, message: 'Only the project coordinator can classify this day.' };
    }
    const existing = await VehicleOffDayKmUse.findOne({ vehicleId: event.vehicleId, date: event.date });
    if (existing) return { ok: false, status: 400, message: 'This day is already classified.' };

    const useType = String(body?.useType || '').trim().toLowerCase();
    const reason = String(body?.reason || '').trim();
    const record = {
        vehicleId: event.vehicleId,
        date: event.date,
        plate: event.plate || '',
        employeeId: event.employeeId || '',
        employeeName: whoOf(event),
        km: Number(event.km) || 0,
        kind: event.kind || '',
        submittedBy: coordinator.employee._id,
        submittedByName: coordinator.name,
    };

    if (useType === 'company') {
        const siteName = String(body?.siteName || '').trim();
        if (!siteName) return { ok: false, status: 400, message: 'Enter the site name.' };
        if (!reason) return { ok: false, status: 400, message: 'Enter a reason.' };
        record.useType = 'company';
        record.siteName = siteName;
        record.reason = reason;
    } else if (useType === 'personal') {
        const personalKind = String(body?.personalKind || '').trim().toLowerCase();
        record.useType = 'personal';
        if (personalKind === 'informed') {
            if (!reason) return { ok: false, status: 400, message: 'Enter a reason.' };
            const uploaded = await savePetrolBill(body?.bill);
            if (uploaded.error) return { ok: false, status: 400, message: uploaded.error };
            record.personalKind = 'informed';
            record.reason = reason;
            record.billName = uploaded.bill.name || '';
            record.billUrl = uploaded.bill.url || '';
            record.billPublicId = uploaded.bill.publicId || '';
        } else if (personalKind === 'uninformed') {
            if (body?.fineConfirmed !== true) {
                return { ok: false, status: 400, message: 'Confirm that the fine is added.' };
            }
            record.personalKind = 'uninformed';
            record.reason = UNINFORMED_REASON;
            record.fineConfirmed = true;
            const fine = await draftUninformedFine({
                coordinator,
                event,
                reason: `${event.plate || 'Vehicle'} on ${dateLabel(event.date)}: ${UNINFORMED_REASON}`,
            });
            record.fineId = fine._id;
            record.fineNumber = fine.fineId;
        } else {
            return { ok: false, status: 400, message: 'Choose informed or uninformed.' };
        }
    } else {
        return { ok: false, status: 400, message: 'Choose company use or personal use.' };
    }

    const saved = await VehicleOffDayKmUse.create(record);
    const openNotices = await DashboardAction.find({
        requestType: VEHICLE_OFF_DAY_KM_TYPE,
        requestId: event.vehicleId,
        extra2: event.date,
        status: 'Pending',
    }).select('_id');
    if (openNotices.length) {
        const ids = openNotices.map((row) => row._id);
        await DashboardAction.updateMany(
            { _id: { $in: ids } },
            { $set: { status: 'Approved', comment: 'Weekend or holiday use classified', actionedDate: new Date() } },
        );
        await TaskManagerTask.updateMany(
            { sourceDashboardActionId: { $in: ids }, status: { $nin: ['Completed', 'Cancelled', 'Rejected'] } },
            { $set: { status: 'Completed' } },
        );
    }
    return {
        ok: true,
        use: {
            vehicleId: String(saved.vehicleId),
            date: saved.date,
            useType: saved.useType,
            personalKind: saved.personalKind || '',
            siteName: saved.siteName || '',
            reason: saved.reason || '',
            fineNumber: saved.fineNumber || '',
            fineConfirmed: Boolean(saved.fineConfirmed),
        },
    };
}

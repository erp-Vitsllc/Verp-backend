import mongoose from 'mongoose';
import nodemailer from 'nodemailer';
import DashboardAction from '../models/DashboardAction.js';
import TaskManagerTask from '../models/TaskManagerTask.js';
import { activeProjectCoordinator } from './employeeWorkflowTask.js';
import { resolveEmployeeEmail } from './resolveEmployeeEmail.js';
import { sendErpEmail } from './emailDispatch.js';
import { withFrontendPath } from './resolveFrontendBaseUrl.js';

export const VEHICLE_EXCESS_FUEL_LIMIT_TYPE = 'Vehicle Excess Fuel Limit';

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

function personLabel(event) {
    const name = String(event?.employeeName || '').trim();
    if (name && name.toLowerCase() !== 'unassigned') return name;
    const plate = String(event?.plate || '').trim();
    return plate || 'This user';
}

function checkTitle(event) {
    return `${personLabel(event)} excess fuel limit check`;
}

function dateLabel(dateKey) {
    const [year, month, day] = String(dateKey || '').split('-');
    if (!year || !month || !day) return dateKey || '';
    return `${day}/${month}/${year}`;
}

function amount(value) {
    const number = Number(value);
    if (!Number.isFinite(number)) return '0.00';
    return number.toFixed(2);
}

function noticeDetail(event) {
    return `${event.plate || 'Vehicle'} on ${dateLabel(event.date)} used ${amount(event.km)} km. The daily limit is ${amount(event.limit)} km. Excess is ${amount(event.excess)} km.`;
}

function noticeMeta(event, monthKey) {
    return JSON.stringify({
        module: 'vehicle',
        isFleetVehicle: true,
        date: event.date,
        monthKey,
        plate: event.plate || '',
        km: Number(event.km) || 0,
        limit: Number(event.limit) || 0,
        excess: Number(event.excess) || 0,
        employeeName: personLabel(event),
        detailsPath: `/HRM/Asset/Vehicle?access=kilometers&monthKey=${monthKey}`,
    });
}

async function upsertCheckTask(action, coordinator, title, description) {
    if (!action?._id || !coordinator?.employee?._id) return;
    const employee = coordinator.employee;
    const assigneeName = String(coordinator.name || '').trim();
    const rows = await TaskManagerTask.find({ sourceDashboardActionId: action._id }).sort({ updatedAt: -1 });
    const pool = rows.filter((row) => String(row.status || '') !== 'Cancelled');
    const open = pool.find((row) => !['Completed', 'Rejected', 'Cancelled'].includes(String(row.status || '')));
    const finishedByUser = pool.some((row) => ['Completed', 'Rejected'].includes(String(row.status || '')));
    if (!open && finishedByUser) return;
    if (open) {
        open.taskType = 'System Task';
        open.priority = 'High';
        open.taskName = title;
        open.description = description;
        open.assignee = employee._id;
        open.assigneeEmpId = employee.employeeId || open.assigneeEmpId || '';
        if (assigneeName) open.assigneeName = assigneeName;
        open.requestedByName = 'System';
        await open.save();
        return;
    }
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

async function sendCheckEmail(event, coordinator, monthKey) {
    const employee = coordinator?.employee;
    const resolved = resolveEmployeeEmail(employee);
    const email = String(resolved?.email || '').trim();
    if (!email) return;
    const transporter = mailTransport();
    const who = personLabel(event);
    const href = withFrontendPath(`/HRM/Asset/Vehicle?access=kilometers&monthKey=${monthKey}`);
    const html = `
        <p>Hello ${escapeHtml(coordinator.name || 'there')},</p>
        <p><strong>${escapeHtml(who)}</strong> went over the daily kilometer limit.</p>
        <p>${escapeHtml(noticeDetail(event))}</p>
        <p><a href="${escapeHtml(href)}">Open Kilometers Updates</a></p>
    `;
    await sendErpEmail({
        transporter,
        from: `"VeRP Notifications" <${process.env.EMAIL_USER?.trim() || 'noreply@verp.cloud'}>`,
        to: email,
        subject: checkTitle(event),
        html,
        dedupeKey: `vehicle-excess-fuel|${event.vehicleId}|${event.date}`,
        module: 'vehicle',
        emailType: 'VehicleExcessFuelLimit',
        recordId: String(event.vehicleId || ''),
        metadata: { eventKey: 'hrm.vehicle.excess_fuel_limit', subjectCategory: 'action' },
    });
}

export async function hasActiveProjectCoordinator() {
    const coordinator = await activeProjectCoordinator();
    return Boolean(coordinator?.employee?._id);
}

/**
 * One pending check per vehicle per day that is over its saved limit.
 * The project coordinator gets the bell row, the notification, the task, and one email.
 * A day that is no longer over the limit closes its open check.
 */
export async function syncVehicleExcessKmNotices({ monthKey, events = [] } = {}) {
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
        if (!(Number(event.excess) > 0) || !(Number(event.limit) > 0)) continue;
        wanted.set(`${vehicleId}|${date}`, {
            ...event,
            vehicleId,
            date,
            plate: String(event.plate || '').trim(),
            employeeName: String(event.employeeName || '').trim(),
        });
    }

    const existing = await DashboardAction.find({
        requestType: VEHICLE_EXCESS_FUEL_LIMIT_TYPE,
        extra2: { $regex: `^${key}-\\d{2}$` },
    });
    const staleIds = existing
        .filter((row) => row.status === 'Pending' && !wanted.has(`${row.requestId}|${row.extra2}`))
        .map((row) => row._id);
    if (staleIds.length) {
        await DashboardAction.updateMany(
            { _id: { $in: staleIds } },
            {
                $set: {
                    status: 'Dismissed',
                    comment: 'This day is no longer over the daily limit',
                    actionedDate: new Date(),
                },
            },
        );
        await TaskManagerTask.updateMany(
            {
                sourceDashboardActionId: { $in: staleIds },
                status: { $nin: ['Completed', 'Cancelled', 'Rejected'] },
            },
            { $set: { status: 'Cancelled' } },
        );
    }

    const byKey = new Map(existing.map((row) => [`${row.requestId}|${row.extra2}`, row]));
    let created = 0;
    for (const event of wanted.values()) {
        const title = checkTitle(event);
        const description = noticeDetail(event);
        const extra3 = noticeMeta(event, key);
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
            action.subjectName = personLabel(event);
            action.assignedTo = employee._id;
            action.assignedToEmpId = employee.employeeId || '';
            action.requestedByName = 'System';
            await action.save();
        } else {
            action = await DashboardAction.create({
                assignedTo: employee._id,
                assignedToEmpId: employee.employeeId || '',
                requestId: event.vehicleId,
                requestType: VEHICLE_EXCESS_FUEL_LIMIT_TYPE,
                status: 'Pending',
                requestedByName: 'System',
                subjectName: personLabel(event),
                extra1: title,
                extra2: event.date,
                extra3,
            });
            created += 1;
        }
        await upsertCheckTask(action, coordinator, title, description);
        await sendCheckEmail(event, coordinator, key).catch((error) => {
            console.warn('[vehicle excess km email]', error?.message || error);
        });
    }
    return { created };
}

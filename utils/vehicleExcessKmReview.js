import mongoose from 'mongoose';
import nodemailer from 'nodemailer';
import DashboardAction from '../models/DashboardAction.js';
import TaskManagerTask from '../models/TaskManagerTask.js';
import User from '../models/User.js';
import VehicleExcessKmReview from '../models/VehicleExcessKmReview.js';
import { getDepartmentHOD } from './getDepartmentHOD.js';
import { resolveEmployeeEmail } from './resolveEmployeeEmail.js';
import { sendErpEmail } from './emailDispatch.js';
import { withFrontendPath } from './resolveFrontendBaseUrl.js';

export const VEHICLE_EXCESS_KM_APPROVAL_TYPE = 'Vehicle Excess Km Approval';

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

export async function adminOfficerForUser(user) {
    const officer = await getDepartmentHOD('admincontroller');
    if (!sameEmployee(user, officer)) return null;
    return officer;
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

function reviewTitle(employeeName, plate) {
    const who = String(employeeName || '').trim() || String(plate || '').trim() || 'This user';
    return `${who} excess fuel limit approval`;
}

function reviewDescription(event, reason) {
    return `${event.plate || 'Vehicle'} on ${dateLabel(event.date)} used ${amount(event.km)} km. The daily limit is ${amount(event.limit)} km. Excess is ${amount(event.excess)} km. Reason: ${reason}`;
}

async function mailHr(hr, event, reason, href, submitCount) {
    const resolved = resolveEmployeeEmail(hr);
    const email = String(resolved?.email || '').trim();
    if (!email) return;
    const html = `
        <p>Hello ${escapeHtml(personName(hr) || 'there')},</p>
        <p>The admin officer sent a reason for a day over the kilometer limit. Approve or reject it on the task.</p>
        <p>${escapeHtml(reviewDescription(event, reason))}</p>
        <p><a href="${escapeHtml(href)}">Open the task</a></p>
    `;
    await sendErpEmail({
        transporter: mailTransport(),
        from: `"VeRP Notifications" <${process.env.EMAIL_USER?.trim() || 'noreply@verp.cloud'}>`,
        to: email,
        subject: reviewTitle(event.employeeName, event.plate),
        html,
        dedupeKey: `vehicle-excess-approval|${event.vehicleId}|${event.date}|${submitCount}`,
        module: 'vehicle',
        emailType: 'VehicleExcessKmApproval',
        recordId: String(event.vehicleId || ''),
        metadata: { subjectCategory: 'action' },
    });
}

/**
 * Store the admin officer's reason and give HR a task with the usual approve and reject buttons.
 */
export async function openExcessKmHrReview({ officer, event, reason }) {
    const hr = await getDepartmentHOD('hr');
    if (!hr?._id) {
        return { ok: false, status: 400, message: 'Add HR on the flowchart before submitting this reason.' };
    }
    const text = String(reason || '').trim();
    if (!text) return { ok: false, status: 400, message: 'Enter a reason.' };

    const existing = await VehicleExcessKmReview.findOne({
        vehicleId: event.vehicleId,
        date: event.date,
    });
    if (existing?.status === 'Pending') {
        return { ok: false, status: 400, message: 'This day is already waiting for HR.' };
    }
    if (existing?.status === 'Approved') {
        return { ok: false, status: 400, message: 'HR already approved this day.' };
    }

    const submitCount = Number(existing?.submitCount || 0) + 1;
    const title = reviewTitle(event.employeeName, event.plate);
    const description = reviewDescription(event, text);
    const hrUser = hr.employeeId
        ? await User.findOne({ employeeId: hr.employeeId }).select('_id').lean()
        : null;
    const officerName = personName(officer);
    const hrName = personName(hr);

    let action = existing?.dashboardActionId
        ? await DashboardAction.findById(existing.dashboardActionId)
        : null;
    const extra3 = {
        module: 'vehicle',
        isFleetVehicle: true,
        date: event.date,
        monthKey: String(event.date).slice(0, 7),
        plate: event.plate || '',
        km: Number(event.km) || 0,
        limit: Number(event.limit) || 0,
        excess: Number(event.excess) || 0,
        employeeName: event.employeeName || '',
        reason: text,
    };
    if (action) {
        action.status = 'Pending';
        action.comment = '';
        action.actionedDate = null;
        action.assignedTo = hr._id;
        action.assignedToEmpId = hr.employeeId || '';
        action.extra1 = title;
        action.extra2 = event.date;
        action.subjectName = event.employeeName || event.plate || '';
        action.requestedByName = officerName || 'Admin Officer';
        action.extra3 = JSON.stringify(extra3);
        await action.save();
    } else {
        action = await DashboardAction.create({
            assignedTo: hr._id,
            assignedToEmpId: hr.employeeId || '',
            requestId: event.vehicleId,
            requestType: VEHICLE_EXCESS_KM_APPROVAL_TYPE,
            status: 'Pending',
            requestedByName: officerName || 'Admin Officer',
            subjectName: event.employeeName || event.plate || '',
            extra1: title,
            extra2: event.date,
            extra3: JSON.stringify(extra3),
        });
    }
    extra3.detailsPath = `/task-manager/${action._id}`;
    action.extra3 = JSON.stringify(extra3);
    await action.save();

    const closeRequest = {
        reviewPending: true,
        reviewReturned: false,
        reviewAccepted: false,
        reviewNote: text,
        completionNote: text,
        completionRequestedAt: new Date(),
        completionRequestedByName: officerName,
        returnAssigneeId: officer._id,
        returnAssigneeEmpId: officer.employeeId || '',
        returnAssigneeName: officerName,
        closedAt: null,
    };
    let task = existing?.taskId ? await TaskManagerTask.findById(existing.taskId) : null;
    if (!task) {
        task = await TaskManagerTask.findOne({ sourceDashboardActionId: action._id });
    }
    if (task) {
        task.taskType = 'General Task';
        task.priority = 'High';
        task.taskName = title;
        task.description = description;
        task.assignee = officer._id;
        task.assigneeEmpId = officer.employeeId || '';
        task.assigneeName = officerName;
        task.requestedByName = hrName || 'HR';
        task.requestedByUserId = hrUser?._id || task.requestedByUserId || null;
        task.status = 'Pending';
        task.sourceDashboardActionId = action._id;
        task.closeRequest = { ...(task.closeRequest?.toObject?.() || task.closeRequest || {}), ...closeRequest };
        task.markModified('closeRequest');
        task.history = task.history || [];
        task.history.push({
            event: 'Pending Review',
            detail: description,
            actorName: officerName || 'Admin Officer',
            createdAt: new Date(),
        });
        await task.save();
    } else {
        task = await TaskManagerTask.create({
            sourceDashboardActionId: action._id,
            taskType: 'General Task',
            priority: 'High',
            taskName: title,
            description,
            assignee: officer._id,
            assigneeEmpId: officer.employeeId || '',
            assigneeName: officerName,
            completionDate: new Date(),
            requestedByName: hrName || 'HR',
            requestedByUserId: hrUser?._id || null,
            status: 'Pending',
            closeRequest,
            history: [{
                event: 'Pending Review',
                detail: description,
                actorName: officerName || 'Admin Officer',
                createdAt: new Date(),
            }],
        });
    }

    const review = existing || new VehicleExcessKmReview({
        vehicleId: event.vehicleId,
        date: event.date,
    });
    review.plate = event.plate || '';
    review.employeeName = event.employeeName || '';
    review.km = Number(event.km) || 0;
    review.limitValue = Number(event.limit) || 0;
    review.excess = Number(event.excess) || 0;
    review.reason = text;
    review.status = 'Pending';
    review.submitCount = submitCount;
    review.submittedBy = officer._id;
    review.submittedByName = officerName;
    review.hrEmployeeId = hr._id;
    review.hrName = hrName;
    review.hrNote = '';
    review.dashboardActionId = action._id;
    review.taskId = task._id;
    await review.save();

    const href = withFrontendPath(`/task-manager/${action._id}`);
    await mailHr(hr, event, text, href, submitCount).catch((error) => {
        console.warn('[excess km approval email]', error?.message || error);
    });

    return {
        ok: true,
        review: {
            vehicleId: String(review.vehicleId),
            date: review.date,
            status: review.status,
            reason: review.reason,
        },
    };
}

/** Keep the day review in step with HR's approve or reject on the task. */
export async function syncExcessKmReviewFromTask(task, decision) {
    if (!task?._id) return;
    const review = await VehicleExcessKmReview.findOne({ taskId: task._id });
    if (!review || review.status !== 'Pending') return;
    const approved = decision === 'approve';
    review.status = approved ? 'Approved' : 'Rejected';
    review.hrNote = String(task?.closeRequest?.reviewNote || '').trim();
    await review.save();
    if (review.dashboardActionId && mongoose.Types.ObjectId.isValid(String(review.dashboardActionId))) {
        await DashboardAction.updateOne(
            { _id: review.dashboardActionId },
            {
                $set: {
                    status: approved ? 'Approved' : 'Rejected',
                    actionedDate: new Date(),
                },
            },
        );
    }
}

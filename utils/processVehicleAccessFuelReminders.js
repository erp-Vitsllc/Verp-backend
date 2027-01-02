import crypto from 'crypto';
import mongoose from 'mongoose';
import nodemailer from 'nodemailer';
import AssetItem from '../models/AssetItem.js';
import AssetType from '../models/AssetType.js';
import DashboardAction from '../models/DashboardAction.js';
import TaskManagerTask from '../models/TaskManagerTask.js';
import VehicleFuelBill from '../models/VehicleFuelBill.js';
import VehicleAccessFuelReminderLog from '../models/VehicleAccessFuelReminderLog.js';
import VehicleAccessFuelMonthlyLimitLog from '../models/VehicleAccessFuelMonthlyLimitLog.js';
import { isFleetVehicleAsset } from './assetApprovalHelpers.js';
import {
    assignedVehiclesMissingMonthlyLimit,
    vehicleHasMonthMonthlyLimit,
} from './accessFuelMonthlyLimitGate.js';
import { buildFleetVehicleMongoScope } from './fleetVehicleAssetId.js';
import { pickEffectiveEmail } from './resolveEmployeeEmail.js';
import { withFrontendPath } from './resolveFrontendBaseUrl.js';
import {
    getCalendarPartsInTz,
    getScheduledEmailTimeZone,
} from './scheduleDailyAtMidnight.js';
import { resolveAdminOfficerEmployee } from './vehicleHandoverApprovalFlow.js';
export const ACCESS_FUEL_REMINDER_REQUEST_TYPE = 'Vehicle Access Fuel Reminder';
const FUEL_LIMIT_KIND = 'monthly-limit';
export const ACCESS_FUEL_PANEL_PATH = '/HRM/Asset/Vehicle?access=fuel';

function escapeHtml(value) {
    return String(value || '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
}

const MONTH_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const MONTH_LONG = [
    'January', 'February', 'March', 'April', 'May', 'June',
    'July', 'August', 'September', 'October', 'November', 'December',
];

export function accessFuelMonthLabel(monthKey, style = 'long') {
    const match = String(monthKey || '').match(/^(\d{4})-(0[1-9]|1[0-2])$/);
    if (!match) return String(monthKey || '');
    const monthIndex = Number(match[2]) - 1;
    if (style === 'short') return MONTH_SHORT[monthIndex];
    return `${MONTH_LONG[monthIndex]} ${match[1]}`;
}

export function accessFuelMonthKeyFromDate(now = new Date(), timeZone = getScheduledEmailTimeZone()) {
    const { year, month } = getCalendarPartsInTz(now, timeZone);
    return `${year}-${String(month).padStart(2, '0')}`;
}

/** The month that closed when this month started. On 1 Dec this is November. */
export function previousAccessFuelMonthKey(now = new Date(), timeZone = getScheduledEmailTimeZone()) {
    const { year, month } = getCalendarPartsInTz(now, timeZone);
    const prevMonth = month === 1 ? 12 : month - 1;
    const prevYear = month === 1 ? year - 1 : year;
    return `${prevYear}-${String(prevMonth).padStart(2, '0')}`;
}

export function accessFuelEmailSubject(monthKey) {
    return `${accessFuelMonthLabel(monthKey, 'short')} vehicle monthly limit`;
}

export function accessFuelInboxMessage(count, monthKey) {
    const n = Math.max(0, Number(count) || 0);
    const month = accessFuelMonthLabel(monthKey, 'long');
    const vehicleWord = n === 1 ? 'vehicle has' : 'vehicles have';
    return `${n} ${vehicleWord} to add ${month} monthly limit`;
}

export function accessFuelCloseInboxMessage(count, monthKey) {
    const n = Math.max(0, Number(count) || 0);
    const month = accessFuelMonthLabel(monthKey, 'long');
    const vehicleWord = n === 1 ? 'vehicle has' : 'vehicles have';
    return `${n} active ${vehicleWord} ${month} fuel not closed`;
}

export function accessFuelCloseEmailSubject(monthKey) {
    return `${accessFuelMonthLabel(monthKey, 'short')} vehicle fuel not closed`;
}

export function isAssignedVehicleForAccessFuel(vehicle) {
    return String(vehicle?.status || '').trim().toLowerCase() === 'assigned';
}

/** Profile column Active: activated, and not sold or total loss. */
export function isActiveVehicleForFuelClose(vehicle) {
    const activation = String(vehicle?.vehicleProfileActivationStatus || '').trim().toLowerCase();
    if (activation !== 'active') return false;
    const disposition = String(vehicle?.vehicleDispositionStatus || 'active').trim().toLowerCase();
    return disposition !== 'sold' && disposition !== 'total loss';
}

async function loadAssignedFleetVehicles() {
    const vehicleTypeDocs = await AssetType.find({
        isActive: true,
        name: { $regex: /vehicle|car|fleet|truck/i },
    })
        .select('_id')
        .lean();
    const vehicleTypeIds = vehicleTypeDocs.map((row) => row._id);
    const items = await AssetItem.find({
        status: 'Assigned',
        $and: [buildFleetVehicleMongoScope({ vehicleTypeIds })],
    })
        .select(
            '_id assetId name plateNumber plateEmirate vehicleBrand vehicleCode typeId status fuelMonthlyLimit locatorDeviceId',
        )
        .populate('typeId', 'name')
        .lean();
    return items.filter(isFleetVehicleAsset);
}

async function loadActiveFleetVehicles() {
    const vehicleTypeDocs = await AssetType.find({
        isActive: true,
        name: { $regex: /vehicle|car|fleet|truck/i },
    })
        .select('_id')
        .lean();
    const vehicleTypeIds = vehicleTypeDocs.map((row) => row._id);
    const items = await AssetItem.find({
        vehicleProfileActivationStatus: 'active',
        vehicleDispositionStatus: { $nin: ['sold', 'total loss'] },
        $and: [buildFleetVehicleMongoScope({ vehicleTypeIds })],
    })
        .select(
            '_id assetId name plateNumber plateEmirate vehicleBrand vehicleCode typeId vehicleProfileActivationStatus vehicleDispositionStatus',
        )
        .populate('typeId', 'name')
        .lean();
    return items.filter((item) => isFleetVehicleAsset(item) && isActiveVehicleForFuelClose(item));
}

async function countOpenFuelForActiveVehicles(monthKey) {
    const vehicles = await loadActiveFleetVehicles();
    if (!vehicles.length) return 0;
    return VehicleFuelBill.countDocuments({
        monthKey,
        vehicleId: { $in: vehicles.map((vehicle) => vehicle._id) },
        status: { $ne: 'closed' },
    });
}

export async function listAssignedVehiclesMissingMonthlyLimit(monthKey) {
    const vehicles = (await loadAssignedFleetVehicles()).filter(isAssignedVehicleForAccessFuel);
    if (!vehicles.length) return [];
    const limitLog = await VehicleAccessFuelMonthlyLimitLog.findOne({ monthKey })
        .select('vehicleIds vehicleLimits vehicleCount')
        .lean();
    const missingIds = new Set(
        assignedVehiclesMissingMonthlyLimit({
            assignedVehicles: vehicles.map((vehicle) => ({
                _id: vehicle._id,
                fuelMonthlyLimit: Number(vehicle.fuelMonthlyLimit) || 0,
            })),
            limitLog,
        }).map((row) => String(row._id)),
    );
    return vehicles.filter((row) => missingIds.has(String(row._id)));
}

/** @deprecated Use listAssignedVehiclesMissingMonthlyLimit */
export async function listAssignedVehiclesMissingFuel(monthKey) {
    return listAssignedVehiclesMissingMonthlyLimit(monthKey);
}

/** The Fuel Limit notice stays open only while this month still has no vehicle limit. */
export function monthHasAtLeastOneVehicleLimit(limitedCount) {
    return Math.max(0, Number(limitedCount) || 0) > 0;
}

async function countAssignedVehiclesWithMonthLimit(monthKey) {
    const vehicles = (await loadAssignedFleetVehicles()).filter(isAssignedVehicleForAccessFuel);
    if (!vehicles.length) return 0;
    const assignedForLog = vehicles.map((vehicle) => ({
        _id: vehicle._id,
        fuelMonthlyLimit: Number(vehicle.fuelMonthlyLimit) || 0,
    }));
    const [limitLog, bills] = await Promise.all([
        VehicleAccessFuelMonthlyLimitLog.findOne({ monthKey })
            .select('vehicleIds vehicleLimits vehicleCount')
            .lean(),
        VehicleFuelBill.find({
            monthKey,
            vehicleId: { $in: vehicles.map((vehicle) => vehicle._id) },
        })
            .select('vehicleId monthlyLimit')
            .lean(),
    ]);
    const billsByVehicle = new Map(bills.map((bill) => [String(bill.vehicleId), bill]));
    return vehicles.filter((vehicle) =>
        vehicleHasMonthMonthlyLimit({
            vehicleId: vehicle._id,
            bill: billsByVehicle.get(String(vehicle._id)),
            limitLog,
            assignedVehicles: assignedForLog,
        }),
    ).length;
}

function reminderMeta(monthKey, missingCount) {
    return JSON.stringify({
        monthKey,
        missingCount,
        noticeKind: 'monthly-limit',
        detailsPath: ACCESS_FUEL_PANEL_PATH,
        accessFuelReminder: true,
    });
}

const MONTH_CLOSE_KIND = 'month-close';

/** One id per month and notice, so fuel limit and fuel close never share a task. */
export function fuelReminderRequestId(monthKey, noticeKind) {
    const hex = crypto
        .createHash('sha256')
        .update(`vehicle-access-fuel:${noticeKind}:${monthKey}`)
        .digest('hex')
        .slice(0, 24);
    return new mongoose.Types.ObjectId(hex);
}

function fuelTaskTitle(extra3) {
    let meta = extra3;
    if (typeof extra3 === 'string') {
        try {
            meta = JSON.parse(extra3);
        } catch {
            meta = {};
        }
    }
    return String(meta?.noticeKind || '') === MONTH_CLOSE_KIND ? 'Fuel Closing' : 'Fuel Limit';
}

function plainClose(task) {
    const saved = task?.closeRequest;
    if (!saved) return {};
    return typeof saved.toObject === 'function' ? saved.toObject() : { ...saved };
}

/**
 * The open bell is one System Task.
 * Requester is System. Assignee is the admin officer who has the notification.
 */
async function syncFuelNoticeTask(action, adminOfficer) {
    if (!action?._id || !adminOfficer?._id) return;
    const assigneeName = `${adminOfficer.firstName || ''} ${adminOfficer.lastName || ''}`.trim();
    const taskName = fuelTaskTitle(action.extra3);
    const description = String(action.extra1 || '').trim();
    const rows = await TaskManagerTask.find({ sourceDashboardActionId: action._id }).sort({ updatedAt: -1 });
    const pool = rows.filter((row) => String(row.status || '') !== 'Cancelled');
    const open = pool.find((row) => !['Completed', 'Rejected'].includes(String(row.status || '')));
    const keep = open || pool[0];
    const extras = pool.filter(
        (row) => row !== keep && !['Completed', 'Rejected'].includes(String(row.status || '')),
    );
    if (extras.length) {
        await TaskManagerTask.updateMany(
            { _id: { $in: extras.map((row) => row._id) } },
            { $set: { status: 'Cancelled' } },
        );
    }
    if (keep) {
        const saved = plainClose(keep);
        const finished = ['Completed', 'Rejected'].includes(String(keep.status || ''));
        keep.taskType = 'System Task';
        keep.priority = 'High';
        keep.taskName = taskName;
        keep.description = description;
        keep.assignee = adminOfficer._id;
        keep.assigneeEmpId = adminOfficer.employeeId || keep.assigneeEmpId || '';
        if (assigneeName) keep.assigneeName = assigneeName;
        keep.requestedByName = 'System';
        keep.status = 'Pending';
        if (finished || saved.closedAt || saved.assigneeCleared || saved.reviewPending) {
            keep.closeRequest = {
                ...saved,
                closedAt: null,
                reviewPending: false,
                reviewAccepted: false,
                assigneeCleared: false,
                reopenedAt: saved.closedAt || finished ? new Date() : saved.reopenedAt || null,
            };
            keep.markModified('closeRequest');
        }
        await keep.save();
        return;
    }
    await TaskManagerTask.create({
        sourceDashboardActionId: action._id,
        taskType: 'System Task',
        priority: 'High',
        taskName,
        description,
        assignee: adminOfficer._id,
        assigneeEmpId: adminOfficer.employeeId || '',
        assigneeName,
        completionDate: action.requestedDate || new Date(),
        requestedByName: 'System',
        status: 'Pending',
        history: [{
            event: 'Created',
            detail: 'Opened from the pending notification.',
            actorName: 'System',
            createdAt: new Date(),
        }],
    });
}

function closeReminderMeta(monthKey, openCount) {
    return JSON.stringify({
        monthKey,
        openCount,
        noticeKind: MONTH_CLOSE_KIND,
        detailsPath: `${ACCESS_FUEL_PANEL_PATH}&monthKey=${monthKey}`,
        accessFuelReminder: true,
    });
}

async function closePendingReminders(filter, comment) {
    const rows = await DashboardAction.find({
        requestType: ACCESS_FUEL_REMINDER_REQUEST_TYPE,
        status: 'Pending',
        ...filter,
    }).select('_id').lean();
    if (!rows.length) return;
    const ids = rows.map((row) => row._id);
    const now = new Date();
    await DashboardAction.updateMany(
        { _id: { $in: ids } },
        {
            $set: {
                status: 'Approved',
                actionedDate: now,
                comment,
            },
        },
    );
    await TaskManagerTask.updateMany(
        {
            sourceDashboardActionId: { $in: ids },
            status: { $nin: ['Completed', 'Cancelled', 'Rejected'] },
        },
        { $set: { status: 'Completed' } },
    );
}

export async function syncVehicleAccessFuelReminder(now = new Date()) {
    const monthKey = accessFuelMonthKeyFromDate(now);
    const missing = await listAssignedVehiclesMissingMonthlyLimit(monthKey);
    const missingCount = missing.length;
    const limitedCount = await countAssignedVehiclesWithMonthLimit(monthKey);
    const adminOfficer = await resolveAdminOfficerEmployee().catch(() => null);

    await closePendingReminders(
        {
            extra3: { $not: { $regex: `"noticeKind":"${MONTH_CLOSE_KIND}"` } },
            $or: [
                { extra2: { $ne: monthKey } },
                ...(adminOfficer?._id ? [{ assignedTo: { $ne: adminOfficer._id } }] : []),
            ],
        },
        'Access fuel reminder closed',
    );

    if (!adminOfficer?._id || missingCount <= 0 || monthHasAtLeastOneVehicleLimit(limitedCount)) {
        await closePendingReminders(
            {
                extra2: monthKey,
                extra3: { $not: { $regex: `"noticeKind":"${MONTH_CLOSE_KIND}"` } },
            },
            monthHasAtLeastOneVehicleLimit(limitedCount)
                ? 'At least one vehicle has a monthly limit for this month'
                : 'All assigned vehicles have a monthly limit for this month',
        );
        const closeResult = await syncPreviousMonthFuelCloseReminder(now, adminOfficer);
        return {
            monthKey,
            missingCount,
            limitedCount,
            adminOfficer,
            closeMonthKey: closeResult.monthKey,
            closeOpenCount: closeResult.openCount,
        };
    }

    const extra1 = accessFuelInboxMessage(missingCount, monthKey);
    const extra3 = reminderMeta(monthKey, missingCount);
    const requestId = fuelReminderRequestId(monthKey, FUEL_LIMIT_KIND);
    const existing = await DashboardAction.findOne({
        requestType: ACCESS_FUEL_REMINDER_REQUEST_TYPE,
        assignedTo: adminOfficer._id,
        extra2: monthKey,
        status: 'Pending',
        extra3: { $not: { $regex: `"noticeKind":"${MONTH_CLOSE_KIND}"` } },
    }).select('_id');

    const saved = existing
        ? await DashboardAction.findByIdAndUpdate(
            existing._id,
            {
                $set: {
                    extra1,
                    extra3,
                    requestId,
                    requestedByName: 'System',
                    subjectName: 'Access Fuel',
                    assignedToEmpId: adminOfficer.employeeId || '',
                    status: 'Pending',
                },
            },
            { new: true },
        )
        : await DashboardAction.create({
            assignedTo: adminOfficer._id,
            assignedToEmpId: adminOfficer.employeeId || '',
            requestId,
            requestType: ACCESS_FUEL_REMINDER_REQUEST_TYPE,
            status: 'Pending',
            requestedByName: 'System',
            subjectName: 'Access Fuel',
            extra1,
            extra2: monthKey,
            extra3,
        });
    if (saved) {
        await syncFuelNoticeTask(saved, adminOfficer).catch((error) => {
            console.warn('[fuel notice task]', error?.message || error);
        });
    }
    const closeResult = await syncPreviousMonthFuelCloseReminder(now, adminOfficer);
    return {
        monthKey,
        missingCount,
        limitedCount,
        adminOfficer,
        closeMonthKey: closeResult.monthKey,
        closeOpenCount: closeResult.openCount,
    };
}

/**
 * At the start of each month the admin officer gets the previous month's fuel
 * close notice. It counts every Active vehicle that still has that month open,
 * and it goes away once those vehicles are closed. The current-month
 * monthly-limit notice is separate and is left in place.
 */
async function syncPreviousMonthFuelCloseReminder(now = new Date(), adminOfficer = null) {
    const monthKey = previousAccessFuelMonthKey(now);
    try {
        const openCount = await countOpenFuelForActiveVehicles(monthKey);

        await closePendingReminders(
            {
                extra2: { $ne: monthKey },
                extra3: { $regex: `"noticeKind":"${MONTH_CLOSE_KIND}"` },
            },
            'Previous month fuel close reminder replaced',
        );

        if (!adminOfficer?._id || openCount <= 0) {
            await closePendingReminders(
                {
                    extra2: monthKey,
                    extra3: { $regex: `"noticeKind":"${MONTH_CLOSE_KIND}"` },
                },
                openCount <= 0 ? 'Previous month fuel is closed' : 'Access fuel close reminder closed',
            );
            return { monthKey, openCount };
        }

        await closePendingReminders(
            {
                extra2: monthKey,
                assignedTo: { $ne: adminOfficer._id },
                extra3: { $regex: `"noticeKind":"${MONTH_CLOSE_KIND}"` },
            },
            'Access fuel close reminder reassigned',
        );

        const extra1 = accessFuelCloseInboxMessage(openCount, monthKey);
        const extra3 = closeReminderMeta(monthKey, openCount);
        const requestId = fuelReminderRequestId(monthKey, MONTH_CLOSE_KIND);
        const existing = await DashboardAction.findOne({
            requestType: ACCESS_FUEL_REMINDER_REQUEST_TYPE,
            assignedTo: adminOfficer._id,
            extra2: monthKey,
            status: 'Pending',
            extra3: { $regex: `"noticeKind":"${MONTH_CLOSE_KIND}"` },
        }).select('_id');

        const saved = existing
            ? await DashboardAction.findByIdAndUpdate(
                existing._id,
                {
                    $set: {
                        extra1,
                        extra3,
                        requestId,
                        requestedByName: 'System',
                        subjectName: 'Access Fuel',
                        assignedToEmpId: adminOfficer.employeeId || '',
                        status: 'Pending',
                    },
                },
                { new: true },
            )
            : await DashboardAction.create({
                assignedTo: adminOfficer._id,
                assignedToEmpId: adminOfficer.employeeId || '',
                requestId,
                requestType: ACCESS_FUEL_REMINDER_REQUEST_TYPE,
                status: 'Pending',
                requestedByName: 'System',
                subjectName: 'Access Fuel',
                extra1,
                extra2: monthKey,
                extra3,
            });
        if (saved) {
            await syncFuelNoticeTask(saved, adminOfficer).catch((error) => {
                console.warn('[fuel close notice task]', error?.message || error);
            });
        }
        return { monthKey, openCount };
    } catch (err) {
        console.error('[syncPreviousMonthFuelCloseReminder] Non-fatal error:', err?.message || err);
        return { monthKey, openCount: 0 };
    }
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

function reminderEmailHtml({ name, monthLabel, missingCount, href }) {
    const countLabel =
        missingCount === 1 ? '1 assigned vehicle is' : `${missingCount} assigned vehicles are`;
    return `
        <p>Hello ${escapeHtml(name)},</p>
        <p>${escapeHtml(countLabel)} missing a monthly limit for <strong>${escapeHtml(monthLabel)}</strong>.</p>
        <p>Create this month's monthly limit on Access Fuel. This email is sent once per month.</p>
        <p><a href="${escapeHtml(href)}">Open Access Fuel</a></p>
    `;
}

async function sendMonthlyEmailOnce({ monthKey, missingCount, adminOfficer }) {
    const email = String(pickEffectiveEmail(adminOfficer) || '').trim().toLowerCase();
    if (!email) return false;

    const already = await VehicleAccessFuelReminderLog.findOne({ monthKey, email }).select('_id').lean();
    if (already) return false;

    const transporter = mailTransport();
    if (!transporter) return false;

    const name =
        `${adminOfficer?.firstName || ''} ${adminOfficer?.lastName || ''}`.trim() ||
        adminOfficer?.employeeId ||
        'there';
    const monthLabel = accessFuelMonthLabel(monthKey, 'long');
    const href = withFrontendPath(ACCESS_FUEL_PANEL_PATH);
    const emailUser = process.env.EMAIL_USER?.trim();

    await transporter.sendMail({
        from: `"VeRP Notifications" <${emailUser}>`,
        to: email,
        subject: accessFuelEmailSubject(monthKey),
        html: reminderEmailHtml({ name, monthLabel, missingCount, href }),
    });

    await VehicleAccessFuelReminderLog.create({
        monthKey,
        email,
        employeeId: String(adminOfficer?.employeeId || ''),
        missingCount,
        sentAt: new Date(),
    });
    return true;
}

function closeReminderEmailHtml({ name, monthLabel, openCount, href }) {
    const countLabel = openCount === 1 ? '1 active vehicle has' : `${openCount} active vehicles have`;
    return `
        <p>Hello ${escapeHtml(name)},</p>
        <p>${escapeHtml(countLabel)} <strong>${escapeHtml(monthLabel)}</strong> fuel that is still not closed.</p>
        <p>Close the previous month on Access Fuel. This email is sent once for that month.</p>
        <p><a href="${escapeHtml(href)}">Open Access Fuel</a></p>
    `;
}

async function sendPreviousMonthCloseEmailOnce({ closeMonthKey, closeOpenCount, adminOfficer }) {
    const email = String(pickEffectiveEmail(adminOfficer) || '').trim().toLowerCase();
    if (!email || !closeMonthKey) return false;

    const logKey = `close:${closeMonthKey}`;
    const already = await VehicleAccessFuelReminderLog.findOne({ monthKey: logKey, email }).select('_id').lean();
    if (already) return false;

    const transporter = mailTransport();
    if (!transporter) return false;

    const name =
        `${adminOfficer?.firstName || ''} ${adminOfficer?.lastName || ''}`.trim() ||
        adminOfficer?.employeeId ||
        'there';
    const monthLabel = accessFuelMonthLabel(closeMonthKey, 'long');
    const href = withFrontendPath(`${ACCESS_FUEL_PANEL_PATH}&monthKey=${closeMonthKey}`);
    const emailUser = process.env.EMAIL_USER?.trim();

    await transporter.sendMail({
        from: `"VeRP Notifications" <${emailUser}>`,
        to: email,
        subject: accessFuelCloseEmailSubject(closeMonthKey),
        html: closeReminderEmailHtml({
            name,
            monthLabel,
            openCount: closeOpenCount,
            href,
        }),
    });

    await VehicleAccessFuelReminderLog.create({
        monthKey: logKey,
        email,
        employeeId: String(adminOfficer?.employeeId || ''),
        missingCount: closeOpenCount,
        sentAt: new Date(),
    });
    return true;
}

/**
 * Daily job and inbox reload: the Fuel Limit bell stays open until at least one
 * Assigned vehicle has this month's monthly limit, then the task and notification close.
 * From the 1st, the admin officer also keeps a previous-month fuel close notice
 * while any Active vehicle still has that month open.
 */
export async function processVehicleAccessFuelReminders(now = new Date()) {
    try {
        const result = await syncVehicleAccessFuelReminder(now);
        if (result?.missingCount > 0 && !monthHasAtLeastOneVehicleLimit(result?.limitedCount)) {
            await sendMonthlyEmailOnce(result);
        }
        if (result?.closeOpenCount > 0) {
            await sendPreviousMonthCloseEmailOnce(result);
        }
        return result;
    } catch (err) {
        console.error('[processVehicleAccessFuelReminders] Non-fatal error:', err?.message || err);
        return null;
    }
}

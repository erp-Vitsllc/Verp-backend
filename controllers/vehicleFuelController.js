import mongoose from 'mongoose';
import VehicleFuelBill from '../models/VehicleFuelBill.js';
import AssetHistory from '../models/AssetHistory.js';
import AssetItem from '../models/AssetItem.js';
import AssetType from '../models/AssetType.js';
import Company from '../models/Company.js';
import { buildFleetVehicleMongoScope } from '../utils/fleetVehicleAssetId.js';
import { isFleetVehicleAsset } from '../utils/assetApprovalHelpers.js';
import { isVehicleSold, SOLD_VEHICLE_LOCKED_MESSAGE } from '../utils/vehicleSoldGate.js';
import {
    getLocatorMonthStatsForDevice,
    getLocatorMonthStatsMap,
    loadFuelAccessGps,
    buildFuelGpsPageStats,
    listKilometerUpdateMonthKeys,
    buildKilometerDaySheet,
    formatLocatorIdleLabel,
} from '../services/locatorSnapshotService.js';
import { isLocatorConfigured } from '../services/locatorService.js';
import { dubaiDateKey } from '../services/locatorUnits.js';
import { getDepartmentHOD, isUserInFlowchart } from '../utils/getDepartmentHOD.js';
import {
    resolveEmployeeEmailWithReporteeLoaded,
    employeeDisplayName,
    getFallbackEmailNote,
} from '../utils/resolveEmployeeEmail.js';
import {
    sendVehicleFuelBillEmail,
    sendUnassignedVehicleFuelHrEmail,
} from '../utils/sendVehicleFuelBillEmail.js';
import {
    isAssignedVehicleForAccessFuel,
    syncVehicleAccessFuelReminder,
} from '../utils/processVehicleAccessFuelReminders.js';
import {
    accessFuelMonthlyLimitGate,
    accessFuelMonthlyCloseGate,
    isAccessFuelMonthlyCloseWindowOpen,
    limitedVehicleIdsFromLog,
    pendingAccessFuelLimitVehicles,
    vehicleHasMonthMonthlyLimit,
    monthLimitAmountForVehicle,
} from '../utils/accessFuelMonthlyLimitGate.js';
import VehicleAccessFuelMonthlyLimitLog from '../models/VehicleAccessFuelMonthlyLimitLog.js';
import VehicleDailyKmLimit from '../models/VehicleDailyKmLimit.js';
import { hasActiveProjectCoordinator, syncVehicleExcessKmNotices } from '../utils/vehicleExcessKmNotice.js';
import { adminOfficerForUser, decideExcessKmHrReview, openExcessKmHrReview } from '../utils/vehicleExcessKmReview.js';
import VehicleExcessKmReview from '../models/VehicleExcessKmReview.js';
import VehicleOffDayKmUse from '../models/VehicleOffDayKmUse.js';
import {
    dateIsOffDay,
    loadOffDayCalendar,
    submitOffDayKmUse as saveOffDayKmUse,
    syncVehicleOffDayKmNotices,
    viewerIsActiveProjectCoordinator,
} from '../utils/vehicleOffDayKm.js';
import { getUserPermissions, isUserAdministrator } from '../services/permissionService.js';
import { isJwtSystemSuperUser } from '../utils/systemSuperUser.js';
import { isReqUserAdmin } from '../utils/sendAdminDeletionNotificationEmails.js';
import { awaitAdminDeletionArchive } from '../utils/adminDeletionArchiveRun.js';

const MONTH_KEY_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
const DAY_KEY_RE = /^\d{4}-\d{2}-\d{2}$/;
const ADD_FUEL_PERMISSION = 'hrm_asset_vehicle_add_fuel';
const ADD_FUEL_FLAGS = ['isView', 'isActive', 'isCreate', 'isEdit', 'isDelete', 'isDownload'];

function currentMonthKey() {
    const now = new Date();
    return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
}

function monthLabelFromKey(monthKey) {
    const [year, month] = String(monthKey || '').split('-').map(Number);
    if (!year || !month) return String(monthKey || '');
    return new Date(year, month - 1, 1).toLocaleDateString('en-GB', { month: 'long', year: 'numeric' });
}

function formatIdleTime(minutes) {
    return formatLocatorIdleLabel(minutes, { fromMinutes: true });
}

function formatIdleTimeHoursMinutes(minutes, seconds) {
    if (seconds != null && Number.isFinite(Number(seconds))) {
        return formatLocatorIdleLabel(Number(seconds) * 1000);
    }
    return formatLocatorIdleLabel(minutes, { fromMinutes: true });
}

function lastFuelUpdateAtFromBill(bill) {
    const dates = (bill?.entries || [])
        .map((entry) => (entry?.createdAt ? new Date(entry.createdAt) : null))
        .filter((d) => d && !Number.isNaN(d.getTime()));
    if (dates.length) return new Date(Math.max(...dates.map((d) => d.getTime())));
    if (bill?.updatedAt) return new Date(bill.updatedAt);
    if (bill?.createdAt) return new Date(bill.createdAt);
    return null;
}

function plateOf(asset) {
    return [asset?.plateEmirate, asset?.plateNumber].filter(Boolean).join(' ').trim();
}

function ownerOf(asset) {
    if (asset?.assignedToType === 'Company' && asset?.assignedCompany) {
        const company = asset.assignedCompany;
        return company?.name || company?.nickName || 'Company';
    }
    const emp = asset?.assignedTo;
    if (emp && typeof emp === 'object') {
        const name = `${emp.firstName || ''} ${emp.lastName || ''}`.trim();
        return name || emp.employeeId || 'Assigned';
    }
    return 'Unassigned';
}

function isHistoricalFuelMonth(bill) {
    if (!bill) return false;
    if (String(bill.status || '') === 'closed') return true;
    const key = String(bill.monthKey || '');
    return /^\d{4}-\d{2}$/.test(key) && key < currentMonthKey();
}

function fuelBillOwner(bill, asset) {
    const stored = String(bill?.vehicleOwner || '').trim();
    if (stored && isHistoricalFuelMonth(bill)) return stored;
    return ownerOf(asset);
}

function historyOwnerName(event) {
    if (String(event?.assignedToType || '') === 'Company' && event?.assignedCompany) {
        const company = event.assignedCompany;
        return company?.name || company?.nickName || 'Company';
    }
    const emp = event?.assignedTo;
    if (emp && typeof emp === 'object') {
        const name = `${emp.firstName || ''} ${emp.lastName || ''}`.trim();
        return name || emp.employeeId || '';
    }
    return '';
}

function monthExclusiveEnd(monthKey) {
    const [year, month] = String(monthKey || '').split('-').map(Number);
    if (!year || !month) return null;
    return new Date(year, month, 1, 0, 0, 0, 0);
}

/** Who held the vehicle at the end of that month, from assignment history. */
async function ownersAtMonthEnd(vehicleIds, monthKey) {
    const end = monthExclusiveEnd(monthKey);
    const ids = [...new Set((vehicleIds || []).map((id) => String(id)))].filter((id) =>
        mongoose.Types.ObjectId.isValid(id),
    );
    const names = new Map();
    if (!end || !ids.length) return names;
    const events = await AssetHistory.find({
        assetId: { $in: ids },
        date: { $lt: end },
        action: { $in: ['Assigned', 'Accepted', 'Transfer', 'Returned', 'Unassigned'] },
    })
        .sort({ date: 1 })
        .select('assetId action assignedToType assignedTo assignedCompany')
        .populate('assignedTo', 'firstName lastName employeeId')
        .populate('assignedCompany', 'name nickName')
        .lean();
    for (const event of events) {
        const id = String(event.assetId);
        if (event.action === 'Returned' || event.action === 'Unassigned') {
            names.set(id, '');
            continue;
        }
        const name = historyOwnerName(event);
        if (name) names.set(id, name);
    }
    for (const [id, name] of names) {
        if (!name) names.delete(id);
    }
    return names;
}

/** Freeze a past fuel month's owner on the bill so a later return cannot rewrite it. */
async function attachHistoricalFuelOwners(bills) {
    const pending = (bills || []).filter(
        (bill) => isHistoricalFuelMonth(bill) && !String(bill?.vehicleOwner || '').trim(),
    );
    if (!pending.length) return;
    const byMonth = new Map();
    for (const bill of pending) {
        const key = String(bill.monthKey || '');
        if (!byMonth.has(key)) byMonth.set(key, []);
        byMonth.get(key).push(bill);
    }
    const writes = [];
    for (const [monthKey, group] of byMonth) {
        const names = await ownersAtMonthEnd(
            group.map((bill) => bill.vehicleId),
            monthKey,
        );
        for (const bill of group) {
            const name = names.get(String(bill.vehicleId));
            if (!name) continue;
            bill.vehicleOwner = name;
            writes.push({
                updateOne: {
                    filter: { _id: bill._id },
                    update: { $set: { vehicleOwner: name } },
                },
            });
        }
    }
    if (writes.length) {
        await VehicleFuelBill.bulkWrite(writes, { ordered: false });
    }
}

async function locatorStatsForVehicle(asset, monthKey) {
    return getLocatorMonthStatsForDevice(asset?.locatorDeviceId, monthKey);
}

async function loadFleetVehicle(vehicleId) {
    return AssetItem.findById(vehicleId)
        .populate({
            path: 'assignedTo',
            select: 'firstName lastName employeeId companyEmail workEmail primaryReportee status profileStatus enablePortalAccess',
            populate: {
                path: 'primaryReportee',
                select: 'firstName lastName employeeId companyEmail workEmail status profileStatus',
            },
        })
        .populate('assignedCompany', 'name nickName email')
        .populate('typeId', 'name')
        .lean();
}

function draftVisibilityQuery(reqUser) {
    const uid = reqUser?._id || reqUser?.id;
    if (uid && mongoose.Types.ObjectId.isValid(String(uid))) {
        return {
            $or: [{ status: { $ne: 'Draft' } }, { createdBy: new mongoose.Types.ObjectId(String(uid)) }],
        };
    }
    return { status: { $ne: 'Draft' } };
}

const FUEL_FLEET_SELECT =
    'assetId name vehicleBrand vehicleCode plateEmirate plateNumber assignedTo assignedToType assignedCompany status fuelMonthlyLimit locatorDeviceId currentKilometer vehicleProfileActivationStatus vehicleInspectionStatus vehicleDispositionStatus documents.type documents.description';

async function loadFuelFleetVehicles(req) {
    const vehicleTypeDocs = await AssetType.find({
        isActive: true,
        name: { $regex: /vehicle|car|fleet|truck/i },
    })
        .select('_id')
        .lean();
    const vehicleTypeIds = vehicleTypeDocs.map((t) => t._id);
    const items = await AssetItem.find({
        $and: [draftVisibilityQuery(req.user), buildFleetVehicleMongoScope({ vehicleTypeIds })],
    })
        .select(FUEL_FLEET_SELECT)
        .populate('assignedTo', 'firstName lastName employeeId')
        .populate('assignedCompany', 'name nickName')
        .populate('typeId', 'name')
        .sort({ plateNumber: 1, assetId: 1 })
        .lean();
    return items.filter(
        (item) =>
            isFleetVehicleAsset(item) &&
            String(item?.vehicleDispositionStatus || '').trim().toLowerCase() !== 'sold',
    );
}

function fuelUsageRatio(amount, limit) {
    const used = Number(amount);
    const cap = Number(limit);
    if (!Number.isFinite(used) || !Number.isFinite(cap) || cap <= 0) return 0;
    return used / cap;
}

function isLimitWarning80(amount, limit) {
    return fuelUsageRatio(amount, limit) >= 0.8;
}

function isLimitExceeded(amount, limit) {
    return fuelUsageRatio(amount, limit) >= 1;
}

function serializeBill(bill, asset, gpsStats = null) {
    const amountUsed = Number(bill.amountUsed) || 0;
    const monthlyLimit = Number(bill.monthlyLimit) || 0;
    const kmRun = gpsStats?.kmRun != null ? Number(gpsStats.kmRun) || 0 : Number(bill.kmRun) || 0;
    const idleTimeMinutes =
        gpsStats?.idleTimeMinutes != null
            ? Number(gpsStats.idleTimeMinutes) || 0
            : Number(bill.idleTimeMinutes) || 0;
    const entries = (bill.entries || []).map((entry) => ({
        _id: entry._id,
        amount: entry.amount,
        createdAt: entry.createdAt,
        hasAttachment: Boolean(entry.hasAttachment || entry.attachment?.name || entry.attachment?.data),
        attachmentName: entry.attachment?.name || '',
        attachmentMime: entry.attachment?.mimeType || '',
    }));
    return {
        _id: bill._id,
        vehicleId: bill.vehicleId?._id || bill.vehicleId,
        monthKey: bill.monthKey,
        monthLabel: monthLabelFromKey(bill.monthKey),
        status: bill.status,
        amountUsed,
        monthlyLimit,
        limitPercent: Math.round(fuelUsageRatio(amountUsed, monthlyLimit) * 100),
        limitWarning80: isLimitWarning80(amountUsed, monthlyLimit) && !isLimitExceeded(amountUsed, monthlyLimit),
        limitExceeded: isLimitExceeded(amountUsed, monthlyLimit),
        kmRun,
        idleTimeMinutes,
        idleTimeLabel: gpsStats?.idleTimeLabel || formatIdleTimeHoursMinutes(idleTimeMinutes, gpsStats?.idleTimeSeconds),
        coverageStart: gpsStats?.rangeStart || gpsStats?.coverageStart || null,
        coverageEnd: gpsStats?.rangeEnd || gpsStats?.coverageEnd || null,
        rangeStart: gpsStats?.rangeStart || null,
        rangeEnd: gpsStats?.rangeEnd || null,
        vehicleNumber: plateOf(asset) || asset?.assetId || '—',
        vehicleName: asset?.name || '—',
        vehicleAssetNo: asset?.assetId || '—',
        plateNo: plateOf(asset) || '—',
        vehicleOwner: fuelBillOwner(bill, asset),
        closedAt: bill.closedAt || null,
        entries,
        createdAt: bill.createdAt,
        updatedAt: bill.updatedAt,
    };
}

function parseAmount(value) {
    const n = Number(value);
    if (!Number.isFinite(n) || n < 0) return null;
    return Number(n.toFixed(2));
}

function petrolCardMonthlyLimit(asset) {
    const docs = Array.isArray(asset?.documents) ? asset.documents : [];
    const petrol = docs.find((d) => String(d.type || '').toLowerCase() === 'petrol');
    if (!petrol?.description) return null;
    try {
        const parsed = JSON.parse(petrol.description);
        const n = parseAmount(parsed?.limit);
        if (n != null && n > 0) return n;
        const cleaned = Number(String(parsed?.limit ?? '').replace(/[^\d.]/g, ''));
        return Number.isFinite(cleaned) && cleaned > 0 ? Number(cleaned.toFixed(2)) : null;
    } catch {
        return null;
    }
}

/** Prefer Basic Details, then petrol-card monthly limit. Treat 0 as unset. */
function resolveVehicleMonthlyLimit(asset, fromBody = null) {
    if (fromBody != null && fromBody > 0) return fromBody;
    const fromAsset = parseAmount(asset?.fuelMonthlyLimit);
    if (fromAsset != null && fromAsset > 0) return fromAsset;
    return petrolCardMonthlyLimit(asset);
}

function serializeFuelVehicle(v) {
    const assigned = isAssignedVehicleForAccessFuel(v);
    return {
        _id: v._id,
        assetId: v.assetId,
        name: v.name,
        plate: plateOf(v) || v.assetId,
        owner: ownerOf(v),
        status: v.status || (assigned ? 'Assigned' : 'Unassigned'),
        assigned,
        fuelMonthlyLimit: resolveVehicleMonthlyLimit(v) || 0,
    };
}

function gpsStatsForAccessRow(gpsByDevice, vehicle, bill) {
    const cached = gpsByDevice?.[String(vehicle?.locatorDeviceId || '')];
    if (cached) return cached;
    if (bill) {
        const idleTimeMinutes = Number(bill.idleTimeMinutes) || 0;
        return {
            kmRun: Number(bill.kmRun) || 0,
            idleTimeMinutes,
            idleTimeSeconds: idleTimeMinutes * 60,
        };
    }
    return { kmRun: 0, idleTimeMinutes: 0 };
}

function serializePendingLimitVehicle(v, monthLimit = 0, limited = false) {
    const amount = Number(monthLimit) || 0;
    return {
        _id: v._id,
        vehicleId: v._id,
        name: v.name || '—',
        plate: plateOf(v) || v.assetId || '—',
        fuelMonthlyLimit: amount,
        monthLimit: amount,
        limited: Boolean(limited) || amount > 0,
    };
}

function assignedVehiclesForLimitLog(assignedVehicles) {
    return assignedVehicles.map((vehicle) => ({
        _id: vehicle._id,
        fuelMonthlyLimit: resolveVehicleMonthlyLimit(vehicle) || 0,
    }));
}

function parseAttachment(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const data = String(raw.data || '').trim();
    if (!data) return null;
    return {
        name: String(raw.name || 'fuel-bill').trim() || 'fuel-bill',
        mimeType: String(raw.mimeType || 'application/pdf').trim() || 'application/pdf',
        data,
    };
}

function employeeCompanyEmail(emp) {
    return String(emp?.companyEmail || '').trim();
}

/** Fuel mail: employee company email, or HOD only when the employee has none. */
async function collectAssigneeAndAdminFuelEmails(asset) {
    if (asset?.assignedToType === 'Company' && asset?.assignedCompany) {
        const company =
            typeof asset.assignedCompany === 'object'
                ? asset.assignedCompany
                : await Company.findById(asset.assignedCompany).select('name email').lean();
        const email = String(company?.email || '').trim();
        return {
            to: email || null,
            cc: [],
            greetingName: company?.name || 'there',
            fallbackNoteHtml: '',
        };
    }

    const assignee = asset?.assignedTo;
    const emp = assignee && typeof assignee === 'object' && assignee.employeeId ? assignee : null;
    if (!emp) {
        return { to: null, cc: [], greetingName: 'there', fallbackNoteHtml: '' };
    }

    const { employee } = await resolveEmployeeEmailWithReporteeLoaded(emp);
    let person = employee || emp;
    const companyEmail = employeeCompanyEmail(person);
    if (companyEmail) {
        return {
            to: companyEmail,
            cc: [],
            greetingName: employeeDisplayName(person),
            fallbackNoteHtml: '',
        };
    }

    const hodLooksUnloaded =
        person?.primaryReportee &&
        (typeof person.primaryReportee === 'string' ||
            (typeof person.primaryReportee === 'object' &&
                person.primaryReportee._id &&
                !person.primaryReportee.companyEmail &&
                !person.primaryReportee.workEmail));
    if (hodLooksUnloaded && person._id) {
        const EmployeeBasic = (await import('../models/EmployeeBasic.js')).default;
        const full = await EmployeeBasic.findById(person._id)
            .select('firstName lastName employeeId companyEmail primaryReportee')
            .populate('primaryReportee', 'firstName lastName employeeId companyEmail workEmail')
            .lean();
        if (full) person = full;
    }

    const hod = person?.primaryReportee;
    const hodEmail = String(hod?.companyEmail || hod?.workEmail || '').trim();
    if (!hodEmail) {
        return { to: null, cc: [], greetingName: 'there', fallbackNoteHtml: '' };
    }

    return {
        to: hodEmail,
        cc: [],
        greetingName: employeeDisplayName(hod) || 'there',
        fallbackNoteHtml: getFallbackEmailNote(employeeDisplayName(person), employeeDisplayName(hod)),
    };
}

async function collectFuelEmailTargets(asset) {
    return collectAssigneeAndAdminFuelEmails(asset);
}

function isUnassignedVehicleStatus(asset) {
    return String(asset?.status || '').trim().toLowerCase() === 'unassigned';
}

async function notifyHrUnassignedFuelAdded(asset, bill) {
    if (!isUnassignedVehicleStatus(asset) || !bill) return;
    const hr = await getDepartmentHOD('hr');
    const to = String(hr?.companyEmail || hr?.workEmail || '').trim();
    if (!to) return;
    await sendUnassignedVehicleFuelHrEmail({
        to,
        asset,
        monthLabel: monthLabelFromKey(bill.monthKey),
        monthlyLimit: bill.monthlyLimit,
        amountUsed: bill.amountUsed,
        greetingName: employeeDisplayName(hr),
    });
}

async function actorIsFlowchartHr(user) {
    if (!user) return false;
    if (await isUserInFlowchart(user, 'hr')) return true;
    const hod = await getDepartmentHOD('hr');
    if (!hod) return false;
    if (hod._id && user.employeeObjectId && String(hod._id) === String(user.employeeObjectId)) return true;
    const norm = (s) => String(s || '').toLowerCase().replace(/\s+/g, '');
    if (hod.employeeId && user.employeeId && norm(hod.employeeId) === norm(user.employeeId)) return true;
    return false;
}

async function actorHasAddFuelPermission(user) {
    const uid = user?.id || user?._id;
    if (!uid) return false;
    if (await isUserAdministrator(uid)) return true;
    const packed = await getUserPermissions(uid);
    if (packed?.isAdministrator) return true;
    const row = packed?.permissions?.[ADD_FUEL_PERMISSION];
    if (!row) return false;
    return ADD_FUEL_FLAGS.some((flag) => row[flag] === true);
}

async function actorCanManageFuel(user) {
    if (!user) return false;
    if (isJwtSystemSuperUser(user)) return true;
    if (user.isAdministrator || user.role === 'admin') return true;
    if (await actorHasAddFuelPermission(user)) return true;
    return actorIsFlowchartHr(user);
}

async function actorCanEditFuelEntry(user) {
    return actorIsFlowchartHr(user);
}

async function actorCanDeleteFuel(user) {
    if (!user) return false;
    if (isJwtSystemSuperUser(user)) return true;
    return isReqUserAdmin(user);
}

/** After a month limit is saved, only flowchart HR can edit or update it. */
async function actorCanEditFuelMonthlyLimit(user) {
    return actorIsFlowchartHr(user);
}

async function hrFuelBusinessEmail() {
    const hr = await getDepartmentHOD('hr');
    return String(hr?.companyEmail || hr?.workEmail || '').trim();
}

async function collectFuelCloseEmailTargets(asset) {
    const targets = await collectFuelEmailTargets(asset);
    const hrEmail = await hrFuelBusinessEmail();
    const to = String(targets.to || '').trim();
    const cc = [];
    if (hrEmail && hrEmail.toLowerCase() !== to.toLowerCase()) cc.push(hrEmail);
    if (to) return { ...targets, cc };
    if (hrEmail) {
        return { to: hrEmail, cc: [], greetingName: 'HR', fallbackNoteHtml: '' };
    }
    return targets;
}

async function notifyFuelBillClosedWithHr(asset, bill) {
    const targets = await collectFuelCloseEmailTargets(asset);
    if (!targets.to) return;
    const stats = await locatorStatsForVehicle(asset, bill.monthKey);
    await sendVehicleFuelBillEmail({
        to: targets.to,
        cc: targets.cc,
        asset,
        monthLabel: monthLabelFromKey(bill.monthKey),
        amountUsed: bill.amountUsed,
        monthlyLimit: bill.monthlyLimit,
        kmRun: stats?.kmRun ?? bill.kmRun,
        idleTimeLabel: formatIdleTimeHoursMinutes(
            stats?.idleTimeMinutes ?? bill.idleTimeMinutes,
            stats?.idleTimeSeconds,
        ),
        lastFuelUpdateAt: lastFuelUpdateAtFromBill(bill),
        action: 'closed',
        fallbackNoteHtml: targets.fallbackNoteHtml,
        greetingName: targets.greetingName,
    });
}

async function notifyFuelBill(asset, bill, action) {
    const targets = await collectFuelEmailTargets(asset);
    if (!targets.to) return;
    const stats =
        action === 'closed' ? await locatorStatsForVehicle(asset, bill.monthKey) : null;
    await sendVehicleFuelBillEmail({
        to: targets.to,
        cc: targets.cc,
        asset,
        monthLabel: monthLabelFromKey(bill.monthKey),
        amountUsed: bill.amountUsed,
        monthlyLimit: bill.monthlyLimit,
        kmRun: stats?.kmRun ?? bill.kmRun,
        idleTimeLabel:
            action === 'closed'
                ? formatIdleTimeHoursMinutes(stats?.idleTimeMinutes ?? bill.idleTimeMinutes, stats?.idleTimeSeconds)
                : formatIdleTime(bill.idleTimeMinutes),
        lastFuelUpdateAt: lastFuelUpdateAtFromBill(bill),
        action,
        fallbackNoteHtml: targets.fallbackNoteHtml,
        greetingName: targets.greetingName,
    });
}

export async function requireCanManageFuel(req, res, next) {
    try {
        const ok = await actorCanManageFuel(req.user);
        if (!ok) {
            return res.status(403).json({ message: 'You do not have permission to manage vehicle fuel bills.' });
        }
        return next();
    } catch (error) {
        return res.status(500).json({ message: error.message || 'Failed to verify fuel access.' });
    }
}

export async function listFuelVehicles(req, res) {
    try {
        const vehicles = await loadFuelFleetVehicles(req);
        return res.json({
            data: vehicles.map(serializeFuelVehicle),
            canManage: await actorCanManageFuel(req.user),
        });
    } catch (error) {
        return res.status(500).json({ message: error.message || 'Failed to load vehicles.' });
    }
}

function excessKilometers(value, limit) {
    const km = Number(value) || 0;
    const cap = Number(limit);
    if (!(cap > 0) || km <= cap) return 0;
    return Number((km - cap).toFixed(2));
}

function assignedPerson(asset) {
    if (asset?.assignedToType === 'Company' && asset?.assignedCompany) {
        const company = asset.assignedCompany;
        const companyId = company?._id || company;
        return {
            employeeId: companyId ? `company:${companyId}` : '',
            employeeName: ownerOf(asset),
        };
    }
    const employee = asset?.assignedTo;
    if (employee && typeof employee === 'object') {
        const name = `${employee.firstName || ''} ${employee.lastName || ''}`.trim();
        return {
            employeeId: String(employee.employeeId || employee._id || '').trim(),
            employeeName: name || employee.employeeId || '',
        };
    }
    return { employeeId: '', employeeName: '' };
}

function fleetVehicleOption(vehicle, limitByVehicle) {
    const person = assignedPerson(vehicle);
    const saved = limitByVehicle.get(String(vehicle._id));
    return {
        vehicleId: String(vehicle._id),
        plate: vehicle.plateNumber || plateOf(vehicle) || vehicle.assetId || '—',
        employeeId: person.employeeId,
        employeeName: person.employeeName || (ownerOf(vehicle) === 'Unassigned' ? '' : ownerOf(vehicle)),
        limitValue: Number(saved) > 0 ? Number(saved) : null,
    };
}

function kilometerUpdateMonthKeys(query) {
    // The screen opens on one month. scope=all is the only path that walks the GPS history.
    if (String(query?.scope || '').trim().toLowerCase() === 'all') return listKilometerUpdateMonthKeys();
    const monthKey = String(query?.monthKey || '').trim();
    if (/^\d{4}-(0[1-9]|1[0-2])$/.test(monthKey)) return [monthKey];
    const now = new Date();
    return [`${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`];
}

export async function listKilometerUpdates(req, res) {
    try {
        const vehicles = await loadFuelFleetVehicles(req);
        const savedLimits = await VehicleDailyKmLimit.find({
            vehicleId: { $in: vehicles.map((vehicle) => vehicle._id) },
        }).select('vehicleId limitValue').lean();
        const limitByVehicle = new Map(
            savedLimits
                .filter((row) => Number(row.limitValue) > 0)
                .map((row) => [String(row.vehicleId), Number(row.limitValue)]),
        );
        const deviceIds = vehicles.map((vehicle) => vehicle.locatorDeviceId);
        const monthKeys = kilometerUpdateMonthKeys(req.query);
        const months = [];
        for (let index = 0; index < monthKeys.length; index += 3) {
            const batch = monthKeys.slice(index, index + 3);
            const sheets = await Promise.all(batch.map((monthKey) => buildKilometerDaySheet(deviceIds, monthKey)));
            batch.forEach((monthKey, batchIndex) => {
                const sheet = sheets[batchIndex];
                const rows = vehicles.map((vehicle) => {
                    const days = sheet.daysByDevice[String(vehicle.locatorDeviceId)] || {};
                    const option = fleetVehicleOption(vehicle, limitByVehicle);
                    const dailyLimit = option.limitValue > 0 ? option.limitValue : null;
                    const filled = {};
                    let kmUsed = 0;
                    let excessUsed = 0;
                    for (const date of sheet.dates) {
                        const km = Number(days[date]) || 0;
                        filled[date] = km;
                        kmUsed += km;
                        excessUsed += excessKilometers(km, dailyLimit);
                    }
                    return {
                        vehicleId: option.vehicleId,
                        plate: option.plate,
                        driver: ownerOf(vehicle).toUpperCase(),
                        employeeId: option.employeeId,
                        employeeName: option.employeeName,
                        dailyLimit,
                        days: filled,
                        kmUsed: Number(kmUsed.toFixed(2)),
                        excessUsed: Number(excessUsed.toFixed(2)),
                    };
                }).sort((left, right) => String(left.plate).localeCompare(String(right.plate), undefined, {
                    numeric: true,
                    sensitivity: 'base',
                }));
                const totals = {};
                for (const date of sheet.dates) {
                    const sum = rows.reduce((total, row) => total + (Number(row.days[date]) || 0), 0);
                    totals[date] = Number(sum.toFixed(2));
                }
                months.push({
                    monthKey,
                    monthLabel: monthLabelFromKey(monthKey),
                    dates: sheet.dates,
                    rows,
                    totals,
                    kmUsed: Number(rows.reduce((total, row) => total + row.kmUsed, 0).toFixed(2)),
                    excessUsed: Number(rows.reduce((total, row) => total + row.excessUsed, 0).toFixed(2)),
                });
            });
        }
        const [projectCoordinatorSet, adminOfficer, hrOfficer, excessReviews, offDayUses, viewerIsProjectCoordinator] = await Promise.all([
            hasActiveProjectCoordinator(),
            getDepartmentHOD('admincontroller'),
            getDepartmentHOD('hr'),
            VehicleExcessKmReview.find({
                vehicleId: { $in: vehicles.map((vehicle) => vehicle._id) },
            }).select('vehicleId date status reason hrNote').lean(),
            VehicleOffDayKmUse.find({
                vehicleId: { $in: vehicles.map((vehicle) => vehicle._id) },
            }).select('vehicleId date useType personalKind siteName reason fineNumber fineConfirmed').lean(),
            viewerIsActiveProjectCoordinator(req.user),
        ]);
        const matchesOfficer = (officer) => Boolean(
            officer?._id && (
                (req.user?.employeeObjectId && String(officer._id) === String(req.user.employeeObjectId))
                || (
                    req.user?.employeeId
                    && String(officer.employeeId || '').trim().toLowerCase() === String(req.user.employeeId).trim().toLowerCase()
                )
            ),
        );
        const viewerIsAdminOfficer = matchesOfficer(adminOfficer);
        const viewerIsHr = matchesOfficer(hrOfficer);
        if (projectCoordinatorSet) {
            const now = new Date();
            const noticeMonth = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
            const todayKey = `${noticeMonth}-${String(now.getDate()).padStart(2, '0')}`;
            const noticeMonthSheet = months.find((month) => month.monthKey === noticeMonth);
            const excessEvents = [];
            for (const row of noticeMonthSheet?.rows || []) {
                const limit = Number(row.dailyLimit);
                if (!(limit > 0)) continue;
                for (const date of noticeMonthSheet.dates || []) {
                    if (date > todayKey) continue;
                    const km = Number(row.days?.[date]) || 0;
                    const excess = excessKilometers(km, limit);
                    if (excess <= 0) continue;
                    excessEvents.push({
                        vehicleId: row.vehicleId,
                        plate: row.plate,
                        employeeName: row.employeeName || row.driver,
                        date,
                        km,
                        limit,
                        excess,
                    });
                }
            }
            syncVehicleExcessKmNotices({ monthKey: noticeMonth, events: excessEvents }).catch((error) => {
                console.warn('[vehicle excess km notice]', error?.message || error);
            });
            const calendar = await loadOffDayCalendar(noticeMonth);
            const offEvents = [];
            for (const row of noticeMonthSheet?.rows || []) {
                for (const date of noticeMonthSheet.dates || []) {
                    if (date > todayKey) continue;
                    const km = Number(row.days?.[date]) || 0;
                    if (!(km > 0) || !dateIsOffDay(date, calendar)) continue;
                    const employeeId = String(row.employeeId || '').trim();
                    offEvents.push({
                        vehicleId: row.vehicleId,
                        plate: row.plate,
                        employeeName: row.employeeName || row.driver,
                        employeeId: employeeId.toLowerCase().startsWith('company:') ? '' : employeeId,
                        date,
                        km,
                        kind: calendar.holidays.has(date) ? 'holiday' : 'weekend',
                    });
                }
            }
            syncVehicleOffDayKmNotices({ monthKey: noticeMonth, events: offEvents }).catch((error) => {
                console.warn('[vehicle off day km notice]', error?.message || error);
            });
        }
        return res.json({
            projectCoordinatorSet,
            viewerIsAdminOfficer,
            viewerIsHr,
            viewerIsProjectCoordinator,
            excessReviews: excessReviews.map((row) => ({
                vehicleId: String(row.vehicleId),
                date: row.date,
                status: row.status,
                reason: row.reason || '',
                hrNote: row.hrNote || '',
            })),
            offDayUses: offDayUses.map((row) => ({
                vehicleId: String(row.vehicleId),
                date: row.date,
                useType: row.useType,
                personalKind: row.personalKind || '',
                siteName: row.siteName || '',
                reason: row.reason || '',
                fineNumber: row.fineNumber || '',
                fineConfirmed: Boolean(row.fineConfirmed),
            })),
            vehicles: vehicles
                .map((vehicle) => fleetVehicleOption(vehicle, limitByVehicle))
                .sort((left, right) => String(left.plate).localeCompare(String(right.plate), undefined, {
                    numeric: true,
                    sensitivity: 'base',
                })),
            months,
        });
    } catch (error) {
        return res.status(500).json({ message: error.message || 'Failed to load kilometer updates.' });
    }
}

export async function saveDailyKmLimit(req, res) {
    try {
        const vehicleId = String(req.body?.vehicleId || '').trim();
        const limitValue = Number(req.body?.limitValue);
        if (!mongoose.Types.ObjectId.isValid(vehicleId)) {
            return res.status(400).json({ message: 'Choose a vehicle.' });
        }
        if (!Number.isFinite(limitValue) || limitValue <= 0) {
            return res.status(400).json({ message: 'Enter a limit greater than zero.' });
        }
        const vehicles = await loadFuelFleetVehicles(req);
        const vehicle = vehicles.find((item) => String(item._id) === vehicleId);
        if (!vehicle) {
            return res.status(404).json({ message: 'That vehicle is not in the fleet list.' });
        }
        const option = fleetVehicleOption(vehicle, new Map());
        const projectCoordinatorSet = await hasActiveProjectCoordinator();
        await VehicleDailyKmLimit.updateOne(
            { vehicleId: vehicle._id },
            {
                $set: {
                    plate: option.plate,
                    employeeId: option.employeeId,
                    employeeName: option.employeeName,
                    limitValue,
                    updatedBy: req.user?._id || null,
                },
            },
            { upsert: true },
        );
        return res.json({
            vehicleId: option.vehicleId,
            plate: option.plate,
            employeeId: option.employeeId,
            employeeName: option.employeeName,
            limitValue,
            projectCoordinatorSet,
        });
    } catch (error) {
        return res.status(500).json({ message: error.message || 'Could not save the daily limit.' });
    }
}

export async function submitExcessKmReason(req, res) {
    try {
        const officer = await adminOfficerForUser(req.user);
        if (!officer) {
            return res.status(403).json({ message: 'Only the flowchart admin officer can enter this reason.' });
        }
        const vehicleId = String(req.body?.vehicleId || '').trim();
        const date = String(req.body?.date || '').trim();
        const reason = String(req.body?.reason || '').trim();
        if (!mongoose.Types.ObjectId.isValid(vehicleId)) {
            return res.status(400).json({ message: 'Choose a vehicle.' });
        }
        if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
            return res.status(400).json({ message: 'Choose a day.' });
        }
        if (!reason) {
            return res.status(400).json({ message: 'Enter a reason.' });
        }
        const vehicles = await loadFuelFleetVehicles(req);
        const vehicle = vehicles.find((item) => String(item._id) === vehicleId);
        if (!vehicle) {
            return res.status(404).json({ message: 'That vehicle is not in the fleet list.' });
        }
        const savedLimit = await VehicleDailyKmLimit.findOne({ vehicleId: vehicle._id }).select('limitValue').lean();
        const limit = Number(savedLimit?.limitValue);
        if (!(limit > 0)) {
            return res.status(400).json({ message: 'This vehicle has no daily limit.' });
        }
        const monthKey = date.slice(0, 7);
        const sheet = await buildKilometerDaySheet([vehicle.locatorDeviceId], monthKey);
        const km = Number(sheet.daysByDevice?.[String(vehicle.locatorDeviceId)]?.[date]) || 0;
        const excess = excessKilometers(km, limit);
        if (excess <= 0) {
            return res.status(400).json({ message: 'This day is not over the limit.' });
        }
        const option = fleetVehicleOption(vehicle, new Map([[String(vehicle._id), limit]]));
        const result = await openExcessKmHrReview({
            officer,
            reason,
            event: {
                vehicleId: vehicle._id,
                plate: option.plate,
                employeeName: option.employeeName || ownerOf(vehicle),
                date,
                km,
                limit,
                excess,
            },
        });
        if (!result.ok) {
            return res.status(result.status || 400).json({ message: result.message });
        }
        return res.json(result.review);
    } catch (error) {
        return res.status(500).json({ message: error.message || 'Could not send the reason.' });
    }
}

export async function decideExcessKmReason(req, res) {
    try {
        const vehicleId = String(req.body?.vehicleId || '').trim();
        const date = String(req.body?.date || '').trim();
        const decision = String(req.body?.decision || '').trim().toLowerCase();
        if (!mongoose.Types.ObjectId.isValid(vehicleId)) {
            return res.status(400).json({ message: 'Choose a vehicle.' });
        }
        if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
            return res.status(400).json({ message: 'Choose a day.' });
        }
        const result = await decideExcessKmHrReview({
            user: req.user,
            vehicleId,
            date,
            decision,
            note: req.body?.note,
        });
        if (!result.ok) {
            return res.status(result.status || 400).json({ message: result.message });
        }
        return res.json(result.review);
    } catch (error) {
        return res.status(500).json({ message: error.message || 'Could not update this approval.' });
    }
}

export async function submitOffDayKmUse(req, res) {
    try {
        const vehicleId = String(req.body?.vehicleId || '').trim();
        const date = String(req.body?.date || '').trim();
        if (!mongoose.Types.ObjectId.isValid(vehicleId)) {
            return res.status(400).json({ message: 'Choose a vehicle.' });
        }
        if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
            return res.status(400).json({ message: 'Choose a day.' });
        }
        const vehicles = await loadFuelFleetVehicles(req);
        const vehicle = vehicles.find((item) => String(item._id) === vehicleId);
        if (!vehicle) {
            return res.status(404).json({ message: 'That vehicle is not in the fleet list.' });
        }
        const calendar = await loadOffDayCalendar(date.slice(0, 7));
        if (!dateIsOffDay(date, calendar)) {
            return res.status(400).json({ message: 'This day is not a weekend or holiday.' });
        }
        const sheet = await buildKilometerDaySheet([vehicle.locatorDeviceId], date.slice(0, 7));
        const km = Number(sheet.daysByDevice?.[String(vehicle.locatorDeviceId)]?.[date]) || 0;
        if (!(km > 0)) {
            return res.status(400).json({ message: 'This day has no kilometers.' });
        }
        const option = fleetVehicleOption(vehicle, new Map());
        const employeeId = String(option.employeeId || '').trim();
        const result = await saveOffDayKmUse({
            user: req.user,
            event: {
                vehicleId: vehicle._id,
                plate: option.plate,
                employeeName: option.employeeName || ownerOf(vehicle),
                employeeId: employeeId.toLowerCase().startsWith('company:') ? '' : employeeId,
                date,
                km,
                kind: calendar.holidays.has(date) ? 'holiday' : 'weekend',
            },
            body: req.body,
        });
        if (!result.ok) {
            return res.status(result.status || 400).json({ message: result.message });
        }
        return res.json(result.use);
    } catch (error) {
        return res.status(500).json({ message: error.message || 'Could not save this day.' });
    }
}

export async function listAccessFuel(req, res) {
    try {
        const monthKey = MONTH_KEY_RE.test(String(req.query.monthKey || '').trim())
            ? String(req.query.monthKey).trim()
            : currentMonthKey();

        // Menu badge: open fuel bills for the month, without GPS or bill files.
        if (String(req.query.countsOnly || '') === '1') {
            const fleetVehicles = await loadFuelFleetVehicles(req);
            const pendingCount = await VehicleFuelBill.countDocuments({
                monthKey,
                vehicleId: { $in: fleetVehicles.map((vehicle) => vehicle._id) },
                status: { $ne: 'closed' },
            });
            return res.json({ pendingCount, monthKey });
        }

        // Reminders are for the inbox, not this screen. Don't hold the list on them.
        void syncVehicleAccessFuelReminder().catch((err) => {
            console.error('[VehicleFuel] access fuel reminder sync failed:', err?.message || err);
        });

        const [fleetVehicles, bills, limitLog, permissionFlags] = await Promise.all([
            loadFuelFleetVehicles(req),
            // Bill files are large. The list only needs to know that a file exists.
            VehicleFuelBill.find({ monthKey }).select('-entries.attachment.data').lean(),
            VehicleAccessFuelMonthlyLimitLog.findOne({ monthKey }).select('vehicleIds vehicleLimits vehicleCount').lean(),
            Promise.all([
                actorCanManageFuel(req.user),
                actorCanDeleteFuel(req.user),
                actorCanEditFuelEntry(req.user),
                actorCanEditFuelMonthlyLimit(req.user),
            ]),
        ]);
        const [canManage, canDelete, canEditFuel, canEditMonthlyLimit] = permissionFlags;
        await attachHistoricalFuelOwners(bills);
        const assignedVehicles = fleetVehicles.filter(isAssignedVehicleForAccessFuel);
        const fuelVehicles = [
            ...assignedVehicles,
            ...fleetVehicles.filter((vehicle) => !isAssignedVehicleForAccessFuel(vehicle)),
        ];

        const billsByVehicle = new Map(bills.map((bill) => [String(bill.vehicleId), bill]));
        const pendingLimitVehicles = pendingAccessFuelLimitVehicles({
            assignedVehicles: assignedVehiclesForLimitLog(assignedVehicles),
            billedVehicleIds: assignedVehicles
                .map((vehicle) => String(vehicle._id))
                .filter((id) => billsByVehicle.has(id)),
            limitLog,
        });
        const pendingLimitIds = new Set(pendingLimitVehicles.map((vehicle) => String(vehicle._id)));
        const assignedForLog = assignedVehiclesForLimitLog(assignedVehicles);
        const added = [];
        const notAdded = [];
        let totalAmount = 0;
        let exceedCount = 0;

        const missingFuelRow = (vehicle, gpsStats, monthlyLimit = 0) => ({
            _id: `missing-${vehicle._id}`,
            vehicleId: vehicle._id,
            noFuel: true,
            monthKey,
            monthLabel: monthLabelFromKey(monthKey),
            vehicleName: vehicle.name || '—',
            vehicleAssetNo: vehicle.assetId || '—',
            plateNo: plateOf(vehicle) || '—',
            vehicleNumber: plateOf(vehicle) || vehicle.assetId || '—',
            vehicleOwner: ownerOf(vehicle),
            monthlyLimit: Number(monthlyLimit) || 0,
            amountUsed: null,
            kmRun: gpsStats.kmRun,
            idleTimeMinutes: gpsStats.idleTimeMinutes,
            idleTimeLabel: gpsStats.idleTimeLabel || formatIdleTimeHoursMinutes(gpsStats.idleTimeMinutes, gpsStats.idleTimeSeconds),
            coverageStart: gpsStats.rangeStart || gpsStats.coverageStart || null,
            coverageEnd: gpsStats.rangeEnd || gpsStats.coverageEnd || null,
            rangeStart: gpsStats.rangeStart || null,
            rangeEnd: gpsStats.rangeEnd || null,
            status: '',
            limitExceeded: false,
            limitWarning80: false,
            entries: [],
        });

        const gps = await loadFuelAccessGps(
            fleetVehicles.map((vehicle) => vehicle.locatorDeviceId),
            monthKey,
            { wait: String(req.query.waitGps || '') === '1' },
        );

        for (const vehicle of fleetVehicles) {
            const assigned = isAssignedVehicleForAccessFuel(vehicle);
            const bill = billsByVehicle.get(String(vehicle._id));
            const gpsStats = gpsStatsForAccessRow(gps.byDevice, vehicle, bill);
            const monthLimit = monthLimitAmountForVehicle({
                vehicleId: vehicle._id,
                bill,
                limitLog,
                assignedVehicles: assignedForLog,
            });
            const hasMonthLimit = vehicleHasMonthMonthlyLimit({
                vehicleId: vehicle._id,
                bill,
                limitLog,
                assignedVehicles: assignedForLog,
            });
            // The Access Fuel list is monthly-limit based: a limit with no fuel yet still belongs here.
            if (hasMonthLimit || bill) {
                if (bill) {
                    const row = serializeBill(bill, vehicle, gpsStats);
                    if (!(Number(row.monthlyLimit) > 0) && monthLimit > 0) row.monthlyLimit = monthLimit;
                    added.push(row);
                    totalAmount += Number(row.amountUsed) || 0;
                    if (row.limitExceeded) exceedCount += 1;
                } else {
                    added.push(missingFuelRow(vehicle, gpsStats, monthLimit));
                }
                continue;
            }
            if (!assigned) continue;
            notAdded.push(missingFuelRow(vehicle, gpsStats, monthLimit));
        }

        const monthlyLimitGate = accessFuelMonthlyLimitGate({
            monthKey,
            assignedCount: assignedVehicles.length,
            pendingLimitCount: pendingLimitVehicles.length,
        });
        const monthlyCloseGate = accessFuelMonthlyCloseGate({
            monthKey,
            openAddedCount: added.filter((row) => row._id && !row.noFuel && row.status !== 'closed').length,
        });

        return res.json({
            monthKey,
            monthLabel: monthLabelFromKey(monthKey),
            vehicles: fuelVehicles.map((vehicle) => {
                const serialized = serializeFuelVehicle(vehicle);
                const monthLimit = monthLimitAmountForVehicle({
                    vehicleId: vehicle._id,
                    bill: billsByVehicle.get(String(vehicle._id)),
                    limitLog,
                    assignedVehicles: assignedForLog,
                });
                return { ...serialized, fuelMonthlyLimit: monthLimit };
            }),
            pendingLimit: assignedVehicles
                .filter((vehicle) => pendingLimitIds.has(String(vehicle._id)))
                .map((vehicle) => serializePendingLimitVehicle(vehicle, 0, false)),
            limitVehicles: assignedVehicles.map((vehicle) => {
                const monthLimit = monthLimitAmountForVehicle({
                    vehicleId: vehicle._id,
                    bill: billsByVehicle.get(String(vehicle._id)),
                    limitLog,
                    assignedVehicles: assignedForLog,
                });
                const limited = vehicleHasMonthMonthlyLimit({
                    vehicleId: vehicle._id,
                    bill: billsByVehicle.get(String(vehicle._id)),
                    limitLog,
                    assignedVehicles: assignedForLog,
                });
                return serializePendingLimitVehicle(vehicle, monthLimit, limited);
            }),
            added,
            notAdded,
            summary: {
                addedCount: added.length,
                notAddedCount: notAdded.length,
                totalAmount,
                exceedCount,
            },
            canManage,
            canDelete,
            canCreateMonthlyLimit:
                monthlyLimitGate.canCreate && (canEditMonthlyLimit || pendingLimitVehicles.length > 0),
            monthlyLimitDisabledReason: !monthlyLimitGate.canCreate
                ? monthlyLimitGate.reason
                : !canEditMonthlyLimit && pendingLimitVehicles.length <= 0
                  ? 'Only HR can edit a monthly limit that is already set this month.'
                  : '',
            canCloseMonthlyFuel: monthlyCloseGate.canClose,
            closeMonthlyDisabledReason: monthlyCloseGate.reason,
            canEditFuel,
            canEditMonthlyLimit,
            gpsPending: Boolean(gps.gpsPending),
        });
    } catch (error) {
        return res.status(500).json({ message: error.message || 'Failed to load access fuel.' });
    }
}

export async function createAccessFuelMonthlyLimits(req, res) {
    try {
        const monthKey = String(req.body?.monthKey || '').trim();
        if (!MONTH_KEY_RE.test(monthKey)) {
            return res.status(400).json({ message: 'Select a valid month.' });
        }

        const rows = Array.isArray(req.body?.limits) ? req.body.limits : [];
        if (!rows.length) {
            return res.status(400).json({ message: 'Add a monthly limit for at least one vehicle.' });
        }

        const parsed = [];
        const seen = new Set();
        for (const row of rows) {
            const vehicleId = String(row?.vehicleId || '').trim();
            const monthlyLimit = parseAmount(row?.monthlyLimit);
            if (!vehicleId || !mongoose.Types.ObjectId.isValid(vehicleId)) {
                return res.status(400).json({ message: 'Each row needs a valid vehicle.' });
            }
            if (seen.has(vehicleId)) continue;
            if (monthlyLimit == null || monthlyLimit <= 0) {
                return res.status(400).json({ message: 'Enter a valid monthly limit for every vehicle.' });
            }
            seen.add(vehicleId);
            parsed.push({ vehicleId, monthlyLimit });
        }

        const assignedVehicles = (await loadFuelFleetVehicles(req)).filter(isAssignedVehicleForAccessFuel);
        const assignedIds = new Set(assignedVehicles.map((vehicle) => String(vehicle._id)));
        const billedRows = assignedVehicles.length
            ? await VehicleFuelBill.find({
                  monthKey,
                  vehicleId: { $in: assignedVehicles.map((vehicle) => vehicle._id) },
              })
                  .select('_id vehicleId status amountUsed monthlyLimit monthKey')
                  .lean()
            : [];
        const assignedForLog = assignedVehiclesForLimitLog(assignedVehicles);
        const limitLog = await VehicleAccessFuelMonthlyLimitLog.findOne({ monthKey })
            .select('vehicleIds vehicleLimits vehicleCount')
            .lean();
        const pendingLimitVehicles = pendingAccessFuelLimitVehicles({
            assignedVehicles: assignedForLog,
            billedVehicleIds: billedRows.map((bill) => String(bill.vehicleId)),
            limitLog,
        });
        const monthlyLimitGate = accessFuelMonthlyLimitGate({
            monthKey,
            assignedCount: assignedVehicles.length,
            pendingLimitCount: pendingLimitVehicles.length,
        });
        if (!monthlyLimitGate.canCreate) {
            return res.status(400).json({ message: monthlyLimitGate.reason });
        }

        for (const row of parsed) {
            if (!assignedIds.has(row.vehicleId)) {
                return res.status(400).json({ message: 'Monthly limits can only be set for assigned vehicles.' });
            }
        }

        const billByVehicle = new Map(billedRows.map((bill) => [String(bill.vehicleId), bill]));
        const canEditMonthlyLimit = await actorCanEditFuelMonthlyLimit(req.user);
        const previouslyLimited = new Set(
            assignedVehicles
                .filter((vehicle) =>
                    vehicleHasMonthMonthlyLimit({
                        vehicleId: vehicle._id,
                        bill: billByVehicle.get(String(vehicle._id)),
                        limitLog,
                        assignedVehicles: assignedForLog,
                    }),
                )
                .map((vehicle) => String(vehicle._id)),
        );
        if (!canEditMonthlyLimit && parsed.some((row) => previouslyLimited.has(row.vehicleId))) {
            return res.status(403).json({
                message: 'Only HR can edit a monthly limit that is already set this month.',
            });
        }

        for (const row of parsed) {
            await AssetItem.updateOne({ _id: row.vehicleId }, { $set: { fuelMonthlyLimit: row.monthlyLimit } });
            const bill = billByVehicle.get(row.vehicleId);
            if (bill && bill.status !== 'closed') {
                await VehicleFuelBill.updateOne(
                    { _id: bill._id },
                    { $set: { monthlyLimit: row.monthlyLimit, updatedBy: req.user?._id || null } },
                );
            }
        }

        const limitByVehicle = new Map();
        for (const vehicle of assignedVehicles) {
            const id = String(vehicle._id);
            const existingAmount = monthLimitAmountForVehicle({
                vehicleId: id,
                bill: billByVehicle.get(id),
                limitLog,
                assignedVehicles: assignedForLog,
            });
            if (existingAmount > 0) limitByVehicle.set(id, existingAmount);
        }
        for (const row of parsed) {
            limitByVehicle.set(row.vehicleId, row.monthlyLimit);
        }
        const vehicleLimits = [...limitByVehicle.entries()]
            .filter(([id]) => mongoose.Types.ObjectId.isValid(id))
            .map(([id, monthlyLimit]) => ({
                vehicleId: new mongoose.Types.ObjectId(id),
                monthlyLimit,
            }));
        const vehicleObjectIds = vehicleLimits.map((row) => row.vehicleId);
        await VehicleAccessFuelMonthlyLimitLog.updateOne(
            { monthKey },
            {
                $set: {
                    vehicleIds: vehicleObjectIds,
                    vehicleLimits,
                    vehicleCount: vehicleObjectIds.length,
                    createdBy: req.user?._id || null,
                },
                $setOnInsert: { monthKey, createdAt: new Date() },
            },
            { upsert: true },
        );

        let emailed = 0;
        for (const row of parsed) {
            if (previouslyLimited.has(row.vehicleId)) continue;
            const asset = await loadFleetVehicle(row.vehicleId);
            if (!asset) continue;
            const existing = billByVehicle.get(row.vehicleId);
            try {
                await notifyFuelBill(
                    asset,
                    {
                        monthKey,
                        monthlyLimit: row.monthlyLimit,
                        amountUsed: existing?.amountUsed || 0,
                    },
                    'added',
                );
                emailed += 1;
            } catch (err) {
                console.error('[VehicleFuel] monthly limit email failed:', err?.message || err);
            }
        }

        await syncVehicleAccessFuelReminder().catch((err) => {
            console.error('[VehicleFuel] access fuel reminder sync failed:', err?.message || err);
        });

        return res.json({
            message: `Monthly limits saved for ${parsed.length} vehicle${parsed.length === 1 ? '' : 's'}.${emailed ? ' Assignees have been emailed.' : ''}`,
            saved: parsed.length,
            emailed,
        });
    } catch (error) {
        return res.status(500).json({ message: error.message || 'Failed to create monthly limits.' });
    }
}

function defaultFuelGpsRange() {
    const today = dubaiDateKey();
    return {
        from: `${today.slice(0, 7)}-01`,
        to: today,
    };
}

export async function listFuelGpsStats(req, res) {
    try {
        const defaults = defaultFuelGpsRange();
        const fromKey = DAY_KEY_RE.test(String(req.query.from || '').trim())
            ? String(req.query.from).trim()
            : defaults.from;
        const toKey = DAY_KEY_RE.test(String(req.query.to || '').trim())
            ? String(req.query.to).trim()
            : defaults.to;

        const vehicles = await loadFuelFleetVehicles(req);
        const gps = await buildFuelGpsPageStats({
            fromKey,
            toKey,
            erpVehicles: vehicles,
        });

        return res.json({
            from: fromKey,
            to: toKey,
            rangeStart: gps?.rangeStart || null,
            rangeEnd: gps?.rangeEnd || null,
            configured: gps?.configured !== false && isLocatorConfigured(),
            rows: Array.isArray(gps?.rows) ? gps.rows : [],
        });
    } catch (error) {
        return res.status(500).json({ message: error.message || 'Failed to load GPS fuel stats.' });
    }
}

export async function listVehicleFuelBills(req, res) {
    try {
        const vehicleId = String(req.params.vehicleId || '').trim();
        if (!vehicleId) return res.status(400).json({ message: 'Vehicle is required.' });

        const asset = await loadFleetVehicle(vehicleId);
        if (!asset) return res.status(404).json({ message: 'Vehicle not found.' });

        const bills = await VehicleFuelBill.find({ vehicleId })
            .sort({ monthKey: -1, createdAt: -1 })
            .lean();
        await attachHistoricalFuelOwners(bills);

        const gpsByMonth = await getLocatorMonthStatsMap(
            asset?.locatorDeviceId,
            bills.map((bill) => bill.monthKey),
        );
        const rows = bills.map((bill) => serializeBill(bill, asset, gpsByMonth[bill.monthKey]));
        const totalAmount = rows.reduce((sum, row) => sum + (Number(row.amountUsed) || 0), 0);

        return res.json({
            data: rows,
            totalAmount,
            canManage: await actorCanManageFuel(req.user),
            canDelete: await actorCanDeleteFuel(req.user),
            canEditFuel: await actorCanEditFuelEntry(req.user),
        });
    } catch (error) {
        return res.status(500).json({ message: error.message || 'Failed to load fuel bills.' });
    }
}

export async function lookupVehicleFuel(req, res) {
    try {
        const vehicleId = String(req.query.vehicleId || '').trim();
        const monthKey = String(req.query.monthKey || '').trim();
        if (!vehicleId || !MONTH_KEY_RE.test(monthKey)) {
            return res.json({ data: null });
        }
        const asset = await loadFleetVehicle(vehicleId);
        if (!asset) return res.status(404).json({ message: 'Vehicle not found.' });
        const bill = await VehicleFuelBill.findOne({ vehicleId, monthKey }).lean();
        if (bill) await attachHistoricalFuelOwners([bill]);
        const gpsStats = await locatorStatsForVehicle(asset, monthKey);
        return res.json({
            data: bill ? serializeBill(bill, asset, gpsStats) : null,
            gps: {
                kmRun: Number(gpsStats?.kmRun) || 0,
                idleTimeMinutes: Number(gpsStats?.idleTimeMinutes) || 0,
                idleTimeLabel:
                    gpsStats?.idleTimeLabel ||
                    formatIdleTimeHoursMinutes(gpsStats?.idleTimeMinutes, gpsStats?.idleTimeSeconds),
                coverageStart: gpsStats?.rangeStart || gpsStats?.coverageStart || null,
                coverageEnd: gpsStats?.rangeEnd || gpsStats?.coverageEnd || null,
                rangeStart: gpsStats?.rangeStart || null,
                rangeEnd: gpsStats?.rangeEnd || null,
            },
            canManage: await actorCanManageFuel(req.user),
        });
    } catch (error) {
        return res.status(500).json({ message: error.message || 'Failed to look up fuel bill.' });
    }
}

export async function addVehicleFuel(req, res) {
    try {
        const vehicleId = String(req.body?.vehicleId || '').trim();
        const monthKey = String(req.body?.monthKey || '').trim();
        const amount = parseAmount(req.body?.amount);
        const attachment = parseAttachment(req.body?.attachment);

        if (!vehicleId) return res.status(400).json({ message: 'Select a vehicle.' });
        if (!MONTH_KEY_RE.test(monthKey)) return res.status(400).json({ message: 'Select a valid month.' });
        if (amount == null || amount <= 0) return res.status(400).json({ message: 'Enter a valid amount.' });

        const asset = await loadFleetVehicle(vehicleId);
        if (!asset) return res.status(404).json({ message: 'Vehicle not found.' });
        if (isVehicleSold(asset)) {
            return res.status(400).json({ message: SOLD_VEHICLE_LOCKED_MESSAGE });
        }

        const limitLog = await VehicleAccessFuelMonthlyLimitLog.findOne({ monthKey })
            .select('vehicleIds vehicleLimits vehicleCount')
            .lean();
        const monthlyLimit = monthLimitAmountForVehicle({
            vehicleId,
            limitLog,
            assignedVehicles: assignedVehiclesForLimitLog([asset]),
        });
        if (monthlyLimit <= 0) {
            return res.status(400).json({
                message: 'Create a monthly limit for this month first.',
            });
        }

        const existing = await VehicleFuelBill.findOne({ vehicleId, monthKey }).select('_id status').lean();
        if (existing) {
            return res.status(400).json({
                message:
                    existing.status === 'closed'
                        ? 'This month’s fuel bill is closed. Fuel cannot be added again for the selected month.'
                        : 'Fuel is already added for this vehicle and month. Use Update instead.',
            });
        }

        const stats = await locatorStatsForVehicle(asset, monthKey);
        const bill = await VehicleFuelBill.create({
            vehicleId,
            monthKey,
            status: 'open',
            amountUsed: amount,
            monthlyLimit,
            vehicleOwner: ownerOf(asset),
            kmRun: stats.kmRun,
            idleTimeMinutes: stats.idleTimeMinutes,
            entries: [
                {
                    amount,
                    attachment,
                    createdBy: req.user?._id || null,
                    createdAt: new Date(),
                },
            ],
            createdBy: req.user?._id || null,
            updatedBy: req.user?._id || null,
        });

        const lean = bill.toObject();
        notifyFuelBill(asset, lean, 'added').catch((err) => {
            console.error('[VehicleFuel] add email failed:', err?.message || err);
        });
        notifyHrUnassignedFuelAdded(asset, lean).catch((err) => {
            console.error('[VehicleFuel] unassigned HR email failed:', err?.message || err);
        });
        syncVehicleAccessFuelReminder().catch((err) => {
            console.error('[VehicleFuel] access fuel reminder sync failed:', err?.message || err);
        });

        return res.status(201).json({
            message: `Fuel created for ${monthLabelFromKey(monthKey)}.`,
            data: serializeBill(lean, asset, stats),
        });
    } catch (error) {
        if (error?.code === 11000) {
            return res.status(400).json({ message: 'Fuel is already added for this vehicle and month. Use Update instead.' });
        }
        return res.status(500).json({ message: error.message || 'Failed to save fuel.' });
    }
}

export async function updateVehicleFuel(req, res) {
    try {
        const bill = await VehicleFuelBill.findById(req.params.id);
        if (!bill) return res.status(404).json({ message: 'Fuel bill not found.' });

        const amount = parseAmount(req.body?.amount);
        if (amount == null || amount <= 0) return res.status(400).json({ message: 'Enter a valid amount.' });

        const asset = await loadFleetVehicle(bill.vehicleId);
        if (!asset) return res.status(404).json({ message: 'Vehicle not found.' });
        if (isVehicleSold(asset)) {
            return res.status(400).json({ message: SOLD_VEHICLE_LOCKED_MESSAGE });
        }

        const canEditMonthlyLimit = await actorCanEditFuelMonthlyLimit(req.user);
        const requestedLimit = parseAmount(req.body?.monthlyLimit);
        if (canEditMonthlyLimit && req.body?.monthlyLimit != null && req.body?.monthlyLimit !== '') {
            if (requestedLimit == null || requestedLimit <= 0) {
                return res.status(400).json({ message: 'Enter a valid monthly limit.' });
            }
            bill.monthlyLimit = requestedLimit;
        }

        const stats = await locatorStatsForVehicle(asset, bill.monthKey);
        const attachment = parseAttachment(req.body?.attachment);

        bill.amountUsed = amount;
        bill.kmRun = stats.kmRun;
        bill.idleTimeMinutes = stats.idleTimeMinutes;
        bill.updatedBy = req.user?._id || null;
        bill.entries.push({
            amount,
            attachment: attachment || null,
            createdBy: req.user?._id || null,
            createdAt: new Date(),
        });

        await bill.save();
        const lean = bill.toObject();

        return res.json({
            message: 'Fuel bill updated.',
            data: serializeBill(lean, asset, stats),
        });
    } catch (error) {
        return res.status(500).json({ message: error.message || 'Failed to update fuel.' });
    }
}

function findFuelEntry(bill, entryId) {
    const id = String(entryId || '').trim();
    if (!id) return null;
    return (
        (typeof bill.entries?.id === 'function' ? bill.entries.id(id) : null) ||
        (bill.entries || []).find((row) => String(row._id) === id) ||
        null
    );
}

export async function updateVehicleFuelEntry(req, res) {
    try {
        const allowed = await actorCanEditFuelEntry(req.user);
        if (!allowed) {
            return res.status(403).json({ message: 'Only flowchart HR can edit fuel entries.' });
        }

        const bill = await VehicleFuelBill.findById(req.params.id);
        if (!bill) return res.status(404).json({ message: 'Fuel bill not found.' });

        const entry = findFuelEntry(bill, req.params.entryId);
        if (!entry) return res.status(404).json({ message: 'Fuel entry not found.' });

        const amount = parseAmount(req.body?.amount);
        if (amount == null || amount <= 0) return res.status(400).json({ message: 'Enter a valid amount.' });

        const asset = await loadFleetVehicle(bill.vehicleId);
        if (!asset) return res.status(404).json({ message: 'Vehicle not found.' });
        if (isVehicleSold(asset)) {
            return res.status(400).json({ message: SOLD_VEHICLE_LOCKED_MESSAGE });
        }

        const canEditMonthlyLimit = await actorCanEditFuelMonthlyLimit(req.user);
        const requestedLimit = parseAmount(req.body?.monthlyLimit);
        if (canEditMonthlyLimit && req.body?.monthlyLimit != null && req.body?.monthlyLimit !== '') {
            if (requestedLimit == null || requestedLimit <= 0) {
                return res.status(400).json({ message: 'Enter a valid monthly limit.' });
            }
            bill.monthlyLimit = requestedLimit;
        }

        const stats = await locatorStatsForVehicle(asset, bill.monthKey);
        const attachment = parseAttachment(req.body?.attachment);

        entry.amount = amount;
        if (attachment) entry.attachment = attachment;
        bill.markModified('entries');

        const lastEntry = bill.entries[bill.entries.length - 1];
        bill.amountUsed = parseAmount(lastEntry?.amount) ?? bill.amountUsed;
        bill.kmRun = stats.kmRun;
        bill.idleTimeMinutes = stats.idleTimeMinutes;
        bill.updatedBy = req.user?._id || null;

        await bill.save();
        const lean = bill.toObject();

        return res.json({
            message: 'Fuel entry updated.',
            data: serializeBill(lean, asset, stats),
        });
    } catch (error) {
        return res.status(500).json({ message: error.message || 'Failed to update fuel entry.' });
    }
}

export async function closeVehicleFuel(req, res) {
    try {
        let bill = null;
        if (req.params.id) {
            bill = await VehicleFuelBill.findById(req.params.id);
        } else {
            const vehicleId = String(req.body?.vehicleId || '').trim();
            const monthKey = String(req.body?.monthKey || '').trim();
            if (!vehicleId || !MONTH_KEY_RE.test(monthKey)) {
                return res.status(400).json({ message: 'Select a vehicle and month to close.' });
            }
            bill = await VehicleFuelBill.findOne({ vehicleId, monthKey });
        }
        if (!bill) return res.status(404).json({ message: 'Fuel bill not found for the selected month.' });
        if (bill.status === 'closed') {
            return res.status(400).json({ message: 'This month’s fuel bill is already closed.' });
        }

        const asset = await loadFleetVehicle(bill.vehicleId);
        if (!asset) return res.status(404).json({ message: 'Vehicle not found.' });

        const stats = await locatorStatsForVehicle(asset, bill.monthKey);
        bill.status = 'closed';
        bill.closedAt = new Date();
        bill.closedBy = req.user?._id || null;
        bill.kmRun = stats.kmRun;
        bill.idleTimeMinutes = stats.idleTimeMinutes;
        bill.updatedBy = req.user?._id || null;
        await bill.save();

        const lean = bill.toObject();
        notifyFuelBill(asset, lean, 'closed').catch((err) => {
            console.error('[VehicleFuel] close email failed:', err?.message || err);
        });
        syncVehicleAccessFuelReminder().catch((err) => {
            console.error('[VehicleFuel] access fuel reminder sync failed:', err?.message || err);
        });

        return res.json({
            message: `Fuel bill closed for ${monthLabelFromKey(bill.monthKey)}.`,
            data: serializeBill(lean, asset, stats),
        });
    } catch (error) {
        return res.status(500).json({ message: error.message || 'Failed to close fuel bill.' });
    }
}

export async function closeAccessFuelMonthlyBills(req, res) {
    try {
        const monthKey = String(req.body?.monthKey || '').trim();
        if (!MONTH_KEY_RE.test(monthKey)) {
            return res.status(400).json({ message: 'Select a valid month.' });
        }
        if (!isAccessFuelMonthlyCloseWindowOpen(monthKey)) {
            return res.status(400).json({ message: 'Available only on the 2nd of the next month.' });
        }

        const ids = (Array.isArray(req.body?.billIds) ? req.body.billIds : [])
            .map((id) => String(id || '').trim())
            .filter((id) => mongoose.Types.ObjectId.isValid(id));
        if (!ids.length) {
            return res.status(400).json({ message: 'Select at least one fuel-added vehicle to close.' });
        }

        const bills = await VehicleFuelBill.find({
            _id: { $in: ids },
            monthKey,
            status: { $ne: 'closed' },
        });
        if (!bills.length) {
            return res.status(400).json({ message: 'No open fuel bills were selected for this month.' });
        }

        let closed = 0;
        for (const bill of bills) {
            const asset = await loadFleetVehicle(bill.vehicleId);
            if (!asset) continue;

            const stats = await locatorStatsForVehicle(asset, bill.monthKey);
            bill.status = 'closed';
            bill.closedAt = new Date();
            bill.closedBy = req.user?._id || null;
            bill.kmRun = stats.kmRun;
            bill.idleTimeMinutes = stats.idleTimeMinutes;
            bill.updatedBy = req.user?._id || null;
            await bill.save();
            closed += 1;

            const lean = bill.toObject();
            notifyFuelBillClosedWithHr(asset, lean).catch((err) => {
                console.error('[VehicleFuel] monthly close email failed:', err?.message || err);
            });
        }

        syncVehicleAccessFuelReminder().catch((err) => {
            console.error('[VehicleFuel] access fuel reminder sync failed:', err?.message || err);
        });

        return res.json({
            message: `Closed ${closed} fuel bill${closed === 1 ? '' : 's'} for ${monthLabelFromKey(monthKey)}. Owners have been emailed.`,
            closed,
        });
    } catch (error) {
        return res.status(500).json({ message: error.message || 'Failed to close monthly fuel.' });
    }
}

export async function deleteVehicleFuel(req, res) {
    try {
        const allowed = await actorCanDeleteFuel(req.user);
        if (!allowed) {
            return res.status(403).json({ message: 'Delete allowed only for Super User (Admin).' });
        }

        const bill = await VehicleFuelBill.findById(req.params.id);
        if (!bill) return res.status(404).json({ message: 'Fuel bill not found.' });

        const asset = await loadFleetVehicle(bill.vehicleId);
        if (asset && isVehicleSold(asset)) {
            return res.status(400).json({ message: SOLD_VEHICLE_LOCKED_MESSAGE });
        }
        const snapshot = typeof bill.toObject === 'function' ? bill.toObject() : { ...bill };
        const plate = plateOf(asset) || asset?.assetId || '—';
        const monthLabel = monthLabelFromKey(bill.monthKey);
        const amountLabel = `AED ${Number(bill.amountUsed || 0).toLocaleString('en-US', {
            minimumFractionDigits: 2,
            maximumFractionDigits: 2,
        })}`;

        await awaitAdminDeletionArchive(req, {
            moduleName: 'Vehicle Fuel',
            recordId: String(bill._id),
            details: `${plate} — ${monthLabel} (${amountLabel})`,
            deletedPayload: {
                ...snapshot,
                vehicleNumber: plate,
                vehicleName: asset?.name || '',
                vehicleAssetNo: asset?.assetId || '',
                monthLabel,
                name: `${plate} ${monthLabel}`.trim(),
            },
        });

        await VehicleFuelBill.deleteOne({ _id: bill._id });
        syncVehicleAccessFuelReminder().catch((err) => {
            console.error('[VehicleFuel] access fuel reminder sync failed:', err?.message || err);
        });
        return res.json({ message: `Fuel bill deleted for ${monthLabel}. Management has been notified.` });
    } catch (error) {
        return res.status(500).json({ message: error.message || 'Failed to delete fuel bill.' });
    }
}

export async function getVehicleFuelAttachment(req, res) {
    try {
        const bill = await VehicleFuelBill.findById(req.params.id).select('entries').lean();
        if (!bill) return res.status(404).json({ message: 'Fuel bill not found.' });

        const entryId = String(req.query.entryId || '').trim();
        const entry = entryId
            ? (bill.entries || []).find((row) => String(row._id) === entryId)
            : [...(bill.entries || [])].reverse().find((row) => row.attachment?.data);

        if (!entry?.attachment?.data) {
            return res.status(404).json({ message: 'No attachment on this fuel bill.' });
        }

        return res.json({
            data: {
                name: entry.attachment.name || 'Fuel attachment',
                mimeType: entry.attachment.mimeType || 'application/pdf',
                data: entry.attachment.data,
            },
        });
    } catch (error) {
        return res.status(500).json({ message: error.message || 'Failed to load attachment.' });
    }
}

import EmployeeBasic from '../models/EmployeeBasic.js';
import EmployeeContact from '../models/EmployeeContact.js';
import { AUTOMATED_WHATSAPP, sendAutomatedWhatsApp } from './whatsappAutomation.js';
import { isValidWhatsAppPhone, normalizeWhatsAppPhone } from './normalizeWhatsAppPhone.js';
import { serviceInitiatorName } from './vehicleServiceActors.js';
import { requesterNameFromService } from './vehicleServiceNotificationCopy.js';

function parseRemark(service) {
    if (!service?.remark) return {};
    if (typeof service.remark === 'object') return { ...service.remark };
    try {
        const parsed = JSON.parse(service.remark);
        return parsed && typeof parsed === 'object' ? parsed : {};
    } catch {
        return {};
    }
}

function scheduleLocationText(remark) {
    const place = String(remark?.garageLocation || '').trim();
    const link = String(remark?.garageMapLink || '').trim();
    if (place && link && link !== place) return `${place} ${link}`;
    return place || link;
}

function vehicleTitle(asset) {
    const brand = String(asset?.vehicleBrand || asset?.typeId?.name || '').trim();
    const name = String(asset?.assetName || asset?.name || '').trim();
    if (brand && name && !name.toLowerCase().includes(brand.toLowerCase())) return `${brand} ${name}`;
    return name || brand || String(asset?.assetId || 'Vehicle').trim() || 'Vehicle';
}

function vehicleNumber(asset) {
    return [asset?.plateEmirate, asset?.plateNumber].filter(Boolean).join(' ').trim() || '—';
}

/** Exact cancellation copy. Template sending flattens the line breaks into the existing placeholder. */
export function vehicleServiceCancellationMessage({ name, vehicle, plate, serviceNo, reason }) {
    const who = String(name || 'Requester').trim() || 'Requester';
    const why = String(reason || '').trim() || 'Cancelled';
    return [
        `Dear ${who}, your vehicle service request for ${vehicle} – ${plate}, Service No. ${serviceNo}, has been cancelled.`,
        '',
        `Reason: ${why}`,
        '',
        'VERP – Vehicle Management',
    ].join('\n');
}

function escapeName(value) {
    return String(value || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

async function employeeById(id) {
    try {
        if (!id) return null;
        if (typeof id === 'object') {
            const objectId = id._id || id.id;
            if (!objectId) return id.employeeId ? id : null;
            id = objectId;
        }
        const text = String(id).trim();
        const select = 'firstName lastName employeeId companyEmail workEmail personalEmail email';
        if (/^[a-f\d]{24}$/i.test(text)) return EmployeeBasic.findById(text).select(select).lean();
        return EmployeeBasic.findOne({ employeeId: text }).select(select).lean();
    } catch {
        return null;
    }
}

async function employeeByName(fullName) {
    const parts = String(fullName || '').trim().split(/\s+/).filter(Boolean);
    if (!parts.length) return null;
    const first = parts[0];
    const last = parts.slice(1).join(' ');
    const query = last
        ? { firstName: new RegExp(`^${escapeName(first)}$`, 'i'), lastName: new RegExp(`^${escapeName(last)}$`, 'i') }
        : { firstName: new RegExp(`^${escapeName(first)}$`, 'i') };
    return EmployeeBasic.findOne(query)
        .select('firstName lastName employeeId companyEmail workEmail personalEmail email')
        .lean();
}

function personLabel(employee) {
    return [employee?.firstName, employee?.lastName].filter(Boolean).join(' ').trim();
}

function vehicleLabel(asset) {
    const plate = [asset?.plateEmirate, asset?.plateNumber].filter(Boolean).join(' ').trim();
    const name = String(asset?.name || asset?.assetId || 'Vehicle').trim();
    return plate ? `${name} ${plate}` : name;
}

function remember(remark, entry) {
    const log = Array.isArray(remark.whatsAppDeliveryLog) ? remark.whatsAppDeliveryLog : [];
    log.push(entry);
    remark.whatsAppDeliveryLog = log.slice(-20);
}

async function assignedEmployee(asset) {
    const ref = asset?.assignedTo;
    if (!ref) return null;
    if (typeof ref === 'object' && ref.employeeId) return ref;
    const id = ref._id || ref.id || ref;
    if (!id) return null;
    return EmployeeBasic.findById(id).select('firstName lastName employeeId').lean();
}

async function whatsAppPhone(employee) {
    const code = String(employee?.employeeId || '').trim();
    if (!code) return '';
    const contact = await EmployeeContact.findOne({ employeeId: code }).select('whatsappNumber').lean();
    const phone = normalizeWhatsAppPhone(contact?.whatsappNumber || '');
    return isValidWhatsAppPhone(phone) ? phone : '';
}

function completionLine(remark, serviceType) {
    const date = String(remark?.vehicleServiceCompletedAt || remark?.oilServiceEndedAt || '').slice(0, 10);
    const detail = String(
        remark?.serviceIssue || remark?.description || remark?.scheduleDescription || '',
    ).trim().slice(0, 120);
    return [serviceType, date ? `completed ${date}` : 'completed', detail].filter(Boolean).join(' · ');
}

async function deliver(kind, employee, phone, bodyParams) {
    const templateName = kind === 'completed'
        ? AUTOMATED_WHATSAPP.vehicleHrResult
        : AUTOMATED_WHATSAPP.vehicleReview;
    try {
        const result = await sendAutomatedWhatsApp({
            phone,
            templateName,
            bodyParams,
            extras: { source: 'vehicle-service', kind, employeeId: employee?.employeeId || '' },
        });
        const ok = result?.success === true;
        console.log(
            `[VehicleServiceWhatsApp] ${kind} ${ok ? 'sent' : 'failed'} ${employee?.employeeId || ''} template=${templateName} id=${result?.messageId || ''}`,
        );
        return {
            ok,
            template: templateName,
            messageId: result?.messageId || '',
            error: ok ? '' : (result?.error || 'not sent'),
            status: ok ? 'accepted' : 'failed',
        };
    } catch (error) {
        console.error(`[VehicleServiceWhatsApp] ${kind} failed:`, error?.message || error);
        return { ok: false, template: templateName, messageId: '', error: error?.message || 'not sent' };
    }
}

/**
 * WhatsApp the employee assigned to the vehicle.
 * scheduled: Schedule is done and Complete Service is now open (verp_vehicle_review).
 * completed: Complete Service was saved (verp_vehicle_hr_result).
 * Car Wash is not included. A stamp stops a second message for the same event.
 * The approved templates keep their existing placeholder counts; extra detail is fitted to that count.
 */
export async function notifyAssignedVehicleServiceWhatsApp(asset, service, event) {
    if (!asset || !service || typeof asset.save !== 'function') return;
    if (event === 'created') return;
    if (event !== 'scheduled' && event !== 'completed' && event !== 'cancelled') return;

    const remark = parseRemark(service);
    const employee = await assignedEmployee(asset);
    const phone = employee ? await whatsAppPhone(employee) : '';
    const label = vehicleLabel(asset);
    const serviceType = String(service.serviceType || 'Service').trim() || 'Service';
    const completedOn = String(remark.vehicleServiceCompletedAt || remark.oilServiceEndedAt || '').slice(0, 10);
    const detail = String(remark.serviceIssue || remark.description || remark.scheduleDescription || '').trim();
    let changed = false;

    const sendKind = async (kind, stampKey, missingKey, bodyParams) => {
        if (remark[stampKey]) return;
        if (!employee || !phone) {
            if (remark[missingKey]) return;
            remark[missingKey] = new Date().toISOString();
            remember(remark, {
                kind,
                at: remark[missingKey],
                employeeId: employee?.employeeId || '',
                employeeName: [employee?.firstName, employee?.lastName].filter(Boolean).join(' '),
                phone: '',
                ok: false,
                status: 'skipped',
                error: employee ? 'no_whatsapp_number' : 'no_assigned_employee',
            });
            console.error(`[VehicleServiceWhatsApp] ${kind} skipped: ${employee ? 'no WhatsApp number' : 'no assigned employee'}`);
            changed = true;
            return;
        }
        const result = await deliver(kind, employee, phone, bodyParams);
        remember(remark, {
            kind,
            at: new Date().toISOString(),
            employeeId: employee?.employeeId || '',
            employeeName: [employee?.firstName, employee?.lastName].filter(Boolean).join(' '),
            phone,
            template: result.template,
            messageId: result.messageId,
            ok: result.ok,
            status: result.ok ? 'accepted' : 'failed',
            intendedMessage: bodyParams.filter(Boolean).join(' | '),
            error: result.error,
        });
        if (result.ok) remark[stampKey] = new Date().toISOString();
        changed = true;
    };

    const employeeName = [employee?.firstName, employee?.lastName].filter(Boolean).join(' ').trim() || 'Employee';
    const serviceNo = String(service.serviceReqNo || '').trim();
    const start = [remark.serviceStartDate, remark.serviceStartTime].filter(Boolean).join(' ');
    const end = [remark.serviceEndDate, remark.serviceEndTime].filter(Boolean).join(' ');
    const scheduleText = [
        `Dear ${employeeName}, your assigned vehicle has been scheduled for service.`,
        `Vehicle: ${label}`,
        `Service: ${serviceType} ${serviceNo}`,
        `Garage: ${remark.garageName || ''}`,
        `Location: ${scheduleLocationText(remark)}`,
        `Contact: ${remark.garageContactPerson || ''} ${remark.garageContact || ''}`,
        `Start: ${start}`,
        `Expected completion: ${end}`,
        remark.serviceInstructions || remark.scheduleDescription || '',
    ].filter(Boolean).join(' ');
    const fingerprint = [
        remark.serviceStartDate,
        remark.serviceStartTime,
        remark.serviceEndDate,
        remark.serviceEndTime,
        remark.garageName,
        remark.garageLocation,
        remark.garageMapLink,
        remark.garageContactPerson,
        remark.garageContact,
    ].map((value) => String(value || '').trim()).join('|');

    if (event === 'scheduled') {
        if (remark.whatsAppScheduleNotifiedAt && remark.whatsAppScheduleFingerprint === fingerprint) return;
        if (remark.whatsAppScheduleFingerprint && remark.whatsAppScheduleFingerprint !== fingerprint) {
            delete remark.whatsAppScheduleNotifiedAt;
        }
        await sendKind(
            'scheduled',
            'whatsAppScheduleNotifiedAt',
            'whatsAppScheduleMissingNumber',
            [scheduleText, `${serviceType} ${serviceNo}`.trim()],
        );
        if (remark.whatsAppScheduleNotifiedAt) remark.whatsAppScheduleFingerprint = fingerprint;
    }
    if (event === 'completed') {
        const completionText = [
            `Dear ${employeeName}, the ${serviceType} for your assigned vehicle ${label} has been completed.`,
            serviceNo ? `Service Number: ${serviceNo}` : '',
            completedOn ? `Completion Date: ${completedOn}` : '',
            remark.handOverDate ? `Vehicle Handover Date: ${remark.handOverDate}` : '',
            detail || '',
        ].filter(Boolean).join(' ');
        await sendKind(
            'completed',
            'whatsAppCompletedNotifiedAt',
            'whatsAppCompletedMissingNumber',
            [label, completionText, completedOn || serviceType, detail || serviceType],
        );
    }

    if (!changed) return;
    service.remark = JSON.stringify(remark);
    asset.markModified('services');
    await asset.save().catch((error) => {
        console.error('[VehicleServiceWhatsApp] Could not store delivery log:', error?.message || error);
    });
}

/**
 * Send the schedule WhatsApp once Complete Service is open.
 * Paying services wait until HR and Accounts have both approved.
 * A service that is already marked complete is left alone so old requests are not messaged.
 */
export async function maybeNotifyVehicleServiceScheduledWhatsApp(asset, service) {
    if (!asset || !service || typeof asset.save !== 'function') return;
    const remark = parseRemark(service);
    const fingerprint = [
        remark.serviceStartDate,
        remark.serviceStartTime,
        remark.serviceEndDate,
        remark.serviceEndTime,
        remark.garageName,
        remark.garageLocation,
        remark.garageMapLink,
        remark.garageContactPerson,
        remark.garageContact,
    ].map((value) => String(value || '').trim()).join('|');
    if (remark.whatsAppScheduleNotifiedAt && remark.whatsAppScheduleFingerprint === fingerprint) return;
    const finished = String(remark.vehicleServiceCompleted || '').toLowerCase() === 'live'
        || Boolean(String(remark.vehicleServiceCompletedAt || remark.oilServiceEndedAt || '').trim());
    if (finished) return;
    const scheduled = Boolean(String(remark.serviceScheduleCompletedAt || remark.garageSubmittedByName || '').trim());
    if (!scheduled) return;
    const { scheduleBeforeApprovalMessage } = await import('./vehicleServiceScheduleOrder.js');
    if (scheduleBeforeApprovalMessage(remark)) return;
    await notifyAssignedVehicleServiceWhatsApp(asset, service, 'scheduled');
}

/** Email and WhatsApp the original requester when a service is cancelled. */
export async function notifyVehicleServiceCancelled(asset, service) {
    if (!asset || !service) return;
    const remark = parseRemark(service);
    if (remark.cancellationNotifiedAt) return;

    const initiatorName = requesterNameFromService(service) || serviceInitiatorName(remark);
    const candidateIds = [
        remark.initiatedByEmployeeId,
        remark.requestedByEmployeeId,
        service.requestedBy,
    ];
    let employee = null;
    for (const id of candidateIds) {
        const row = await employeeById(id);
        if (!row) continue;
        const rowName = personLabel(row);
        if (!initiatorName || rowName.toLowerCase() === initiatorName.toLowerCase()) {
            employee = row;
            break;
        }
    }
    if (!employee && initiatorName && initiatorName !== 'Employee') {
        employee = await employeeByName(initiatorName);
    }

    const name = initiatorName && initiatorName !== 'Employee'
        ? initiatorName
        : personLabel(employee) || remark.requestedByName || 'Requester';
    const vehicle = vehicleTitle(asset);
    const plate = vehicleNumber(asset);
    const serviceNo = String(service.serviceReqNo || service.serviceNumber || '').trim() || '—';
    const reason = String(remark.cancellationReason || remark.workflowReturnNote || '').trim();
    const message = vehicleServiceCancellationMessage({ name, vehicle, plate, serviceNo, reason });

    if (!employee) {
        remark.requesterReviewRequired = true;
        remember(remark, {
            kind: 'cancelled',
            at: new Date().toISOString(),
            employeeName: name,
            ok: false,
            status: 'skipped',
            error: 'original_requester_not_found',
            intendedMessage: message,
        });
        service.remark = JSON.stringify(remark);
        asset.markModified?.('services');
        if (typeof asset.save === 'function') await asset.save().catch(() => {});
        console.error('[VehicleServiceWhatsApp] cancelled skipped: original requester was not found');
        return;
    }

    try {
        const { sendVehicleServiceWorkflowEmail } = await import('./sendVehicleServiceWorkflowEmail.js');
        const { vehicleServiceDetailsPath } = await import('./vehicleServiceAdminOfficerNotification.js');
        await sendVehicleServiceWorkflowEmail({
            recipient: employee,
            asset,
            stageLabel: 'Cancelled',
            actionLabel: 'Vehicle service cancelled',
            detailLine: message,
            subject: `Vehicle Service Cancelled – ${vehicle} – ${serviceNo}`,
            paragraphs: [
                `Dear ${name},`,
                `Your vehicle service request for ${vehicle} – ${plate}, Service No. ${serviceNo}, has been cancelled.`,
                `Reason: ${reason || 'Cancelled'}`,
                'VERP – Vehicle Management',
            ],
            serviceReqNo: serviceNo,
            linkPath: vehicleServiceDetailsPath(asset._id, service._id, service.serviceType),
        });
    } catch (error) {
        console.error('[VehicleServiceWhatsApp] cancellation email failed:', error?.message || error);
    }

    const phone = await whatsAppPhone(employee);
    if (phone) {
        const result = await deliver('cancelled', employee, phone, [message, reason || 'Cancelled']);
        remember(remark, {
            kind: 'cancelled',
            at: new Date().toISOString(),
            employeeId: employee.employeeId || '',
            employeeName: name,
            phone,
            template: result.template,
            messageId: result.messageId,
            ok: result.ok,
            status: result.ok ? 'accepted' : 'failed',
            intendedMessage: message,
            error: result.error,
        });
        if (!result.ok) {
            console.error(`[VehicleServiceWhatsApp] cancelled failed: ${result.error || 'not sent'}`);
        }
    } else {
        remember(remark, {
            kind: 'cancelled',
            at: new Date().toISOString(),
            employeeId: employee.employeeId || '',
            employeeName: name,
            phone: '',
            ok: false,
            status: 'skipped',
            error: 'no_whatsapp_number',
            intendedMessage: message,
        });
        console.error(`[VehicleServiceWhatsApp] cancelled skipped: no WhatsApp number for ${employee.employeeId || name}`);
    }

    remark.cancellationNotifiedAt = new Date().toISOString();
    service.remark = JSON.stringify(remark);
    asset.markModified?.('services');
    if (typeof asset.save === 'function') await asset.save().catch(() => {});
}

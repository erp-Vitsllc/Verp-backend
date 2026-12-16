import EmployeeBasic from '../models/EmployeeBasic.js';
import EmployeeContact from '../models/EmployeeContact.js';
import { AUTOMATED_WHATSAPP, sendAutomatedWhatsApp } from './whatsappAutomation.js';
import { isValidWhatsAppPhone, normalizeWhatsAppPhone } from './normalizeWhatsAppPhone.js';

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
    if (event !== 'scheduled' && event !== 'completed') return;
    if (String(service?.serviceType || '').trim() === 'Car Wash') return;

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
            status: result.ok ? 'sent' : 'failed',
            error: result.error,
        });
        if (result.ok) remark[stampKey] = new Date().toISOString();
        changed = true;
    };

    if (event === 'scheduled') {
        await sendKind(
            'scheduled',
            'whatsAppScheduleNotifiedAt',
            'whatsAppScheduleMissingNumber',
            [label, `${serviceType} service started`],
        );
    }
    if (event === 'completed') {
        await sendKind(
            'completed',
            'whatsAppCompletedNotifiedAt',
            'whatsAppCompletedMissingNumber',
            [label, completionLine(remark, serviceType), completedOn || serviceType, detail || serviceType],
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
    if (String(service?.serviceType || '').trim() === 'Car Wash') return;
    const remark = parseRemark(service);
    if (remark.whatsAppScheduleNotifiedAt) return;
    const finished = String(remark.vehicleServiceCompleted || '').toLowerCase() === 'live'
        || Boolean(String(remark.vehicleServiceCompletedAt || remark.oilServiceEndedAt || '').trim());
    if (finished) return;
    const scheduled = Boolean(String(remark.serviceScheduleCompletedAt || remark.garageSubmittedByName || '').trim());
    if (!scheduled) return;
    const { scheduleBeforeApprovalMessage } = await import('./vehicleServiceScheduleOrder.js');
    if (scheduleBeforeApprovalMessage(remark)) return;
    await notifyAssignedVehicleServiceWhatsApp(asset, service, 'scheduled');
}

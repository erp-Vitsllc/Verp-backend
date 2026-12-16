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

async function deliver(kind, employee, phone, label, serviceType) {
    const templateName = kind === 'completed'
        ? AUTOMATED_WHATSAPP.vehicleHrResult
        : AUTOMATED_WHATSAPP.vehicleReview;
    const bodyParams = kind === 'completed'
        ? [label, `${serviceType} completed`]
        : [label];
    try {
        const result = await sendAutomatedWhatsApp({
            phone,
            templateName,
            bodyParams,
            extras: { source: 'vehicle-service', kind },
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
 * WhatsApp the employee assigned to the vehicle when the request is created
 * and again when Complete Service is saved. Car Wash is not included.
 * A stamp on the service stops a second message for the same event.
 */
export async function notifyAssignedVehicleServiceWhatsApp(asset, service, event) {
    if (!asset || !service || typeof asset.save !== 'function') return;
    if (event !== 'created' && event !== 'completed') return;
    if (String(service?.serviceType || '').trim() === 'Car Wash') return;

    const remark = parseRemark(service);
    const employee = await assignedEmployee(asset);
    const phone = employee ? await whatsAppPhone(employee) : '';
    const label = vehicleLabel(asset);
    const serviceType = String(service.serviceType || 'Service').trim() || 'Service';
    let changed = false;

    const sendKind = async (kind, stampKey, missingKey) => {
        if (remark[stampKey]) return;
        if (!employee || !phone) {
            if (remark[missingKey]) return;
            remark[missingKey] = new Date().toISOString();
            remember(remark, {
                kind,
                at: remark[missingKey],
                ok: false,
                error: employee ? 'no_whatsapp_number' : 'no_assigned_employee',
            });
            console.error(`[VehicleServiceWhatsApp] ${kind} skipped: ${employee ? 'no WhatsApp number' : 'no assigned employee'}`);
            changed = true;
            return;
        }
        const result = await deliver(kind, employee, phone, label, serviceType);
        remember(remark, {
            kind,
            at: new Date().toISOString(),
            template: result.template,
            messageId: result.messageId,
            ok: result.ok,
            error: result.error,
        });
        if (result.ok) remark[stampKey] = new Date().toISOString();
        changed = true;
    };

    if (event === 'created') await sendKind('created', 'whatsAppRequestNotifiedAt', 'whatsAppRequestMissingNumber');
    if (event === 'completed') await sendKind('completed', 'whatsAppCompletedNotifiedAt', 'whatsAppCompletedMissingNumber');

    if (!changed) return;
    service.remark = JSON.stringify(remark);
    asset.markModified('services');
    await asset.save().catch((error) => {
        console.error('[VehicleServiceWhatsApp] Could not store delivery log:', error?.message || error);
    });
}

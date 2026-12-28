import { PDFDocument } from 'pdf-lib';
import EmployeeBasic from '../models/EmployeeBasic.js';
import EmployeeContact from '../models/EmployeeContact.js';
import { AUTOMATED_WHATSAPP, sendAutomatedWhatsApp } from './whatsappAutomation.js';
import { bufferLooksLikePdf, loadWhatsAppTemplate } from '../services/whatsappService.js';
import { downloadS3ObjectBytes } from './s3Upload.js';
import { isValidWhatsAppPhone, normalizeWhatsAppPhone } from './normalizeWhatsAppPhone.js';
import { serviceInitiatorName } from './vehicleServiceActors.js';
import { requesterNameFromService } from './vehicleServiceNotificationCopy.js';
import { vehicleServiceDetailsPath } from './vehicleServiceAdminOfficerNotification.js';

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

function serviceButtonSuffix(asset, service) {
    const path = vehicleServiceDetailsPath(asset?._id, service?._id, service?.serviceType);
    return String(path || '').replace(/^\/+/, '');
}

function scheduleLocationText(remark = {}) {
    const location = String(remark.garageLocation || '').trim();
    if (location && !/^https?:\/\//i.test(location)) return location;
    const mapLink = String(remark.garageMapLink || '').trim();
    if (mapLink && !/^https?:\/\//i.test(mapLink)) return mapLink;
    return String(remark.garageName || '').trim();
}

function mapQueryFromLink(mapLink) {
    const href = String(mapLink || '').trim();
    if (!href) return '';
    try {
        const url = new URL(href);
        return String(url.searchParams.get('query') || url.searchParams.get('q') || '').trim();
    } catch {
        return '';
    }
}

/** Query text for the Open map button. Meta appends this to the approved Google Maps URL. */
export function scheduledServiceMapQuery(remark = {}) {
    return scheduleLocationText(remark) || mapQueryFromLink(remark.garageMapLink) || 'Dubai';
}

function vendorContactText(remark = {}) {
    return [remark.garageContactPerson, remark.garageContact]
        .map((value) => String(value || '').trim())
        .filter(Boolean)
        .join(' ');
}

function scheduleHasAttachment(remark = {}) {
    return Boolean(String(remark.garageAttachmentUrl || remark.garageBillAttachmentUrl || '').trim());
}

/** New scheduled template: owner, plate, vehicle, then the garage details. */
export function scheduledServiceWhatsAppParams({
    employeeName,
    plate,
    vehicleName,
    serviceType,
    remark = {},
} = {}) {
    return [
        employeeName,
        plate,
        vehicleName,
        serviceType,
        scheduleLocationText(remark) || '-',
        String(remark.garageName || '').trim() || '-',
        vendorContactText(remark) || '-',
        scheduleHasAttachment(remark) ? 'Attached' : 'N/A',
    ];
}

export function scheduledTemplateUsesNewDetails(spec) {
    return Number(spec?.bodyParamCount || 0) >= 8;
}

function templateUsesMapButton(spec) {
    return /google\.com\/maps/i.test(String(spec?.urlButtonUrl || ''));
}

function jpegOrPngKind(buffer) {
    const bytes = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer || []);
    if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'jpg';
    if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return 'png';
    return '';
}

async function imageBufferToPdf(buffer, kind) {
    const pdf = await PDFDocument.create();
    const image = kind === 'png' ? await pdf.embedPng(buffer) : await pdf.embedJpg(buffer);
    const page = pdf.addPage([image.width, image.height]);
    page.drawImage(image, { x: 0, y: 0, width: image.width, height: image.height });
    return Buffer.from(await pdf.save());
}

async function downloadScheduleAttachment(remark = {}) {
    const key = String(remark.garageAttachmentUrl || remark.garageBillAttachmentUrl || '').trim();
    if (!key) return null;
    const filename = String(remark.garageAttachmentName || '').trim() || 'service-document.pdf';
    try {
        let buffer = null;
        if (/^https?:\/\//i.test(key)) {
            const response = await fetch(key);
            if (response.ok) buffer = Buffer.from(await response.arrayBuffer());
        } else {
            buffer = await downloadS3ObjectBytes(key);
        }
        if (!buffer?.length) return null;
        if (bufferLooksLikePdf(buffer)) {
            const pdfName = filename.toLowerCase().endsWith('.pdf') ? filename : `${filename}.pdf`;
            return { buffer, filename: pdfName, mimeType: 'application/pdf' };
        }
        const kind = jpegOrPngKind(buffer);
        if (!kind) return null;
        const pdfBuffer = await imageBufferToPdf(buffer, kind);
        const pdfName = `${filename.replace(/\.[^.]+$/, '') || 'service-document'}.pdf`;
        return { buffer: pdfBuffer, filename: pdfName, mimeType: 'application/pdf' };
    } catch (error) {
        console.error('[VehicleServiceWhatsApp] schedule attachment download failed:', error?.message || error);
        return null;
    }
}

async function scheduledSendShape(asset, service, remark, employeeName, vehicleName, plate, serviceType) {
    const spec = await loadWhatsAppTemplate(AUTOMATED_WHATSAPP.serviceScheduled);
    const fileSpec = await loadWhatsAppTemplate(AUTOMATED_WHATSAPP.serviceScheduledFile);
    const useNewDetails = scheduledTemplateUsesNewDetails(spec) || scheduledTemplateUsesNewDetails(fileSpec);
    const document = useNewDetails ? await downloadScheduleAttachment(remark) : null;
    const fileTemplateReady = Boolean(fileSpec?.approved && fileSpec.headerFormat === 'DOCUMENT');
    const mainTemplateNeedsFile = spec?.headerFormat === 'DOCUMENT';
    const sendFile = Boolean(document && (fileTemplateReady || mainTemplateNeedsFile));
    const sendSpec = sendFile && fileTemplateReady && !mainTemplateNeedsFile ? fileSpec : spec;
    const newDetails = scheduledTemplateUsesNewDetails(sendSpec) || useNewDetails;
    return {
        bodyParams: newDetails
            ? scheduledServiceWhatsAppParams({ employeeName, plate, vehicleName, serviceType, remark })
            : [employeeName, vehicleName, plate, serviceType],
        urlButtonSuffix: templateUsesMapButton(sendSpec)
            ? encodeURIComponent(scheduledServiceMapQuery(remark))
            : serviceButtonSuffix(asset, service),
        document,
        sendFile,
        templateName: sendFile && fileTemplateReady && !mainTemplateNeedsFile
            ? AUTOMATED_WHATSAPP.serviceScheduledFile
            : AUTOMATED_WHATSAPP.serviceScheduled,
    };
}

function isServiceReschedule(remark) {
    return Boolean(remark?.previousSchedule) || Boolean(String(remark?.whatsAppScheduleFingerprint || '').trim());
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

function serviceTemplateName(kind) {
    if (kind === 'completed') return AUTOMATED_WHATSAPP.serviceCompleted;
    if (kind === 'rescheduled') return AUTOMATED_WHATSAPP.serviceRescheduled;
    if (kind === 'cancelled') return AUTOMATED_WHATSAPP.serviceCancelled;
    return AUTOMATED_WHATSAPP.serviceScheduled;
}

async function deliver(kind, employee, phone, bodyParams, urlButtonSuffix = '', document = null, templateName = '') {
    const name = String(templateName || serviceTemplateName(kind)).trim();
    try {
        const result = await sendAutomatedWhatsApp({
            phone,
            templateName: name,
            bodyParams,
            document,
            urlButtonSuffix,
            extras: { source: 'auto', kind, employeeId: employee?.employeeId || '' },
        });
        const ok = result?.success === true;
        console.log(
            `[VehicleServiceWhatsApp] ${kind} ${ok ? 'sent' : 'failed'} ${employee?.employeeId || ''} template=${name} id=${result?.messageId || ''}`,
        );
        return {
            ok,
            template: name,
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
 * scheduled: first Admin schedule, once Complete Service is open.
 * rescheduled: a later schedule change.
 * completed: Complete Service was saved.
 * A stamp stops a second message for the same event.
 */
export async function notifyAssignedVehicleServiceWhatsApp(asset, service, event) {
    if (!asset || !service || typeof asset.save !== 'function') return;
    if (event === 'created') return;
    if (event !== 'scheduled' && event !== 'completed' && event !== 'cancelled') return;

    const remark = parseRemark(service);
    const employee = await assignedEmployee(asset);
    const phone = employee ? await whatsAppPhone(employee) : '';
    const serviceType = String(service.serviceType || 'Service').trim() || 'Service';
    const buttonSuffix = serviceButtonSuffix(asset, service);
    let changed = false;

    const sendKind = async (kind, stampKey, missingKey, bodyParams, sendOptions = {}) => {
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
        const result = await deliver(
            kind,
            employee,
            phone,
            bodyParams,
            sendOptions.urlButtonSuffix ?? buttonSuffix,
            sendOptions.document || null,
            sendOptions.templateName || '',
        );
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
    const vehicleName = vehicleTitle(asset);
    const plate = vehicleNumber(asset);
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
        remark.garageAttachmentUrl,
        remark.garageBillAttachmentUrl,
    ].map((value) => String(value || '').trim()).join('|');

    if (event === 'scheduled') {
        if (remark.whatsAppScheduleNotifiedAt && remark.whatsAppScheduleFingerprint === fingerprint) return;
        if (remark.whatsAppScheduleFingerprint && remark.whatsAppScheduleFingerprint !== fingerprint) {
            delete remark.whatsAppScheduleNotifiedAt;
        }
        const rescheduled = isServiceReschedule(remark);
        if (rescheduled) {
            await sendKind(
                'rescheduled',
                'whatsAppScheduleNotifiedAt',
                'whatsAppScheduleMissingNumber',
                [employeeName, vehicleName, plate],
            );
        } else {
            const shape = await scheduledSendShape(asset, service, remark, employeeName, vehicleName, plate, serviceType);
            await sendKind(
                'scheduled',
                'whatsAppScheduleNotifiedAt',
                'whatsAppScheduleMissingNumber',
                shape.bodyParams,
                {
                    urlButtonSuffix: shape.urlButtonSuffix,
                    document: shape.sendFile ? shape.document : null,
                    templateName: shape.templateName,
                },
            );
        }
        if (remark.whatsAppScheduleNotifiedAt) remark.whatsAppScheduleFingerprint = fingerprint;
    }
    if (event === 'completed') {
        await sendKind(
            'completed',
            'whatsAppCompletedNotifiedAt',
            'whatsAppCompletedMissingNumber',
            [employeeName, serviceType, vehicleName, plate],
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
        remark.garageAttachmentUrl,
        remark.garageBillAttachmentUrl,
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

/** Email the original requester, and WhatsApp the assigned employee, when a service is cancelled. */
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
        console.error('[VehicleServiceWhatsApp] cancelled skipped: original requester was not found');
    } else {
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
    }

    const assigned = await assignedEmployee(asset);
    const assignedName = personLabel(assigned) || 'Employee';
    const assignedPhone = assigned ? await whatsAppPhone(assigned) : '';
    const cancelParams = [assignedName, vehicle, plate, reason || 'Cancelled'];
    if (!remark.whatsAppCancelledNotifiedAt && assignedPhone) {
        const result = await deliver(
            'cancelled',
            assigned,
            assignedPhone,
            cancelParams,
            serviceButtonSuffix(asset, service),
        );
        remember(remark, {
            kind: 'cancelled',
            at: new Date().toISOString(),
            employeeId: assigned.employeeId || '',
            employeeName: assignedName,
            phone: assignedPhone,
            template: result.template,
            messageId: result.messageId,
            ok: result.ok,
            status: result.ok ? 'accepted' : 'failed',
            intendedMessage: cancelParams.join(' | '),
            error: result.error,
        });
        if (result.ok) remark.whatsAppCancelledNotifiedAt = new Date().toISOString();
        if (!result.ok) {
            console.error(`[VehicleServiceWhatsApp] cancelled failed: ${result.error || 'not sent'}`);
        }
    } else if (!remark.whatsAppCancelledNotifiedAt) {
        remember(remark, {
            kind: 'cancelled',
            at: new Date().toISOString(),
            employeeId: assigned?.employeeId || '',
            employeeName: assignedName,
            phone: '',
            ok: false,
            status: 'skipped',
            error: assigned ? 'no_whatsapp_number' : 'no_assigned_employee',
            intendedMessage: cancelParams.join(' | '),
        });
        console.error(`[VehicleServiceWhatsApp] cancelled skipped: ${assigned ? 'no WhatsApp number' : 'no assigned employee'}`);
    }

    if (!employee) {
        service.remark = JSON.stringify(remark);
        asset.markModified?.('services');
        if (typeof asset.save === 'function') await asset.save().catch(() => {});
        return;
    }

    remark.cancellationNotifiedAt = new Date().toISOString();
    service.remark = JSON.stringify(remark);
    asset.markModified?.('services');
    if (typeof asset.save === 'function') await asset.save().catch(() => {});
}

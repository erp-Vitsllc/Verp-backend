import nodemailer from 'nodemailer';
import mongoose from 'mongoose';
import EmployeeBasic from '../models/EmployeeBasic.js';
import Company from '../models/Company.js';
import {
    resolveEmployeeEmailWithReporteeLoaded,
    pickEffectiveEmail,
    employeeDisplayName,
} from './resolveEmployeeEmail.js';
import { employeeHasActivePortalUser } from './vehicleHandoverApprovalFlow.js';
import {
    buildVehicleServiceScheduledEmailHtml,
    vehicleServiceScheduledSubject,
} from './buildVehicleServiceScheduledEmailHtml.js';
import {
    buildVehicleServiceScheduleChangedEmailHtml,
    vehicleServiceScheduleChangedSubject,
} from './buildVehicleServiceScheduleChangedEmailHtml.js';
import { withFrontendPath, resolveFrontendBaseUrl } from './resolveFrontendBaseUrl.js';
import { vehicleServiceDetailsPath } from './vehicleServiceAdminOfficerNotification.js';
import { buildEmailDedupeKey, sendErpEmail } from './emailDispatch.js';
import { signOrKeepAttachmentUrl } from './s3Upload.js';
import {
    vehicleServiceEmailName,
    vehicleServiceEmailTypeLabel,
    formatVehicleServiceRequestedAt,
} from './sendVehicleServiceWorkflowEmail.js';
import { requesterNameFromService } from './vehicleServiceNotificationCopy.js';

const EMP_SELECT =
    'firstName lastName employeeId companyEmail workEmail personalEmail email company mobileNumber phoneNumber contactNumber phone mobile primaryReportee enablePortalAccess';
const REPORTEE_SELECT =
    'firstName lastName employeeId companyEmail workEmail status profileStatus enablePortalAccess';

function reporteeLooksPopulated(reportee) {
    if (reportee == null) return true;
    if (typeof reportee !== 'object') return false;
    return Boolean(
        reportee.firstName ||
            reportee.lastName ||
            reportee.employeeId ||
            reportee.companyEmail ||
            reportee.workEmail,
    );
}

async function loadAssigneeWithReportee(raw) {
    if (!raw) return null;
    const alreadyLoaded =
        typeof raw === 'object' &&
        raw.employeeId &&
        raw.primaryReportee !== undefined &&
        reporteeLooksPopulated(raw.primaryReportee);
    if (alreadyLoaded) return raw;
    const id = raw._id || raw;
    if (!id || !mongoose.Types.ObjectId.isValid(String(id))) {
        return typeof raw === 'object' ? raw : null;
    }
    return EmployeeBasic.findById(id)
        .select(EMP_SELECT)
        .populate('company', 'name')
        .populate('primaryReportee', REPORTEE_SELECT)
        .lean();
}

function noUserAccountFallbackNote(employeeName, reporteeName) {
    return `
    <div style="background-color: #fff3cd; border: 1px solid #ffc107; padding: 12px; border-radius: 6px; margin-bottom: 20px; font-size: 13px;">
        <strong>Note:</strong> This notification was sent to you (${reporteeName}) because <strong>${employeeName}</strong> does not have a user account. Please ensure they are informed.
    </div>`;
}

async function resolveScheduledToRecipient(asset, assignee) {
    if (asset?.assignedToType === 'Company' && asset?.assignedCompany) {
        const companyId = asset.assignedCompany._id || asset.assignedCompany;
        const company =
            typeof asset.assignedCompany === 'object' && asset.assignedCompany.email !== undefined
                ? asset.assignedCompany
                : await Company.findById(companyId).select('name nickName email').lean();
        const email = String(company?.email || '').trim() || null;
        return {
            email,
            greetingName: String(company?.name || company?.nickName || 'Company').trim() || 'Employee',
            fallbackNoteHtml: '',
        };
    }

    if (!assignee) {
        return { email: null, greetingName: 'Employee', fallbackNoteHtml: '' };
    }

    const hasUser = await employeeHasActivePortalUser(assignee);
    const { email, employee } = await resolveEmployeeEmailWithReporteeLoaded(assignee);
    const full = employee || assignee;

    if (hasUser) {
        return {
            email,
            greetingName: employeeDisplayName(full) || 'Employee',
            fallbackNoteHtml: '',
        };
    }

    const reportee = full?.primaryReportee;
    return {
        email: pickEffectiveEmail(reportee),
        greetingName: employeeDisplayName(reportee) || 'Employee',
        fallbackNoteHtml: reportee
            ? noUserAccountFallbackNote(employeeDisplayName(full), employeeDisplayName(reportee))
            : '',
    };
}

function dayLabel(value) {
    if (!value) return '';
    if (value instanceof Date && !Number.isNaN(value.getTime())) {
        return value.toLocaleDateString('en-GB', {
            timeZone: 'Asia/Dubai',
            day: '2-digit',
            month: 'short',
            year: 'numeric',
        });
    }
    const raw = String(value).trim();
    const date = new Date(raw.length <= 10 ? `${raw.slice(0, 10)}T00:00:00` : raw);
    if (Number.isNaN(date.getTime())) return raw.slice(0, 10);
    return date.toLocaleDateString('en-GB', {
        timeZone: 'Asia/Dubai',
        day: '2-digit',
        month: 'short',
        year: 'numeric',
    });
}

function dateTimeLabel(dateValue, timeValue) {
    const date = dayLabel(dateValue);
    const time = String(timeValue || '').trim();
    if (date && time) return `${date}, ${time}`;
    return date || time || '';
}

function plateOf(asset) {
    return [asset?.plateEmirate, asset?.plateNumber].filter(Boolean).join(' ').trim();
}

function mapLinkOf(remark = {}) {
    const mapLink = String(remark.garageMapLink || '').trim();
    if (/^https?:\/\//i.test(mapLink)) return mapLink;
    const location = String(remark.garageLocation || mapLink || '').trim();
    if (!location) return '';
    if (/^https?:\/\//i.test(location)) return location;
    return `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(location)}`;
}

function parseRemark(service, remark = {}) {
    if (remark && typeof remark === 'object' && Object.keys(remark).length) return remark;
    if (service?.remark && typeof service.remark === 'object') return service.remark;
    try {
        const parsed = service?.remark ? JSON.parse(service.remark) : {};
        return parsed && typeof parsed === 'object' ? parsed : {};
    } catch {
        return {};
    }
}

async function signedDocument(name, url) {
    const href = String(url || '').trim();
    if (!href) return null;
    let signed = href;
    try {
        signed = String((await signOrKeepAttachmentUrl(href)) || href).trim();
    } catch {
        signed = href;
    }
    return { name: String(name || 'Service document').trim() || 'Service document', url: signed };
}

async function scheduleDocuments(service, remark = {}) {
    const rows = [];
    const scheduleDoc = await signedDocument(
        remark.garageAttachmentName || 'Service document',
        remark.garageAttachmentUrl || remark.garageBillAttachmentUrl,
    );
    if (scheduleDoc) rows.push(scheduleDoc);
    return rows;
}

function serviceDetailsUrl(asset, service, serviceType) {
    const assetId = asset?._id;
    const serviceId = service?._id || service?.id;
    const type = String(serviceType || service?.serviceType || '').trim();
    const path = vehicleServiceDetailsPath(assetId, serviceId, type);
    if (path) return withFrontendPath(path);
    if (assetId) return withFrontendPath(`/HRM/Asset/Vehicle/details/${assetId}?tab=service`);
    return resolveFrontendBaseUrl();
}

/**
 * Formal scheduled-service email — after Admin completes Schedule / Reschedule.
 * TO only: vehicle assigned user (primary reportee if assignee has no user account).
 * No CC.
 * One send per service window (deduped).
 */
export async function sendVehicleServiceScheduledNotificationEmail({
    asset,
    remark = {},
    service = null,
    serviceTypeLabel = '',
    toOverride = null,
} = {}) {
    try {
        const emailUser = process.env.EMAIL_USER?.trim();
        const emailPass = process.env.EMAIL_PASS?.trim();
        if (!emailUser || !emailPass) {
            console.warn('[VehicleServiceScheduled] EMAIL_USER/EMAIL_PASS missing — skip.');
            return { ok: false, reason: 'no-credentials' };
        }

        const stored = parseRemark(service, remark);
        if (stored.previousSchedule) {
            return sendVehicleServiceScheduleChangedNotificationEmail({
                asset,
                remark: stored,
                service,
                serviceTypeLabel,
                toOverride,
            });
        }
        const assignee = await loadAssigneeWithReportee(asset?.assignedTo || null);
        const toRecipient = await resolveScheduledToRecipient(asset, assignee);

        const serviceType = vehicleServiceEmailTypeLabel(
            String(serviceTypeLabel || service?.serviceType || stored.serviceType || 'service').trim() ||
            'service',
        );
        const vehicleName = vehicleServiceEmailName(asset);
        const vsr = String(service?.serviceReqNo || stored.serviceReqNo || '').trim();

        const start =
            dayLabel(stored.serviceStartDate) ||
            dayLabel(stored.scheduledServiceDate) ||
            dayLabel(asset?.activeServiceWorkflow?.scheduledServiceDate);
        const end =
            dayLabel(stored.serviceEndDate) ||
            dayLabel(stored.serviceWindowEndDate) ||
            dayLabel(asset?.activeServiceWorkflow?.serviceWindowEndDate);
        const documents = await scheduleDocuments(service, stored);

        const html = buildVehicleServiceScheduledEmailHtml({
            employeeName: toRecipient.greetingName || 'Employee',
            serviceType,
            vehicleName,
            vehicleNumber: plateOf(asset),
            serviceNumber: vsr,
            assetNumber: asset?.assetId || '',
            requestedBy: stored.requestedByName || requesterNameFromService(service) || '',
            requestedDate: formatVehicleServiceRequestedAt(
                stored.initiatedAt || stored.requestedAt || service?.createdAt || service?.date,
            ),
            problemDescription: stored.problemDescription || stored.serviceIssue || service?.description || '',
            garageName: stored.garageName || stored.vendorName || '',
            garageLocation: stored.garageLocation || '',
            mapLink: mapLinkOf(stored),
            contactPerson: stored.garageContactPerson || '',
            contactNumber: stored.garageContact || '',
            serviceStartDate: start,
            serviceStartTime: stored.serviceStartTime || '',
            serviceEndDate: end,
            serviceEndTime: stored.serviceEndTime || '',
            instructions: stored.serviceInstructions || stored.scheduleDescription || '',
            documents,
            detailsUrl: serviceDetailsUrl(asset, service, serviceTypeLabel || service?.serviceType),
            fallbackNoteHtml: toRecipient.fallbackNoteHtml || '',
        });

        const primaryTo = String(toOverride || toRecipient.email || '').trim();
        if (!primaryTo) {
            console.warn('[VehicleServiceScheduled] No assigned user / primary reportee email — skip.');
            return { ok: false, reason: 'no-recipients' };
        }

        const startKey =
            String(stored.serviceStartDate || stored.scheduledServiceDate || asset?.activeServiceWorkflow?.scheduledServiceDate || '')
                .trim()
                .slice(0, 10);
        const endKey =
            String(stored.serviceEndDate || stored.serviceWindowEndDate || asset?.activeServiceWorkflow?.serviceWindowEndDate || '')
                .trim()
                .slice(0, 10);
        const serviceId = String(service?._id || service?.id || asset?.activeServiceWorkflow?.serviceRecordId || '');
        const assetId = String(asset?._id || asset?.id || '');
        const dedupeKey = buildEmailDedupeKey([
            'VehicleServiceScheduled',
            assetId,
            serviceId,
            startKey,
            endKey,
            serviceType,
        ]);

        const transporter = nodemailer.createTransport({
            host: 'smtp.office365.com',
            port: 587,
            secure: false,
            auth: { user: emailUser, pass: emailPass },
        });

        const result = await sendErpEmail({
            transporter,
            from: `"VeRP Portal" <${emailUser}>`,
            to: primaryTo,
            subject: vehicleServiceScheduledSubject(serviceType, vehicleName, vsr),
            html,
            dedupeKey,
            module: 'VehicleService',
            emailType: 'scheduled',
            recordId: serviceId || assetId,
            metadata: { subjectCategory: 'information' },
        });

        if (!result.sent) {
            if (result.reason === 'duplicate') {
                console.log('[VehicleServiceScheduled] Duplicate scheduled notification suppressed.');
            }
            return { ok: false, reason: result.reason || 'not-sent' };
        }

        console.log(`[VehicleServiceScheduled] Sent TO: ${primaryTo} (${serviceType})`);
        return { ok: true, to: primaryTo };
    } catch (err) {
        console.error('[VehicleServiceScheduled] Email error:', err.message);
        return { ok: false, reason: err.message };
    }
}

/** Assigned-employee letter when an already saved schedule is changed. */
export async function sendVehicleServiceScheduleChangedNotificationEmail({
    asset,
    remark = {},
    service = null,
    serviceTypeLabel = '',
    toOverride = null,
} = {}) {
    try {
        const emailUser = process.env.EMAIL_USER?.trim();
        const emailPass = process.env.EMAIL_PASS?.trim();
        if (!emailUser || !emailPass) {
            console.warn('[VehicleServiceScheduleChanged] EMAIL_USER/EMAIL_PASS missing — skip.');
            return { ok: false, reason: 'no-credentials' };
        }

        const stored = parseRemark(service, remark);
        const previous = stored.previousSchedule && typeof stored.previousSchedule === 'object'
            ? stored.previousSchedule
            : {};
        const assignee = await loadAssigneeWithReportee(asset?.assignedTo || null);
        const toRecipient = await resolveScheduledToRecipient(asset, assignee);
        const serviceType = vehicleServiceEmailTypeLabel(
            String(serviceTypeLabel || service?.serviceType || stored.serviceType || 'service').trim() || 'service',
        );
        const vehicleName = vehicleServiceEmailName(asset);
        const vsr = String(service?.serviceReqNo || stored.serviceReqNo || '').trim();
        const documents = await scheduleDocuments(service, stored);
        const html = buildVehicleServiceScheduleChangedEmailHtml({
            employeeName: toRecipient.greetingName || 'Employee',
            serviceType,
            vehicleName,
            vehicleNumber: plateOf(asset),
            serviceNumber: vsr,
            assetNumber: asset?.assetId || '',
            requestedBy: stored.requestedByName || requesterNameFromService(service) || '',
            requestedDate: formatVehicleServiceRequestedAt(
                stored.initiatedAt || stored.requestedAt || service?.createdAt || service?.date,
            ),
            problemDescription: stored.problemDescription || stored.serviceIssue || service?.description || '',
            previousGarage: previous.garageName || '',
            newGarage: stored.garageName || stored.vendorName || '',
            previousStart: dateTimeLabel(previous.startDate, previous.startTime),
            newStart: dateTimeLabel(stored.serviceStartDate || stored.scheduledServiceDate, stored.serviceStartTime),
            previousEnd: dateTimeLabel(previous.endDate, previous.endTime),
            newEnd: dateTimeLabel(stored.serviceEndDate || stored.serviceWindowEndDate, stored.serviceEndTime),
            garageLocation: stored.garageLocation || '',
            contactPerson: stored.garageContactPerson || '',
            contactNumber: stored.garageContact || '',
            reason: stored.scheduleChangeReason || '',
            instructions: stored.serviceInstructions || stored.scheduleDescription || '',
            documents,
            detailsUrl: serviceDetailsUrl(asset, service, serviceTypeLabel || service?.serviceType),
            fallbackNoteHtml: toRecipient.fallbackNoteHtml || '',
        });
        const primaryTo = String(toOverride || toRecipient.email || '').trim();
        if (!primaryTo) {
            console.warn('[VehicleServiceScheduleChanged] No assigned user / primary reportee email — skip.');
            return { ok: false, reason: 'no-recipients' };
        }
        const serviceId = String(service?._id || service?.id || asset?.activeServiceWorkflow?.serviceRecordId || '');
        const assetId = String(asset?._id || asset?.id || '');
        const dedupeKey = buildEmailDedupeKey([
            'VehicleServiceScheduleChanged',
            assetId,
            serviceId,
            previous.startDate || '',
            previous.startTime || '',
            stored.serviceStartDate || '',
            stored.serviceStartTime || '',
            stored.serviceEndDate || '',
            stored.serviceEndTime || '',
            stored.garageName || '',
            stored.scheduleChangeReason || '',
            String(stored.scheduleResubmitCount || ''),
        ]);
        const transporter = nodemailer.createTransport({
            host: 'smtp.office365.com',
            port: 587,
            secure: false,
            auth: { user: emailUser, pass: emailPass },
        });
        const result = await sendErpEmail({
            transporter,
            from: `"VeRP Portal" <${emailUser}>`,
            to: primaryTo,
            subject: vehicleServiceScheduleChangedSubject(vehicleName, vsr),
            html,
            dedupeKey,
            module: 'VehicleService',
            emailType: 'schedule-changed',
            recordId: serviceId || assetId,
            metadata: { subjectCategory: 'information' },
        });
        if (!result.sent) {
            if (result.reason === 'duplicate') {
                console.log('[VehicleServiceScheduleChanged] Duplicate schedule change suppressed.');
            }
            return { ok: false, reason: result.reason || 'not-sent' };
        }
        console.log(`[VehicleServiceScheduleChanged] Sent TO: ${primaryTo} (${serviceType})`);
        return { ok: true, to: primaryTo };
    } catch (err) {
        console.error('[VehicleServiceScheduleChanged] Email error:', err.message);
        return { ok: false, reason: err.message };
    }
}

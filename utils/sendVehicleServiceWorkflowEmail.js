import nodemailer from 'nodemailer';
import { resolveFrontendBaseUrl } from './resolveFrontendBaseUrl.js';
import { resolveEmployeeEmailWithReporteeLoaded, getFallbackEmailNote, employeeDisplayName } from './resolveEmployeeEmail.js';
import { buildEmailDedupeKey, sendErpEmail } from './emailDispatch.js';
import { vehicleServiceDetailsPath } from './vehicleServiceAdminOfficerNotification.js';

/**
 * Notify flowchart role when a vehicle service workflow step is waiting or completed.
 * @param {Array<{label:string,value:string}>} [detailRows] optional key/value rows shown under the summary
 * @param {string} [serviceReqNo] VSR number for this service (shown in subject + details)
 */
export async function sendVehicleServiceWorkflowEmail({
    recipient,
    asset,
    stageLabel,
    actionLabel,
    detailLine,
    detailRows = [],
    serviceReqNo = '',
    linkPath,
    cc = [],
    subject: subjectOverride = '',
    paragraphs = [],
}) {
    try {
        const { email: to, isFallbackToReportee, employee } =
            await resolveEmployeeEmailWithReporteeLoaded(recipient);
        if (!to) {
            console.warn('[VehicleServiceWorkflow] No email for recipient', recipient?.employeeId);
            return;
        }
        const full = employee || recipient;
        const greetingName =
            isFallbackToReportee && full?.primaryReportee
                ? full.primaryReportee.firstName || 'there'
                : recipient.firstName || full?.firstName || '';
        const fallbackNote =
            isFallbackToReportee && full?.primaryReportee
                ? getFallbackEmailNote(
                      employeeDisplayName(full),
                      employeeDisplayName(full.primaryReportee),
                  )
                : '';
        const emailUser = process.env.EMAIL_USER?.trim();
        const emailPass = process.env.EMAIL_PASS?.trim();
        if (!emailUser || !emailPass) return;

        const transporter = nodemailer.createTransport({
            host: 'smtp.office365.com',
            port: 587,
            secure: false,
            auth: { user: emailUser, pass: emailPass }
        });

        const base = (resolveFrontendBaseUrl()).replace(/\/$/, '');
        const workflow = asset?.activeServiceWorkflow || {};
        const servicePath = vehicleServiceDetailsPath(
            asset?._id,
            workflow.serviceRecordId,
            workflow.serviceTypeLabel,
        );
        const fallback = servicePath
            ? `${base}${servicePath}`
            : `${base}/HRM/Asset/Vehicle/details/${asset._id}?tab=service`;
        const link = linkPath
            ? `${base}${linkPath.startsWith('/') ? linkPath : `/${linkPath}`}`
            : fallback;

        const esc = (value) =>
            String(value ?? '')
                .replace(/&/g, '&amp;')
                .replace(/</g, '&lt;')
                .replace(/>/g, '&gt;')
                .replace(/"/g, '&quot;');

        const vsr = String(serviceReqNo || '').trim();
        const plate = [asset?.plateEmirate, asset?.plateNumber].filter(Boolean).join(' ').trim();
        const incomingRows = (Array.isArray(detailRows) ? detailRows : [])
            .map((row) => ({
                label: String(row?.label || '').trim(),
                value: String(row?.value ?? '').trim(),
            }))
            .filter((row) => row.label && row.value);
        const hasVsrRow = incomingRows.some((row) => /^vsr(\s*no\.?)?$/i.test(row.label));
        const rows = [
            { label: 'Asset', value: `${asset?.assetId || ''}${asset?.name ? ` — ${asset.name}` : ''}`.trim() },
            ...(vsr && !hasVsrRow ? [{ label: 'VSR No', value: vsr }] : []),
            ...(plate ? [{ label: 'Plate', value: plate }] : []),
            ...incomingRows,
        ];

        const rowsHtml = rows
            .map(
                (row) =>
                    `<tr><td style="padding:10px 14px;font-size:12px;color:#64748b;vertical-align:top;white-space:nowrap;">${esc(row.label)}</td><td style="padding:10px 14px;font-weight:600;color:#0f172a;">${esc(row.value).replace(/\n/g, '<br/>')}</td></tr>`,
            )
            .join('');

        const subjectAsset = asset.assetId || asset.name || '';
        const subject = String(subjectOverride || '').trim() || (vsr
            ? `[VeRP] Vehicle service — ${actionLabel}: ${vsr}${subjectAsset ? ` · ${subjectAsset}` : ''}`
            : `[VeRP] Vehicle service — ${actionLabel}: ${subjectAsset}`);
        const written = (Array.isArray(paragraphs) ? paragraphs : [])
            .map((line) => `<p style="color:#334155;">${esc(line)}</p>`)
            .join('');
        const html = `
            <div style="font-family:Segoe UI,sans-serif;color:#1e293b;line-height:1.6;max-width:600px;margin:0 auto;border:1px solid #e2e8f0;border-radius:12px;overflow:hidden;">
                <div style="background:#0d9488;color:#fff;padding:18px 24px;">
                    <h1 style="margin:0;font-size:18px;">${esc(actionLabel)}</h1>
                    <p style="margin:8px 0 0;font-size:13px;opacity:.95;">${esc(stageLabel)}${vsr ? ` · ${esc(vsr)}` : ''}</p>
                </div>
                <div style="padding:24px;">
                    ${fallbackNote}
                    ${written || `<p>Hello <strong>${esc(greetingName)}</strong>,</p><p style="color:#475569;">${esc(detailLine || 'Please review this vehicle service workflow in VeRP.')}</p>`}
                    <table style="width:100%;margin:16px 0;background:#f8fafc;border-radius:8px;border:1px solid #e2e8f0;border-collapse:collapse;">
                        ${rowsHtml}
                    </table>
                    <p style="text-align:center;margin:28px 0;">
                        <a href="${link}" style="background:#0d9488;color:#fff;padding:12px 24px;text-decoration:none;border-radius:8px;font-weight:700;display:inline-block;">Open service</a>
                    </p>
                </div>
            </div>`;

        const ccList = (Array.isArray(cc) ? cc : [])
            .map((addr) => String(addr || '').trim())
            .filter((addr) => addr && addr.toLowerCase() !== to.toLowerCase());

        const assetId = String(asset?._id || asset?.id || '');
        const dedupeKey = buildEmailDedupeKey([
            'VehicleServiceWorkflow',
            assetId,
            vsr,
            String(stageLabel || '').trim(),
            String(actionLabel || '').trim(),
            to,
        ]);

        const result = await sendErpEmail({
            transporter,
            from: `"VeRP Portal" <${emailUser}>`,
            to,
            cc: ccList,
            subject,
            html,
            dedupeKey,
            module: 'VehicleService',
            emailType: 'workflow',
            recordId: vsr || assetId,
        });
        if (!result.sent && result.reason === 'duplicate') {
            console.log(`[VehicleServiceWorkflow] Duplicate suppressed for ${to} (${actionLabel})`);
        }
    } catch (e) {
        console.error('[VehicleServiceWorkflow] Email error:', e.message);
    }
}

export function buildVehicleServiceStepMail({
    role,
    asset,
    service,
    remark = {},
    requesterName = '',
    assigneeName = '',
}) {
    const vehicle = asset?.name || 'Vehicle';
    const plate = [asset?.plateEmirate, asset?.plateNumber].filter(Boolean).join(' ').trim();
    const vsr = service?.serviceReqNo || '';
    const type = service?.serviceType || '';
    const assetNo = asset?.assetId || '';
    const problem = remark.problemDescription || remark.serviceIssue || service?.description || '';
    const cost = remark.estimatedServiceCost || remark.estimatedCost || '';
    const from = String(remark.workflowRejectedFrom || '').toLowerCase();
    const regards = 'Regards, VERP – Vehicle Management System';
    if (remark.awaitingResend) {
        const hrReturn = from === 'hr' || from === 'pending_hr';
        return {
            subject: hrReturn
                ? `Vehicle Service Request Rejected by HR – ${vsr}`
                : `Vehicle Service Returned for Correction – ${vsr}`,
            paragraphs: [
                `Dear ${assigneeName},`,
                hrReturn
                    ? `Your submitted vehicle service request for ${vehicle} – ${plate} has been rejected by HR.`
                    : `The vehicle service request for ${vehicle} – ${plate} was returned for correction.`,
                `Rejection Reason: ${remark.workflowReturnNote || ''}`,
                'Please review, make the necessary corrections and resubmit the request.',
                regards,
            ],
        };
    }
    if (role === 'hr') {
        return {
            subject: `Seeking HR Approval for Vehicle Service – ${vehicle} – ${vsr}`,
            paragraphs: [
                'Dear HR,',
                `A vehicle service request has been received from ${requesterName} and reviewed by the Vehicle Admin.`,
                `Vehicle Name: ${vehicle}`,
                `Vehicle Number: ${plate}`,
                `Asset Number: ${assetNo}`,
                `Service Number: ${vsr}`,
                `Service Type: ${type}`,
                `Requested By: ${requesterName}`,
                `Vehicle Driven By: ${remark.vehicleDrivenByName || ''}`,
                `Estimated Service Cost: AED ${cost}`,
                `Cost Responsibility: ${remark.costResponsibility || ''}`,
                `Company: ${remark.companyName || ''}`,
                `Company Share: AED ${remark.companyShare || ''}`,
                `Employee Share: AED ${remark.employeeShare || ''}`,
                `Admin Remarks: ${remark.adminReviewRemarks || ''}`,
                regards,
            ],
        };
    }
    if (role === 'accounts') {
        return {
            subject: `Seeking Accounts Approval – Vehicle Service – ${vehicle}`,
            paragraphs: [
                'Dear Accounts,',
                'The following vehicle service request has been approved by HR. Please review the estimated cost and cost responsibility and provide your approval.',
                `Vehicle Name: ${vehicle}`,
                `Vehicle Number: ${plate}`,
                `Service Number: ${vsr}`,
                `Requested By: ${requesterName}`,
                `Estimated Service Cost: AED ${cost}`,
                `HR Remarks: ${remark.hrRemarks || ''}`,
                regards,
            ],
        };
    }
    if (role === 'schedule' || role === 'complete') {
        return {
            subject: `Vehicle Service Approved – Service Scheduling Required – ${vehicle} – ${vsr}`,
            paragraphs: [
                `Dear ${assigneeName},`,
                'Accounts approved this vehicle service. Please create the service schedule.',
                `Vehicle Name: ${vehicle}`,
                `Vehicle Number: ${plate}`,
                `Service Number: ${vsr}`,
                `Approved estimated cost: AED ${cost}`,
                regards,
            ],
        };
    }
    if (role === 'payment') {
        return {
            subject: `Payment Required – Completed Vehicle Service – ${vehicle} – ${vsr}`,
            paragraphs: [
                'Dear Accounts,',
                'The following vehicle service has been completed successfully. Please proceed with the payment, update the Accounts information and initiate the Vehicle Damage Fine procedure where applicable.',
                `Vehicle Name: ${vehicle}`,
                `Vehicle Number: ${plate}`,
                `Asset Number: ${assetNo}`,
                `Service Number: ${vsr}`,
                `Service Type: ${type}`,
                `Requested By: ${requesterName}`,
                `Garage Name: ${remark.garageName || ''}`,
                `Approved Estimated Cost: AED ${cost}`,
                `Actual Invoice Amount: AED ${remark.actualServiceCost || remark.garageBillAmount || ''}`,
                regards,
            ],
        };
    }
    return {
        subject: `New Vehicle Service Request – ${vehicle} – ${vsr}`,
        paragraphs: [
            `Dear ${assigneeName},`,
            `You have received a vehicle service request from ${requesterName}. Please open the request and take the necessary action.`,
            `Vehicle Name: ${vehicle}`,
            `Vehicle Number: ${plate}`,
            `Service Number: ${vsr}`,
            `Asset Number: ${assetNo}`,
            `Service Type: ${type}`,
            `Requested By: ${requesterName}`,
            `Problem Description: ${problem}`,
            regards,
        ],
    };
}

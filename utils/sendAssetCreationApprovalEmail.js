import nodemailer from "nodemailer";
import { resolveFrontendBaseUrl, emailFrontendUrl } from './resolveFrontendBaseUrl.js';
import { resolveEmployeeEmail } from "./resolveEmployeeEmail.js";
import { normalizePdfAttachments } from "./normalizeEmailAttachments.js";
import { isToolsEmailAsset } from "./toolsAssetNotification.js";

export const sendAssetCreationApprovalEmail = async ({ asset, recipient, creatorName, isBulk = false, assetCount = 1, bulkAssetIds = [], attachments = [] }) => {
    if (isToolsEmailAsset(asset)) return;
    try {
        const { email: recipientEmail } = resolveEmployeeEmail(recipient);
        if (!recipientEmail) {
            console.warn(`[Email Warning] No email found for recipient ${recipient?.employeeId || recipient?._id}`);
            return;
        }

        const emailUser = process.env.EMAIL_USER?.trim();
        const emailPass = process.env.EMAIL_PASS?.trim();

        if (!emailUser || !emailPass) {
            console.error("[Email Error] Email credentials are not configured.");
            return;
        }

        const transporter = nodemailer.createTransport({
            host: "smtp.office365.com",
            port: 587,
            secure: false,
            auth: {
                user: emailUser,
                pass: emailPass
            }
        });

        const att = normalizePdfAttachments(attachments);
        if (isBulk && att.length === 0) {
            throw new Error('Bulk asset creation approval email requires the asset list PDF attachment.');
        }

        const assetName = isBulk ? `${assetCount} Assets` : asset.name;
        const subject = `New Asset Approval Required: ${assetName}`;

        const frontendUrl = emailFrontendUrl();
        const assetId = asset._id?.toString() || asset.id?.toString();

        // Redirection button: for bulk creation, deep-link with selected IDs.
        const bulkIds = Array.isArray(bulkAssetIds) ? bulkAssetIds.filter(Boolean).map(String) : [];
        const plate = String(asset?.plateNumber || '').trim();
        const isFleetVehicle = !!plate;
        const buttonUrl = isBulk && bulkIds.length > 0
            ? `${frontendUrl}/HRM/Asset/details/${assetId}?tab=document&focusCard=pendingApproval&bulkCreation=1&bulkAssetIds=${encodeURIComponent(bulkIds.join(','))}`
            : isFleetVehicle
                ? `${frontendUrl}/HRM/Asset/Vehicle/details/${assetId}?focusCard=pendingApproval`
                : `${frontendUrl}/HRM/Asset/details/${assetId}?tab=document&focusCard=pendingApproval`;

        const recipientName = recipient.firstName || (isFleetVehicle ? 'HR' : 'Asset Controller');
        const approvalTitle = isFleetVehicle ? 'Vehicle Creation Approval' : 'Asset Creation Approval';

        const html = `
            <div style="font-family: 'Segoe UI', Tahoma, Geneva, Verdana, sans-serif; color: #1e293b; line-height: 1.6; max-width: 600px; margin: 0 auto; border: 1px solid #e2e8f0; border-radius: 12px; overflow: hidden; background-color: #ffffff;">
                <div style="background-color: #f59e0b; color: white; padding: 30px; text-align: center;">
                    <h1 style="margin: 0; font-size: 24px;">${approvalTitle}</h1>
                </div>
                <div style="padding: 40px;">
                    <p style="font-size: 16px;">Hello ${recipientName},</p>
                    
                    <p>A new asset creation request has been submitted by <strong>${creatorName}</strong> and requires your approval.</p>
                    
                    <div style="background-color: #fffbeb; padding: 25px; border-radius: 8px; margin: 25px 0; border: 1px solid #fef3c7;">
                        <table style="width: 100%; border-collapse: collapse;">
                            <tr>
                                <td style="padding: 8px 0; color: #92400e; font-size: 13px; text-transform: uppercase; font-weight: bold;">Asset Profile</td>
                                <td style="padding: 8px 0; font-weight: bold;">${assetName}</td>
                            </tr>
                            <tr>
                                <td style="padding: 8px 0; color: #92400e; font-size: 13px; text-transform: uppercase; font-weight: bold;">Action Type</td>
                                <td style="padding: 8px 0; font-weight: bold;">Manual Creation (Draft)</td>
                            </tr>
                            ${isBulk ? `
                            <tr>
                                <td style="padding: 8px 0; color: #92400e; font-size: 13px; text-transform: uppercase; font-weight: bold;">Batch Quantity</td>
                                <td style="padding: 8px 0; font-weight: bold;">${assetCount} Items</td>
                            </tr>
                            ` : ''}
                        </table>
                    </div>

                    ${att.length ? `<p style="font-size: 13px; color: #64748b; margin-bottom: 12px;">A PDF attachment lists the draft asset(s) in this request.</p>` : ''}

                    <p style="font-size: 14px; color: #64748b; margin-bottom: 30px;">
                        Please review the asset details to either approve or reject the creation request.
                    </p>

                    <div style="text-align: center; margin-top: 30px; margin-bottom: 20px;">
                        <a href="${buttonUrl}" 
                           style="background-color: #f59e0b; color: #ffffff; padding: 16px 36px; text-decoration: none; border-radius: 10px; font-weight: bold; display: inline-block; font-size: 15px; box-shadow: 0 4px 15px rgba(245, 158, 11, 0.3);">
                           View & Respond to Request
                        </a>
                    </div>
                </div>
                <div style="background-color: #f8fafc; padding: 20px; text-align: center; font-size: 12px; color: #64748b; border-top: 1px solid #e2e8f0;">
                    <p style="margin: 0;">This is an automated notification from the VeRP Asset Management System.</p>
                </div>
            </div>
        `;

        const mailOpts = {
            from: `"VeRP Asset Management" <${emailUser}>`,
            to: recipientEmail,
            subject,
            html,
            ...(att.length ? { attachments: att } : {})
        };
        if (att.length) {
            const a = att[0];
            console.log(
                `[Email] Asset creation approval with attachment: ${a?.filename || 'file'} (${typeof a?.content === 'object' && a?.content?.length ? a.content.length : '?'} bytes) → ${recipientEmail}`
            );
        }

        await transporter.sendMail({
            ...mailOpts,
            fromName: creatorName || "Asset Management",
        });

        console.log(`[Email Success] Asset creation approval email sent to ${recipientEmail}`);
        return true;
    } catch (error) {
        console.error("[Email Error] Failed to send asset creation approval email:", error);
        return false;
    }
};

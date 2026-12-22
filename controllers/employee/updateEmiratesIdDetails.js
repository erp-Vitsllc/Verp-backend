import EmployeeEmiratesId from "../../models/EmployeeEmiratesId.js";
import EmployeeBasic from "../../models/EmployeeBasic.js";
import { resolveEmployeeId, getCompleteEmployee } from "../../services/employeeService.js";
import { uploadDocumentToS3 } from "../../utils/s3Upload.js";
import { disposeEmployeeProfileAttachment } from "../../utils/profileAttachmentDisposition.js";
import { archiveAndClearLiveEmployeeRenewal, employeeRenewalHasExistingCard } from "../../utils/employeeDocumentRenewal.js";
import { triggerProfileReactivationIfNeeded } from "../../utils/triggerProfileReactivation.js";
import { shouldSkipLiveEmployeeSectionAsync, queueOrTriggerProfileChange } from "../../utils/pushPendingReactivationChange.js";
import { markProfileActivationHoldResolvedForSection } from "../../utils/markProfileActivationHoldResolved.js";
import {
    normalizeEmployeeEmiratesIdPayload,
    validateEmployeeEmiratesIdPayload,
} from "../../utils/employeeEmiratesIdValidation.js";
import { scheduleEmployeeProfileFileChangeHrEmailForRequest } from "../../utils/employeeInformativeHrNotify.js";

const normalizeUploadInput = (upload) => {
    if (typeof upload === "string") return upload.trim();
    if (upload && typeof upload === "object") {
        if (typeof upload.url === "string" && upload.url.trim() !== "") return upload.url.trim();
        if (typeof upload.data === "string" && upload.data.trim() !== "") return upload.data.trim();
    }
    return "";
};

const normalizeDate = (value) => {
    if (!value) return null;
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? null : date;
};

export const updateEmiratesIdDetails = async (req, res) => {
    const { id } = req.params;
    const {
        number,
        issueDate,
        expiryDate,
        upload,
        uploadName,
        uploadMime,
    } = req.body || {};

    if (number !== undefined && typeof number !== "string") {
        return res.status(400).json({ message: "Number must be a string" });
    }
    const normalizedUpload = normalizeUploadInput(upload);
    if (upload !== undefined && typeof upload !== "string" && typeof upload !== "object") {
        return res.status(400).json({ message: "Upload must be a string or an object containing url/data" });
    }

    try {
        const employee = await resolveEmployeeId(id);
        if (!employee) {
            return res.status(404).json({ message: "Employee not found." });
        }

        const employeeId = employee.employeeId;
        const employeeBasic = await EmployeeBasic.findOne({ employeeId })
            .select("company profileStatus profileWorkflow profileApprovalStatus profileSubmittedTo")
            .lean();
        const skipLive = await shouldSkipLiveEmployeeSectionAsync(req, employeeBasic, "emiratesId");

        const existingEmiratesId = await EmployeeEmiratesId.findOne({ employeeId });
        const existingDocument =
            existingEmiratesId?.emiratesId?.document?.url || existingEmiratesId?.emiratesId?.document?.data;

        const lockedEmiratesIdNumber = String(existingEmiratesId?.emiratesId?.number || "").trim();
        const validationInput = normalizeEmployeeEmiratesIdPayload({
            number: lockedEmiratesIdNumber || number,
            issueDate,
            expiryDate,
            document: normalizedUpload || existingEmiratesId?.emiratesId?.document,
            documentName: uploadName || existingEmiratesId?.emiratesId?.document?.name,
        });
        const validation = await validateEmployeeEmiratesIdPayload(validationInput, {
            employeeId,
            existingEmiratesIdNumber: existingEmiratesId?.emiratesId?.number || "",
        });
        if (!validation.ok) {
            return res.status(400).json({ message: validation.message });
        }

        const parsedIssueDate = normalizeDate(issueDate);
        const parsedExpiryDate = normalizeDate(expiryDate);
        if (!parsedIssueDate || !parsedExpiryDate) {
            return res.status(400).json({
                message: "Invalid issue or expiry date provided.",
            });
        }

        const previousEmiratesId = existingEmiratesId?.emiratesId;
        const isRenewal = req.body?.isRenewal === true;
        const hasExistingDocument = employeeRenewalHasExistingCard(previousEmiratesId);
        const hasNewDocumentUpload = Boolean(normalizedUpload);
        const shouldArchivePrevious = await archiveAndClearLiveEmployeeRenewal({
            employeeId,
            skipLive,
            isRenewal,
            hasExistingDocument,
            hasNewDocumentUpload,
            section: "emiratesId",
            archiveParams: {
                type: "Emirates ID",
                description: previousEmiratesId?.number ? `Emirates ID No: ${previousEmiratesId.number}` : "",
                issueDate: previousEmiratesId?.issueDate || null,
                expiryDate: previousEmiratesId?.expiryDate || null,
                document: previousEmiratesId?.document,
            },
        });

        let documentData = undefined;
        if (normalizedUpload) {
            if (normalizedUpload.startsWith("http://") || normalizedUpload.startsWith("https://")) {
                documentData = {
                    url: normalizedUpload,
                    name: uploadName || "",
                    mimeType: uploadMime || "",
                };
            } else {
                const uploadResult = await uploadDocumentToS3(
                    normalizedUpload,
                    `employee-documents/${employeeId}/emirates-id`,
                    uploadName || "emirates-id.pdf",
                    "raw",
                );

                if (!shouldArchivePrevious && existingEmiratesId?.emiratesId?.document) {
                    await disposeEmployeeProfileAttachment(req, {
                        employeeBasic,
                        attachment: existingEmiratesId.emiratesId.document,
                        isActivationDocumentChange: skipLive,
                        archive: {
                            moduleName: "Employee Emirates ID Attachment",
                            recordId: employeeId,
                            details: `Emirates ID attachment replaced for ${employeeId}`,
                            deletedPayload: {
                                employeeId,
                                emiratesId: existingEmiratesId.emiratesId,
                            },
                        },
                    });
                }

                documentData = {
                    url: uploadResult.url,
                    publicId: uploadResult.publicId,
                    name: uploadName || "",
                    mimeType: uploadMime || "",
                };
            }
        } else {
            documentData = existingEmiratesId?.emiratesId?.document || undefined;
        }

        const emiratesIdPayload = {
            number: validationInput.number,
            issueDate: parsedIssueDate,
            expiryDate: parsedExpiryDate,
            document: documentData,
            lastUpdated: new Date(),
        };

        let updatedEmiratesId = existingEmiratesId;
        if (!skipLive) {
            updatedEmiratesId = await EmployeeEmiratesId.findOneAndUpdate(
                { employeeId },
                {
                    $set: {
                        emiratesId: emiratesIdPayload,
                    },
                },
                { upsert: true, new: true },
            );
        }

        const emiratesChangeEntry = {
            card: "Emirates ID",
            reason: "Emirates ID details updated",
            section: "emiratesId",
            changeType: "update",
            targetIndex: null,
            isRenewal,
            previousData: previousEmiratesId || null,
            proposedData: { ...emiratesIdPayload, isRenewal },
        };

        if (skipLive) {
            await queueOrTriggerProfileChange({
                employeeId,
                actor: req.user,
                reason: "Emirates ID details updated",
                employeeBasic,
                changeEntry: emiratesChangeEntry,
            });
        } else {
            await triggerProfileReactivationIfNeeded({
                employeeId,
                actor: req.user,
                reason: "Emirates ID details updated",
                changeEntry: null,
                trackDefaultChange: true,
            });
        }
        try {
            await markProfileActivationHoldResolvedForSection(employeeId, "emiratesId");
        } catch (_e) {
            /* non-fatal */
        }

        const completeEmployee = await getCompleteEmployee(employeeId);

        if (!skipLive) {
            try {
                const { reconcileEmployeeDocumentExpiryDashboard } = await import(
                    "../../utils/processDocumentExpiryReminders.js"
                );
                await reconcileEmployeeDocumentExpiryDashboard(employeeBasic?._id || employeeId);
            } catch (reconcileErr) {
                console.warn(
                    "[updateEmiratesIdDetails] reconcileEmployeeDocumentExpiryDashboard:",
                    reconcileErr?.message || reconcileErr,
                );
            }
        }

        scheduleEmployeeProfileFileChangeHrEmailForRequest({
            req,
            employeeId,
            employeeBasic,
            sectionKey: "emiratesId",
            sectionLabel: "Emirates ID",
            action: hasNewDocumentUpload && hasExistingDocument ? "renewed" : "edited",
            attachments: emiratesIdPayload?.document,
            actor: req.user,
            skipLive,
            isRenewal: req.body?.isRenewal === true,
        });

        return res.json({
            message: skipLive
                ? "Emirates ID change queued for HR activation approval."
                : "Emirates ID details updated successfully.",
            queuedForHrApproval: !!skipLive,
            emiratesIdDetails: updatedEmiratesId?.emiratesId || completeEmployee?.emiratesIdDetails,
            employee: completeEmployee,
        });
    } catch (error) {
        console.error("Failed to update Emirates ID details:", error);
        return res.status(500).json({
            message: "Failed to update Emirates ID details.",
            error: error.message,
        });
    }
};

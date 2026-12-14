import Fine from "../../models/Fine.js";
import EmployeeBasic from "../../models/EmployeeBasic.js";
import Company from "../../models/Company.js";
import { ensureAttachmentPersistedToS3 } from "../../utils/s3Upload.js";
import { sendFineApprovalEmail } from "../../utils/sendFineApprovalEmail.js";
import { isVehicleFinePayload, validateVehicleFinePayload } from "../../utils/validateVehicleFinePayload.js";
import { normalizeFineSourceSchedule } from "../../utils/normalizeFineSourceSchedule.js";
import { parseFineCalendarDate } from "../../utils/fineCalendarDate.js";
import { fineDashboardRequest, fineStillNeedsApprovalInbox, realFineEmployeeIds } from "../../utils/fineStageAuth.js";
import {
    applyInitialFineRoute,
    creatorIsFlowchartAdminOfficer,
    resolveAdminOfficerUser,
} from "../../utils/fineAdminCreateGate.js";

function displayNameFromEmployee(employee) {
    return `${employee?.firstName || ''} ${employee?.lastName || ''}`.trim();
}

/**
 * Fine.assignedEmployees.employeeName is required.
 * Handover approval sends [{ employeeId }] and the single-create path used that
 * array as-is, so mongoose rejected the save before the handover could be approved.
 */
async function assignedEmployeesWithNames(assignedEmployees, fallback = {}) {
    const fallbackId = String(fallback.employeeId || '').trim();
    const fallbackName = String(fallback.employeeName || '').trim();
    const rows = Array.isArray(assignedEmployees) && assignedEmployees.length > 0
        ? assignedEmployees
        : [{
            employeeId: fallbackId,
            daysWorked: 0,
            individualAmount: fallback.individualAmount || 0,
        }];

    const missingIds = [...new Set(
        rows
            .map((row) => String(row?.employeeId || '').trim())
            .filter((id) => {
                if (!id || id === 'VEGA-HR-0000' || id === 'PENDING') return false;
                if (id === fallbackId && fallbackName) return false;
                const row = rows.find((entry) => String(entry?.employeeId || '').trim() === id);
                return !String(row?.employeeName || '').trim();
            }),
    )];

    const nameById = new Map();
    if (missingIds.length > 0) {
        const found = await EmployeeBasic.find({ employeeId: { $in: missingIds } })
            .select('firstName lastName employeeId')
            .lean();
        for (const employee of found) {
            const name = displayNameFromEmployee(employee);
            if (name) nameById.set(employee.employeeId, name);
        }
    }

    return rows.map((row) => {
        const employeeId = String(row?.employeeId || fallbackId || '').trim();
        let employeeName = String(row?.employeeName || '').trim();
        if (!employeeName && employeeId === fallbackId) employeeName = fallbackName;
        if (!employeeName && employeeId) employeeName = nameById.get(employeeId) || '';
        if (!employeeName && employeeId === 'VEGA-HR-0000') {
            employeeName = 'Vega Digital IT Solutions';
        }
        if (!employeeName && employeeId === 'PENDING') {
            employeeName = 'Project Damage (Pending)';
        }
        return {
            ...row,
            employeeId: employeeId || fallbackId,
            employeeName: employeeName || fallbackName || 'Unknown',
            daysWorked: row?.daysWorked || 0,
        };
    });
}

async function persistFineAttachmentsList(attachments, folder) {
    if (!Array.isArray(attachments) || attachments.length === 0) return [];

    const persisted = [];
    for (let index = 0; index < attachments.length; index += 1) {
        const item = attachments[index];
        if (!item) continue;

        if (item.data) {
            const saved = await ensureAttachmentPersistedToS3(item, {
                folder,
                fileName: item.name || `fine-attachment-${index + 1}`,
                resourceType: 'auto',
            });
            if (saved) persisted.push(saved);
        } else if (item.url || item.publicId) {
            persisted.push(item);
        }
    }

    return persisted;
}

/**
 * Generate unique random fine ID (4 digits)
 */
export const generateFineIdInternal = async () => {
    try {
        // Find all fines with the VEGA-FNE- or VEGA-FINE- format
        const fines = await Fine.find({
            fineId: /VEGA-(FINE|FNE)-(\d+)/i
        }).select('fineId').lean();

        let maxNum = 0;

        if (fines.length > 0) {
            fines.forEach(f => {
                const match = f.fineId.match(/VEGA-(FINE|FNE)-(\d+)/i);
                if (match && match[2]) {
                    const num = parseInt(match[2], 10);
                    if (num > maxNum) maxNum = num;
                }
            });
        }

        const nextNum = maxNum + 1;
        return `VEGA-FINE-${nextNum.toString().padStart(4, '0')}`;
    } catch (error) {
        console.error('Error generating fine ID:', error);
        return `fine${Date.now().toString().slice(-4)}`;
    }
};

export const addFine = async (req, res) => {
    try {
        // --- UNIFIED INTERCEPT: Separate Company Share into Individual Record ---
        // Whether Single or Bulk, if there is a "Company Amount", we transform it into 
        // a separate "Employee" record for the company (VEGA-HR-0000).

        let workingEmployees = [];

        // 1. Resolve initial list
        if (req.body.isBulk && Array.isArray(req.body.employees) && req.body.employees.length > 0) {
            workingEmployees = [...req.body.employees];
        } else if (req.body.employees && req.body.employees.length > 0) {
            // Sometimes isBulk is false but employees array is sent (rare, but handle safely)
            workingEmployees = [...req.body.employees];
        } else if (req.body.employeeId) {
            // Single Request conversion
            workingEmployees = [{
                employeeId: req.body.employeeId,
                // If single request, 'fineAmount' usually is Total. 'employeeAmount' is specifically their share.
                // We prefer 'employeeAmount' if available, else 'fineAmount' IF 'companyAmount' is handled separately.
                // However, logic below calculates distinct amounts if creating new structure.
                fineAmount: parseFloat(req.body.employeeAmount) || 0,
                employeeAmount: parseFloat(req.body.employeeAmount) || 0,
                companyAmount: 0 // Explicitly 0, as company share moves to separate record
            }];

            // Edge case: If ResponsibleFor = 'Employee' and no explicit employeeAmount, use total fineAmount
            if (!req.body.employeeAmount && req.body.responsibleFor === 'Employee') {
                const total = parseFloat(req.body.fineAmount) || 0;
                workingEmployees[0].fineAmount = total;
                workingEmployees[0].employeeAmount = total;
            }
        }

        const rawCompAmt = parseFloat(req.body.companyAmount) || 0;
        const totalFineAmt = parseFloat(req.body.fineAmount) || 0;
        const inputResponsibleFor = req.body.responsibleFor;

        // Determine effective Company Liability
        let compLiability = 0;
        if (rawCompAmt > 0) {
            compLiability = rawCompAmt;
        } else if (inputResponsibleFor === 'Company' || inputResponsibleFor === 'Both') {
            // If 'Both', we expect rawCompAmt to be > 0. If not, ambiguous.
            // If 'Company', they take the full hit.
            if (inputResponsibleFor === 'Company') compLiability = totalFineAmt;
        }

        if (compLiability > 0) {
            // Only add company record if frontend did NOT already send it (e.g. from AddSafetyFineModal bulk payload)
            const hasCompanyInWorking = workingEmployees.some(e => e.employeeId === 'VEGA-HR-0000');
            if (!hasCompanyInWorking) {
                console.log(`[AddFine] Transforming Company Share (${compLiability}) into VEGA-HR-0000 record.`);

                // Resolve Company Name
                let compName = 'Vega Digital IT Solutions';
                try {
                    const compId = req.body.company;
                    if (compId) {
                        const comp = await Company.findById(compId);
                        if (comp) compName = comp.name;
                    }
                } catch (err) {
                    console.warn("[AddFine] Could not resolve company name for placeholder:", err.message);
                }

                // Create Company "Employee" Record - Insert at HEAD to ensure it gets Suffix 'A'
                workingEmployees.unshift({
                    employeeId: 'VEGA-HR-0000',
                    employeeName: compName,
                    fineAmount: compLiability,
                    employeeAmount: compLiability,
                    companyAmount: 0,
                    individualAmount: compLiability, // Will get service charge added in bulk loop
                    responsibleFor: 'Employee',
                    daysWorked: 0
                });

                // Update Request Body to reflect transformation
                req.body.isBulk = true;
                req.body.employees = workingEmployees;

                // Clear companyAmount only when WE added the company - bulk logic uses commonData
                req.body.companyAmount = 0;
            }
            // If frontend already sent company, keep req.body.employees and companyAmount as-is
        } else {
            // If no company liability but we resolved a Single request into workingEmployees array
            // we should consistency-check if we need to set isBulk=true (e.g. if we want to use the loop logic)
            // But preserving existing path if not company split is also fine.
            // However, to be safe, if we populated 'workingEmployees' from a single ID, we can just use the bulk logic 
            // if we update standard fields.

            if (req.body.employeeId && !req.body.isBulk) {
                // For standard single requests without company split, we can let them fall through 
                // to the "SINGLE CREATION LOGIC" block (lines 271+) UNLESS we force bulk here.
                // The original code passed 'isSingleRequest && isCompanyInvolved'. 
                // If NOT company involved, original code did nothing.
                // So we do nothing here, let it fall through.
            } else if (req.body.isBulk) {
                // If it was already bulk, ensure we pass the spread workingEmployees in case we modified anything (unlikely here)
            }
        }

        const { isBulk, employees, ...commonData } = req.body;

        if (isVehicleFinePayload(req.body)) {
            const fineStatusToCheck = commonData.fineStatus || req.body.fineStatus;
            const validationMode = fineStatusToCheck === 'Draft' ? 'draft' : 'strict';
            const hasExistingAttachment = Boolean(
                commonData.attachment?.url ||
                commonData.attachment?.data ||
                (Array.isArray(commonData.attachments) &&
                    commonData.attachments.some((item) => item?.url || item?.publicId || item?.data))
            );
            const vehicleCheck = validateVehicleFinePayload(req.body, {
                mode: validationMode,
                hasExistingAttachment,
            });
            if (!vehicleCheck.valid) {
                return res.status(400).json({
                    message: vehicleCheck.message || 'Invalid vehicle fine data',
                    errors: vehicleCheck.errors,
                });
            }
        } else {
            const hasAttachment = Boolean(
                commonData.attachment?.data ||
                commonData.attachment?.url ||
                commonData.attachment?.publicId ||
                (Array.isArray(commonData.attachments) &&
                    commonData.attachments.some((item) => item?.data || item?.url || item?.publicId))
            );
            if (!hasAttachment) {
                return res.status(400).json({
                    message: 'Attachment is required',
                    errors: { attachment: 'Attachment is required' },
                });
            }
        }

        // VALIDATION: Check if HR HOD is assigned in Flowchart (required for all fines)
        // This check applies before processing to prevent creating incomplete requests
        const { getDepartmentHOD } = await import('../../utils/getDepartmentHOD.js');
        let hrHOD = null;

        // Only validate if not Draft status
        const fineStatusToCheck = commonData.fineStatus || req.body.fineStatus;
        if (fineStatusToCheck !== 'Draft') {
            hrHOD = await getDepartmentHOD('hr');
            if (!hrHOD) {
                return res.status(400).json({
                    message: "Cannot proceed. HR Admin designation is not assigned in Flowchart. Please assign HR Admin designation in Settings > FlowChart before creating a fine request."
                });
            }
            const creatorIsAdminOfficer = await creatorIsFlowchartAdminOfficer(req.user);
            if (!creatorIsAdminOfficer) {
                const { user: adminUser } = await resolveAdminOfficerUser();
                if (!adminUser) {
                    return res.status(400).json({
                        message: "Admin Officer is not assigned in Flowchart. Assign the Admin Officer in Settings > FlowChart before creating a fine.",
                    });
                }
            }
        }

        // --- BULK CREATION LOGIC ---
        // Support various array names: employees (new std), assignedEmployees (Project Damage), selectedEmployees (Other Damage)
        const bulkList = employees || commonData.assignedEmployees || commonData.selectedEmployees;

        if (isBulk && Array.isArray(bulkList) && bulkList.length > 0) {
            console.log(`[AddFine] Processing Bulk Request. Count: ${bulkList.length}`);

            let employeesWithCompany = [];
            const bulkIds = bulkList.map(e => e.employeeId).filter(id => id && id !== 'VEGA-HR-0000');
            if (bulkIds.length > 0) {
                employeesWithCompany = await EmployeeBasic.find({
                    employeeId: { $in: bulkIds }
                }).select('firstName lastName employeeId company').populate('company', 'name').lean();

                const invalidEmployees = employeesWithCompany.filter(e => !e.company);

                if (invalidEmployees.length > 0) {
                    const noCompany = invalidEmployees.map(e => `${e.firstName} ${e.lastName || ''}`.trim());
                    return res.status(400).json({
                        message: `Users with no company: ${noCompany.join(', ')}. Please fix this in their profile before creating the fine.`
                    });
                }

                // Same company validation removed per user request
            }

            const baseFineId = await generateFineIdInternal(); // e.g. VEGA-FNE-0001
            const createdFines = [];
            const errors = [];

            // Process attachment once — must be stored permanently in S3
            let attachmentData = null;
            let attachmentsData = [];
            if (commonData.attachment && commonData.attachment.data) {
                try {
                    attachmentData = await ensureAttachmentPersistedToS3(commonData.attachment, {
                        folder: `fines/bulk_${baseFineId}`,
                        fileName: commonData.attachment.name || 'fine-attachment.pdf',
                        resourceType: 'raw',
                    });
                } catch (e) {
                    console.error('[AddFine] Bulk attachment upload error:', e);
                    return res.status(500).json({
                        message: 'Failed to store attachment in storage. Please try uploading again.',
                    });
                }
            }

            if (Array.isArray(commonData.attachments) && commonData.attachments.length > 0) {
                try {
                    attachmentsData = await persistFineAttachmentsList(
                        commonData.attachments,
                        `fines/bulk_${baseFineId}`,
                    );
                } catch (e) {
                    console.error('[AddFine] Bulk attachments upload error:', e);
                    return res.status(500).json({
                        message: 'Failed to store attachments in storage. Please try uploading again.',
                    });
                }
            }

            if (!attachmentData && attachmentsData.length > 0) {
                attachmentData = attachmentsData[0];
            } else if (attachmentData && attachmentsData.length === 0) {
                attachmentsData = [attachmentData];
            }

            // Pre-calculate totals
            const totalServiceCharge = parseFloat(commonData.serviceCharge) || 0;
            const totalEmp = parseFloat(commonData.employeeAmount) || 0;
            const totalComp = parseFloat(commonData.companyAmount) || 0;

            // 222: Inject company record if company is responsible and not already present in bulkList
            const hasCompanyInList = bulkList.some(e => e.employeeId === 'VEGA-HR-0000');
            if (totalComp > 0 && !hasCompanyInList) {
                bulkList.push({
                    employeeId: 'VEGA-HR-0000',
                    employeeName: commonData.companyName || 'Vega Digital IT Solutions',
                    employeeAmount: totalComp,
                    companyAmount: 0,
                    daysWorked: 0
                });
            }

            // Recalculate count after potential injection
            const count = bulkList.length;

            // Use fineAmount exactly as sent from frontend (already includes service charge)
            const totalFine = parseFloat(commonData.fineAmount) || Math.max(0, totalEmp + totalComp + totalServiceCharge - (parseFloat(commonData.discount) || 0));

            // Divide service charge equally among ALL parties in the bulkList (including company record if present)
            const serviceChargePerParty = count > 0 ? (totalServiceCharge / count) : 0;

            // If we are splitting into individual records, we need to split the AMOUNTS too.
            // Assuming the input amounts are TOTALs for the whole group.
            // Calculate base shares for distribution if not specifically provided
            const empShare = count > 0 ? (totalEmp / count) : 0;
            const compShare = count > 0 ? (totalComp / count) : 0;

            // Suffix generation helper
            const getSuffix = (index) => {
                const letters = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
                // Simple A-Z support. For >26, maybe AA, AB? For now assume < 26.
                if (index < 26) return `-${letters[index]}`;
                return `-${index}`; // Fallback for huge lists
            };

            // Process each employee as an INDIVIDUAL FINE record
            for (let i = 0; i < count; i++) {
                const empData = bulkList[i];
                let eName = empData.employeeName || '';
                if (!eName && empData.employeeId) {
                    const emp = await EmployeeBasic.findOne({ employeeId: empData.employeeId }).select('firstName lastName').lean();
                    if (emp) eName = `${emp.firstName} ${emp.lastName}`;
                }

                // Generate Unique ID for this specific record
                // If count > 1, append suffix. If count == 1, use base ID.
                const uniqueFineId = (count > 1) ? `${baseFineId}${getSuffix(i)}` : baseFineId;

                // Use individual amounts exactly as provided by frontend - don't recalculate
                // For company (VEGA-HR-0000): employeeAmount holds company base. For employees: use employeeAmount, else fineAmount (from assignedEmployees), else empShare
                const isCompanyRecord = empData.employeeId === 'VEGA-HR-0000';
                let individualEmpAmount = empShare;
                if (empData.employeeAmount !== undefined && empData.employeeAmount !== null && empData.employeeAmount !== '') {
                    individualEmpAmount = parseFloat(empData.employeeAmount);
                } else if (!isCompanyRecord && empData.fineAmount !== undefined && empData.fineAmount !== null && empData.fineAmount !== '') {
                    // assignedEmployees/selectedEmployees send per-person base in fineAmount
                    individualEmpAmount = parseFloat(empData.fineAmount);
                }
                const individualCompAmount = (empData.companyAmount !== undefined && empData.companyAmount !== null && empData.companyAmount !== '') ? parseFloat(empData.companyAmount) : compShare;
                
                // Service charge: Divide equally among all parties
                const individualServiceCharge = serviceChargePerParty;
                
                // Payable = party base + equal SC share. Prefer calculated; never store less than base+SC.
                const usedFineAmountAsBaseFallback = !isCompanyRecord && (empData.employeeAmount === undefined || empData.employeeAmount === null || empData.employeeAmount === '') && (empData.fineAmount !== undefined && empData.fineAmount !== null && empData.fineAmount !== '');
                const calculatedTotal = individualEmpAmount + individualCompAmount + individualServiceCharge;
                const individualAmountFromData = empData.individualAmount ?? empData.fineAmount;
                const fromFrontend = (!usedFineAmountAsBaseFallback && individualAmountFromData !== undefined && individualAmountFromData !== null && individualAmountFromData !== '')
                    ? (parseFloat(individualAmountFromData) || 0)
                    : 0;
                const totalFineAmountPerPerson = Number(Math.max(calculatedTotal, fromFrontend).toFixed(2));

                const finePayload = {
                    fineId: uniqueFineId,
                    // Store as single assigned employee - use totalFineAmountPerPerson (from frontend or calculated)
                    assignedEmployees: [{
                        employeeId: empData.employeeId,
                        employeeName: eName || 'Unknown',
                        daysWorked: empData.daysWorked || 0,
                        individualAmount: totalFineAmountPerPerson
                    }],
                    fineType: commonData.fineType || 'Other',
                    fineStatus: (commonData.fineStatus === 'Pending' || !commonData.fineStatus) ? 'Pending HR' : commonData.fineStatus,

                    // Store exact amounts as provided
                    fineAmount: totalFineAmountPerPerson, // Individual total fine amount
                    totalFineAmount: totalFineAmountPerPerson, // Store total fine amount exactly
                    employeeAmount: individualEmpAmount, // Store exact employee amount
                    companyAmount: individualCompAmount, // Store exact company amount
                    serviceCharge: individualServiceCharge, // Store service charge share (divided equally among employees)

                    description: commonData.description || '',
                    companyDescription: commonData.companyDescription || '',
                    awardedDate: parseFineCalendarDate(commonData.awardedDate) || new Date(),
                    remarks: commonData.remarks || '',
                    attachment: attachmentData,
                    attachments: attachmentsData.length > 0 ? attachmentsData : undefined,
                    category: commonData.category || 'Other',
                    subCategory: commonData.subCategory || '',
                    company: (empData.employeeId === 'VEGA-HR-0000' && commonData.company) 
                        ? commonData.company 
                        : (employeesWithCompany.find(e => e.employeeId === empData.employeeId)?.company?._id || (employeesWithCompany.length > 0 ? employeesWithCompany[0].company?._id : (commonData.company || null))),
                    companyName: (empData.employeeId === 'VEGA-HR-0000' && commonData.companyName)
                        ? commonData.companyName
                        : (employeesWithCompany.find(e => e.employeeId === empData.employeeId)?.company?.name || (employeesWithCompany.length > 0 ? employeesWithCompany[0].company?.name : '')),
                    vehicleId: commonData.vehicleId || null,
                    assetId: commonData.assetId || null,
                    assetName: commonData.assetName || '',
                    projectId: commonData.projectId || null,
                    projectName: commonData.projectName || '',
                    engineerName: commonData.engineerName || '',
                    responsibleFor: commonData.responsibleFor || null,
                    payableDuration: parseInt(empData.payableDuration || commonData.payableDuration) || null,
                    monthStart: commonData.monthStart || '',
                    sourceOfIncome: commonData.sourceOfIncome || 'Salary',
                    fineSource: commonData.fineSource || '',
                    assetDepreciationAmount: parseFloat(commonData.assetDepreciationAmount) || 0,
                    assetPurchaseDate: commonData.assetPurchaseDate || '',
                    discount: parseFloat(commonData.discount) || 0,
                    createdBy: req.user._id
                };

                if (commonData.handoverApprovalContext) {
                    finePayload.handoverApprovalContext = commonData.handoverApprovalContext;
                }
                if (commonData.handoverHrApproval === true) {
                    finePayload.handoverHrApproval = true;
                }

                if (finePayload.fineStatus !== 'Draft' && commonData.fineStatus !== 'Approved') {
                    const routed = await applyInitialFineRoute(finePayload, {
                        creator: req.user,
                        handoverHrApproval: commonData.handoverHrApproval === true,
                    });
                    if (!routed.ok) {
                        return res.status(400).json({ message: routed.message });
                    }
                }

                try {
                    normalizeFineSourceSchedule(finePayload);
                    const fineModel = new Fine(finePayload);
                    const savedFineRecord = await fineModel.save();
                    createdFines.push(savedFineRecord);

                    // Dashboard/Email sync moved OUTSIDE the loop for bulk fines
                } catch (err) {
                    console.error(`[AddFine] Error saving individual fine ${uniqueFineId}:`, err);
                    errors.push({ employeeId: empData.employeeId, error: err.message });
                }
            }

            console.log(`[AddFine] Bulk Processing Complete. Created: ${createdFines.length}, Errors: ${errors.length}`);

            // === GROUP DASHBOARD ACTION & EMAIL ===
            if (createdFines.length > 0 && String(createdFines[0].fineStatus) === 'Draft') {
                try {
                    const { syncDraftFineSubmitTask } = await import("../../utils/fineStageAuth.js");
                    const { requesterNameForActor } = await import("../../utils/employeeWorkflowTask.js");
                    const creatorId = req.user?.employeeObjectId || req.user?._id || req.user?.id;
                    const requesterName = await requesterNameForActor(creatorId) || String(req.user?.name || "").trim();
                    await syncDraftFineSubmitTask(createdFines, { creatorId, requesterName });
                } catch (err) {
                    console.error('[AddFine] Draft workflow task failed:', err);
                }
            } else if (createdFines.length > 0 && String(createdFines[0].fineStatus) !== 'Draft') {
                const firstFine = createdFines[0];
                const reporteeStep = firstFine.workflow?.find(w => w.status === 'Pending');

                if (reporteeStep && fineStillNeedsApprovalInbox(firstFine)) {
                    try {
                        const { syncDashboardAction } = await import("../../utils/syncDashboard.js");
                        const kind = fineDashboardRequest(createdFines);
                        const primary = kind.primary || firstFine;
                        const personId = realFineEmployeeIds([primary])[0] || realFineEmployeeIds(createdFines)[0];
                        const subjectEmployee = !kind.isGroup && personId
                            ? await EmployeeBasic.findOne({ employeeId: personId })
                            : null;
                        await syncDashboardAction({
                            requestId: primary._id,
                            requestType: kind.requestType,
                            assignedTo: reporteeStep.assignedTo,
                            status: 'Pending',
                            subjectEmployee,
                            subjectName: kind.isGroup ? kind.subjectName : undefined,
                            requestedByName: req.user.name || '',
                            extra1: primary.fineType,
                            extra2: kind.isGroup ? `Total: AED ${totalFine}` : `AED ${primary.fineAmount || totalFine}`
                        });
                    } catch (err) {
                        console.error('[AddFine] Error matching group dashboard action:', err);
                    }
                }

                // Prepare a unified assignedEmployees array for the email
                const allAssigned = createdFines.map(f => f.assignedEmployees[0]);
                sendFineApprovalEmail(firstFine, allAssigned).catch(err => console.error(err));
            }

            const handoverContext = commonData?.handoverApprovalContext;
            const handoverHistoryId = String(handoverContext?.historyId || '').trim();
            if (
                createdFines.length > 0 &&
                handoverHistoryId &&
                !handoverContext?.itemType &&
                !handoverContext?.itemKey &&
                commonData?.handoverHrApproval !== true
            ) {
                try {
                    const { completeHandoverAdminFineTask } = await import('../../utils/vehicleHandoverApprovalFlow.js');
                    await completeHandoverAdminFineTask({
                        historyId: handoverHistoryId,
                        fineId: createdFines[0]._id,
                    });
                } catch (err) {
                    console.error('[AddFine] Handover admin fine task close failed:', err);
                }
            }

            return res.status(201).json({
                message: `Bulk fine processing complete. Created ${createdFines.length} records.`,
                fines: createdFines,
                errors
            });
        }

        // --- SINGLE CREATION LOGIC (Legacy / Single Modal) ---
        const {
            employeeId,
            fineType,
            fineStatus,
            fineAmount,
            description,
            companyDescription,
            awardedDate,
            remarks,
            attachment,
            category,
            subCategory,
            vehicleId,
            assetId,
            assetName,
            projectId,
            projectName,
            engineerName,
            assignedEmployees,
            responsibleFor,
            employeeAmount,
            companyAmount,
            serviceCharge,
            payableDuration,
            monthStart,
            fineSource,
            sourceOfIncome,
            assetDepreciationAmount,
            assetPurchaseDate,
            discount,
        } = req.body;

        if (!employeeId) {
            return res.status(400).json({ message: "Employee ID is required" });
        }

        if (!fineType) {
            return res.status(400).json({ message: "Fine Type is required" });
        }

        // Strict > 0 check only if NOT Draft and NOT 0-liability logic (e.g. company paid)
        if (fineStatus !== 'Draft') {
            if ((!fineAmount || isNaN(fineAmount) || fineAmount < 0) && (!companyAmount || companyAmount <= 0)) {
                const totalMoney = (parseFloat(fineAmount) || 0) + (parseFloat(companyAmount) || 0);
                if (totalMoney <= 0) {
                    return res.status(400).json({ message: "Fine Amount is required and must be greater than zero" });
                }
            }
        }

        let employeeName = '';
        let employee = null;
        if (employeeId === 'PENDING') {
            employeeName = 'Project Damage (Pending)';
        } else {
            employee = await EmployeeBasic.findOne({ employeeId })
                .select('firstName lastName employeeId company primaryReportee')
                .populate('company', 'name')
                .lean();

            if (!employee) {
                return res.status(404).json({ message: "Employee not found" });
            }
            if (!employee.company) {
                return res.status(400).json({ message: "Employee is not linked to any company. Cannot proceed." });
            }
            // Removed: primaryReportee check — fine goes directly to HR now
            employeeName = `${employee.firstName || ''} ${employee.lastName || ''}`.trim();
        }

        const fineId = await generateFineIdInternal();

        let attachmentData = null;
        if (attachment && attachment.data) {
            try {
                attachmentData = await ensureAttachmentPersistedToS3(attachment, {
                    folder: `fines/${employeeId}`,
                    fileName: attachment.name || 'fine-attachment.pdf',
                    resourceType: 'raw',
                });
            } catch (uploadError) {
                console.error('Error uploading attachment to IDrive:', uploadError);
                return res.status(500).json({
                    message: 'Failed to store attachment in storage. Please try uploading again.',
                });
            }
        }

        // Store exact values as entered by user - don't recalculate
        const serviceChargeAmount = parseFloat(serviceCharge) || 0;
        const employeeAmt = parseFloat(employeeAmount) || 0;
        const companyAmt = parseFloat(companyAmount) || 0;
        // Use fineAmount exactly as entered (already includes service charge from validation)
        // If fineAmount is not provided, calculate from components
        const totalFineAmount = parseFloat(fineAmount) || (employeeAmt + companyAmt + serviceChargeAmount);

        const resolvedEmployeeName = String(employeeName || '').trim() || 'Unknown';
        const fineData = {
            fineId,
            // employeeId, // REMOVED
            // employeeName, // REMOVED
            fineType: subCategory || fineType || 'Other',
            fineStatus: (fineStatus === 'Pending' || !fineStatus) ? 'Pending HR' : fineStatus,
            fineAmount: totalFineAmount, // Total = base fine + service charge
            totalFineAmount: totalFineAmount, // Store total fine amount (employeeAmount + companyAmount + serviceCharge)
            description: description || '',
            companyDescription: companyDescription || '',
            awardedDate: parseFineCalendarDate(awardedDate) || new Date(),
            remarks: remarks || '',
            attachment: attachmentData,
            category: category || 'Other',
            subCategory: subCategory || '',
            company: employee?.company?._id || null,
            companyName: employee?.company?.name || '',
            vehicleId: vehicleId || null,
            assetId: assetId || null,
            assetName: assetName || '',
            projectId: projectId || null,
            projectName: projectName || '',
            engineerName: engineerName || '',
            // Client rows often include only employeeId (handover draft fines). Name is required.
            assignedEmployees: await assignedEmployeesWithNames(
                assignedEmployees,
                {
                    employeeId,
                    employeeName: resolvedEmployeeName,
                    individualAmount: employeeAmt + serviceChargeAmount,
                },
            ),
            responsibleFor: responsibleFor || null,
            employeeAmount: employeeAmt, // Store exact employee amount
            companyAmount: companyAmt, // Store exact company amount
            serviceCharge: serviceChargeAmount, // Store exact service charge
            discount: parseFloat(discount) || 0,
            payableDuration: parseInt(payableDuration) || null,
            monthStart: monthStart || '',
            fineSource: fineSource || '',
            sourceOfIncome: sourceOfIncome || 'Salary',
            assetDepreciationAmount: parseFloat(assetDepreciationAmount) || 0,
            assetPurchaseDate: assetPurchaseDate || '',
            createdBy: req.user._id // Add Creator
        };

        normalizeFineSourceSchedule(fineData);

        if (fineData.fineStatus !== 'Draft' && fineStatus !== 'Approved') {
            const routed = await applyInitialFineRoute(fineData, {
                creator: req.user,
                handoverHrApproval: req.body?.handoverHrApproval === true,
            });
            if (!routed.ok) {
                return res.status(400).json({ message: routed.message });
            }
        }

        const fine = new Fine(fineData);
        const savedFine = await fine.save();

        // === SYNC DASHBOARD ACTION (SINGLE) ===
        if (savedFine.fineStatus === 'Draft') {
            try {
                const { syncDraftFineSubmitTask } = await import("../../utils/fineStageAuth.js");
                const { requesterNameForActor } = await import("../../utils/employeeWorkflowTask.js");
                const creatorId = req.user?.employeeObjectId || req.user?._id || req.user?.id;
                const requesterName = await requesterNameForActor(creatorId) || String(req.user?.name || "").trim();
                await syncDraftFineSubmitTask(savedFine, { creatorId, requesterName });
            } catch (err) {
                console.error('[AddFine] Draft workflow task failed:', err);
            }
        } else if (savedFine.fineStatus !== 'Draft') {
            const { syncDashboardAction } = await import("../../utils/syncDashboard.js");
            const reporteeStep = savedFine.workflow?.find(w => w.status === 'Pending');
            if (reporteeStep && fineStillNeedsApprovalInbox(savedFine)) {
                const targetEmpId = (savedFine.assignedEmployees && savedFine.assignedEmployees.length > 0)
                    ? savedFine.assignedEmployees[0].employeeId
                    : employeeId;
                const subjectEmp = await EmployeeBasic.findOne({ employeeId: targetEmpId });
                await syncDashboardAction({
                    requestId: savedFine._id,
                    requestType: 'Fine',
                    assignedTo: reporteeStep.assignedTo,
                    status: 'Pending',
                    subjectEmployee: subjectEmp,
                    requestedByName: req.user.name || '',
                    extra1: savedFine.fineType,
                    extra2: `AED ${savedFine.fineAmount}`
                });
            }
            sendFineApprovalEmail(savedFine, fineData.assignedEmployees).catch(err => console.error(err));
        }

        return res.status(201).json({
            message: "Fine created successfully",
            fine: savedFine
        });
    } catch (error) {
        console.error('Error creating fine:', error);
        return res.status(500).json({
            message: error.message || "Failed to create fine",
            error: process.env.NODE_ENV === 'development' ? error.stack : undefined
        });
    }
};

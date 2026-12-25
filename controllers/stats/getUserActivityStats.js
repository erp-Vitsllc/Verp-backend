import mongoose from "mongoose";
import Loan from "../../models/Loan.js";
import Reward from "../../models/Reward.js";
import Fine from "../../models/Fine.js";
import AssetItem from "../../models/AssetItem.js";
import EmployeeBasic from "../../models/EmployeeBasic.js";
import User from "../../models/User.js";
import Company from "../../models/Company.js";
import CompanyWorkflow from "../../models/CompanyWorkflow.js";
import { loadCompaniesForExpiryScanByIds } from "../../services/companyPartitionService.js";
import { collectCompanyExpiryDocuments, buildEmployeeManualDocumentExpiryLabel, isArchivedEmployeeManualDoc } from "../../utils/companyExpiryScanUtils.js";
import { getDaysUntil, isExpiryHrTaskDueForDoc } from "../../utils/documentExpiryReminderStages.js";
import { buildEmployeeDocumentMap } from "../../utils/processDocumentExpiryReminders.js";
import { isEmployeeActiveForNotifications } from "../../utils/applyEmployeeLeftUserStatus.js";
import { closeLeftUserProfileUpkeep } from "../../utils/leftUserProfileUpkeep.js";
import { collectIncompleteMandatoryProfileItems } from "../../utils/scanIncompleteMandatoryProfiles.js";
import {
    pendingChangesIncludeLeftUser,
    pendingChangesIncludeLeftUserReturn,
    pendingChangesIncludeAttendanceSuspension,
    LEFT_USER_REQUEST_TYPE,
    ATTENDANCE_SUSPENSION_REQUEST_TYPE,
} from "../../utils/employeeLeftUserWorkflow.js";
import { closeStaleProbationChangeTasksFromPendingRows } from "../../utils/sendProbationWorkflowEmail.js";
import { isAcceptedAssignmentOutcomeNotification } from "../../utils/isAcceptedAssignmentOutcomeNotification.js";
import { filterAndCloseCompletedAssetDutyDashboardRows } from "../../utils/closeCompletedAssignmentNotifications.js";
import { listDeletedNoticeKeys, noticeKeysForRecord } from "../../utils/deletedTaskNotice.js";
import { omitDuplicateModuleBarShares } from "../../utils/moduleBarShare.js";
import { latestProfileSubmitAt } from "../../utils/preserveNotificationRequestedDate.js";
import {
    buildProfileActivationApprovedMessage,
    buildProfileActivationEntityLine,
    buildProfileActivationPendingMessage,
    buildProfileActivationRejectedMessage,
    buildProfileActivationSubmittedOutcomeMessage,
    employeeProfileDisplayName,
} from "../../utils/employeeProfileNotificationMessages.js";

/** Matches owner-style company rows — allow ASCII/en/em dashes between name and document type (same intent as frontend). */
const COMPANY_OWNER_EXPIRY_BODY_RE =
    /\s[-\u2013\u2014]\s(Passport|Visa|Visit Visa|Employment Visa|Spouse Visa|Emirates ID|Medical Insurance|Driving License|Labour Card)\s*\(/i;

const normalizeExpiryExtra1ForDedupe = (s) => String(s || "").trim().replace(/\s+/g, " ").toLowerCase();

const parseExtra2TrailingCompanyHumanId = (extra2) => {
    const m = String(extra2 || "").match(/\(([^)]*)\)\s*$/);
    return m ? String(m[1]).trim() : "";
};

/**
 * Owner document expiry uses the same `extra1` on every company copy; `requestId` differs per company.
 * Collapse to one activity row: lowest human `companyId` in `extra2`, then lowest mongo `requestId`.
 */
const ownerDocumentExpiryReminderDedupeKey = (item) => {
    if (item?.requestType !== "Document Expiry Reminder") return null;
    const e1 = String(item.extra1 || "").trim();
    if (!e1) return null;
    let ownerHint = false;
    if (item.extra3) {
        try {
            const m = JSON.parse(item.extra3);
            ownerHint = m?.ownerExpiryDedupe === true;
        } catch {
            /* ignore */
        }
    }
    if (!ownerHint && !COMPANY_OWNER_EXPIRY_BODY_RE.test(e1)) return null;
    return `CDE|OWNER|${normalizeExpiryExtra1ForDedupe(e1)}`;
};

const pickCanonicalOwnerExpiryDashboardRow = (a, b) => {
    const ah = parseExtra2TrailingCompanyHumanId(a.extra2);
    const bh = parseExtra2TrailingCompanyHumanId(b.extra2);
    if (ah && bh && ah !== bh) return ah.localeCompare(bh) < 0 ? a : b;
    if (ah && !bh) return a;
    if (!ah && bh) return b;
    const am = String(a.requestId || "");
    const bm = String(b.requestId || "");
    return am.localeCompare(bm) < 0 ? a : b;
};

const dedupeOwnerLinkedDocumentExpiryReminders = (items) => {
    if (!Array.isArray(items) || items.length < 2) return items;
    const bestByKey = new Map();
    for (const item of items) {
        const key = ownerDocumentExpiryReminderDedupeKey(item);
        if (!key) continue;
        const prev = bestByKey.get(key);
        bestByKey.set(key, prev ? pickCanonicalOwnerExpiryDashboardRow(prev, item) : item);
    }
    if (bestByKey.size === 0) return items;

    const emitted = new Set();
    const out = [];
    for (const item of items) {
        const key = ownerDocumentExpiryReminderDedupeKey(item);
        if (!key) {
            out.push(item);
            continue;
        }
        const best = bestByKey.get(key);
        const bestId = best?._id?.toString();
        const itemId = item?._id?.toString();
        if (bestId && itemId === bestId && !emitted.has(key)) {
            emitted.add(key);
            out.push(item);
        }
    }
    return out;
};

const formatExpiryDateLabel = (expiryDate) => {
    if (!expiryDate) return "";
    const d = new Date(expiryDate);
    if (Number.isNaN(d.getTime())) return "";
    return d.toLocaleDateString("en-GB");
};

const buildCompanyLiveExpiryExtra1Set = (company = {}) => {
    const set = new Set();
    collectCompanyExpiryDocuments(company).forEach((x) => {
        const days = getDaysUntil(x.expiryDate);
        if (days == null || !isExpiryHrTaskDueForDoc(days, { isCertificate: x.isCertificate })) return;
        const exp = formatExpiryDateLabel(x.expiryDate);
        set.add(`Expiry follow-up required: ${x.label}${exp ? ` (Exp: ${exp})` : ""}`);
    });
    return set;
};

/** Extra1 labels for employee cards still within ≤10-day (or overdue) window. */
const buildEmployeeLiveExpiryExtra1Set = (emp = {}, systemDocs = []) => {
    const labels = [];
    (systemDocs || []).forEach((d) => {
        if (!d?.expiryDate) return;
        labels.push({
            label: d.label,
            expiryDate: d.expiryDate,
            isCertificate: !!d.isCertificate,
        });
    });
    (emp?.documents || []).forEach((d) => {
        if (!d?.expiryDate || isArchivedEmployeeManualDoc(d)) return;
        labels.push({
            label: buildEmployeeManualDocumentExpiryLabel(d),
            expiryDate: d.expiryDate,
            isCertificate: String(d?.context || "").toLowerCase() === "certificate",
        });
    });
    if (emp?.contractExpiryDate) labels.push({ label: "Contract Expiry", expiryDate: emp.contractExpiryDate });
    const set = new Set();
    labels.forEach((x) => {
        const days = getDaysUntil(x.expiryDate);
        if (days == null || !isExpiryHrTaskDueForDoc(days, { isCertificate: x.isCertificate })) return;
        const exp = formatExpiryDateLabel(x.expiryDate);
        set.add(`Expiry follow-up required: ${x.label}${exp ? ` (Exp: ${exp})` : ""}`);
    });
    return set;
};

const parseExpiryLabelToDate = (expLabel = "") => {
    const raw = String(expLabel || "").trim();
    if (!raw) return null;
    const dmy = raw.match(/^(\d{1,2})[\/.\-](\d{1,2})[\/.\-](\d{4})$/);
    if (dmy) {
        const d = new Date(Number(dmy[3]), Number(dmy[2]) - 1, Number(dmy[1]));
        if (!Number.isNaN(d.getTime())) return d;
    }
    const parsed = new Date(raw);
    return Number.isNaN(parsed.getTime()) ? null : parsed;
};

const extractExpiryDateFromExtra1 = (extra1 = "") => {
    const m = String(extra1 || "").match(/\(Exp:\s*([^)]+)\)/i);
    return m?.[1] ? String(m[1]).trim() : "";
};

const isExpiryExtra1StillInWindow = (extra1 = "", { isCertificate = false } = {}) => {
    const expDate = parseExpiryLabelToDate(extractExpiryDateFromExtra1(extra1));
    if (!expDate) return true;
    const days = getDaysUntil(expDate);
    return isExpiryHrTaskDueForDoc(days, { isCertificate });
};

const filterStaleExpiryDashboardRows = async (items = []) => {
    if (!Array.isArray(items) || items.length === 0) return items;
    let source = items;
    try {
        const { dropStaleVehicleWarrantyExpiryInboxRows } = await import(
            "../../utils/vehicleExpiryNotificationHelpers.js"
        );
        source = await dropStaleVehicleWarrantyExpiryInboxRows(items);
    } catch (err) {
        console.warn(
            "[getUserActivityStats] warranty expiry cleanup skipped:",
            err?.message || err,
        );
    }
    try {
        const candidateCompanyIds = new Set();
        const candidateEmployeeIds = new Set();
        source.forEach((it) => {
            if (it?.requestType === "Document Expiry Reminder" && it?.requestId) {
                candidateCompanyIds.add(String(it.requestId));
            } else if (it?.requestType === "Employee Document Expiry Reminder" && it?.requestId) {
                candidateEmployeeIds.add(String(it.requestId));
            }
        });

        const employees = candidateEmployeeIds.size
            ? await EmployeeBasic.find({ _id: { $in: [...candidateEmployeeIds] } })
                  .select("_id employeeId documents contractExpiryDate status profileStatus")
                  .lean()
                  .maxTimeMS(6000)
            : [];

        const humanIds = employees.map((e) => e.employeeId).filter(Boolean);
        const [companies, systemDocMap] = await Promise.all([
            candidateCompanyIds.size
                ? loadCompaniesForExpiryScanByIds([...candidateCompanyIds])
                : [],
            humanIds.length ? buildEmployeeDocumentMap(humanIds) : new Map(),
        ]);

        const inactiveEmployeeIds = new Set(
            employees
                .filter((e) => !isEmployeeActiveForNotifications(e))
                .map((e) => String(e._id)),
        );

        const companyLabelSetById = new Map(
            companies.map((c) => [String(c._id), buildCompanyLiveExpiryExtra1Set(c)]),
        );
        const employeeLabelSetById = new Map(
            employees.map((e) => [
                String(e._id),
                buildEmployeeLiveExpiryExtra1Set(e, systemDocMap.get(e.employeeId) || []),
            ]),
        );

        let vehicleLiveById = new Map();
        let vehicleLiveByCode = new Map();
        let vehicleLookupOk = false;
        try {
            const { collectLiveDueVehicleExpiryExtra1 } = await import(
                "../../utils/vehicleExpiryNotificationHelpers.js"
            );
            const vehicleRows = source.filter(
                (it) => it?.requestType === "Vehicle Document Expiry Reminder",
            );
            const vehicleIds = [
                ...new Set(
                    vehicleRows
                        .map((it) => String(it?.requestId || "").trim())
                        .filter((id) => /^[a-fA-F0-9]{24}$/.test(id)),
                ),
            ];
            const vehicleCodes = [
                ...new Set(
                    vehicleRows
                        .map((it) => String(it?.subjectEmployeeId || "").trim())
                        .filter(Boolean),
                ),
            ];
            const [vehiclesById, vehiclesByCode] = await Promise.all([
                vehicleIds.length
                    ? AssetItem.find({ _id: { $in: vehicleIds } })
                          .select(
                              "assetId name plateNumber vehicleBrand vehicleProfileActivationStatus vehicleDispositionStatus documents typeId",
                          )
                          .populate("typeId", "name")
                          .lean()
                    : [],
                vehicleCodes.length
                    ? AssetItem.find({ assetId: { $in: vehicleCodes } })
                          .select(
                              "assetId name plateNumber vehicleBrand vehicleProfileActivationStatus vehicleDispositionStatus documents typeId",
                          )
                          .populate("typeId", "name")
                          .lean()
                    : [],
            ]);
            vehicleLiveById = new Map(
                [...vehiclesById, ...vehiclesByCode].map((asset) => [
                    String(asset._id),
                    collectLiveDueVehicleExpiryExtra1(asset),
                ]),
            );
            vehicleLiveByCode = new Map(
                [...vehiclesById, ...vehiclesByCode]
                    .filter((asset) => asset.assetId)
                    .map((asset) => [String(asset.assetId), collectLiveDueVehicleExpiryExtra1(asset)]),
            );
            vehicleLookupOk = true;
        } catch (vehicleErr) {
            console.warn(
                "[getUserActivityStats] vehicle expiry live-set lookup skipped:",
                vehicleErr?.message || vehicleErr,
            );
        }

        const staleVehicleActionIds = [];
        const kept = source.filter((it) => {
            const extra1 = String(it?.extra1 || "").trim();
            if (it?.requestType === "Vehicle Document Expiry Reminder") {
                const canonical = extra1.toLowerCase().startsWith("expiry follow-up required:");
                if (!vehicleLookupOk) {
                    if (!canonical && it?._id) staleVehicleActionIds.push(it._id);
                    return canonical;
                }
                const set =
                    vehicleLiveById.get(String(it.requestId || "")) ||
                    vehicleLiveByCode.get(String(it.subjectEmployeeId || "").trim());
                const stillDue = Boolean(set && set.has(extra1));
                if (!stillDue && it?._id) staleVehicleActionIds.push(it._id);
                return stillDue;
            }
            if (!extra1.toLowerCase().startsWith("expiry follow-up required:")) return true;

            // Hard rule: Exp date on the row must still be ≤ today+10 (or overdue).
            if (
                it?.requestType === "Document Expiry Reminder" ||
                it?.requestType === "Employee Document Expiry Reminder"
            ) {
                const isCertificate = /certificate/i.test(extra1);
                if (!isExpiryExtra1StillInWindow(extra1, { isCertificate })) return false;
            }

            if (it?.requestType === "Document Expiry Reminder") {
                const set = companyLabelSetById.get(String(it.requestId || ""));
                if (!set) return true;
                // After renew/edit, old Exp text is gone from live set even if still "expired"-looking.
                return set.has(extra1);
            }
            if (it?.requestType === "Employee Document Expiry Reminder") {
                if (inactiveEmployeeIds.has(String(it.requestId || ""))) return false;
                const set = employeeLabelSetById.get(String(it.requestId || ""));
                if (!set) return true;
                return set.has(extra1);
            }
            return true;
        });

        if (staleVehicleActionIds.length) {
            try {
                const { retireExpiryDashboardActions } = await import(
                    "../../utils/finishVehicleExpiryTasks.js"
                );
                await retireExpiryDashboardActions(staleVehicleActionIds);
            } catch (deleteErr) {
                console.warn(
                    "[getUserActivityStats] vehicle expiry reminder delete skipped:",
                    deleteErr?.message || deleteErr,
                );
            }
        }
        return kept;
    } catch (err) {
        console.warn(
            "[getUserActivityStats] filterStaleExpiryDashboardRows skipped:",
            err?.message || err,
        );
        return items;
    }
};

/**
 * Drop stale Company Activation rows once HR review is finished.
 * Keep tasks while `activationStatus` is `submitted` (including reactivation on Active companies).
 */
const filterCompletedCompanyActivationItems = async (activityList = []) => {
    if (!Array.isArray(activityList) || activityList.length === 0) return activityList;

    const companyMongoIds = new Set();
    activityList.forEach((item) => {
        if (item?.type !== "Company Activation" || !item?.id) return;
        const idStr = String(item.id);
        if (mongoose.Types.ObjectId.isValid(idStr)) {
            companyMongoIds.add(idStr);
        }
    });
    if (!companyMongoIds.size) return activityList;

    const companies = await Company.find({ _id: { $in: [...companyMongoIds] } })
        .select("_id activationStatus")
        .lean()
        .maxTimeMS(6000);

    const awaitingHrById = new Set(
        companies
            .filter((c) => String(c.activationStatus || "").toLowerCase() === "submitted")
            .map((c) => String(c._id)),
    );

    return activityList.filter((item) => {
        if (item?.type !== "Company Activation") return true;
        const st = String(item.status || "").toLowerCase();
        if (st === "on hold" || st === "rejected") return true;
        return awaitingHrById.has(String(item.id));
    });
};

const parseActivationExtra3 = (extra3) => {
    if (extra3 == null || extra3 === "") return null;
    if (typeof extra3 === "object") return extra3;
    try {
        return JSON.parse(extra3);
    } catch {
        return null;
    }
};

/**
 * Pending profile activation must show the latest submit time, not the employee
 * record date or the first time this notification row was inserted.
 */
const applyProfileActivationSubmitTimes = async (activityList = []) => {
    if (!Array.isArray(activityList) || activityList.length === 0) return activityList;

    const employeeMongoIds = new Set();
    activityList.forEach((item) => {
        if (String(item?.type || "").trim() !== "Profile Activation") return;
        if (String(item?.status || "").trim() !== "Pending") return;
        const idStr = String(item?.id || "");
        if (mongoose.Types.ObjectId.isValid(idStr)) employeeMongoIds.add(idStr);
    });
    if (!employeeMongoIds.size) return activityList;

    const employees = await EmployeeBasic.find({ _id: { $in: [...employeeMongoIds] } })
        .select("_id profileWorkflow updatedAt")
        .lean()
        .maxTimeMS(6000);
    const submitAtById = new Map();
    employees.forEach((employee) => {
        const submitAt = latestProfileSubmitAt(employee);
        if (submitAt) submitAtById.set(String(employee._id), submitAt);
    });

    return activityList.map((item) => {
        if (String(item?.type || "").trim() !== "Profile Activation") return item;
        if (String(item?.status || "").trim() !== "Pending") return item;
        const submitAt = submitAtById.get(String(item?.id || ""));
        if (!submitAt) return item;
        return {
            ...item,
            requestedDate: submitAt,
            createdAt: submitAt,
        };
    });
};

/** Latest time this company profile was sent for HR activation. */
function latestCompanySubmitAt(workflow = {}) {
    const steps = Array.isArray(workflow?.activationWorkflow) ? workflow.activationWorkflow : [];
    for (let index = steps.length - 1; index >= 0; index -= 1) {
        const step = steps[index];
        if (String(step?.status || "").toLowerCase() === "submitted" && step?.assignedAt) {
            return step.assignedAt;
        }
    }
    const last = steps[steps.length - 1];
    return last?.assignedAt || null;
}

const applyCompanyActivationSubmitTimes = async (activityList = []) => {
    if (!Array.isArray(activityList) || activityList.length === 0) return activityList;

    const companyMongoIds = new Set();
    activityList.forEach((item) => {
        if (String(item?.type || "").trim() !== "Company Activation") return;
        if (String(item?.status || "").trim() !== "Pending") return;
        const idStr = String(item?.id || "");
        if (mongoose.Types.ObjectId.isValid(idStr)) companyMongoIds.add(idStr);
    });
    if (!companyMongoIds.size) return activityList;

    const workflows = await CompanyWorkflow.find({ company: { $in: [...companyMongoIds] } })
        .select("company activationWorkflow")
        .lean()
        .maxTimeMS(6000);
    const submitAtById = new Map();
    workflows.forEach((workflow) => {
        const submitAt = latestCompanySubmitAt(workflow);
        if (submitAt) submitAtById.set(String(workflow.company), submitAt);
    });

    return activityList.map((item) => {
        if (String(item?.type || "").trim() !== "Company Activation") return item;
        if (String(item?.status || "").trim() !== "Pending") return item;
        const submitAt = submitAtById.get(String(item?.id || ""));
        if (!submitAt) return item;
        return {
            ...item,
            requestedDate: submitAt,
            createdAt: submitAt,
        };
    });
};

/**
 * Drop dead Profile Activation / Left User inbox rows (open profile has nothing to Accept/Reject).
 * Also deletes orphan Left User Request dashboard actions when the queue no longer has Left User.
 */
const filterStaleEmployeeActivationInboxItems = async (activityList = []) => {
    if (!Array.isArray(activityList) || activityList.length === 0) return activityList;

    const employeeMongoIds = new Set();
    activityList.forEach((item) => {
        const type = String(item?.type || "").trim();
        if (
            type !== "Profile Activation" &&
            type !== LEFT_USER_REQUEST_TYPE &&
            type !== ATTENDANCE_SUSPENSION_REQUEST_TYPE
        ) return;
        const idStr = String(item?.id || "");
        if (mongoose.Types.ObjectId.isValid(idStr)) {
            employeeMongoIds.add(idStr);
        }
    });
    if (!employeeMongoIds.size) return activityList;

    const employees = await EmployeeBasic.find({ _id: { $in: [...employeeMongoIds] } })
        .select("_id status profileApprovalStatus profileStatus pendingReactivationChanges profileWorkflow")
        .lean()
        .maxTimeMS(6000);

    const byId = new Map(employees.map((e) => [String(e._id), e]));
    const orphanLeftUserActionIds = [];
    const orphanRejectedProfileActionIds = [];

    const filtered = activityList.filter((item) => {
        const type = String(item?.type || "").trim();
        if (
            type !== "Profile Activation" &&
            type !== LEFT_USER_REQUEST_TYPE &&
            type !== ATTENDANCE_SUSPENSION_REQUEST_TYPE
        ) return true;

        const emp = byId.get(String(item.id));
        const status = String(item.status || "").trim();
        const meta = parseActivationExtra3(item.extra3);

        if (type === ATTENDANCE_SUSPENSION_REQUEST_TYPE) {
            if (status !== "Pending") return false;
            const stillPending = emp && pendingChangesIncludeAttendanceSuspension(emp.pendingReactivationChanges);
            if (!stillPending) {
                if (item.actionId && mongoose.Types.ObjectId.isValid(String(item.actionId))) {
                    orphanLeftUserActionIds.push(String(item.actionId));
                }
                return false;
            }
            return true;
        }

        if (type === LEFT_USER_REQUEST_TYPE) {
            if (status !== "Pending") return false;
            const isLeft = String(emp?.status || "").trim() === "Left User";
            const stillPending =
                emp &&
                (isLeft
                    ? pendingChangesIncludeLeftUserReturn(emp.pendingReactivationChanges)
                    : pendingChangesIncludeLeftUser(emp.pendingReactivationChanges));
            if (!stillPending) {
                if (item.actionId && mongoose.Types.ObjectId.isValid(String(item.actionId))) {
                    orphanLeftUserActionIds.push(String(item.actionId));
                }
                return false;
            }
            return true;
        }

        // Profile Activation
        if (status === "Pending") {
            if (!emp) return false;
            const approval = String(emp.profileApprovalStatus || "").toLowerCase();
            const hasHrOnlyWork =
                pendingChangesIncludeLeftUser(emp.pendingReactivationChanges) ||
                pendingChangesIncludeLeftUserReturn(emp.pendingReactivationChanges) ||
                pendingChangesIncludeAttendanceSuspension(emp.pendingReactivationChanges);
            // Live HR task only while submitted, or a work-status change still queued for Accept.
            return approval === "submitted" || hasHrOnlyWork;
        }

        if (status === "On Hold") {
            return meta?.activationViewerRole === "submitter" || item.scope === "outgoing";
        }

        if (status === "Rejected") {
            // Only submitter follow-up rows — never HR's closed assignee ghost.
            if (meta?.activationViewerRole !== "submitter" && item.scope !== "outgoing") {
                if (item.actionId && mongoose.Types.ObjectId.isValid(String(item.actionId))) {
                    orphanRejectedProfileActionIds.push(String(item.actionId));
                }
                return false;
            }
            // Reactivation reject on an already-active profile with empty queue: nothing to do.
            if (!emp) return false;
            const profileStatus = String(emp.profileStatus || "").toLowerCase();
            const approval = String(emp.profileApprovalStatus || "").toLowerCase();
            const queueLen = Array.isArray(emp.pendingReactivationChanges)
                ? emp.pendingReactivationChanges.length
                : 0;
            if (profileStatus === "active" && approval === "active" && queueLen === 0) {
                if (item.actionId && mongoose.Types.ObjectId.isValid(String(item.actionId))) {
                    orphanRejectedProfileActionIds.push(String(item.actionId));
                }
                return false;
            }
            // First-activation reject: submitter still needs to fix / resubmit.
            return profileStatus === "inactive" || approval === "rejected";
        }

        // Approved outcomes are informational — hide from actionable inbox lists.
        if (status === "Approved") return false;

        return true;
    });

    const orphanIds = [...orphanLeftUserActionIds, ...orphanRejectedProfileActionIds];
    if (orphanIds.length > 0) {
        try {
            const DashboardAction = (await import("../../models/DashboardAction.js")).default;
            await DashboardAction.deleteMany({
                _id: { $in: orphanIds },
                requestType: { $in: [LEFT_USER_REQUEST_TYPE, ATTENDANCE_SUSPENSION_REQUEST_TYPE, "Profile Activation"] },
            });
        } catch (err) {
            console.error("[getUserActivityStats] orphan activation inbox cleanup:", err);
        }
    }

    return filtered;
};

/**
 * Get Activity Stats for the Logged-in User (or a specific target user in their team)
 * aggregates data from Loans, Rewards, Fines, Profile Approvals, and Notices
 */
export const getUserActivityStats = async (req, res) => {
    try {
        const currentUser = req.user;
        if (!currentUser) return res.status(401).json({ message: "Unauthorized" });
        await closeLeftUserProfileUpkeep();

        const isAdmin =
            ['Admin', 'CEO', 'Director', 'General Manager'].includes(currentUser.role) ||
            currentUser.isAdmin;

        let targetEmployeeId = currentUser.employeeId;
        let targetEmail = currentUser.companyEmail;

        // Tight projection for manager/target employee lookups — skip heavy doc arrays.
        const MANAGER_FIELDS = {
            _id: 1, employeeId: 1, companyEmail: 1, firstName: 1, lastName: 1,
            department: 1, designation: 1, company: 1, companyId: 1, primaryReportee: 1,
            profileApprovalStatus: 1, profileWorkflow: 1, profileSubmittedTo: 1,
            profileActivationHold: 1, noticeRequest: 1, createdAt: 1, updatedAt: 1,
        };

        // If a target user ID is provided (viewing as someone else)
        if (req.query.targetUserId) {
            const targetEmp = await EmployeeBasic.findById(req.query.targetUserId)
                .select({ employeeId: 1, companyEmail: 1 })
                .lean()
                .maxTimeMS(5000);
            if (targetEmp) {
                targetEmployeeId = targetEmp.employeeId;
                targetEmail = targetEmp.companyEmail;
            }
        }

        // 1. Get Manager's Employee Record (Target User or Current User)
        // If viewing someone else's dashboard, use their employee record
        // Otherwise, use the logged-in user's employee record
        let manager;

        if (req.query.targetUserId) {
            // Viewing someone else's dashboard - use their employee record
            manager = await EmployeeBasic.findById(req.query.targetUserId)
                .select(MANAGER_FIELDS)
                .lean()
                .maxTimeMS(5000);
            if (!manager) {
                console.warn(`[getUserActivityStats] No Employee record found for Target User ID: ${req.query.targetUserId}`);
                return res.status(200).json({ pending: 0, approved: 0, rejected: 0, total: 0, items: [] });
            }
        } else {
            // Viewing own dashboard - use logged-in user's employee record
            manager = await EmployeeBasic.findOne({
                $or: [
                    ...(currentUser.employeeObjectId ? [{ _id: currentUser.employeeObjectId }] : []),
                    ...(currentUser.employeeId ? [{ employeeId: currentUser.employeeId }] : [])
                ]
            }).select(MANAGER_FIELDS).lean().maxTimeMS(5000);
        }
        if (!manager) {
            if (!isAdmin) {
                console.warn(`[getUserActivityStats] No Employee record found for User: ${currentUser.email}`);
                return res.status(200).json({ pending: 0, approved: 0, rejected: 0, total: 0, items: [] });
            }
            // For Admins without Employee record, create a dummy manager object to avoid crashes
            manager = { _id: currentUser._id, employeeId: currentUser.employeeId || 'ADMIN', department: 'Administration', designation: 'Admin' };
        }

        let targetUser;
        if (!req.query.targetUserId) {
            targetUser = currentUser;
        } else {
            targetUser = await User.findOne({ employeeId: manager.employeeId })
                .select({ _id: 1, employeeId: 1, name: 1, role: 1, isAdmin: 1, employeeObjectId: 1 })
                .lean()
                .maxTimeMS(5000);
            if (!targetUser) {
                console.warn(`[getUserActivityStats] No User record found for Target Employee ID: ${manager.employeeId}`);
                targetUser = { _id: manager._id, employeeId: manager.employeeId };
            }
        }

        // IDs that represent the employee whose inbox we are building (must be identical for self + team view).
        let relevantIds = [manager?._id, targetUser?._id, targetUser?.employeeObjectId].filter(Boolean);
        if (!req.query.targetUserId && currentUser.employeeObjectId) {
            if (!relevantIds.some((id) => id && String(id) === String(currentUser.employeeObjectId))) {
                relevantIds.push(currentUser.employeeObjectId);
            }
        }

        // Fetch Designated Responsibilities from Company
        const responsibleCompanies = await Company.find(
            { "responsibilities.empObjectId": { $in: relevantIds } },
            { responsibilities: 1 }
        ).lean().maxTimeMS(6000);

        let isDesignatedHR = false;
        let isDesignatedAccounts = false;
        let isDesignatedCEO = false;
        let isDesignatedAssetController = false;

        responsibleCompanies.forEach(c => {
            if (c.responsibilities) {
                c.responsibilities.forEach(r => {
                    if (relevantIds.some(id => id.toString() === r.empObjectId?.toString())) {
                        const cat = (r.category || '').toLowerCase();
                        if (cat.includes('hr') || cat.includes('human')) isDesignatedHR = true;
                        if (cat.includes('account') || cat.includes('finance')) isDesignatedAccounts = true;
                        if (cat.includes('management') || cat.includes('ceo')) isDesignatedCEO = true;
                        if (cat.includes('asset')) isDesignatedAssetController = true;
                    }
                });
            }
        });

        const dept = (manager.department || '').toLowerCase();
        const desig = (manager.designation || '').toLowerCase();

        let isCEO = isDesignatedCEO || ((dept.includes('management') || dept.includes('administration') || dept.includes('board of directors')) &&
            ['ceo', 'c.e.o', 'c.e.o.', 'chief executive officer', 'director', 'managing director', 'general manager', 'gm', 'g.m', 'g.m.'].includes(desig));

        // Department/designation gates — flowchart role holders are OR'd in below after HOD checks load.
        let isHR = isDesignatedHR || (dept.includes('hr') || dept.includes('human resource'));
        let isAccounts = isDesignatedAccounts || (dept.includes('finance') || dept.includes('account'));
        const isAssetController = isDesignatedAssetController;

        // 2. Find Reportees
        const reportees = await EmployeeBasic.find({ primaryReportee: manager._id })
            .select({ employeeId: 1 })
            .lean()
            .maxTimeMS(5000);
        const reporteeCustomIds = reportees.map(r => r.employeeId);

        // 3. Define Queries for "Needs Action"
        const DashboardAction = await import("../../models/DashboardAction.js").then(m => m.default);
        const { getDepartmentHOD } = await import("../../utils/getDepartmentHOD.js");
        const flowchartHrEmp = await getDepartmentHOD("hr");
        const flowchartAdminEmp = await getDepartmentHOD("admincontroller");

        const allAssetTypes = ['Asset', 'Asset Overdue', 'Asset Leave', 'Asset Approval', 'Asset Assignment', 'Asset Assignment Escalation', 'Asset Transfer', 'Asset Loss Damage', 'Asset End of Life', 'Asset Accessory', 'Asset Accessory Approval', 'Asset Accessory Unattach', 'Vehicle Service Request'];

        const normEmpForAssigneeEarly = (s) => (s || "").toString().trim().toLowerCase();
        const dashboardAssigneeMongoIds = [...relevantIds].filter(Boolean);
        if (flowchartHrEmp?._id) {
            const fid = flowchartHrEmp._id.toString();
            if (!dashboardAssigneeMongoIds.some((id) => id && id.toString() === fid)) {
                const sameBusinessIdAsFlowchartHr =
                    manager?.employeeId &&
                    flowchartHrEmp.employeeId &&
                    normEmpForAssigneeEarly(manager.employeeId) === normEmpForAssigneeEarly(flowchartHrEmp.employeeId);
                if (sameBusinessIdAsFlowchartHr) {
                    dashboardAssigneeMongoIds.push(flowchartHrEmp._id);
                }
            }
        }
        if (flowchartAdminEmp?._id) {
            const aid = flowchartAdminEmp._id.toString();
            if (!dashboardAssigneeMongoIds.some((id) => id && id.toString() === aid)) {
                const sameBusinessIdAsFlowchartAdmin =
                    manager?.employeeId &&
                    flowchartAdminEmp.employeeId &&
                    normEmpForAssigneeEarly(manager.employeeId) === normEmpForAssigneeEarly(flowchartAdminEmp.employeeId);
                if (sameBusinessIdAsFlowchartAdmin) {
                    dashboardAssigneeMongoIds.push(flowchartAdminEmp._id);
                }
            }
        }

        const dashboardOrConditions = [
            { assignedTo: { $in: dashboardAssigneeMongoIds } },
        ];
        // Only the SUBJECT employee's emp id — never the manager viewing them (that mixed queues).
        if (targetEmployeeId && String(targetEmployeeId).trim() !== '') {
            dashboardOrConditions.push({ assignedToEmpId: String(targetEmployeeId).trim() });
        }
        const subjectIsAdmin =
            ['Admin', 'CEO', 'Director', 'General Manager'].includes(targetUser?.role) ||
            targetUser?.isAdmin;
        if (subjectIsAdmin) {
            dashboardOrConditions.push({ requestType: 'Responsibility Approval' });
        }
        if (isAssetController) {
            dashboardOrConditions.push({ requestType: { $in: allAssetTypes } });
        }

        // Role-aware fallbacks for the SUBJECT employee only (self login and team clone must match).
        const { isUserActiveInFlowchart, isUserInFlowchart } = await import("../../utils/getDepartmentHOD.js");
        const subjectAuthUser = {
            ...targetUser,
            employeeId: targetUser?.employeeId || targetEmployeeId || manager?.employeeId,
            employeeObjectId: targetUser?.employeeObjectId || manager?._id,
        };
        const isCurrentHrHolder = await isUserActiveInFlowchart(subjectAuthUser, 'hr').catch(() => false);
        // Flowchart HR / Accounts must see pending Loan/Reward/Fine queues even when not in an HR/Accounts dept.
        if (isCurrentHrHolder) isHR = true;
        if (isCurrentHrHolder) {
            dashboardOrConditions.push({
                requestType: 'Asset Approval',
                extra3: { $regex: '"isFleetVehicle"\\s*:\\s*true', $options: 'i' },
            });
        }
        const isCurrentAcHolder = await isUserActiveInFlowchart(subjectAuthUser, 'assetcontroller').catch(() => false);
        if (isCurrentAcHolder) {
            dashboardOrConditions.push({
                requestType: 'Asset Approval',
                extra3: { $not: { $regex: '"isFleetVehicle"\\s*:\\s*true', $options: 'i' } },
            });
        }
        const isCurrentAccountsHolder = await isUserActiveInFlowchart(subjectAuthUser, 'accounts').catch(() => false);
        const isCurrentFinanceHolder = await isUserActiveInFlowchart(subjectAuthUser, 'finance').catch(() => false);
        const isCurrentManagementHolder = await isUserInFlowchart(subjectAuthUser, 'management').catch(() => false);
        const isCurrentAdminOfficerHolder = await isUserActiveInFlowchart(subjectAuthUser, 'admincontroller').catch(
            () => false,
        );
        if (isCurrentAccountsHolder || isCurrentFinanceHolder) isAccounts = true;
        if (isCurrentManagementHolder) isCEO = true;

        // Flowchart Admin Officer: service create/initiate track (same as pending-inbox fallback).
        if (
            isCurrentAdminOfficerHolder ||
            (flowchartAdminEmp?._id &&
                dashboardAssigneeMongoIds.some((id) => id && String(id) === String(flowchartAdminEmp._id)))
        ) {
            dashboardOrConditions.push({
                requestType: 'Vehicle Service Request',
                status: 'Pending',
                extra3: { $regex: '"adminOfficerServiceTrack"\\s*:\\s*true', $options: 'i' },
            });
        }

        // Flowchart HR sees all in-flight company activations even if `assignedTo` still points at a prior HR holder.
        if (isCurrentHrHolder) {
            dashboardOrConditions.push({
                requestType: "Company Activation",
                status: "Pending",
            });
            dashboardOrConditions.push({
                requestType: 'Vehicle Inspection',
                status: 'Pending',
            });
            dashboardOrConditions.push({
                requestType: 'Vehicle Profile Activation',
                status: 'Pending',
            });
            dashboardOrConditions.push({
                requestType: 'Vehicle Profile Edit',
                status: 'Pending',
            });
        }

        const dispositionRowVisibleToViewer = (item) => {
            if (item?.requestType !== 'Vehicle Disposition Request') return true;
            let meta = null;
            try {
                meta = typeof item.extra3 === 'string' ? JSON.parse(item.extra3) : item.extra3;
            } catch {
                meta = null;
            }
            const viewerRole = meta?.dispositionViewerRole;
            if (!viewerRole) return true;
            if (viewerRole === 'hr') return isCurrentHrHolder;
            if (viewerRole === 'accounts') return isCurrentAccountsHolder;
            if (viewerRole === 'management') return isCurrentManagementHolder;
            return false;
        };

        const ASSIGNMENT_STRICT_TYPES = new Set([
            'Document Expiry Reminder',
            'Employee Document Expiry Reminder',
            'Vehicle Document Expiry Reminder',
            'Company Activation',
            'Company Document Not Renew',
            'Employee Document Not Renew',
            'Vehicle Profile Activation',
            'Vehicle Profile Edit',
            'Vehicle Profile Incomplete',
            'Vehicle Inspection',
            'Vehicle Mortgage Close',
            'Vehicle Disposition Request',
            'Vehicle Delete Request',
        ]);
        const normEmpForAssignee = (s) => (s || '').toString().trim().toLowerCase();
        const dashboardRowAssignedToViewer = (item) => {
            const assigneeId = item?.assignedTo?.toString();
            if (!assigneeId) return false;
            if (dashboardAssigneeMongoIds.some((id) => id && id.toString() === assigneeId)) return true;
            if (
                targetEmployeeId &&
                item.assignedToEmpId &&
                normEmpForAssignee(item.assignedToEmpId) === normEmpForAssignee(targetEmployeeId)
            ) {
                return true;
            }
            return false;
        };

        const profileActivationOutcomeOr = [{ assignedTo: { $in: dashboardAssigneeMongoIds } }];
        if (targetEmployeeId && String(targetEmployeeId).trim() !== '') {
            // Outcome rows for the profile subject use assignedTo = subject's EmployeeBasic _id and assignedToEmpId = subject employeeId.
            // Also match by employeeId so the submitting employee sees On Hold / outcomes even if id resolution differs from HR's queue row.
            profileActivationOutcomeOr.push({ assignedToEmpId: String(targetEmployeeId).trim() });
        }

        const assetApprovalRejectedOr = [{ assignedTo: { $in: dashboardAssigneeMongoIds } }];
        if (targetEmployeeId && String(targetEmployeeId).trim() !== '') {
            assetApprovalRejectedOr.push({ assignedToEmpId: String(targetEmployeeId).trim() });
        }

        const dashboardSettled = await Promise.allSettled([
            DashboardAction.find({
                $or: dashboardOrConditions,
                status: 'Pending',
            }).lean().maxTimeMS(6000),
            DashboardAction.find({
                requestType: 'Profile Activation',
                status: { $in: ['Approved', 'Rejected', 'On Hold'] },
                $or: profileActivationOutcomeOr,
            })
                .sort({ actionedDate: -1, updatedAt: -1 })
                .limit(25)
                .lean()
                .maxTimeMS(6000),
            DashboardAction.find({
                requestType: 'Company Activation',
                status: { $in: ['Approved', 'Rejected', 'On Hold'] },
                $or: profileActivationOutcomeOr,
            })
                .sort({ actionedDate: -1, updatedAt: -1 })
                .limit(25)
                .lean()
                .maxTimeMS(6000),
            DashboardAction.find({
                requestType: {
                    $in: [
                        'Vehicle Profile Activation',
                        'Vehicle Profile Edit',
                        'Vehicle Profile Incomplete',
                        'Vehicle Inspection',
                    ],
                },
                status: { $in: ['Approved', 'Rejected', 'On Hold'] },
                $or: profileActivationOutcomeOr,
            })
                .sort({ actionedDate: -1, updatedAt: -1 })
                .limit(25)
                .lean()
                .maxTimeMS(6000),
            DashboardAction.find({
                requestType: 'Asset Approval',
                status: 'Rejected',
                $or: assetApprovalRejectedOr,
            })
                .sort({ actionedDate: -1, updatedAt: -1 })
                .limit(25)
                .lean()
                .maxTimeMS(6000),
        ]);
        dashboardSettled.forEach((r, i) => {
            if (r.status === "rejected") {
                console.warn(`[getUserActivityStats] dashboard slot ${i} failed:`, r.reason?.message || r.reason);
            }
        });
        const [
            dashboardPendingItemsRaw,
            profileActivationOutcomeItems,
            companyActivationOutcomeItems,
            vehicleProfileActivationOutcomeItems,
            assetCreationOutcomeItems,
        ] = dashboardSettled.map((r) => (r.status === "fulfilled" ? r.value : []));

        const dashboardPendingItems = await filterAndCloseCompletedAssetDutyDashboardRows(
            await closeStaleProbationChangeTasksFromPendingRows(
            await filterStaleExpiryDashboardRows(
                dedupeOwnerLinkedDocumentExpiryReminders(
                omitDuplicateModuleBarShares(
                dashboardPendingItemsRaw.filter((item) => {
                    if (isAcceptedAssignmentOutcomeNotification(item)) return false;
                    if (!dispositionRowVisibleToViewer(item)) return false;
                    if (!ASSIGNMENT_STRICT_TYPES.has(item.requestType)) return true;
                    if (
                        isCurrentHrHolder &&
                        item.status === 'Pending' &&
                        [
                            'Vehicle Inspection',
                            'Vehicle Profile Activation',
                            'Vehicle Profile Edit',
                            'Vehicle Profile Incomplete',
                            'Vehicle Mortgage Close',
                            'Vehicle Delete Request',
                        ].includes(item.requestType)
                    ) {
                        return true;
                    }
                    return dashboardRowAssignedToViewer(item);
                })
                )
                )
            )
            )
        );

        // 4. Fallback/Direct Queries for "Needs Action" (in case DashboardAction sync is delayed)
        // Keep projections tight: avoid pulling heavy EmployeeBasic fields (documents, oldDocuments,
        // pendingReactivationChanges, etc.) which were causing socket timeouts on free-tier Atlas.
        const PENDING_PROFILE_FIELDS = {
            _id: 1, employeeId: 1, firstName: 1, lastName: 1, designation: 1,
            createdAt: 1, updatedAt: 1, profileApprovalStatus: 1, profileWorkflow: 1,
        };
        const NOTICE_FIELDS = {
            _id: 1, employeeId: 1, firstName: 1, lastName: 1, noticeRequest: 1, updatedAt: 1,
        };
        const inboxQueries = [
            // Pending Profiles
            EmployeeBasic.find({
                $or: [
                    {
                        profileSubmittedTo: { $in: relevantIds },
                        profileApprovalStatus: 'submitted',
                        'profileActivationHold.heldAt': { $exists: false },
                    },
                    ...(isAdmin
                        ? [
                              {
                                  profileApprovalStatus: 'submitted',
                                  'profileActivationHold.heldAt': { $exists: false },
                              },
                          ]
                        : []),
                ],
            }).select(PENDING_PROFILE_FIELDS).lean().maxTimeMS(6000),
            // Pending Notices
            EmployeeBasic.find({
                "noticeRequest.requestedAt": { $exists: true },
                $or: [
                    { 'noticeRequest.submittedTo': { $in: relevantIds }, 'noticeRequest.status': 'Pending' },
                    ...(isAdmin ? [{ 'noticeRequest.status': 'Pending' }] : []),
                    { 'noticeRequest.submittedTo': null, primaryReportee: manager._id, 'noticeRequest.status': 'Pending' }
                ]
            }).select(NOTICE_FIELDS).lean().maxTimeMS(6000),
            // Pending Loans
            Loan.find({
                $or: [
                    {
                        submittedTo: { $in: relevantIds },
                        status: {
                            $in: [
                                'Pending',
                                'Pending HR',
                                'Pending Accounts',
                                'Pending Authorization',
                                'Pending Payment to Employee',
                            ],
                        },
                    },
                    // Accounts assignee after Management — status is no longer plain "Pending"
                    {
                        submittedTo: { $in: relevantIds },
                        $or: [
                            { approvalStatus: 'Pending Payment to Employee' },
                            { status: 'Pending Payment to Employee' },
                            { approvalStatus: 'Approved', status: 'Approved' },
                        ],
                    },
                    { submittedTo: null, employeeObjectId: { $in: relevantIds }, status: 'Pending' },
                    ...(isHR
                        ? [
                              {
                                  approvalStatus: { $in: ['Pending HR', 'Pending'] },
                                  status: { $in: ['Pending HR', 'Pending'] },
                              },
                          ]
                        : []),
                    ...(isAccounts
                        ? [
                              { approvalStatus: 'Pending Accounts', status: 'Pending' },
                              // After Management: awaiting Accounts disbursement
                              {
                                  approvalStatus: 'Pending Payment to Employee',
                                  status: 'Pending Payment to Employee',
                              },
                              // Legacy: Approved before Pending Payment status existed
                              { approvalStatus: 'Approved', status: 'Approved' },
                          ]
                        : []),
                    ...(isCEO ? [{ approvalStatus: 'Pending Authorization', status: 'Pending' }] : []),
                    ...(isAdmin ? [{ status: 'Pending' }] : [])
                ]
            }).populate('createdBy', 'name').lean().maxTimeMS(6000),
            // Pending Rewards
            Reward.find({
                $or: [
                    { submittedTo: { $in: relevantIds }, rewardStatus: { $in: ['Pending', 'Pending HR', 'Pending Accounts', 'Pending Authorization'] } },
                    ...(isHR ? [{ rewardStatus: 'Pending HR' }] : []),
                    ...(isAccounts ? [{ rewardStatus: 'Pending Accounts' }] : []),
                    ...(isCEO ? [{ rewardStatus: 'Pending Authorization' }] : []),
                    ...(isAdmin ? [{ rewardStatus: 'Pending' }] : []),
                    { submittedTo: null, employeeId: targetEmployeeId, rewardStatus: 'Pending' }
                ]
            }).populate('createdBy', 'name').lean().maxTimeMS(6000),
            // Pending Fines
            Fine.find({
                $or: [
                    { submittedTo: { $in: relevantIds }, fineStatus: { $in: ['Pending', 'Pending HR', 'Pending Accounts', 'Pending Authorization'] } },
                    ...(isHR ? [{ fineStatus: 'Pending HR' }] : []),
                    ...(isAccounts ? [{ fineStatus: 'Pending Accounts' }] : []),
                    ...(isCEO ? [{ fineStatus: 'Pending Authorization' }] : []),
                    ...(isAdmin ? [{ fineStatus: { $in: ['Pending', 'Pending HR', 'Pending Accounts', 'Pending Authorization'] } }] : [])
                ]
            }).populate('createdBy', 'name').lean().maxTimeMS(6000)
        ];

        // Queries for "MY OWN REQUESTS"
        const outgoingQueries = [
            Loan.find({ $or: [{ employeeId: targetEmployeeId }, { createdBy: targetUser?._id }] })
                .populate('createdBy', 'name')
                .sort({ createdAt: -1 }).limit(15).lean().maxTimeMS(6000),
            Reward.find({ $or: [{ employeeId: targetEmployeeId }, { createdBy: targetUser?._id }] })
                .populate('createdBy', 'name')
                .sort({ createdAt: -1 }).limit(15).lean().maxTimeMS(6000),
            Fine.find({ $or: [{ "assignedEmployees.employeeId": targetEmployeeId }, { createdBy: targetUser?._id }] })
                .populate('createdBy', 'name')
                .sort({ createdAt: -1 }).limit(15).lean().maxTimeMS(6000),
            // Outgoing Assets (Assigned by me) — static model import avoids extra async hop during parallel reads.
            AssetItem.find({
                $or: [
                    { assignedBy: { $in: relevantIds } },
                    { createdBy: currentUser?._id },
                    { "pendingActionDetails.requestedBy": { $in: relevantIds } },
                ],
            })
                .sort({ createdAt: -1 })
                .limit(15)
                .lean()
                .maxTimeMS(6000),
        ];

        // Use allSettled so one slow/failed read (flaky Atlas node) does not
        // wipe out the entire dashboard. Fallback to empty array per slot.
        const settledInboxOutgoing = await Promise.allSettled([...inboxQueries, ...outgoingQueries]);
        settledInboxOutgoing.forEach((r, i) => {
            if (r.status === "rejected") {
                console.warn(`[getUserActivityStats] inbox/outgoing slot ${i} failed:`, r.reason?.message || r.reason);
            }
        });
        const settledValues = settledInboxOutgoing.map((r) => (r.status === "fulfilled" ? r.value : []));
        const [
            pendingProfiles, pendingNotices, pendingLoans, pendingRewards, pendingFines,
            myLoans, myRewards, myFines, myAssignedAssets
        ] = settledValues;

        const requestIdsForProfileDashLookup = new Set(pendingProfiles.map((p) => String(p._id)));
        if (manager?._id && manager.profileApprovalStatus === "submitted") {
            requestIdsForProfileDashLookup.add(String(manager._id));
        }

        let profileActivationDeletableActionIdByRequestId = new Map();
        if (requestIdsForProfileDashLookup.size > 0) {
            const oidList = [...requestIdsForProfileDashLookup]
                .filter((id) => mongoose.Types.ObjectId.isValid(id))
                .map((id) => new mongoose.Types.ObjectId(id));
            if (oidList.length > 0) {
                const paRows = await DashboardAction.find({
                    requestType: "Profile Activation",
                    status: { $in: ["Pending", "On Hold"] },
                    requestId: { $in: oidList },
                })
                    .select("_id requestId assignedTo")
                    .lean()
                    .maxTimeMS(5000);
                for (const r of paRows) {
                    const rid = r.requestId?.toString();
                    if (!rid) continue;
                    const assigneeOk = relevantIds.some(
                        (id) => id && r.assignedTo && id.toString() === r.assignedTo.toString(),
                    );
                    if (assigneeOk && !profileActivationDeletableActionIdByRequestId.has(rid)) {
                        profileActivationDeletableActionIdByRequestId.set(rid, r._id.toString());
                    }
                }
            }
        }

        // 5. Build Unified Activity List for "Pending" (Using DashboardAction)
        const activityList = [];
        const seenRequests = new Map(); // requestId -> status to track and deduplicate

        const normEmpId = (s) => (s || '').toString().toLowerCase().replace(/\s+/g, '');
        const targetEmpNorm = normEmpId(targetEmployeeId);

        dashboardPendingItems.forEach(item => {
            const reqIdStr = item.requestId?.toString();
            const viewerName = `${manager?.firstName || ''} ${manager?.lastName || ''}`.trim() || currentUser.name || currentUser.employeeId || '';

            // For Fines, try to use fineId for cleaner URLs
            let displayId = reqIdStr;
            if (item.requestType === 'Fine' || item.requestType === 'Group Fine Request') {
                const fine = pendingFines.find(f => f._id.toString() === reqIdStr);
                if (fine) displayId = fine.fineId;
            }

            // Scope correction:
            // - Asset creation approval is an "outgoing" request for the creator (subject employee)
            // - It remains "inbox" for assigned approvers (asset controller/admin)
            const isCreatorSideAssetApproval =
                item.requestType === 'Asset Approval' &&
                targetEmpNorm &&
                normEmpId(item.subjectEmployeeId) === targetEmpNorm;

            // Company activation: HR/approver row must stay "inbox" (To Action). Only the submitter's copy is "outgoing".
            let companyActivationViewerRole = null;
            if (item.requestType === 'Company Activation' && item.extra3) {
                try {
                    companyActivationViewerRole = JSON.parse(item.extra3).companyActivationViewerRole || null;
                } catch {
                    companyActivationViewerRole = null;
                }
            }
            let vehicleActivationViewerRole = null;
            if (
                (item.requestType === 'Vehicle Profile Activation' ||
                    item.requestType === 'Vehicle Profile Edit') &&
                item.extra3
            ) {
                try {
                    vehicleActivationViewerRole = JSON.parse(item.extra3).activationViewerRole || null;
                } catch {
                    vehicleActivationViewerRole = null;
                }
            }
            const isCompanyActivationRequesterCopy =
                item.requestType === 'Company Activation' &&
                companyActivationViewerRole === 'requester';

            // Submitter is notified only after HR acts (hold / reject), not at submit time.
            if (
                isCompanyActivationRequesterCopy &&
                String(item.status || '').toLowerCase() === 'pending'
            ) {
                return;
            }

            const isVehicleActivationRequesterCopy =
                (item.requestType === 'Vehicle Profile Activation' ||
                    item.requestType === 'Vehicle Profile Edit') &&
                (vehicleActivationViewerRole === 'submitter' ||
                    vehicleActivationViewerRole === 'requester');

            let assetCreationViewerRole = null;
            if (item.requestType === 'Asset Approval' && item.extra3) {
                try {
                    assetCreationViewerRole = JSON.parse(item.extra3).assetCreationViewerRole || null;
                } catch {
                    assetCreationViewerRole = null;
                }
            }
            const isAssetCreationCreatorCopy =
                item.requestType === 'Asset Approval' &&
                assetCreationViewerRole === 'creator';

            let handoverViewerRole = null;
            if (item.requestType === 'Asset Assignment' && item.extra3) {
                try {
                    handoverViewerRole = JSON.parse(item.extra3).handoverViewerRole || null;
                } catch {
                    handoverViewerRole = null;
                }
            }
            const isHandoverAssignerCopy =
                item.requestType === 'Asset Assignment' && handoverViewerRole === 'assigner';

            const assignedToViewer = dashboardRowAssignedToViewer(item);
            const scope = isHandoverAssignerCopy
                ? 'outgoing'
                : assignedToViewer ||
                    isCompanyActivationRequesterCopy ||
                    item.requestType === 'Company Document Not Renew' ||
                    item.requestType === 'Employee Document Not Renew'
                  ? 'inbox'
                  : isCreatorSideAssetApproval ||
                      isVehicleActivationRequesterCopy ||
                      isAssetCreationCreatorCopy
                    ? 'outgoing'
                    : 'inbox';

            activityList.push({
                id: displayId,
                actionId: item._id.toString(),
                type: item.requestType,
                requestedBy: item.requestedByName || item.subjectName || 'Unknown',
                requestedDate: item.requestedDate,
                createdAt: item.createdAt || null,
                actionedDate: null,
                status: 'Pending',
                extra1: item.extra1,
                extra2: item.extra2,
                extra3: item.extra3,
                lastResentAt: item.lastResentAt || null,
                subjectName: item.subjectName || '',
                targetEmployeeId: item.subjectEmployeeId?.toString(),
                scope,
            });
            if (reqIdStr) seenRequests.set(reqIdStr, 'Pending');
        });

        // Fallback when activation was submitted but DashboardAction sync is missing or assignee drifted.
        const submittedCompanies = await Company.find({ activationStatus: { $in: ["submitted", "hold"] } })
            .select("_id name companyId nickName activationSubmittedTo activationSubmittedBy activationStatus updatedAt createdAt")
            .lean()
            .maxTimeMS(6000);

        const companyIdsForWorkflows = submittedCompanies.map((c) => c._id);
        const companyWorkflows = companyIdsForWorkflows.length
            ? await CompanyWorkflow.find({ company: { $in: companyIdsForWorkflows } })
                  .select("company activationHold")
                  .lean()
                  .maxTimeMS(5000)
            : [];
        const holdMap = new Map(
            companyWorkflows.map((w) => [String(w.company), w.activationHold]),
        );

        submittedCompanies.forEach((co) => {
            const reqIdStr = String(co._id);
            if (seenRequests.has(reqIdStr)) return;

            const hold = holdMap.get(reqIdStr);
            const isOnHold =
                String(co.activationStatus || "").toLowerCase() === "hold" || Boolean(hold?.heldAt);

            const submittedToHr = co.activationSubmittedTo?.toString();
            const submittedBy = co.activationSubmittedBy?.toString();
            const isHrInbox =
                isCurrentHrHolder ||
                (submittedToHr &&
                    dashboardAssigneeMongoIds.some((id) => id && id.toString() === submittedToHr));
            const isSubmitterOutgoing =
                submittedBy &&
                dashboardAssigneeMongoIds.some((id) => id && id.toString() === submittedBy);

            if (isOnHold) {
                if (isSubmitterOutgoing) {
                    activityList.push({
                        id: reqIdStr,
                        type: "Company Activation",
                        requestedBy: co.name || "Company",
                        requestedDate: co.updatedAt || co.createdAt || null,
                        actionedDate: null,
                        status: "On Hold",
                        extra1: `[Company profile] Activation request placed on hold by HR`,
                        extra2: co.companyId || "",
                        extra3: JSON.stringify({
                            companyActivationViewerRole: "submitter",
                            activationSubject: "company",
                        }),
                        targetEmployeeId: co.companyId,
                        scope: "inbox",
                    });
                    seenRequests.set(reqIdStr, "On Hold");
                }
                return;
            }

            if (!isHrInbox) return;

            activityList.push({
                id: reqIdStr,
                type: "Company Activation",
                requestedBy: co.name || "Company",
                requestedDate: co.updatedAt || co.createdAt || null,
                actionedDate: null,
                status: "Pending",
                extra1: `[Company profile] Company submitted for activation review`,
                extra2: co.companyId || "",
                extra3: JSON.stringify({
                    companyActivationViewerRole: "approver",
                    activationSubject: "company",
                }),
                targetEmployeeId: co.companyId,
                scope: "inbox",
            });
            seenRequests.set(reqIdStr, "Pending");
        });

        // 5.1 Add Direct Inbox Items (De-duplicate with DashboardAction)
        pendingProfiles.forEach(p => {
            const reqIdStr = p._id.toString();
            if (!seenRequests.has(reqIdStr)) {
                const displayName = employeeProfileDisplayName(p);
                activityList.push({
                    id: p._id.toString(), type: 'Profile Activation', requestedBy: displayName,
                    requestedDate: latestProfileSubmitAt(p) || p.updatedAt || p.createdAt,
                    actionedDate: null, status: 'Pending',
                    extra1: buildProfileActivationPendingMessage({
                        employeeName: displayName,
                        employeeId: p.employeeId,
                        submittedBy: displayName,
                    }),
                    extra2: buildProfileActivationEntityLine(displayName, p.employeeId),
                    subjectName: displayName,
                    targetEmployeeId: p.employeeId,
                    scope: 'inbox',
                    actionId: profileActivationDeletableActionIdByRequestId.get(reqIdStr) || undefined,
                });
                seenRequests.set(reqIdStr, 'Pending');
            }
        });

        pendingNotices.forEach(p => {
            const reqIdStr = p._id.toString() + "_notice";
            if (!seenRequests.has(reqIdStr)) {
                activityList.push({
                    id: p._id, type: 'Notice Request', requestedBy: `${p.firstName} ${p.lastName}`,
                    requestedDate: p.noticeRequest.requestedAt, actionedDate: null, status: 'Pending',
                    extra1: p.noticeRequest.reason, extra2: p.noticeRequest.duration, targetEmployeeId: p.employeeId,
                    isNotice: true, scope: 'inbox'
                });
                seenRequests.set(reqIdStr, 'Pending');
            }
        });

        pendingLoans.forEach(l => {
            const reqIdStr = l._id.toString();
            if (seenRequests.has(reqIdStr)) return;
            const remaining =
                parseFloat(l.amount || 0) - parseFloat(l.paidAmount || 0);
            const status = String(l.approvalStatus || l.status || '');
            const awaitingPay =
                (status === 'Pending Payment to Employee' || status === 'Approved') &&
                remaining > 0.01;
            // Skip already-disbursed Approved leftovers
            if (status === 'Approved' && remaining <= 0.01) return;

            activityList.push({
                id: l._id.toString(),
                type: l.type || 'Loan/Advance',
                requestedBy: l.createdBy?.name || l.employeeName || 'Employee',
                requestedDate: l.createdAt,
                actionedDate: null,
                status: 'Pending',
                extra1: awaitingPay
                    ? `Pay to employee — ${l.type || 'Loan'} Approved`
                    : `AED ${l.amount}`,
                extra2: awaitingPay
                    ? `AED ${Number(l.amount || 0).toLocaleString()}`
                    : `${l.duration} Months`,
                targetEmployeeId: l.employeeId,
                scope: 'inbox',
            });
            seenRequests.set(reqIdStr, 'Pending');
        });

        pendingRewards.forEach(r => {
            const reqIdStr = r._id.toString();
            if (!seenRequests.has(reqIdStr)) {
                activityList.push({
                    id: r._id.toString(), type: 'Reward', requestedBy: r.createdBy?.name || r.employeeName,
                    requestedDate: r.createdAt, actionedDate: null, status: 'Pending',
                    extra1: r.rewardType, extra2: `AED ${r.amount}`, targetEmployeeId: r.employeeId,
                    scope: 'inbox'
                });
                seenRequests.set(reqIdStr, 'Pending');
            }
        });

        // Helper to fetch Company info ONLY for filtered fines to avoid N+1 issues
        const fineEmpIds = new Set();
        pendingFines.forEach(f => {
            if (f.assignedEmployees) f.assignedEmployees.forEach(ae => fineEmpIds.add(ae.employeeId));
        });

        // Batch fetch employee company details
        const fineEmployees = await EmployeeBasic.find(
            { employeeId: { $in: Array.from(fineEmpIds) } },
            { employeeId: 1, company: 1, companyId: 1 }
        ).lean().maxTimeMS(5000);
        const empCompanyMap = {};
        const uniqueCompanyIds = new Set();

        fineEmployees.forEach(e => {
            const cId = e.companyId || (e.company && e.company.toString()) || e.company;
            if (cId) {
                empCompanyMap[e.employeeId] = cId;
                uniqueCompanyIds.add(cId.toString());
            }
        });

        // Fetch Company Responsibilities
        const involvedCompanies = await Company.find(
            { _id: { $in: Array.from(uniqueCompanyIds) } },
            { responsibilities: 1 }
        ).lean().maxTimeMS(5000);
        const companyRespMap = {};
        involvedCompanies.forEach(c => {
            companyRespMap[c._id.toString()] = c.responsibilities || [];
        });

        // Get Current Manager's Company
        const myCompanyId = manager.companyId || (manager.company && manager.company.toString()) || manager.company;

        pendingFines.forEach(f => {
            const reqIdStr = f._id.toString();
            if (!seenRequests.has(reqIdStr)) {
                let isVisible = false;

                // 1. Direct Assignment (Standard)
                if (f.submittedTo && relevantIds.some(id => id.toString() === f.submittedTo.toString())) {
                    isVisible = true;
                }
                // 2. Role-based Visibility (Company Scoped & Designated)
                else {
                    const fEmpIds = f.assignedEmployees?.map(e => e.employeeId) || [];

                    // Identify the company this fine belongs to
                    let targetCompanyId = null;
                    const belongsToMyCompany = fEmpIds.some(eid => {
                        const cId = empCompanyMap[eid];
                        if (cId) targetCompanyId = cId;
                        return cId && myCompanyId && cId.toString() === myCompanyId.toString();
                    });

                    // Check Designated Responsibilities
                    let isDesignatedHR = false;
                    let isDesignatedAccounts = false;

                    if (targetCompanyId) {
                        const resps = companyRespMap[targetCompanyId.toString()] || [];
                        isDesignatedHR = resps.some(r =>
                            (r.category === 'hr' || r.category === 'human resource') &&
                            relevantIds.some(id => id.toString() === (r.empObjectId?.toString() || r.employeeObjectId?.toString()))
                        );
                        isDesignatedAccounts = resps.some(r =>
                            (r.category === 'accounts' || r.category === 'finance') &&
                            relevantIds.some(id => id.toString() === (r.empObjectId?.toString() || r.employeeObjectId?.toString()))
                        );
                    }

                    if (targetCompanyId) {
                        if (f.fineStatus === 'Pending HR') {
                            if (isDesignatedHR) isVisible = true;
                            else if ((belongsToMyCompany || isAdmin) && isHR) isVisible = true;
                        }
                        if (f.fineStatus === 'Pending Accounts') {
                            if (isDesignatedAccounts) isVisible = true;
                            else if ((belongsToMyCompany || isAdmin) && isAccounts) isVisible = true;
                        }
                        if (f.fineStatus === 'Pending Authorization') {
                            if ((belongsToMyCompany || isAdmin) && isCEO) isVisible = true;
                        }
                    }
                }

                if (isVisible) {
                    activityList.push({
                        id: f.fineId, type: 'Fine', requestedBy: f.createdBy?.name || f.assignedEmployees?.[0]?.employeeName || 'Employee',
                        requestedDate: f.createdAt, actionedDate: null, status: 'Pending',
                        extra1: f.category, extra2: `AED ${f.fineAmount}`,
                        targetEmployeeId: f.assignedEmployees?.[0]?.employeeId || targetCompanyId,
                        scope: 'inbox'
                    });
                    seenRequests.set(reqIdStr, 'Pending');
                }
            }
        });

        // 5.1.5 Mandatory card notifications — designated Flowchart HR only (live-active profiles below 100%).
        // Bulk-load the fields completion needs. getCompleteEmployee() per person also signed every file URL and stalled this response.
        if (isCurrentHrHolder) {
            try {
                const incompleteProfiles = await collectIncompleteMandatoryProfileItems();
                for (const item of incompleteProfiles) {
                    const notifId = `${item.id}_mandatory_cards_incomplete`;
                    if (seenRequests.has(notifId)) continue;
                    activityList.push(item);
                    seenRequests.set(notifId, 'Pending');
                }
            } catch (err) {
                console.error('[getUserActivityStats] Incomplete profile scan error:', err);
            }
        }

        // 5.2 Add "My Own Requests" to Activity List
        myLoans.forEach(l => {
            const reqIdStr = l._id.toString();
            if (!seenRequests.has(reqIdStr)) {
                const isCreatedByMe = l.createdBy && (l.createdBy._id || l.createdBy).toString() === currentUser._id.toString();
                const creatorName = (l.createdBy && l.createdBy.name) ? l.createdBy.name : 'System';

                activityList.push({
                    id: l._id, type: l.type || 'Loan/Advance', requestedBy: isCreatedByMe ? 'Me' : creatorName,
                    requestedDate: l.createdAt,
                    actionedDate: l.approvedDate || (l.status !== 'Pending' ? l.updatedAt : null),
                    status: ['Pending', 'Pending HR', 'Pending Accounts', 'Pending Authorization', 'Draft'].includes(l.status) ? 'Pending' : l.status,
                    extra1: `AED ${l.amount}`, extra2: `${l.duration} Months`,
                    targetEmployeeId: l.employeeId,
                    employeeId: targetEmployeeId,
                    scope: 'outgoing'
                });
                seenRequests.set(reqIdStr, 'Pending');
            }
        });

        myRewards.forEach(r => {
            const reqIdStr = r._id.toString();
            if (!seenRequests.has(reqIdStr)) {
                const isCreatedByMe = r.createdBy && (r.createdBy._id || r.createdBy).toString() === currentUser._id.toString();
                const creatorName = (r.createdBy && r.createdBy.name) ? r.createdBy.name : 'System';

                activityList.push({
                    id: r._id, type: 'Reward', requestedBy: isCreatedByMe ? 'Me' : creatorName,
                    requestedDate: r.createdAt,
                    actionedDate: r.approvedDate || (['Approved', 'Rejected', 'Cancelled'].includes(r.rewardStatus) ? r.updatedAt : null),
                    status: ['Pending', 'Pending HR', 'Pending Accounts', 'Pending Authorization', 'Draft'].includes(r.rewardStatus) ? 'Pending' : r.rewardStatus,
                    extra1: r.rewardType, extra2: `AED ${r.amount || 0}`,
                    targetEmployeeId: r.employeeId,
                    employeeId: targetEmployeeId,
                    scope: 'outgoing'
                });
                seenRequests.set(reqIdStr, 'Pending');
            }
        });

        myFines.forEach(f => {
            const reqIdStr = f._id.toString();
            if (!seenRequests.has(reqIdStr)) {
                const isCreatedByMe = f.createdBy && (f.createdBy._id || f.createdBy).toString() === currentUser._id.toString();
                const creatorName = (f.createdBy && f.createdBy.name) ? f.createdBy.name : 'System';

                activityList.push({
                    id: f.fineId, type: 'Fine', requestedBy: isCreatedByMe ? 'Me' : creatorName,
                    requestedDate: f.createdAt,
                    actionedDate: ['Approved', 'Rejected', 'Completed'].includes(f.fineStatus) ? f.updatedAt : null,
                    status: ['Pending', 'Pending HR', 'Pending Accounts', 'Pending Authorization', 'Draft'].includes(f.fineStatus) ? 'Pending' : f.fineStatus,
                    extra1: f.category, extra2: `AED ${f.fineAmount}`,
                    targetEmployeeId: targetEmployeeId,
                    employeeId: targetEmployeeId,
                    scope: 'outgoing'
                });
                seenRequests.set(reqIdStr, 'Pending');
            }
        });

        // 5.2.1 Add "My Assigned Assets" (Assigned by me)
        (myAssignedAssets || []).forEach(asset => {
            const reqIdStr = asset._id.toString();
            if (!seenRequests.has(reqIdStr)) {
                activityList.push({
                    id: asset._id.toString(),
                    type: 'Asset',
                    requestedBy: 'Me',
                    requestedDate: asset.createdAt,
                    actionedDate: asset.acceptanceStatus !== 'Pending' ? asset.updatedAt : null,
                    status: asset.acceptanceStatus === 'Pending' ? 'Pending' : asset.acceptanceStatus,
                    extra1: `${asset.assetId} - ${asset.name}`,
                    extra2: asset.assignmentType,
                    targetEmployeeId: asset.assignedTo?.toString(),
                    scope: 'outgoing'
                });
                seenRequests.set(reqIdStr, asset.acceptanceStatus);
            }
        });

        // 5c. Add "My Profile/Notice Requests"
        if (manager) {
            // Profile Activation Request
            if (manager.profileApprovalStatus && manager.profileApprovalStatus !== 'draft') {
                const p = manager;
                const reqIdStr = p._id.toString();
                if (!seenRequests.has(reqIdStr)) {
                    const latestStep = p.profileWorkflow && p.profileWorkflow.length > 0
                        ? p.profileWorkflow[p.profileWorkflow.length - 1]
                        : null;

                    const status = manager.profileApprovalStatus === 'active' ? 'Approved' :
                        manager.profileApprovalStatus === 'rejected' ? 'Rejected' : 'Pending';
                    const managerName = employeeProfileDisplayName(p);

                    activityList.push({
                        id: p._id, type: 'Profile Activation', requestedBy: 'Me',
                        requestedDate: latestStep ? latestStep.assignedAt : (p.createdAt || p.updatedAt),
                        actionedDate: (status === 'Approved' || status === 'Rejected') ? (latestStep?.actionedAt || p.updatedAt) : null,
                        status: status,
                        extra1: buildProfileActivationSubmittedOutcomeMessage({
                            employeeName: managerName,
                            employeeId: p.employeeId,
                            status,
                        }),
                        extra2: buildProfileActivationEntityLine(managerName, p.employeeId),
                        subjectName: managerName,
                        targetEmployeeId: p.employeeId,
                        employeeId: p.employeeId,
                        scope: 'outgoing',
                        actionId: profileActivationDeletableActionIdByRequestId.get(reqIdStr) || undefined,
                    });
                    seenRequests.set(reqIdStr, status);
                }
            }

            // Notice/Termination Request
            if (manager.noticeRequest && manager.noticeRequest.requestedAt) {
                const n = manager.noticeRequest;
                const reqIdStr = manager._id.toString() + "_notice"; // Use suffix since it uses same record ID
                if (!seenRequests.has(reqIdStr)) {
                    const status = ['Approved', 'Rejected'].includes(n.status) ? n.status : 'Pending';

                    activityList.push({
                        id: manager._id, type: 'Notice Request', requestedBy: 'Me',
                        requestedDate: n.requestedAt,
                        actionedDate: status !== 'Pending' ? n.actionedAt : null,
                        status: status,
                        extra1: n.reason, extra2: n.duration,
                        targetEmployeeId: manager.employeeId,
                        employeeId: manager.employeeId,
                        isNotice: true, // Helper for frontend
                        scope: 'outgoing'
                    });
                    seenRequests.set(reqIdStr, status);
                }
            }
        }

        // 5b. Profile activation outcomes assigned to this user (e.g. employee notified after HR approve/reject)
        profileActivationOutcomeItems.forEach((item) => {
            const reqIdStr = item.requestId?.toString();
            if (!reqIdStr) return;
            /** Outcome rows (On Hold / Approved / Rejected) are assigned to the activation submitter — not always the profile subject. */
            const isProfileActAssignee =
                dashboardAssigneeMongoIds.some(
                    (id) => id && item.assignedTo && id.toString() === item.assignedTo.toString(),
                ) ||
                (targetEmployeeId &&
                    item.assignedToEmpId &&
                    normEmpForAssignee(item.assignedToEmpId) === normEmpForAssignee(targetEmployeeId));
            const activityItem = {
                id: reqIdStr,
                actionId: item._id.toString(),
                type: 'Profile Activation',
                requestedBy: isProfileActAssignee ? 'Me' : item.subjectName || item.requestedByName || 'Employee',
                requestedDate: item.requestedDate,
                actionedDate: item.actionedDate || item.updatedAt,
                status: item.status,
                extra1: item.extra1 || item.subjectEmployeeId,
                extra2: item.extra2,
                extra3: item.extra3,
                subjectName: item.subjectName || '',
                targetEmployeeId: item.subjectEmployeeId?.toString(),
                employeeId: targetEmployeeId,
                scope: isProfileActAssignee ? 'inbox' : 'inbox',
            };

            const idx = activityList.findIndex((i) => {
                if (i.id?.toString() !== reqIdStr || i.type !== 'Profile Activation' || i.isNotice) return false;
                if (
                    activityItem.actionId &&
                    i.actionId &&
                    String(i.actionId) === String(activityItem.actionId)
                ) {
                    return true;
                }
                if (isProfileActAssignee) {
                    return i.scope === 'outgoing' || i.scope === 'inbox';
                }
                if (!isProfileActAssignee && i.scope !== 'outgoing') return true;
                return false;
            });
            if (idx !== -1) {
                const existing = activityList[idx];
                if (
                    item.status === 'On Hold' &&
                    isProfileActAssignee &&
                    existing.status === 'Pending' &&
                    existing.requestedBy === 'Me'
                ) {
                    activityList[idx] = { ...existing, ...activityItem };
                    return;
                }
                // If dashboard still had Pending but DashboardAction is already Approved/Rejected, prefer the outcome row
                // so the notification list and counts drop the finished task after HR action.
                // Do not replace a live Pending row with a *different* historical outcome document (same requestId, new cycle).
                if (existing.status === 'Pending' && ['Approved', 'Rejected'].includes(activityItem.status)) {
                    if (
                        existing.actionId &&
                        activityItem.actionId &&
                        String(existing.actionId) !== String(activityItem.actionId)
                    ) {
                        if (isProfileActAssignee && activityItem.scope === 'outgoing') {
                            activityList.push(activityItem);
                            seenRequests.set(reqIdStr, activityItem.status);
                        }
                        return;
                    }
                    activityList[idx] = { ...existing, ...activityItem };
                    seenRequests.set(reqIdStr, activityItem.status);
                    return;
                }
                activityList[idx] = { ...existing, ...activityItem };
            } else {
                activityList.push(activityItem);
                seenRequests.set(reqIdStr, item.status);
            }
        });

        companyActivationOutcomeItems.forEach((item) => {
            const reqIdStr = item.requestId?.toString();
            if (!reqIdStr) return;
            const isCompanyActSelf =
                dashboardAssigneeMongoIds.some(
                    (id) => id && item.assignedTo && id.toString() === item.assignedTo.toString(),
                ) ||
                (targetEmployeeId &&
                    item.assignedToEmpId &&
                    normEmpForAssignee(item.assignedToEmpId) === normEmpForAssignee(targetEmployeeId));
            const activityItem = {
                id: reqIdStr,
                actionId: item._id.toString(),
                type: 'Company Activation',
                requestedBy: isCompanyActSelf ? 'Me' : item.subjectName || item.requestedByName || 'Company',
                requestedDate: item.requestedDate,
                actionedDate: item.actionedDate || item.updatedAt,
                status: item.status,
                extra1: item.extra1 || item.subjectEmployeeId,
                extra2: item.extra2,
                extra3: item.extra3,
                targetEmployeeId: item.extra2 || item.subjectEmployeeId?.toString(),
                employeeId: targetEmployeeId,
                scope: isCompanyActSelf ? 'inbox' : 'inbox',
            };

            const idx = activityList.findIndex((i) => {
                if (i.id?.toString() !== reqIdStr || i.type !== 'Company Activation') return false;
                if (
                    activityItem.actionId &&
                    i.actionId &&
                    String(i.actionId) === String(activityItem.actionId)
                ) {
                    return true;
                }
                if (isCompanyActSelf) {
                    return i.scope === 'outgoing' || i.scope === 'inbox';
                }
                if (!isCompanyActSelf && i.scope !== 'outgoing') return true;
                return false;
            });
            if (idx !== -1) {
                const existing = activityList[idx];
                if (item.status === 'On Hold' && isCompanyActSelf && existing.status === 'Pending') {
                    // After resubmit, `clearCompanyActivationHoldDashboardRows` removes hold rows; if one remains
                    // or the list still has an older On Hold document, prefer the fresh Pending (newer requestedDate).
                    const pendingTs = new Date(existing.requestedDate || 0).getTime();
                    const holdTs = new Date(
                        item.actionedDate || item.updatedAt || item.requestedDate || 0,
                    ).getTime();
                    if (pendingTs >= holdTs) return;
                    activityList[idx] = { ...existing, ...activityItem };
                    return;
                }
                if (existing.status === 'Pending' && ['Approved', 'Rejected'].includes(activityItem.status)) {
                    if (
                        existing.actionId &&
                        activityItem.actionId &&
                        String(existing.actionId) !== String(activityItem.actionId)
                    ) {
                        if (isCompanyActSelf && activityItem.scope === 'outgoing') {
                            activityList.push(activityItem);
                            seenRequests.set(reqIdStr, activityItem.status);
                        }
                        return;
                    }
                    activityList[idx] = { ...existing, ...activityItem };
                    seenRequests.set(reqIdStr, activityItem.status);
                    return;
                }
                activityList[idx] = { ...existing, ...activityItem };
            } else {
                activityList.push(activityItem);
                seenRequests.set(reqIdStr, item.status);
            }
        });

        vehicleProfileActivationOutcomeItems.forEach((item) => {
            const reqIdStr = item.requestId?.toString();
            if (!reqIdStr) return;
            const isVehicleActSelf =
                dashboardAssigneeMongoIds.some(
                    (id) => id && item.assignedTo && id.toString() === item.assignedTo.toString(),
                ) ||
                (targetEmployeeId &&
                    item.assignedToEmpId &&
                    normEmpForAssignee(item.assignedToEmpId) === normEmpForAssignee(targetEmployeeId));
            const activityItem = {
                id: reqIdStr,
                actionId: item._id.toString(),
                type: item.requestType || 'Vehicle Profile Activation',
                requestedBy: isVehicleActSelf ? 'Me' : item.subjectName || item.requestedByName || 'Vehicle',
                requestedDate: item.requestedDate,
                actionedDate: item.actionedDate || item.updatedAt,
                status: item.status,
                extra1: item.extra1 || item.subjectEmployeeId,
                extra2: item.extra2,
                extra3: item.extra3,
                targetEmployeeId: item.subjectEmployeeId?.toString(),
                employeeId: targetEmployeeId,
                scope: isVehicleActSelf ? 'inbox' : 'inbox',
            };

            const idx = activityList.findIndex((i) => {
                if (i.id?.toString() !== reqIdStr || i.type !== activityItem.type) return false;
                if (
                    activityItem.actionId &&
                    i.actionId &&
                    String(i.actionId) === String(activityItem.actionId)
                ) {
                    return true;
                }
                if (isVehicleActSelf) {
                    return i.scope === 'outgoing' || i.scope === 'inbox';
                }
                if (!isVehicleActSelf && i.scope !== 'outgoing') return true;
                return false;
            });
            if (idx !== -1) {
                const existing = activityList[idx];
                if (item.status === 'On Hold' && isVehicleActSelf && existing.status === 'Pending') {
                    const pendingTs = new Date(existing.requestedDate || 0).getTime();
                    const holdTs = new Date(
                        item.actionedDate || item.updatedAt || item.requestedDate || 0,
                    ).getTime();
                    if (pendingTs >= holdTs) return;
                    activityList[idx] = { ...existing, ...activityItem };
                    return;
                }
                if (existing.status === 'Pending' && ['Approved', 'Rejected'].includes(activityItem.status)) {
                    if (
                        existing.actionId &&
                        activityItem.actionId &&
                        String(existing.actionId) !== String(activityItem.actionId)
                    ) {
                        if (isVehicleActSelf && activityItem.scope === 'outgoing') {
                            activityList.push(activityItem);
                            seenRequests.set(reqIdStr, activityItem.status);
                        }
                        return;
                    }
                    activityList[idx] = { ...existing, ...activityItem };
                    seenRequests.set(reqIdStr, activityItem.status);
                    return;
                }
                activityList[idx] = { ...existing, ...activityItem };
            } else {
                activityList.push(activityItem);
                seenRequests.set(reqIdStr, item.status);
            }
        });

        assetCreationOutcomeItems.forEach((item) => {
            const reqIdStr = item.requestId?.toString();
            if (!reqIdStr) return;
            const isAssetCreationSelf =
                dashboardAssigneeMongoIds.some(
                    (id) => id && item.assignedTo && id.toString() === item.assignedTo.toString(),
                ) ||
                (targetEmployeeId &&
                    item.assignedToEmpId &&
                    normEmpForAssignee(item.assignedToEmpId) === normEmpForAssignee(targetEmployeeId));
            const activityItem = {
                id: reqIdStr,
                actionId: item._id.toString(),
                type: 'Asset Approval',
                requestedBy: isAssetCreationSelf ? 'Me' : item.subjectName || item.requestedByName || 'Asset',
                requestedDate: item.requestedDate,
                actionedDate: item.actionedDate || item.updatedAt,
                status: item.status,
                extra1: item.extra1 || item.subjectEmployeeId,
                extra2: item.extra2,
                extra3: item.extra3,
                targetEmployeeId: item.subjectEmployeeId?.toString(),
                employeeId: targetEmployeeId,
                scope: isAssetCreationSelf ? 'outgoing' : 'inbox',
            };

            const idx = activityList.findIndex(
                (i) => i.id?.toString() === reqIdStr && i.type === 'Asset Approval',
            );
            if (idx !== -1) {
                const existing = activityList[idx];
                if (existing.status === 'Pending' && activityItem.status === 'Rejected') {
                    if (
                        existing.actionId &&
                        activityItem.actionId &&
                        String(existing.actionId) !== String(activityItem.actionId)
                    ) {
                        return;
                    }
                    activityList[idx] = { ...existing, ...activityItem };
                    seenRequests.set(reqIdStr, activityItem.status);
                    return;
                }
                activityList[idx] = { ...existing, ...activityItem };
            } else {
                activityList.push(activityItem);
                seenRequests.set(reqIdStr, item.status);
            }
        });

        if (process.env.DEBUG_USER_ACTIVITY_STATS === "1") {
            console.log("Stats Debug:", {
                mode: req.query.targetUserId ? "Manager View" : "Self View",
                currentUserId: currentUser._id,
                totalItems: activityList.length,
            });
        }

        // 6. Actioned History (Items this user approved/rejected)
        // Already calculated relevantIds above

        const ACTIONED_PROFILE_FIELDS = {
            _id: 1, employeeId: 1, firstName: 1, lastName: 1, profileWorkflow: 1, updatedAt: 1,
        };
        const ACTIONED_NOTICE_FIELDS = {
            _id: 1, employeeId: 1, firstName: 1, lastName: 1, noticeRequest: 1, updatedAt: 1,
        };

        // Actioned history reads run in parallel; allow any to fail without blanking the dashboard.
        const actionedHistorySettled = await Promise.allSettled([
            Loan.find({
                workflow: {
                    $elemMatch: {
                        $or: [
                            { assignedTo: { $in: relevantIds } },
                            ...(isCEO ? [{ role: 'CEO' }] : []),
                            ...(isHR ? [{ role: 'HR' }] : []),
                            ...(isAccounts ? [{ role: 'Accounts' }] : [])
                        ],
                        status: { $in: ['Approved', 'Rejected'] }
                    }
                }
            }).populate('createdBy', 'name').sort({ updatedAt: -1 }).limit(20).lean().maxTimeMS(6000),
            Reward.find({
                $or: [
                    {
                        workflow: {
                            $elemMatch: {
                                $or: [
                                    { assignedTo: { $in: relevantIds } },
                                    ...(isCEO ? [{ role: 'CEO' }] : [])
                                ],
                                status: { $in: ['Approved', 'Rejected'] }
                            }
                        }
                    },
                    ...(isCEO ? [{ approvedBy: { $in: relevantIds } }] : [])
                ]
            }).sort({ updatedAt: -1 }).limit(20).populate('createdBy', 'name').lean().maxTimeMS(6000),
            Fine.find({
                workflow: {
                    $elemMatch: {
                        $or: [
                            { assignedTo: { $in: relevantIds } },
                            ...(isCEO ? [{ role: 'CEO' }] : []),
                            ...(isHR ? [{ role: 'HR' }] : []),
                            ...(isAccounts ? [{ role: 'Accounts' }] : [])
                        ],
                        status: { $in: ['Approved', 'Rejected'] }
                    }
                }
            }).populate('createdBy', 'name').sort({ updatedAt: -1 }).limit(20).lean().maxTimeMS(6000),
            // 6b. GET ACTIONED PROFILES (History)
            EmployeeBasic.find({
                profileWorkflow: {
                    $elemMatch: {
                        assignedTo: { $in: relevantIds },
                        status: { $in: ['active', 'rejected'] }
                    }
                }
            }).select(ACTIONED_PROFILE_FIELDS).sort({ updatedAt: -1 }).limit(10).lean().maxTimeMS(6000),
            // Notice Workflow History
            EmployeeBasic.find({
                'noticeRequest.workflow': {
                    $elemMatch: {
                        assignedTo: { $in: relevantIds },
                        status: { $in: ['Approved', 'Rejected'] }
                    }
                }
            }).select(ACTIONED_NOTICE_FIELDS).sort({ 'noticeRequest.actionedAt': -1 }).limit(10).lean().maxTimeMS(6000),
            // 6c. ACTIONED ASSETS (History)
            DashboardAction.find({
                assignedTo: { $in: relevantIds },
                requestType: { $in: allAssetTypes },
                status: { $in: ['Approved', 'Rejected'] }
            }).sort({ actionedDate: -1, updatedAt: -1 }).limit(20).lean().maxTimeMS(6000),
        ]);
        actionedHistorySettled.forEach((r, i) => {
            if (r.status === "rejected") {
                console.warn(`[getUserActivityStats] actioned history slot ${i} failed:`, r.reason?.message || r.reason);
            }
        });
        const [
            myActionedLoans, myActionedRewards, myActionedFines,
            myActionedProfiles, myActionedNotices, myActionedAssetActions,
        ] = actionedHistorySettled.map((r) => (r.status === "fulfilled" ? r.value : []));

        // Process these history items
        // We add these ONLY if not already in the list as Pending. 
        // If already in as pending, we prefer the 'Approved/Rejected' status for the actioner.

        myActionedAssetActions.forEach(action => {
            const reqIdStr = action.requestId.toString();
            const activityItem = {
                id: action.requestId,
                type: 'Asset',
                requestedBy: action.requestedByName || action.subjectName || 'Unknown',
                requestedDate: action.requestedDate,
                actionedDate: action.actionedDate || action.updatedAt,
                status: action.status,
                extra1: action.extra1,
                extra2: action.extra2,
                extra3: action.extra3,
                targetEmployeeId: action.subjectEmployeeId,
                scope: 'inbox'
            };

            if (seenRequests.has(reqIdStr)) {
                const idx = activityList.findIndex(item => item.id.toString() === reqIdStr && item.type === 'Asset');
                if (idx !== -1) activityList[idx] = activityItem;
            } else {
                activityList.push(activityItem);
                seenRequests.set(reqIdStr, action.status);
            }
        });

        myActionedNotices.forEach(p => {
            const reqIdStr = p._id.toString() + "_notice";
            const myStep = p.noticeRequest?.workflow ? p.noticeRequest.workflow.find(w => w.assignedTo && w.assignedTo.toString() === manager._id.toString() && w.status !== 'Pending') : null;
            const status = myStep ? myStep.status : p.noticeRequest?.status;

            const activityItem = {
                id: p._id, type: 'Notice Request', requestedBy: `${p.firstName} ${p.lastName}`,
                requestedDate: myStep ? myStep.assignedAt : p.noticeRequest?.requestedAt,
                actionedDate: myStep ? myStep.actionedAt : (p.noticeRequest?.actionedAt || p.updatedAt),
                status: status,
                extra1: `Actioned: ${status}`,
                extra2: p.noticeRequest?.reason,
                targetEmployeeId: p.employeeId,
                isNotice: true,
                scope: 'inbox'
            };

            if (seenRequests.has(reqIdStr)) {
                // Update existing instead of adding new
                const idx = activityList.findIndex(item => (item.id.toString() + (item.isNotice ? "_notice" : "")) === reqIdStr);
                if (idx !== -1) activityList[idx] = activityItem;
            } else {
                activityList.push(activityItem);
                seenRequests.set(reqIdStr, status);
            }
        });

        myActionedLoans.forEach(l => {
            const reqIdStr = l._id.toString();
            const myStep = l.workflow ? l.workflow.find(w => w.assignedTo && relevantIds.some(id => id.toString() === w.assignedTo.toString()) && ['Approved', 'Rejected'].includes(w.status)) : null;
            const status = (myStep?.status === 'Rejected' || l.status === 'Rejected') ? 'Rejected' : 'Approved';

            const activityItem = {
                id: l._id, type: l.type, requestedBy: l.createdBy?.name || l.employeeName || 'Employee',
                requestedDate: l.createdAt,
                actionedDate: myStep ? myStep.actionedAt : (l.approvedDate || l.updatedAt),
                status: status,
                extra1: `Actioned: ${status}`,
                extra2: `AED ${l.amount}`,
                targetEmployeeId: l.employeeId,
                scope: 'inbox'
            };

            if (seenRequests.has(reqIdStr)) {
                const idx = activityList.findIndex(item => item.id.toString() === reqIdStr && !item.isNotice);
                if (idx !== -1) activityList[idx] = activityItem;
            } else {
                activityList.push(activityItem);
                seenRequests.set(reqIdStr, status);
            }
        });

        myActionedRewards.forEach(r => {
            const reqIdStr = r._id.toString();
            const myStep = r.workflow ? r.workflow.find(w =>
                (['Approved', 'Rejected'].includes(w.status)) &&
                (
                    (w.assignedTo && relevantIds.some(id => id.toString() === w.assignedTo.toString())) ||
                    (isCEO && w.role === 'CEO')
                )
            ) : null;

            const isApprovedByMe = isCEO && r.approvedBy && relevantIds.some(id => id.toString() === r.approvedBy.toString());
            if (!myStep && !isApprovedByMe) return;

            const status = (myStep?.status === 'Rejected' || r.rewardStatus === 'Rejected') ? 'Rejected' : 'Approved';
            const activityItem = {
                id: r._id, type: 'Reward', requestedBy: r.createdBy?.name || r.employeeName || 'Employee',
                requestedDate: r.createdAt,
                actionedDate: myStep ? myStep.actionedAt : (r.approvedDate || r.updatedAt),
                status: status,
                extra1: `Actioned: ${status}`,
                extra2: `AED ${r.amount || 0}`,
                targetEmployeeId: r.employeeId,
                scope: 'inbox'
            };

            if (seenRequests.has(reqIdStr)) {
                const idx = activityList.findIndex(item => item.id.toString() === reqIdStr && !item.isNotice);
                if (idx !== -1) activityList[idx] = activityItem;
            } else {
                activityList.push(activityItem);
                seenRequests.set(reqIdStr, status);
            }
        });

        myActionedFines.forEach(f => {
            const reqIdStr = f._id.toString();
            const myEntry = f.workflow ? f.workflow.find(w =>
                (['Approved', 'Rejected'].includes(w.status)) &&
                (
                    (w.assignedTo && relevantIds.some(id => id.toString() === w.assignedTo.toString())) ||
                    (isCEO && w.role === 'CEO') ||
                    (isHR && w.role === 'HR') ||
                    (isAccounts && w.role === 'Accounts')
                )
            ) : null;

            const assignedList = f.assignedEmployees || [];
            const legacyEntry = assignedList.find(e => relevantIds.some(id => id.toString() === e.approvedBy?.toString()));

            const status = (myEntry?.status === 'Rejected' || legacyEntry?.approvalStatus === 'Rejected') ? 'Rejected' : 'Approved';
            const activityItem = {
                id: f._id, type: 'Fine', requestedBy: f.createdBy?.name || legacyEntry?.employeeName || 'Employee',
                requestedDate: f.createdAt,
                actionedDate: myEntry ? myEntry.actionedAt : (legacyEntry?.approvedAt || f.updatedAt),
                status: status,
                extra1: `Actioned: Verified`,
                extra2: `AED ${f.fineAmount}`,
                targetEmployeeId: legacyEntry?.employeeId,
                scope: 'inbox'
            };

            if (seenRequests.has(reqIdStr)) {
                const idx = activityList.findIndex(item => item.id.toString() === reqIdStr && !item.isNotice);
                if (idx !== -1) activityList[idx] = activityItem;
            } else {
                activityList.push(activityItem);
                seenRequests.set(reqIdStr, status);
            }
        });

        myActionedProfiles.forEach(p => {
            const reqIdStr = p._id.toString();
            const mySteps = p.profileWorkflow ? p.profileWorkflow.filter(w =>
                w.assignedTo && relevantIds.some(id => id.toString() === w.assignedTo.toString()) &&
                ['active', 'rejected'].includes(w.status)
            ) : [];

            mySteps.forEach(step => {
                const status = step.status === 'active' ? 'Approved' : 'Rejected';
                const displayName = employeeProfileDisplayName(p);
                const activityItem = {
                    id: p._id, type: 'Profile Activation', requestedBy: displayName,
                    requestedDate: step.assignedAt,
                    actionedDate: step.actionedAt || p.updatedAt,
                    status: status,
                    extra1:
                        status === 'Approved'
                            ? buildProfileActivationApprovedMessage({
                                  employeeName: displayName,
                                  employeeId: p.employeeId,
                              })
                            : buildProfileActivationRejectedMessage({
                                  employeeName: displayName,
                                  employeeId: p.employeeId,
                              }),
                    extra2: buildProfileActivationEntityLine(displayName, p.employeeId),
                    targetEmployeeId: p.employeeId,
                    scope: 'inbox'
                };

                // Since one profile can have multiple steps, we only add/update once
                if (seenRequests.has(reqIdStr)) {
                    const idx = activityList.findIndex(item => item.id.toString() === reqIdStr && !item.isNotice);
                    if (idx !== -1) {
                        const existing = activityList[idx];
                        // If the request is currently pending again, keep that live item visible for HR action.
                        if (existing.status === 'Pending' && ['Approved', 'Rejected'].includes(activityItem.status)) {
                            return;
                        }
                        activityList[idx] = activityItem;
                    }
                } else {
                    activityList.push(activityItem);
                    seenRequests.set(reqIdStr, status);
                }
            });
        });

        const timedActivityList = await applyCompanyActivationSubmitTimes(
            await applyProfileActivationSubmitTimes(activityList),
        );
        const finalActivityList = await filterStaleEmployeeActivationInboxItems(
            await filterCompletedCompanyActivationItems(timedActivityList),
        );
        const deletedNoticeKeys = await listDeletedNoticeKeys();
        const deletedNoticeSet = new Set(deletedNoticeKeys);
        const visibleActivityList = finalActivityList.filter((item) => {
            const keys = noticeKeysForRecord(item);
            return !keys.some((key) => deletedNoticeSet.has(key));
        });

        // Final counts
        const pendingCount = visibleActivityList.filter(i => i.status === 'Pending').length;
        const approvedCount = visibleActivityList.filter(i => i.status === 'Approved').length;
        const rejectedCount = visibleActivityList.filter(i => (i.status === 'Rejected' || i.status === 'rejected')).length;

        res.status(200).json({
            pending: pendingCount,
            approved: approvedCount,
            rejected: rejectedCount,
            total: visibleActivityList.length,
            flowchartHrEmployeeObjectId: flowchartHrEmp?._id ? String(flowchartHrEmp._id) : null,
            deletedNoticeKeys,
            items: visibleActivityList.sort((a, b) => {
                const dateA = new Date(a.actionedDate || a.requestedDate || 0);
                const dateB = new Date(b.actionedDate || b.requestedDate || 0);
                return dateB - dateA;
            })
        });

    } catch (error) {
        console.error("Management Activity Stats Error:", error);
        res.status(500).json({ message: "Failed to fetch dashboard activity" });
    }
};

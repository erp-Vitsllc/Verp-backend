import EmployeeBasic from '../models/EmployeeBasic.js';
import EmployeeDrivingLicense from '../models/EmployeeDrivingLicense.js';
import User from '../models/User.js';
import DashboardAction from '../models/DashboardAction.js';
import Flowchart from '../models/Flowchart.js';
import AssetHistory from '../models/AssetHistory.js';
import AssetItem from '../models/AssetItem.js';
import { ensureOpenNoticeTasks } from './ensureOpenNoticeTasks.js';
import { getDepartmentHOD } from './getDepartmentHOD.js';
import { resolveAssetControllerEmployee, getResolvedFleetHrEmployee } from './assetApprovalHelpers.js';
import { emailFrontendUrl } from './resolveFrontendBaseUrl.js';
import { sendAssetAssignmentEmail } from './sendAssetAssignmentEmail.js';
import { sendAssetResponseEmail } from './sendAssetResponseEmail.js';
import { VEHICLE_HANDOVER_EMAILS_ENABLED } from './vehicleHandoverEmailGate.js';
import nodemailer from 'nodemailer';
import { pickEffectiveEmail } from './resolveEmployeeEmail.js';
import { normalizeS3Key } from './s3Upload.js';
import { handoverRequiresHrApproval } from './vehicleAccessoriesListSync.js';
import { canLoginThroughAnyChannel, loadLoginThroughForCheck } from './loginThrough.js';
import { assignmentInboxFieldsForActor } from './assignmentRequestNotice.js';

export const HANDOVER_FLOW_STAGES = {
    TARGET: 'target',
    HOD: 'hod',
    HR: 'hr',
    /** @deprecated use HR — kept for in-flight records */
    MANAGEMENT: 'management',
};

export function formatEmployeeDisplayName(emp) {
    if (!emp) return '';
    if (typeof emp === 'string') return emp.trim();
    const name = `${emp.firstName || ''} ${emp.lastName || ''}`.trim();
    return name || String(emp.employeeId || '').trim();
}

export function formatHandoverPersonDisplayLabel(person) {
    const name = formatEmployeeDisplayName(person);
    const empId = String(person?.employeeId || '').trim();
    if (name && empId) return `${name} (${empId})`;
    return name || empId || '—';
}

/** Name shown on fleet pending badges — assignee when they can self-acknowledge, else admin officer. */
export function buildHandoverFlowPendingActorName(assignee, fleetActor) {
    if (!fleetActor) {
        return formatHandoverPersonDisplayLabel(assignee) || '';
    }
    if (fleetActor.assigneeCanSelfAcknowledge) {
        return (
            formatHandoverPersonDisplayLabel(assignee) ||
            formatHandoverPersonDisplayLabel(fleetActor.actorDoc) ||
            ''
        );
    }
    return formatHandoverPersonDisplayLabel(fleetActor.actorDoc) || 'Admin Officer';
}

/** Frozen table labels — do not derive from live asset after creation. */
export function buildFleetHandoverDisplayLabels({
    workflowMeta = null,
    assigner = null,
    assignee = null,
    previousAssignee = null,
    adminOfficer = null,
    isInspection = false,
    isReinspection: _isReinspection = false,
    isReturn = false,
}) {
    if (isReturn) {
        const returningEmp = previousAssignee || assignee;
        const adminLabel =
            workflowMeta?.stages?.target?.actorName ||
            formatHandoverPersonDisplayLabel(adminOfficer) ||
            '—';
        return {
            handoverByDisplay: formatHandoverPersonDisplayLabel(returningEmp) || '—',
            handoverToDisplay: adminLabel,
        };
    }
    const adminLabel =
        formatHandoverPersonDisplayLabel(adminOfficer) ||
        workflowMeta?.stages?.assigner?.actorName ||
        formatHandoverPersonDisplayLabel(assigner) ||
        '—';
    // From = who holds the vehicle now: assigned employee, else Admin Officer.
    const handoverByDisplay = previousAssignee
        ? formatHandoverPersonDisplayLabel(previousAssignee) || '—'
        : adminLabel;

    if (isInspection) {
        const custodian = previousAssignee || adminOfficer || assignee;
        return {
            handoverByDisplay,
            handoverToDisplay: formatHandoverPersonDisplayLabel(custodian) || '—',
        };
    }

    // Assign / reassign: To = future assignee. Return already handled above.
    const fromPool = Boolean(workflowMeta?.wasAssignedFromPool) || !previousAssignee;
    return {
        handoverByDisplay: fromPool ? adminLabel : handoverByDisplay,
        handoverToDisplay: formatHandoverPersonDisplayLabel(assignee) || '—',
    };
}

const HANDOVER_HISTORY_IMMUTABLE_DETAIL_KEYS = [
    'handoverByDisplay',
    'handoverToDisplay',
    'vehicleHandoverWorkflow',
    'handoverKind',
    'handoverLifecycleStatus',
    'handoverTargetAcceptedAt',
    'handoverHrApprovedAt',
    'hrApprovalSkipped',
    'firstInspection',
    'reinspection',
    'inspectionFormStatus',
    'inspectionReview',
    'reportsCopiedFromPreviousAssignment',
    'bodyConditionReport',
    'bodyCondition',
    'bodyConditionCompleted',
    'pendingServicePhotoReview',
];

export function preserveHandoverHistoryImmutableDetails(existingDetails = {}, mergedDetails = {}) {
    const next = { ...mergedDetails };
    for (const key of HANDOVER_HISTORY_IMMUTABLE_DETAIL_KEYS) {
        if (existingDetails[key] !== undefined && existingDetails[key] !== null) {
            next[key] = existingDetails[key];
        }
    }
    return next;
}

export const VEHICLE_RETURN_HANDOVER_KIND = 'vehicle_return';

export function isReturnHandoverHistoryRecord(record) {
    if (!record) return false;
    if (String(record?.details?.handoverKind || '').trim() === VEHICLE_RETURN_HANDOVER_KIND) {
        return true;
    }
    return String(record?.action || '').trim() === 'Returned' &&
        !!record?.details?.vehicleHandoverWorkflow &&
        !record?.details?.handoverKind;
}

export function buildReturnHandoverWorkflowMeta({ adminOfficer, requester, prevAssignee, assignDate = new Date() }) {
    const adminName = formatEmployeeDisplayName(adminOfficer);
    return {
        handoverKind: VEHICLE_RETURN_HANDOVER_KIND,
        assigneeCanSelfAcknowledge: false,
        assignerUsesAdminOfficer: true,
        prevAssigneeId: prevAssignee?._id?.toString?.() || '',
        stages: {
            assigner: {
                actorName: '—',
                actorId: requester?._id?.toString?.() || '',
                actorEmployeeId: String(requester?.employeeId || '').trim(),
                date: assignDate,
            },
            target: {
                actorName: adminName,
                actorId: adminOfficer?._id?.toString?.() || '',
                actorEmployeeId: String(adminOfficer?.employeeId || '').trim(),
                date: null,
            },
            hod: { actorName: null, date: null },
            hr: { actorName: null, date: null },
        },
    };
}

export function buildInitialHandoverWorkflowMeta({
    assigneeCanSelfAcknowledge,
    assigner,
    assignee,
    firstActorDoc,
    assignerActorDoc = null,
    wasAssignedFromPool = false,
    previousAssignee = null,
    assignDate = new Date(),
}) {
    const assignerStageDoc = assignerActorDoc || assigner;
    const assignerName = formatEmployeeDisplayName(assignerStageDoc);
    const assigneeName = formatEmployeeDisplayName(assignee);
    const targetStageDoc = assigneeCanSelfAcknowledge ? assignee : firstActorDoc;
    const targetStageName = formatEmployeeDisplayName(targetStageDoc) || assigneeName;

    return {
        assigneeCanSelfAcknowledge: !!assigneeCanSelfAcknowledge,
        assignerUsesAdminOfficer: Boolean(
            assignerStageDoc &&
                assigner &&
                String(assignerStageDoc._id || assignerStageDoc) !== String(assigner._id || assigner),
        ),
        wasAssignedFromPool: !!wasAssignedFromPool,
        ...(previousAssignee?._id
            ? {
                  previousAssigneeId: previousAssignee._id.toString(),
                  previousAssigneeName: formatEmployeeDisplayName(previousAssignee),
                  previousAssigneeEmployeeId: String(previousAssignee.employeeId || '').trim(),
              }
            : {}),
        stages: {
            assigner: {
                actorName: assignerName,
                actorId: assignerStageDoc?._id?.toString?.() || '',
                date: assignDate,
            },
            target: {
                actorName: targetStageName,
                actorId: targetStageDoc?._id?.toString?.() || '',
                date: null,
            },
            hod: { actorName: null, date: null },
            hr: { actorName: null, date: null },
        },
    };
}

/** Attach digital signatures to workflow stage actors for PDF / handover views. */
export async function enrichHandoverWorkflowActorSignatures(recordObj, signFileUrl) {
    const workflow = recordObj?.details?.vehicleHandoverWorkflow;
    if (!workflow?.stages || typeof workflow.stages !== 'object') return recordObj;

    const stages = { ...workflow.stages };
    const stageKeys = ['assigner', 'target', 'hod', 'hr', 'management'];

    const resolveActorEmployee = async (stage) => {
        const actorId = String(stage?.actorId || '').trim();
        if (actorId) {
            const byId = await EmployeeBasic.findById(actorId).select('signature employeeId').lean();
            if (byId) return byId;
        }
        const empCode = String(stage?.actorEmployeeId || '').trim();
        if (!empCode) return null;
        const escapeRegExp = (v) => String(v).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        return EmployeeBasic.findOne({
            employeeId: {
                $regex: new RegExp(`^${escapeRegExp(empCode).replace(/\s+/g, '\\s*')}$`, 'i'),
            },
        })
            .select('signature employeeId')
            .lean();
    };

    await Promise.all(
        stageKeys.map(async (key) => {
            const stage = stages[key];
            if (!stage) return;

            try {
                const emp = await resolveActorEmployee(stage);
                if (!emp?.signature) return;

                const raw = emp.signature;
                const actorSignature = {
                    ...(typeof raw === 'object' && raw ? raw : {}),
                };
                const keyOrUrl = String(
                    actorSignature.publicId || actorSignature.url || actorSignature.path || '',
                ).trim();
                if (!keyOrUrl) return;

                if (typeof signFileUrl === 'function') {
                    const signed = await signFileUrl(keyOrUrl);
                    if (signed) {
                        actorSignature.url = signed;
                        if (!actorSignature.publicId && !/^https?:\/\//i.test(keyOrUrl) && !keyOrUrl.startsWith('data:')) {
                            actorSignature.publicId = keyOrUrl;
                        }
                    } else if (!actorSignature.url) {
                        actorSignature.url = keyOrUrl.startsWith('http') || keyOrUrl.startsWith('data:')
                            ? keyOrUrl
                            : '';
                    }
                } else if (!actorSignature.url) {
                    actorSignature.url = keyOrUrl;
                }

                if (!actorSignature.url && !actorSignature.publicId && !actorSignature.data) return;

                stages[key] = {
                    ...stage,
                    actorId: stage.actorId || emp._id?.toString?.() || '',
                    actorEmployeeId:
                        stage.actorEmployeeId || String(emp.employeeId || '').trim() || '',
                    actorSignature,
                };
            } catch {
                /* non-fatal */
            }
        }),
    );

    recordObj.details = {
        ...(recordObj.details && typeof recordObj.details === 'object' ? recordObj.details : {}),
        vehicleHandoverWorkflow: {
            ...workflow,
            stages,
        },
    };

    return recordObj;
}

/** Sign receiver-assessment and body-condition photos before API responses. */
export async function signHandoverAssessmentMediaInDetails(details, signFileUrl) {
    if (!details || typeof details !== 'object' || typeof signFileUrl !== 'function') return details;

    const signPhotoValue = async (photo) => {
        if (photo == null || photo === '') return photo;

        if (typeof photo === 'string') {
            const trimmed = photo.trim();
            if (!trimmed) return photo;
            if (trimmed.startsWith('data:')) return trimmed;

            const storageKey = normalizeS3Key(trimmed);
            if (storageKey) {
                const signed = await signFileUrl(storageKey);
                return signed || trimmed;
            }
            if (trimmed.startsWith('http')) return trimmed;

            const signed = await signFileUrl(trimmed);
            return signed || trimmed;
        }

        if (typeof photo === 'object' && !Array.isArray(photo)) {
            const next = { ...photo };
            const ref = next.publicId || next.url || next.path;
            if (ref) {
                const storageKey = normalizeS3Key(String(ref));
                if (storageKey) {
                    const signed = await signFileUrl(storageKey);
                    if (signed) next.url = signed;
                } else if (typeof next.url === 'string' && next.url.trim().startsWith('http')) {
                    return next;
                }
            }
            return next;
        }

        return photo;
    };

    const signPhotoMap = async (map) => {
        if (!map || typeof map !== 'object') return map;
        const next = { ...map };
        await Promise.all(
            Object.keys(next).map(async (key) => {
                const row = next[key];
                if (!row || typeof row !== 'object' || !('photo' in row)) return;
                next[key] = { ...row, photo: await signPhotoValue(row.photo) };
            }),
        );
        return next;
    };

    if (details.receiverAssessment) {
        details.receiverAssessment = await signPhotoMap(details.receiverAssessment);
    }
    if (details.vehicleAssessmentReportByReceiver) {
        details.vehicleAssessmentReportByReceiver = await signPhotoMap(details.vehicleAssessmentReportByReceiver);
    }
    if (details.bodyConditionReport) {
        details.bodyConditionReport = await signPhotoMap(details.bodyConditionReport);
    }
    if (details.bodyCondition) {
        details.bodyCondition = await signPhotoMap(details.bodyCondition);
    }

    return details;
}

export async function persistHandoverWorkflowMeta(historyId, workflowMeta) {
    if (!historyId || !workflowMeta) return;
    const record = await AssetHistory.findById(historyId).select('details').lean();
    if (!record) return;

    await AssetHistory.findByIdAndUpdate(historyId, {
        $set: {
            details: {
                ...(record.details && typeof record.details === 'object' ? record.details : {}),
                vehicleHandoverWorkflow: workflowMeta,
            },
        },
    });
}

export async function recordHandoverStageApproval(historyId, stageKey, actor, approvedAt = new Date()) {
    if (!historyId || !stageKey || !actor) return;

    const record = await AssetHistory.findById(historyId).select('details').lean();
    if (!record) return;

    const existing =
        record.details?.vehicleHandoverWorkflow && typeof record.details.vehicleHandoverWorkflow === 'object'
            ? record.details.vehicleHandoverWorkflow
            : { stages: {} };

    const stages = { ...(existing.stages || {}) };
    stages[stageKey] = {
        actorName: formatEmployeeDisplayName(actor),
        actorId: actor._id?.toString?.() || '',
        date: approvedAt,
    };

    await persistHandoverWorkflowMeta(historyId, {
        ...existing,
        stages,
    });
}

/** Update the original Assigned handover row — do not create a second history entry. */
export const HANDOVER_LIFECYCLE = {
    PENDING: 'pending',
    ACCEPTED: 'accepted',
    APPROVED: 'approved',
    REJECTED: 'rejected',
};

export async function markHandoverLifecycleOnHistory(historyId, lifecycle, extraFields = {}) {
    if (!historyId || !lifecycle) return;
    const patch = {
        'details.handoverLifecycleStatus': lifecycle,
        ...extraFields,
    };
    await AssetHistory.findByIdAndUpdate(historyId, { $set: patch });
}

export async function resolvePreviousHandoverAssignee(assetId, currentHistoryId) {
    if (!assetId) return null;
    const current = currentHistoryId
        ? await AssetHistory.findById(currentHistoryId).select('createdAt date').lean()
        : null;
    const beforeDate = current?.createdAt || current?.date;

    const filter = {
        assetId,
        action: { $in: ['Assigned', 'Accepted'] },
        assignedTo: { $ne: null },
        'details.handoverKind': { $ne: 'vehicle_inspection' },
        'details.firstInspection': { $ne: true },
    };
    if (currentHistoryId) filter._id = { $ne: currentHistoryId };
    if (beforeDate) filter.createdAt = { $lt: beforeDate };

    const row = await AssetHistory.findOne(filter)
        .sort({ createdAt: -1 })
        .select('assignedTo')
        .lean();
    if (!row?.assignedTo) return null;
    return EmployeeBasic.findById(row.assignedTo)
        .select('firstName lastName employeeId companyEmail workEmail personalEmail email')
        .lean();
}

export async function updateFleetHandoverHistoryRecord({
    historyId,
    action,
    performedBy,
    comments,
    snapshotItem = null,
    detailsPatch = {},
}) {
    if (!historyId) return null;

    const existing = await AssetHistory.findById(historyId);
    if (!existing) return null;

    // Do not copy the asset document into this history row. The handover record
    // already holds the reports; merging the vehicle rewrote photo and service
    // blobs on every Approve and made the request wait on a huge save.
    void snapshotItem;

    const mergedDetails = preserveHandoverHistoryImmutableDetails(
        existing.details && typeof existing.details === 'object' ? existing.details : {},
        {
            ...(existing.details && typeof existing.details === 'object' ? existing.details : {}),
            ...detailsPatch,
        },
    );

    if (action === 'Accepted') {
        mergedDetails.acceptanceStatus = 'Accepted';
        mergedDetails.handoverLifecycleStatus = HANDOVER_LIFECYCLE.APPROVED;
        mergedDetails.handoverHrApprovedAt = new Date();
    } else if (action === 'Rejected') {
        mergedDetails.acceptanceStatus = 'Rejected';
        mergedDetails.handoverLifecycleStatus = HANDOVER_LIFECYCLE.REJECTED;
    }

    existing.action = action;
    existing.performedBy = performedBy;
    if (comments !== undefined && comments !== null) {
        existing.comments = comments;
    }
    existing.details = mergedDetails;
    existing.markModified('details');
    await existing.save();

    return existing;
}

export function resolveFleetHandoverHistoryId(handoverFlow, historyRecord = null) {
    return (
        handoverFlow?.historyId ||
        historyRecord?._id?.toString?.() ||
        (historyRecord?._id ? String(historyRecord._id) : null)
    );
}

const RECEIVER_ASSESSMENT_KEYS = [
    'spareTyre',
    'toolsKit',
    'scissorJack',
    'firstAidKit',
    'fireExtinguisher',
];

const BODY_CONDITION_KEYS = [
    'frontView',
    'backView',
    'frontRightCorner',
    'backRightCorner',
    'frontLeftCorner',
    'backLeftCorner',
    'frontRightDoor',
    'backRightDoor',
    'frontLeftDoor',
    'backLeftDoor',
    'frontInsideView',
    'backInsideView',
    'frontDashBoard',
    'carTopView',
];

function hasDrivingLicenseCard(details) {
    if (!details || typeof details !== 'object') return false;
    if (!String(details.number || '').trim()) return false;
    const document = details.document;
    return Boolean(
        document?.url ||
            document?.data ||
            document?.publicId ||
            (typeof document === 'string' && document.trim()),
    );
}

function hasPhotoValue(photo) {
    if (!photo) return false;
    if (typeof photo === 'string') return !!String(photo).trim();
    if (typeof photo === 'object') {
        return Boolean(photo.url || photo.publicId || photo.data || photo.path);
    }
    return false;
}

export async function employeeHasDrivingLicense(employeeId) {
    if (!employeeId) return false;
    const row = await EmployeeDrivingLicense.findOne({ employeeId: String(employeeId) })
        .select('drivingLicenceDetails')
        .lean();
    return hasDrivingLicenseCard(row?.drivingLicenceDetails);
}

/** Profile driving-license start (issue) date for Hand Over To / assignee. */
export async function getEmployeeDrivingLicenseIssueDate(employeeId) {
    if (!employeeId) return null;
    const row = await EmployeeDrivingLicense.findOne({ employeeId: String(employeeId) })
        .select('drivingLicenceDetails.issueDate')
        .lean();
    return row?.drivingLicenceDetails?.issueDate || null;
}

/**
 * Attach profile `drivingLicenceDetails.issueDate` onto populated `assignedTo`
 * so handover UI can compute Driving License Age (issue date → today).
 */
export async function attachAssigneeDrivingLicenseIssueDate(assignedTo) {
    if (!assignedTo || typeof assignedTo !== 'object') return assignedTo;
    if (assignedTo.drivingLicenceDetails?.issueDate || assignedTo.drivingLicenseDetails?.issueDate) {
        return assignedTo;
    }
    const employeeId = assignedTo.employeeId;
    if (!employeeId) return assignedTo;
    const issueDate = await getEmployeeDrivingLicenseIssueDate(employeeId);
    if (!issueDate) return assignedTo;
    assignedTo.drivingLicenceDetails = {
        ...(assignedTo.drivingLicenceDetails && typeof assignedTo.drivingLicenceDetails === 'object'
            ? assignedTo.drivingLicenceDetails
            : {}),
        issueDate,
    };
    return assignedTo;
}

/** Batch-attach license issue dates for handover history list rows. */
export async function attachAssigneeDrivingLicenseIssueDates(records = []) {
    if (!Array.isArray(records) || records.length === 0) return records;
    const employeeIds = [
        ...new Set(
            records
                .map((row) => row?.assignedTo?.employeeId)
                .filter(Boolean)
                .map((id) => String(id)),
        ),
    ];
    if (employeeIds.length === 0) return records;

    const licenseRows = await EmployeeDrivingLicense.find({ employeeId: { $in: employeeIds } })
        .select('employeeId drivingLicenceDetails.issueDate')
        .lean();
    const issueByEmployeeId = new Map(
        licenseRows
            .filter((row) => row?.drivingLicenceDetails?.issueDate)
            .map((row) => [String(row.employeeId), row.drivingLicenceDetails.issueDate]),
    );

    for (const record of records) {
        const assignee = record?.assignedTo;
        if (!assignee || typeof assignee !== 'object') continue;
        if (assignee.drivingLicenceDetails?.issueDate || assignee.drivingLicenseDetails?.issueDate) {
            continue;
        }
        const issueDate = issueByEmployeeId.get(String(assignee.employeeId || ''));
        if (!issueDate) continue;
        assignee.drivingLicenceDetails = {
            ...(assignee.drivingLicenceDetails && typeof assignee.drivingLicenceDetails === 'object'
                ? assignee.drivingLicenceDetails
                : {}),
            issueDate,
        };
    }
    return records;
}

export async function employeeHasActivePortalUser(emp) {
    const empId = emp?.employeeId;
    if (!empId) return false;
    const user = await User.findOne({ employeeId: String(empId), status: 'Active' })
        .select('_id')
        .lean();
    if (!user) return false;
    const source = await loadLoginThroughForCheck(emp);
    return canLoginThroughAnyChannel(source);
}

export function assigneeHasCompanyEmail(emp) {
    return !!(emp?.companyEmail && String(emp.companyEmail).trim().length > 0);
}

/** Vehicle assignee approves when they can sign in on Web or App. Company email is not required. */
export async function assigneeCanSelfAcknowledgeFleetHandover(emp) {
    if (!emp) return false;
    return employeeHasActivePortalUser(emp);
}

export async function resolveAdminOfficerEmployee() {
    const row = await getDepartmentHOD('admincontroller');
    if (!row) return null;
    return resolveAssetControllerEmployee(row);
}

export async function resolveHrEmployee() {
    return getResolvedFleetHrEmployee();
}

export async function resolveHodEmployee(assignee) {
    const pr = assignee?.primaryReportee;
    if (!pr) return null;
    if (typeof pr === 'object' && pr._id) return pr;
    return EmployeeBasic.findById(pr)
        .select('firstName lastName employeeId companyEmail workEmail personalEmail email enablePortalAccess')
        .lean();
}

export async function resolveFleetHandoverAssignerActor({
    assigner,
    previousAssignee = null,
    wasFromPool = false,
    adminOfficer = null,
}) {
    const ownerCanSelfServe = previousAssignee
        ? await assigneeCanSelfAcknowledgeFleetHandover(previousAssignee)
        : true;

    const useAdminOfficer =
        wasFromPool || (previousAssignee && !ownerCanSelfServe);

    if (useAdminOfficer && adminOfficer?._id) {
        return {
            actorDoc: adminOfficer,
            actorId: adminOfficer._id,
            usesAdminOfficer: true,
        };
    }

    return {
        actorDoc: assigner,
        actorId: assigner?._id || null,
        usesAdminOfficer: false,
    };
}

async function resolveFleetHandoverTargetRecipient({
    assignee,
    assigneeCanSelfAcknowledge,
    adminOfficer,
}) {
    if (!assigneeCanSelfAcknowledge) return adminOfficer;
    if (assignee?._id) {
        return typeof assignee === 'object' && assignee.employeeId
            ? assignee
            : EmployeeBasic.findById(assignee._id || assignee)
                  .select('firstName lastName employeeId companyEmail workEmail personalEmail email')
                  .lean();
    }
    return adminOfficer;
}

export async function resolvePreviousHandoverRejectionRecipient(
    stage,
    { assigner, assignee, assigneeCanSelfAcknowledge, adminOfficer, historyId },
) {
    let assignerUsesAdmin = false;
    if (historyId) {
        const record = await AssetHistory.findById(historyId).select('details').lean();
        assignerUsesAdmin = !!record?.details?.vehicleHandoverWorkflow?.assignerUsesAdminOfficer;
    }

    if (
        stage === HANDOVER_FLOW_STAGES.HR ||
        stage === HANDOVER_FLOW_STAGES.MANAGEMENT ||
        stage === HANDOVER_FLOW_STAGES.HOD
    ) {
        return resolveFleetHandoverTargetRecipient({
            assignee,
            assigneeCanSelfAcknowledge,
            adminOfficer,
        });
    }

    if (stage === HANDOVER_FLOW_STAGES.TARGET) {
        if (assignerUsesAdmin) return adminOfficer;
        if (assigner?._id || typeof assigner === 'object') {
            return typeof assigner === 'object' && assigner.employeeId
                ? assigner
                : EmployeeBasic.findById(assigner._id || assigner)
                      .select('firstName lastName employeeId companyEmail workEmail personalEmail email')
                      .lean();
        }
        return adminOfficer;
    }

    return adminOfficer;
}

export async function notifyHandoverRejectedToPrevious({
    asset,
    recipient,
    actor,
    comment,
    historyId,
    stageLabel = 'Vehicle Handover',
}) {
    if (!VEHICLE_HANDOVER_EMAILS_ENABLED) return;
    const email = pickEffectiveEmail(recipient);
    if (!email) {
        const adminOfficer = await resolveAdminOfficerEmployee();
        await notifyHandoverRejectedToAdmin({
            asset,
            adminOfficer,
            actor,
            comment,
            historyId,
        });
        return;
    }

    const detailsUrl = buildHandoverAssignDetailsUrl(asset._id, historyId);
    const actorName = formatEmployeeDisplayName(actor) || 'User';
    const recipientName = formatEmployeeDisplayName(recipient) || 'User';

    await sendSimpleEmail({
        to: email,
        subject: `Vehicle handover rejected (${stageLabel}): ${asset.assetId} — ${asset.name || ''}`,
        html: `
            <p>Hi ${recipientName},</p>
            <p>The vehicle handover for <strong>${asset.name || ''}</strong> (${asset.assetId}) was rejected at the <strong>${stageLabel}</strong> step by ${actorName}.</p>
            ${comment ? `<p><strong>Reason:</strong> ${comment}</p>` : ''}
            <p><a href="${detailsUrl}">View handover details</a></p>
        `,
    }).catch(() => null);
}

export async function resolveFleetHandoverFirstActor(employeeToAssign) {
    const canSelf = await assigneeCanSelfAcknowledgeFleetHandover(employeeToAssign);
    if (canSelf) {
        return {
            actorId: employeeToAssign._id,
            actorDoc: employeeToAssign,
            assigneeCanSelfAcknowledge: true,
        };
    }
    const adminOfficer = await resolveAdminOfficerEmployee();
    return {
        actorId: adminOfficer?._id || null,
        actorDoc: adminOfficer,
        assigneeCanSelfAcknowledge: false,
    };
}

export function buildHandoverAssignDetailsPath(assetId, historyId) {
    return `/HRM/Asset/Vehicle/details/${encodeURIComponent(String(assetId))}/assign/${encodeURIComponent(String(historyId))}`;
}

export function buildHandoverAssignDetailsUrl(assetId, historyId) {
    const base = String(emailFrontendUrl() || '').replace(/\/+$/, '');
    return `${base}${buildHandoverAssignDetailsPath(assetId, historyId)}`;
}

export function buildHandoverAttachmentTabUrl(assetId, historyId) {
    return `${buildHandoverAssignDetailsUrl(assetId, historyId)}?tab=attachment`;
}

export function buildVehicleDetailUrl(assetId) {
    const base = String(emailFrontendUrl() || '').replace(/\/+$/, '');
    return `${base}/HRM/Asset/Vehicle/details/${encodeURIComponent(String(assetId))}?tab=handover`;
}

export function buildHandoverDashboardExtra3(assetId, historyId, options = {}) {
    const { viewerRole = 'actor' } = options;
    return JSON.stringify({
        isFleetVehicle: true,
        vehicleMongoId: String(assetId),
        historyId: String(historyId),
        detailsPath: buildHandoverAssignDetailsPath(assetId, historyId),
        handoverViewerRole: viewerRole,
    });
}

const HANDOVER_ACTOR_ROW_FILTER = {
    extra3: { $regex: '"handoverViewerRole"\\s*:\\s*"actor"', $options: 'i' },
};

const HANDOVER_ASSIGNER_ROW_FILTER = {
    extra3: { $regex: '"handoverViewerRole"\\s*:\\s*"assigner"', $options: 'i' },
};

const HANDOVER_ADMIN_OFFICER_ROW_FILTER = {
    extra3: { $regex: '"handoverViewerRole"\\s*:\\s*"adminOfficer"', $options: 'i' },
};

const HANDOVER_TARGET_ASSIGNEE_ROW_FILTER = {
    extra3: { $regex: '"handoverViewerRole"\\s*:\\s*"targetAssignee"', $options: 'i' },
};

export function isFleetHandoverDashboardMeta(meta) {
    return meta?.isFleetVehicle === true && !!meta?.historyId;
}

export function isFleetHandoverTrackingViewerRole(viewerRole) {
    return ['assigner', 'adminOfficer', 'targetAssignee'].includes(String(viewerRole || '').trim());
}

export function getVehicleHandoverFlow(item) {
    return item?.pendingActionDetails?.vehicleHandoverFlow || null;
}

/**
 * HR still has to act on this handover.
 * Approved, rejected, or HR-skipped rows must not stay on the Vehicle pending bell.
 */
export function fleetHandoverHistoryStillNeedsNotice(history) {
    if (!history) return false;
    const details = history.details && typeof history.details === 'object' ? history.details : {};
    const lifecycle = String(details.handoverLifecycleStatus || '').trim().toLowerCase();
    if (lifecycle === 'approved' || lifecycle === 'rejected') return false;
    if (details.hrApprovalSkipped === true) return false;
    const action = String(history.action || '').trim().toLowerCase();
    if (action === 'rejected') return false;
    return true;
}

/** pendingActionDetails is Mixed — a nested delete is not saved unless the field is marked. */
export function clearStoredVehicleHandoverFlow(item) {
    if (!item?.pendingActionDetails || typeof item.pendingActionDetails !== 'object') return false;
    if (!item.pendingActionDetails.vehicleHandoverFlow) return false;
    delete item.pendingActionDetails.vehicleHandoverFlow;
    if (Object.keys(item.pendingActionDetails).length === 0) {
        item.pendingActionDetails = null;
    }
    item.markModified?.('pendingActionDetails');
    return true;
}

export function isReceiverAssessmentComplete(details = {}) {
    const source = details.receiverAssessment || details.vehicleAssessmentReportByReceiver || null;
    if (!source || typeof source !== 'object') return false;
    return RECEIVER_ASSESSMENT_KEYS.every((key) => {
        const row = source[key];
        if (!row || typeof row !== 'object') return false;
        const present = row.present === true || row.present === 'true';
        const absent = row.present === false || row.present === 'false';
        if (!present && !absent) return false;
        if (present && !hasPhotoValue(row.photo || row.image)) return false;
        return true;
    });
}

export function isBodyConditionReportComplete(details = {}) {
    const source = details.bodyConditionReport || details.bodyCondition || null;
    if (!source || typeof source !== 'object') return false;
    return BODY_CONDITION_KEYS.every((key) => {
        const row = source[key];
        if (!row || typeof row !== 'object') return false;
        return hasPhotoValue(row.photo || row.image);
    });
}

export function isHandoverReportsComplete(historyRecord) {
    const details = historyRecord?.details || {};
    const handoverKind = String(details.handoverKind || '').trim();
    if (handoverKind === 'vehicle_inspection') {
        return details.bodyConditionCompleted === true || isBodyConditionReportComplete(details);
    }
    if (details.receiverAssessmentCompleted === true && details.bodyConditionCompleted === true) {
        return true;
    }
    return isReceiverAssessmentComplete(details) && isBodyConditionReportComplete(details);
}

export function getHandoverReportsIncompleteError(historyRecord) {
    const details = historyRecord?.details || {};
    const handoverKind = String(details.handoverKind || '').trim();
    if (handoverKind === 'vehicle_inspection') {
        if (details.bodyConditionCompleted === true || isBodyConditionReportComplete(details)) {
            return null;
        }
        return 'Complete Body Condition Report (Go to Approval) before accepting.';
    }

    const assessmentOk =
        details.receiverAssessmentCompleted === true || isReceiverAssessmentComplete(details);
    const bodyOk =
        details.bodyConditionCompleted === true || isBodyConditionReportComplete(details);

    if (assessmentOk && bodyOk) return null;

    const missing = [];
    if (!assessmentOk) {
        missing.push('Vehicle Accessories (click Process Next)');
    }
    if (!bodyOk) {
        missing.push('Body Condition Report (click Go to Approval)');
    }
    return `Complete ${missing.join(' and ')} before accepting.`;
}

export async function upsertHandoverDashboardAction({
    asset,
    actor,
    assigner,
    historyId,
    stageLabel = 'Vehicle Handover',
    subjectName,
    subjectEmpId,
}) {
    if (!actor?._id) return;
    const inboxFields = await assignmentInboxFieldsForActor(actor, {
        extra2: stageLabel,
        extra3: buildHandoverDashboardExtra3(asset._id, historyId, { viewerRole: 'actor' }),
    });
    const saved = await DashboardAction.findOneAndUpdate(
        {
            requestId: asset._id,
            requestType: 'Asset Assignment',
            status: 'Pending',
            ...HANDOVER_ACTOR_ROW_FILTER,
        },
        {
            assignedTo: actor._id,
            assignedToEmpId: actor.employeeId,
            requestId: asset._id,
            requestType: 'Asset Assignment',
            subjectEmployeeId: subjectEmpId || '',
            subjectName: subjectName || '',
            requestedByName: assigner
                ? `${assigner.firstName || ''} ${assigner.lastName || ''}`.trim() || 'System'
                : 'System',
            extra1: `${asset.assetId} — ${asset.name || ''}`,
            extra2: inboxFields.extra2,
            extra3: inboxFields.extra3,
            status: 'Pending',
        },
        { upsert: true, new: true, setDefaultsOnInsert: true },
    );
    if (saved) {
        await ensureOpenNoticeTasks([saved]).catch((error) => {
            console.warn('[handover notice task]', error?.message || error);
        });
    }
    return saved;
}

/**
 * HR is still waiting on this handover, so the vehicle bell must show that row.
 * A missing or stale assignee is written back to the current flowchart HR.
 */
export async function restoreMissingFleetHandoverNotices() {
    await closeFinishedFleetHandoverNotices().catch((error) => {
        console.warn('[handover notice close]', error?.message || error);
    });
    await restoreAwaitingAdminHandoverFineNotices().catch((error) => {
        console.warn('[handover admin fine notice]', error?.message || error);
    });

    const hr = await resolveHrEmployee();
    if (!hr?._id) return { restored: 0 };

    const assets = await AssetItem.find({
        'pendingActionDetails.vehicleHandoverFlow.stage': { $in: ['hr', 'management', 'hod'] },
        'pendingActionDetails.vehicleHandoverFlow.historyId': { $exists: true, $nin: [null, ''] },
    })
        .select('assetId name pendingActionDetails actionRequiredBy')
        .limit(40)
        .lean();
    if (!assets.length) return { restored: 0 };

    const historyIds = [
        ...new Set(
            assets
                .map((asset) => String(asset.pendingActionDetails?.vehicleHandoverFlow?.historyId || '').trim())
                .filter((id) => /^[a-fA-F0-9]{24}$/.test(id)),
        ),
    ];
    const histories = historyIds.length
        ? await AssetHistory.find({ _id: { $in: historyIds } })
            .select('action details.handoverLifecycleStatus details.hrApprovalSkipped details.handoverFineAwaitingAdminOfficer details.handoverFineId')
            .lean()
        : [];
    const historyById = new Map(histories.map((row) => [String(row._id).toLowerCase(), row]));

    const pending = await DashboardAction.find({
        requestId: { $in: assets.map((asset) => asset._id) },
        requestType: 'Asset Assignment',
        status: 'Pending',
        ...HANDOVER_ACTOR_ROW_FILTER,
    })
        .select('_id requestId assignedTo extra1 extra2 extra3 requestedByName requestedDate assignedToEmpId requestType status')
        .lean();

    let restored = 0;
    for (const asset of assets) {
        const historyId = String(asset.pendingActionDetails?.vehicleHandoverFlow?.historyId || '').trim();
        const history = historyById.get(historyId.toLowerCase()) || null;
        const historyIdValid = /^[a-fA-F0-9]{24}$/.test(historyId);
        if (historyIdValid && !fleetHandoverHistoryStillNeedsNotice(history)) {
            await clearFinishedHandoverWait(asset._id, historyId);
            const rejected = String(history?.action || '').trim().toLowerCase() === 'rejected'
                || String(history?.details?.handoverLifecycleStatus || '').trim().toLowerCase() === 'rejected';
            await closeFleetHandoverDashboardActions(
                asset._id,
                rejected ? 'Rejected' : 'Approved',
                null,
                rejected
                    ? 'Auto-closed: vehicle handover is already rejected.'
                    : 'Auto-closed: vehicle handover is already approved.',
                { keepAdminFineTask: !rejected && historyAwaitsAdminHandoverFine(history) },
            );
            continue;
        }
        const row = pending.find((item) => String(item.requestId) === String(asset._id));
        let meta = {};
        try {
            meta = JSON.parse(row?.extra3 || '{}');
        } catch {
            meta = {};
        }
        const sameHistory = row && String(meta.historyId || '') === historyId;
        const sameHr = row && String(row.assignedTo || '') === String(hr._id);
        if (sameHistory && sameHr) {
            await ensureOpenNoticeTasks([row]).catch(() => null);
            continue;
        }
        if (String(asset.actionRequiredBy || '') !== String(hr._id)) {
            await AssetItem.updateOne({ _id: asset._id }, { $set: { actionRequiredBy: hr._id } });
        }
        await upsertHandoverDashboardAction({
            asset,
            actor: hr,
            assigner: null,
            historyId,
            stageLabel: 'HR Approval',
            subjectName: asset.name || '',
            subjectEmpId: asset.assetId || '',
        });
        restored += 1;
    }
    return { restored };
}

/** Outgoing task for the admin/assigner — stays pending until HR final approval. */
export async function upsertHandoverAssignerDashboardAction({
    asset,
    assigner,
    historyId,
    subjectName,
    subjectEmpId,
}) {
    if (!assigner?._id || !historyId) return;
    const assignerName =
        `${assigner.firstName || ''} ${assigner.lastName || ''}`.trim() || 'System';
    await DashboardAction.findOneAndUpdate(
        {
            requestId: asset._id,
            requestType: 'Asset Assignment',
            status: 'Pending',
            ...HANDOVER_ASSIGNER_ROW_FILTER,
        },
        {
            assignedTo: assigner._id,
            assignedToEmpId: assigner.employeeId,
            requestId: asset._id,
            requestType: 'Asset Assignment',
            subjectEmployeeId: subjectEmpId || '',
            subjectName: subjectName || '',
            requestedByName: assignerName,
            extra1: `${asset.assetId} — ${asset.name || ''}`,
            extra2: 'Vehicle Handover — awaiting HR approval',
            extra3: buildHandoverDashboardExtra3(asset._id, historyId, { viewerRole: 'assigner' }),
            status: 'Pending',
        },
        { upsert: true, new: true, setDefaultsOnInsert: true },
    );
}

/** Tracking row for flowchart Admin Officer — stays pending until HR final approval. */
export async function upsertHandoverAdminOfficerDashboardAction({
    asset,
    adminOfficer,
    historyId,
    subjectName,
    subjectEmpId,
    stageLabel = 'Vehicle Handover — awaiting HR approval',
}) {
    if (!adminOfficer?._id || !historyId) return;
    await DashboardAction.findOneAndUpdate(
        {
            requestId: asset._id,
            requestType: 'Asset Assignment',
            status: 'Pending',
            ...HANDOVER_ADMIN_OFFICER_ROW_FILTER,
        },
        {
            assignedTo: adminOfficer._id,
            assignedToEmpId: adminOfficer.employeeId,
            requestId: asset._id,
            requestType: 'Asset Assignment',
            subjectEmployeeId: subjectEmpId || '',
            subjectName: subjectName || '',
            requestedByName: 'System',
            extra1: `${asset.assetId} — ${asset.name || ''}`,
            extra2: stageLabel,
            extra3: buildHandoverDashboardExtra3(asset._id, historyId, { viewerRole: 'adminOfficer' }),
            status: 'Pending',
        },
        { upsert: true, new: true, setDefaultsOnInsert: true },
    );
}

/** Tracking row for the new assignee — visible until HR final approval. */
export async function upsertHandoverTargetAssigneeDashboardAction({
    asset,
    assignee,
    historyId,
    subjectName,
    subjectEmpId,
    assigner = null,
    stageLabel = 'Vehicle Handover — assigned to you',
}) {
    if (!assignee?._id || !historyId) return;
    const assignerName = assigner
        ? `${assigner.firstName || ''} ${assigner.lastName || ''}`.trim() || 'System'
        : 'System';
    await DashboardAction.findOneAndUpdate(
        {
            requestId: asset._id,
            requestType: 'Asset Assignment',
            status: 'Pending',
            ...HANDOVER_TARGET_ASSIGNEE_ROW_FILTER,
        },
        {
            assignedTo: assignee._id,
            assignedToEmpId: assignee.employeeId,
            requestId: asset._id,
            requestType: 'Asset Assignment',
            subjectEmployeeId: subjectEmpId || assignee.employeeId || '',
            subjectName: subjectName || '',
            requestedByName: assignerName,
            extra1: `${asset.assetId} — ${asset.name || ''}`,
            extra2: stageLabel,
            extra3: buildHandoverDashboardExtra3(asset._id, historyId, { viewerRole: 'targetAssignee' }),
            status: 'Pending',
        },
        { upsert: true, new: true, setDefaultsOnInsert: true },
    );
}

export function historyAwaitsAdminHandoverFine(history) {
    const details = history?.details && typeof history.details === 'object' ? history.details : {};
    if (details.handoverFineAwaitingAdminOfficer !== true) return false;
    return !String(details.handoverFineId || '').trim();
}

export function dashboardRowIsHandoverFineTask(row) {
    if (row?.handoverFineTask === true) return true;
    const raw = row?.extra3;
    if (raw && typeof raw === 'object') return raw.handoverFineTask === true;
    return /"handoverFineTask"\s*:\s*true/i.test(String(raw || ''));
}

export async function closeFleetHandoverDashboardActions(requestId, status, actionedBy = null, comment = '', options = {}) {
    if (!requestId) return;
    const pending = await DashboardAction.find({
        requestId,
        requestType: 'Asset Assignment',
        status: 'Pending',
    })
        .select('_id extra3')
        .lean();
    const closable = options.keepAdminFineTask
        ? pending.filter((row) => !dashboardRowIsHandoverFineTask(row))
        : pending;
    if (!closable.length) return;
    const patch = {
        status,
        actionedDate: new Date(),
    };
    if (actionedBy) patch.actionedBy = actionedBy;
    if (comment) patch.comment = comment;
    await DashboardAction.updateMany(
        { _id: { $in: closable.map((row) => row._id) }, status: 'Pending' },
        patch,
    );
    const rejected = String(status || '').trim().toLowerCase() === 'rejected';
    const { finishWorkflowTasksForActions } = await import('./employeeWorkflowTask.js');
    await finishWorkflowTasksForActions(
        closable.map((row) => row._id),
        {
            taskStatus: rejected ? 'Rejected' : 'Completed',
            event: rejected ? 'Rejected' : 'Completed',
            detail: comment || (rejected
                ? 'Vehicle handover was rejected.'
                : 'Vehicle handover approval is complete.'),
            actorName: 'System',
        },
    ).catch(() => null);
}

/**
 * After HR approves handover damage as a fine, the same task moves to the Admin Officer.
 * They add the vehicle damage fine. The fine itself then follows the normal create flow.
 */
export async function assignHandoverFineTaskToAdminOfficer({ asset, historyId, adminOfficer }) {
    if (!asset?._id || !historyId || !adminOfficer?._id) return null;
    const officerName = `${adminOfficer.firstName || ''} ${adminOfficer.lastName || ''}`.trim() || 'Admin Officer';
    const historyKey = String(historyId);
    const rows = await DashboardAction.find({
        requestId: asset._id,
        requestType: 'Asset Assignment',
        extra3: { $regex: historyKey },
    }).sort({ updatedAt: -1 });

    const actorRow = rows.find((row) => /"handoverViewerRole"\s*:\s*"actor"/i.test(String(row.extra3 || '')))
        || rows[0]
        || null;

    let baseMeta = {};
    try {
        baseMeta = JSON.parse(buildHandoverDashboardExtra3(asset._id, historyId, { viewerRole: 'adminOfficer' }));
    } catch {
        baseMeta = {};
    }
    const extra3 = JSON.stringify({
        ...baseMeta,
        handoverFineTask: true,
    });
    const fields = {
        assignedTo: adminOfficer._id,
        assignedToEmpId: adminOfficer.employeeId || '',
        requestId: asset._id,
        requestType: 'Asset Assignment',
        subjectEmployeeId: asset.assetId || '',
        subjectName: asset.name || '',
        extra1: `${asset.assetId || 'Vehicle'} — Add vehicle damage fine`,
        extra2: 'HR approved handover changes as a fine. Open the handover and use Add Fine.',
        extra3,
        status: 'Pending',
    };

    let saved;
    if (actorRow) {
        saved = await DashboardAction.findByIdAndUpdate(
            actorRow._id,
            {
                $set: fields,
                $unset: { actionedDate: '', actionedBy: '', comment: '' },
            },
            { new: true },
        );
    } else {
        saved = await DashboardAction.create({
            ...fields,
            requestedByName: 'HR',
        });
    }
    if (!saved?._id) return saved;

    const TaskManagerTask = (await import('../models/TaskManagerTask.js')).default;
    const { pushHandoffHistory, createdHistoryEntry } = await import('./employeeWorkflowTask.js');
    const tasks = await TaskManagerTask.find({ sourceDashboardActionId: saved._id }).sort({ updatedAt: -1 });
    const task = tasks.find((row) => String(row.status || '') !== 'Cancelled') || null;
    if (!task) {
        await TaskManagerTask.create({
            sourceDashboardActionId: saved._id,
            taskType: 'Workflow Task',
            priority: 'Medium',
            taskName: fields.extra1,
            description: fields.extra2,
            assignee: adminOfficer._id,
            assigneeEmpId: adminOfficer.employeeId || '',
            assigneeName: officerName,
            completionDate: new Date(),
            requestedByName: saved.requestedByName || 'HR',
            status: 'Pending',
            history: [createdHistoryEntry(saved.requestedByName || 'HR', officerName)],
        });
    } else {
        const previousName = String(task.assigneeName || '').trim();
        task.status = 'Pending';
        task.assignee = adminOfficer._id;
        task.assigneeEmpId = adminOfficer.employeeId || task.assigneeEmpId || '';
        task.assigneeName = officerName;
        task.taskName = fields.extra1;
        task.description = fields.extra2;
        pushHandoffHistory(task, previousName, officerName);
        await task.save();
    }

    const otherIds = rows
        .filter((row) => String(row._id) !== String(saved._id))
        .map((row) => row._id);
    if (otherIds.length) {
        const { finishWorkflowTasksForActions } = await import('./employeeWorkflowTask.js');
        await finishWorkflowTasksForActions(otherIds, {
            taskStatus: 'Completed',
            event: 'Completed',
            detail: 'Handover approved. The vehicle damage fine moved to the Admin Officer.',
            actorName: 'System',
        }).catch(() => null);
    }
    return saved;
}

/**
 * HR already approved the damage as a fine, but the Admin Officer bell was closed
 * because the handover itself is finished. Put that bell back, and send the email once.
 */
export async function restoreAwaitingAdminHandoverFineNotices() {
    const histories = await AssetHistory.find({
        'details.handoverFineAwaitingAdminOfficer': true,
    })
        .select('_id assetId details.handoverFineAwaitingAdminOfficer details.handoverFineId details.vehicleHandoverAdminFineNotifiedAt')
        .limit(40)
        .lean();
    const waiting = histories.filter((row) => historyAwaitsAdminHandoverFine(row));
    if (!waiting.length) return { restored: 0 };

    const adminOfficer = await resolveAdminOfficerEmployee();
    if (!adminOfficer?._id) return { restored: 0, reason: 'no_admin' };

    const { notifyAdminOfficerToAddHandoverFine } = await import('./sendVehicleHandoverLifecycleMessages.js');
    let restored = 0;
    for (const history of waiting) {
        if (!history.assetId) continue;
        const asset = await AssetItem.findById(history.assetId)
            .select('assetId name plateNumber')
            .lean();
        if (!asset) continue;
        const existing = await DashboardAction.findOne({
            requestId: asset._id,
            requestType: 'Asset Assignment',
            status: 'Pending',
            extra3: { $regex: '"handoverFineTask"\\s*:\\s*true', $options: 'i' },
        })
            .select('_id')
            .lean();
        if (!existing) {
            await assignHandoverFineTaskToAdminOfficer({
                asset,
                historyId: history._id,
                adminOfficer,
            });
            restored += 1;
        }
        if (history.details?.vehicleHandoverAdminFineNotifiedAt) continue;
        const result = await notifyAdminOfficerToAddHandoverFine({
            asset,
            historyId: history._id,
            adminOfficer,
        }).catch((error) => {
            console.error('[handover admin fine email]', error?.message || error);
            return null;
        });
        const reason = String(result?.reason || '');
        if (result?.sent || reason === 'duplicate') {
            await AssetHistory.updateOne(
                { _id: history._id },
                { $set: { 'details.vehicleHandoverAdminFineNotifiedAt': new Date() } },
            );
        }
    }
    return { restored };
}

/** Admin Officer saved the vehicle damage fine, so the handover add-fine task is finished. */
export async function completeHandoverAdminFineTask({ historyId, fineId }) {
    const historyKey = String(historyId || '').trim();
    const fineKey = String(fineId || '').trim();
    if (!historyKey || !fineKey) return;
    const history = await AssetHistory.findById(historyKey).select('assetId').lean();
    if (!history) return;
    await AssetHistory.updateOne(
        { _id: historyKey },
        {
            $set: {
                'details.handoverFineId': fineKey,
                'details.handoverFineIds': [fineKey],
                'details.handoverApprovedWithFine': true,
                'details.handoverFineAwaitingAdminOfficer': false,
            },
        },
    );
    if (!history.assetId) return;
    const rows = await DashboardAction.find({
        requestId: history.assetId,
        requestType: 'Asset Assignment',
        status: 'Pending',
        extra3: { $regex: '"handoverFineTask"\\s*:\\s*true', $options: 'i' },
    })
        .select('_id')
        .lean();
    if (!rows.length) return;
    await DashboardAction.updateMany(
        { _id: { $in: rows.map((row) => row._id) }, status: 'Pending' },
        {
            $set: {
                status: 'Approved',
                actionedDate: new Date(),
                comment: 'Vehicle damage fine created.',
            },
        },
    );
    const { finishWorkflowTasksForActions } = await import('./employeeWorkflowTask.js');
    await finishWorkflowTasksForActions(
        rows.map((row) => row._id),
        {
            taskStatus: 'Completed',
            event: 'Completed',
            detail: 'Vehicle damage fine was created. Submit it from the fine record.',
            actorName: 'System',
        },
    ).catch(() => null);
}

function parseDashboardExtra3(raw) {
    if (raw && typeof raw === 'object') return raw;
    try {
        return JSON.parse(String(raw || '{}'));
    } catch {
        return {};
    }
}

async function clearFinishedHandoverWait(assetId, historyId) {
    const historyKey = String(historyId || '').trim();
    if (!assetId || !historyKey) return;
    await AssetItem.updateOne(
        {
            _id: assetId,
            'pendingActionDetails.vehicleHandoverFlow.historyId': historyKey,
        },
        {
            $unset: { 'pendingActionDetails.vehicleHandoverFlow': '' },
            $set: { actionRequiredBy: null },
        },
    );
}

/**
 * Drop Vehicle pending rows whose handover is already approved or rejected.
 * A leftover HR stage on the vehicle was putting the bell back after approval.
 */
export async function closeFinishedFleetHandoverNotices() {
    const rows = await DashboardAction.find({
        status: 'Pending',
        requestType: 'Asset Assignment',
        extra3: { $regex: '"isFleetVehicle"\\s*:\\s*true', $options: 'i' },
    })
        .select('_id requestId extra3')
        .limit(300)
        .lean();
    if (!rows.length) return { closed: 0 };

    const parsed = [];
    for (const row of rows) {
        const historyId = String(parseDashboardExtra3(row.extra3)?.historyId || '').trim();
        if (!/^[a-fA-F0-9]{24}$/.test(historyId)) continue;
        parsed.push({ row, historyId });
    }
    if (!parsed.length) return { closed: 0 };

    const histories = await AssetHistory.find({
        _id: { $in: [...new Set(parsed.map((item) => item.historyId))] },
    })
        .select('action details.handoverLifecycleStatus details.hrApprovalSkipped details.handoverFineAwaitingAdminOfficer details.handoverFineId')
        .lean();
    const byId = new Map(histories.map((row) => [String(row._id).toLowerCase(), row]));

    const approvedIds = [];
    const rejectedIds = [];
    const clearPairs = [];
    for (const item of parsed) {
        const history = byId.get(item.historyId.toLowerCase()) || null;
        if (fleetHandoverHistoryStillNeedsNotice(history)) continue;
        const meta = parseDashboardExtra3(item.row.extra3);
        if (meta.handoverFineTask === true && historyAwaitsAdminHandoverFine(history)) continue;
        const lifecycle = String(history?.details?.handoverLifecycleStatus || '').trim().toLowerCase();
        const rejected = lifecycle === 'rejected' || String(history?.action || '').trim().toLowerCase() === 'rejected';
        if (rejected) rejectedIds.push(item.row._id);
        else approvedIds.push(item.row._id);
        if (item.row.requestId) {
            clearPairs.push({ assetId: item.row.requestId, historyId: item.historyId });
        }
    }

    const now = new Date();
    if (approvedIds.length) {
        await DashboardAction.updateMany(
            { _id: { $in: approvedIds }, status: 'Pending' },
            {
                $set: {
                    status: 'Approved',
                    actionedDate: now,
                    comment: 'Auto-closed: vehicle handover is already approved.',
                },
            },
        );
    }
    if (rejectedIds.length) {
        await DashboardAction.updateMany(
            { _id: { $in: rejectedIds }, status: 'Pending' },
            {
                $set: {
                    status: 'Rejected',
                    actionedDate: now,
                    comment: 'Auto-closed: vehicle handover is already rejected.',
                },
            },
        );
    }

    const { finishWorkflowTasksForActions } = await import('./employeeWorkflowTask.js');
    if (approvedIds.length) {
        await finishWorkflowTasksForActions(approvedIds, {
            taskStatus: 'Completed',
            event: 'Completed',
            detail: 'Vehicle handover is already approved.',
            actorName: 'System',
        }).catch(() => null);
    }
    if (rejectedIds.length) {
        await finishWorkflowTasksForActions(rejectedIds, {
            taskStatus: 'Rejected',
            event: 'Rejected',
            detail: 'Vehicle handover is already rejected.',
            actorName: 'System',
        }).catch(() => null);
    }

    const seen = new Set();
    for (const pair of clearPairs) {
        const key = `${pair.assetId}:${pair.historyId}`;
        if (seen.has(key)) continue;
        seen.add(key);
        await clearFinishedHandoverWait(pair.assetId, pair.historyId);
    }
    return { closed: approvedIds.length + rejectedIds.length };
}

/** Final return approval: vehicle goes back to the unassigned pool. */
export function clearFleetVehicleAssignmentForReturn(item) {
    if (!item) return;
    item.assignedTo = null;
    item.assignedCompany = null;
    item.assignedToType = null;
    item.assignedBy = null;
    item.acceptedBy = null;
    item.assignmentType = null;
    item.assignedDays = null;
    item.assignedDate = null;
    item.temporaryEndDate = null;
    item.temporaryReminderSentAt = null;
    item.temporaryExpiredSentAt = null;
    item.negotiationHistory = [];
    item.ownership = null;
    item.status = 'Unassigned';
    item.acceptanceStatus = 'Accepted';
    item.actionRequiredBy = null;
    item.pendingAction = null;
    if (item.pendingActionDetails?.returnHandoverContext) {
        delete item.pendingActionDetails.returnHandoverContext;
    }
    if (item.pendingActionDetails?.vehicleHandoverFlow) {
        delete item.pendingActionDetails.vehicleHandoverFlow;
    }
    item.markModified?.('pendingActionDetails');
}

export async function healNoChangeHandoverHrSkip(item) {
    if (!item?._id) return { healed: false };

    const flow = getVehicleHandoverFlow(item);
    const stage = String(flow?.stage || '').toLowerCase();
    if (!flow || !['hr', 'management', 'hod'].includes(stage)) {
        return { healed: false };
    }

    const historyId = flow.historyId;
    if (!historyId) return { healed: false };

    const historyRecord = await AssetHistory.findById(historyId).lean();
    if (!historyRecord) return { healed: false };

    const handoverKind = String(historyRecord?.details?.handoverKind || '').trim();
    if (
        handoverKind === 'vehicle_inspection' ||
        historyRecord?.details?.firstInspection === true ||
        historyRecord?.details?.reinspection === true
    ) {
        return { healed: false };
    }

    const requiresHr = await handoverRequiresHrApproval(historyRecord, item);
    if (requiresHr) return { healed: false };

    const isReturnHandover = flow?.isReturn === true;

    await markHandoverLifecycleOnHistory(historyId, HANDOVER_LIFECYCLE.APPROVED, {
        'details.hrApprovalSkipped': true,
    });

    if (isReturnHandover) {
        clearFleetVehicleAssignmentForReturn(item);
    } else {
        if (item.pendingActionDetails?.vehicleHandoverFlow) {
            delete item.pendingActionDetails.vehicleHandoverFlow;
            item.markModified?.('pendingActionDetails');
        }
        item.actionRequiredBy = null;
        if (String(item.acceptanceStatus || '').trim() === 'Pending') {
            item.acceptanceStatus = 'Accepted';
            item.status = 'Assigned';
        }
    }
    await item.save();
    await closeFleetHandoverDashboardActions(
        item._id,
        'Approved',
        null,
        'HR skipped — no accessory or body photo edits.',
    );
    return { healed: true };
}

export async function notifyHandoverStageEmail({
    asset,
    employee,
    recipient,
    stageLabel,
    historyId,
    pendingAssignment = true,
}) {
    if (!VEHICLE_HANDOVER_EMAILS_ENABLED) return;
    const detailsPath = buildHandoverAssignDetailsUrl(asset._id, historyId);
    await sendAssetAssignmentEmail({
        asset,
        employee,
        recipient,
        pendingAssignment,
        notificationContext: 'assignment',
        detailsPath,
        stageLabel,
        dedupeEvent: historyId ? `handover-${historyId}` : '',
        allowReporteeFallback: false,
    }).catch(() => null);
}

async function sendSimpleEmail({ to, subject, html }) {
    const emailUser = process.env.EMAIL_USER?.trim();
    const emailPass = process.env.EMAIL_PASS?.trim();
    if (!to || !emailUser || !emailPass) return;
    const transporter = nodemailer.createTransport({
        host: 'smtp.office365.com',
        port: 587,
        secure: false,
        auth: { user: emailUser, pass: emailPass },
    });
    await transporter.sendMail({
        from: emailUser,
        to,
        subject,
        html,
    });
}

export async function notifyHandoverRejectedToAdmin({ asset, adminOfficer, actor, comment, historyId }) {
    if (!VEHICLE_HANDOVER_EMAILS_ENABLED) return;
    const email = pickEffectiveEmail(adminOfficer);
    if (!email) return;
    const detailsUrl = buildHandoverAssignDetailsUrl(asset._id, historyId);
    const actorName = `${actor?.firstName || ''} ${actor?.lastName || ''}`.trim() || 'User';
    await sendSimpleEmail({
        to: email,
        subject: `Vehicle handover rejected: ${asset.assetId} — ${asset.name || ''}`,
        html: `
            <p>The vehicle handover for <strong>${asset.name || ''}</strong> (${asset.assetId}) was rejected by ${actorName}.</p>
            ${comment ? `<p><strong>Reason:</strong> ${comment}</p>` : ''}
            <p><a href="${detailsUrl}">View handover details</a></p>
        `,
    }).catch(() => null);
}

async function listActiveFlowchartEmployees() {
    const rows = await Flowchart.find({ status: 'Active' })
        .populate('empObjectId', 'firstName lastName employeeId companyEmail workEmail personalEmail email')
        .lean();
    const seen = new Set();
    const list = [];
    for (const row of rows || []) {
        const emp = row.empObjectId;
        const id = emp?._id?.toString?.();
        if (!emp || !id || seen.has(id)) continue;
        seen.add(id);
        list.push(emp);
    }
    return list;
}

export async function notifyHandoverCompletionEmails({
    asset,
    assignee,
    assigner = null,
    adminOfficer,
    hod,
    hrEmployee,
    historyId,
    attachmentBuffers = [],
}) {
    if (!VEHICLE_HANDOVER_EMAILS_ENABLED) return;
    const attachmentUrl = buildHandoverAttachmentTabUrl(asset._id, historyId);
    const detailsUrl = buildHandoverAssignDetailsUrl(asset._id, historyId);
    const assigneeName = `${assignee?.firstName || ''} ${assignee?.lastName || ''}`.trim() || assignee?.employeeId || 'Assignee';

    const assigneeDoc =
        assignee?._id && assignee?.employeeId
            ? assignee
            : assignee?._id
              ? await EmployeeBasic.findById(assignee._id)
                    .select(
                        'firstName lastName employeeId companyEmail workEmail personalEmail email primaryReportee',
                    )
                    .populate('primaryReportee', 'firstName lastName employeeId companyEmail workEmail personalEmail email')
                    .lean()
              : null;

    const previousAssignee = await resolvePreviousHandoverAssignee(asset._id, historyId);

    const recipients = [];
    const seen = new Set();
    const push = (emp) => {
        const id = emp?._id?.toString?.();
        if (!emp || !id || seen.has(id)) return;
        seen.add(id);
        recipients.push(emp);
    };

    push(assigneeDoc || assignee);
    push(adminOfficer);
    push(assigner);
    push(previousAssignee);

    const primaryReportee = assigneeDoc?.primaryReportee;
    if (primaryReportee?._id) {
        push(
            typeof primaryReportee === 'object' && primaryReportee.employeeId
                ? primaryReportee
                : await EmployeeBasic.findById(primaryReportee._id || primaryReportee)
                      .select('firstName lastName employeeId companyEmail workEmail personalEmail email')
                      .lean(),
        );
    } else if (hod?._id) {
        push(hod);
    }

    const att = attachmentBuffers.map((buf, i) => ({
        filename: `vehicle-handover-${asset.assetId || i}.pdf`,
        content: buf,
        contentType: 'application/pdf',
    }));

    const downloadButtonHtml = `
        <p style="margin:20px 0;">
            <a href="${attachmentUrl}"
               style="display:inline-block;padding:12px 20px;background:#0f172a;color:#ffffff;text-decoration:none;border-radius:8px;font-weight:600;">
                Download handover report
            </a>
        </p>
    `;

    for (const recipient of recipients) {
        const email = pickEffectiveEmail(recipient);
        if (!email) continue;
        await sendSimpleEmail({
            to: email,
            subject: `Vehicle handover approved: ${asset.assetId} — ${asset.name || ''}`,
            html: `
                <p>Vehicle handover for <strong>${asset.name || ''}</strong> (${asset.assetId}) assigned to <strong>${assigneeName}</strong> has been approved by HR.</p>
                <p>The asset is now assigned. You can open the handover record and download the signed handover report.</p>
                ${downloadButtonHtml}
                <p><a href="${detailsUrl}">Open handover details</a></p>
            `,
        }).catch(() => null);

        if (att.length) {
            await sendAssetResponseEmail({
                asset,
                actor: assignee,
                recipient,
                action: 'Accept',
                comment: 'Vehicle handover approved.',
                assignedToType: 'Employee',
                attachments: att,
            }).catch(() => null);
        }
    }
}

export async function advanceFleetHandoverOnAccept({
    item,
    historyRecord,
    assigneeDoc,
    actor,
    assigner,
}) {
    const flow = getVehicleHandoverFlow(item);
    if (!flow?.stage) {
        return { finalize: true };
    }

    let stage = flow.stage;
    const historyId = flow.historyId || historyRecord?._id?.toString?.();

    if (stage === HANDOVER_FLOW_STAGES.HOD) {
        stage = HANDOVER_FLOW_STAGES.HR;
        item.pendingActionDetails = {
            ...(item.pendingActionDetails || {}),
            vehicleHandoverFlow: {
                ...flow,
                stage: HANDOVER_FLOW_STAGES.HR,
                historyId,
            },
        };
    }

    if (stage === HANDOVER_FLOW_STAGES.TARGET) {
        if (!isHandoverReportsComplete(historyRecord)) {
            return {
                error:
                    getHandoverReportsIncompleteError(historyRecord) ||
                    'Complete Vehicle Accessories (Process Next) and Body Condition Report (Go to Approval) before accepting.',
            };
        }
        if (actor?._id) {
            await recordHandoverStageApproval(historyId, 'target', actor);
        }
        if (historyId) {
            const assignedRow = await AssetHistory.findById(historyId).select('action details').lean();
            if (assignedRow?.action === 'Assigned' || assignedRow?.action === 'Returned') {
                await markHandoverLifecycleOnHistory(historyId, HANDOVER_LIFECYCLE.ACCEPTED, {
                    'details.handoverTargetAcceptedAt': new Date(),
                });
            }
        }

        // Reload history so comparison uses the latest saved accessories / body reports.
        const latestHistory = historyId
            ? await AssetHistory.findById(historyId).lean()
            : historyRecord;
        const requiresHr = await handoverRequiresHrApproval(latestHistory || historyRecord, item);

        // No accessory/body photo differences vs previous → skip HR and finalize as approved.
        if (!requiresHr) {
            if (historyId) {
                await markHandoverLifecycleOnHistory(historyId, HANDOVER_LIFECYCLE.APPROVED, {
                    'details.hrApprovalSkipped': true,
                });
            }
            clearStoredVehicleHandoverFlow(item);
            item.actionRequiredBy = null;
            return { finalize: true, historyId, hrSkipped: true };
        }

        const hr = await resolveHrEmployee();
        if (!hr?._id) {
            return { error: 'HR approver is not configured in the flowchart.' };
        }
        item.pendingActionDetails = {
            ...(item.pendingActionDetails || {}),
            vehicleHandoverFlow: {
                ...flow,
                stage: HANDOVER_FLOW_STAGES.HR,
                historyId,
            },
        };
        item.actionRequiredBy = hr._id;
        item.acceptanceStatus = 'Pending';
        item.status = 'Pending';
        await upsertHandoverDashboardAction({
            asset: item,
            actor: hr,
            assigner,
            historyId,
            stageLabel: 'HR Approval',
            subjectName: `${assigneeDoc?.firstName || ''} ${assigneeDoc?.lastName || ''}`.trim(),
            subjectEmpId: assigneeDoc?.employeeId,
        });
        await notifyHandoverStageEmail({
            asset: item,
            employee: assigneeDoc,
            recipient: hr,
            stageLabel: 'HR Approval',
            historyId,
        });
        return { advanced: true, stage: HANDOVER_FLOW_STAGES.HR };
    }

    if (stage === HANDOVER_FLOW_STAGES.HR || stage === HANDOVER_FLOW_STAGES.MANAGEMENT) {
        if (actor?._id) {
            await recordHandoverStageApproval(historyId, 'hr', actor);
        }
        clearStoredVehicleHandoverFlow(item);
        return { finalize: true, historyId };
    }

    return { finalize: true };
}

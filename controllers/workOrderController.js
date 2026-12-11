import mongoose from 'mongoose';
import WorkOrder from '../models/WorkOrder.js';
import EmployeeBasic from '../models/EmployeeBasic.js';
import Flowchart from '../models/Flowchart.js';
import CrmCustomer from '../models/crm/CrmCustomer.js';
import InventoryVendor from '../models/inventory/InventoryVendor.js';
import InventoryItem from '../models/inventory/InventoryItem.js';
import ItemCategory from '../models/inventory/ItemCategory.js';
import ItemSubcategory from '../models/inventory/ItemSubcategory.js';
import ItemBrand from '../models/inventory/ItemBrand.js';
import ItemOption from '../models/inventory/ItemOption.js';
import { httpError, nameKey } from './inventory/http.js';
import { dubaiDateKey, formatWorkOrderNo, nextSequenceForYear, workOrderYear } from '../utils/workOrderNumber.js';
import {
    accountsLpoNotice,
    lpoAttachmentNotice,
    lpoNotFilledNotice,
    salespersonFollowUpNotice,
    sendWorkOrderAttachmentRequestEmail,
    sendWorkOrderFollowUpEmail,
    sendWorkOrderLpoNotFilledEmail,
} from '../utils/sendWorkOrderLpoEmail.js';
import { syncDashboardAction } from '../utils/syncDashboard.js';
import {
    closeHeldLpoApprovalTask,
    handLpoApprovalToExistingTask,
    openLpoApprovalTask,
    removePendingLpoApprovalTasks,
    returnLpoTaskAfterRejection,
} from '../utils/lpoApprovalHandoff.js';
import { addBoqPreparationCompleted, momCompletionIsDue, momRowIdOf, momWasSubmitted } from '../utils/momRow.js';
import { MOM_LPO_ROW_ID, buildMomLpoRow, placeMomLpoRow } from '../utils/momLpoRow.js';
import {
    approvedMomBaseline,
    changedMomRows,
    momContentRows,
    nextRevisionNumber,
    revisionLabel,
} from '../utils/momRevisions.js';
import { applyMomReassignees, syncFinishedMomRows } from '../utils/syncMomPendingWith.js';
import { listedProjectTaskNumber, sendProjectCoordinatorTaskEmail } from '../utils/sendProjectTaskEmail.js';
import { oneTaskNumber } from '../utils/taskNumberStore.js';
import DashboardAction from '../models/DashboardAction.js';
import TaskManagerTask from '../models/TaskManagerTask.js';
import { ensureEmployeeWorkflowTask, finishEmployeeWorkflowTasks, finishWorkflowTasksForActions } from '../utils/employeeWorkflowTask.js';
import { createPurchaseOrder, fetchBillExpenseAccounts, fetchLocation, fetchLocations, fetchNextPurchaseOrderNumber, fetchPurchaseOrder, fetchPurchaseOrderPdf, fetchVendorContact, fetchZohoTaxes, updatePurchaseOrder } from '../services/zohoService.js';
import {
    pendingTaskLabel,
    pendingTaskLine,
    taskIsFinished,
    workOrderStatusForPendings,
    workOrderStepIsOpen,
} from '../utils/workOrderProjectCompletion.js';
import { isJwtSystemSuperUser } from '../utils/systemSuperUser.js';
import { fetchZohoEstimateByNumber, fetchZohoEstimatePdf } from '../services/zohoService.js';
import {
    applyQuotationSnapshot,
    quotationChanges,
    savedQuotation,
    snapshotFromEstimate,
} from '../utils/workOrderQuotationSync.js';
import { buildActualBoq } from '../utils/workOrderActualBoq.js';
import {
    mergeZohoLineIds,
    purchaseOrderChangedInZoho,
    rowsFromZoho,
    zohoPurchaseOrderLines,
    zohoSyncIssues,
} from '../utils/vendorLpoZohoSync.js';
import { actorIsPurchaseOfficer, findPurchaseOfficer } from './inventory/stockApproval.js';
import {
    assertModelNumberAvailable,
    findSameItem,
    nextItemCode,
    resolveItemCatalog,
} from './inventory/items.js';
import { workOrderDetailsPath } from '../utils/workOrderPath.js';
import { alignOpenWorkOrderKickOffTasks } from '../utils/alignWorkOrderKickOff.js';
import { createdWorkOrderTaskName, workOrderDescriptionLabel } from '../utils/workOrderProjectNames.js';
import { applyApprovalStamp, approvalCreateFields, syncCatalogApprovalTask } from '../utils/catalogRecordApproval.js';

const TYPES = new Set(['Standalone', 'Main WO', 'Variation']);
const STATUSES = new Set(['Draft', 'Not Started', 'Awaiting LPO', 'LPO Pending', 'Created', 'In Progress', 'Fully Invoiced', 'Completed']);
const LPO_MODES = new Set(['required', 'not_required', 'received']);
const ATTACHMENT_EXT = /\.(pdf|png|jpe?g|webp|gif|docx?|xlsx?|txt|csv)$/i;
const ATTACHMENT_MIME = new Set([
    'application/pdf',
    'image/png',
    'image/jpeg',
    'image/webp',
    'image/gif',
    'application/msword',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    'application/vnd.ms-excel',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    'text/plain',
    'text/csv',
]);

function cleanText(value, max) {
    return String(value ?? '')
        .replace(/<[^>]*>/g, '')
        .trim()
        .slice(0, max);
}

function cleanMomRows(rows, existing = []) {
    if (!Array.isArray(rows)) return [];
    const prior = new Map((Array.isArray(existing) ? existing : []).map((row) => {
        const plain = row?.toObject ? row.toObject() : row;
        return [String(plain?.id || ''), plain];
    }));
    return rows.slice(0, 100).map((row, index) => {
        const id = cleanText(row?.id, 40) || `mom-${index + 1}`;
        if (String(row?.kind || '').trim() === 'header') {
            return {
                id,
                kind: 'header',
                title: cleanText(row?.title || row?.taskName, 200),
                taskName: '',
                assigneeId: '',
                assigneeName: '',
                completionDate: '',
                taskStatus: '',
                pendingWithId: '',
                pendingWithName: '',
                rejectReason: '',
            };
        }
        const previous = prior.get(id);
        const taskStatus = ['pending', 'completed', 'rejected'].includes(previous?.taskStatus) ? previous.taskStatus : '';
        const locked = taskStatus === 'pending' || taskStatus === 'completed';
        const date = cleanText(row?.completionDate, 10);
        return {
            id,
            kind: '',
            title: '',
            taskName: cleanText(row?.taskName, 200),
            assigneeId: cleanText(row?.assigneeId, 40),
            assigneeName: cleanText(row?.assigneeName, 160),
            completionDate: /^\d{4}-\d{2}-\d{2}$/.test(date) ? date : '',
            taskStatus,
            pendingWithId: locked ? cleanText(previous?.pendingWithId, 40) : cleanText(row?.pendingWithId, 40),
            pendingWithName: locked ? cleanText(previous?.pendingWithName, 160) : cleanText(row?.pendingWithName, 160),
            rejectReason: cleanText(previous?.rejectReason, 1000),
        };
    });
}

function samePartyName(left, right) {
    const normalize = (value) => String(value || '').trim().replace(/\s+/g, ' ').toLowerCase();
    const a = normalize(left);
    const b = normalize(right);
    return Boolean(a) && a === b;
}

async function resolveCrmCustomer(customerId, customerName) {
    const id = cleanText(customerId, 40);
    if (mongoose.isValidObjectId(id)) {
        const byId = await CrmCustomer.findById(id).select('name').lean();
        if (byId?.name) return { id: String(byId._id), name: cleanText(byId.name, 160) };
    }
    const name = cleanText(customerName, 160);
    if (!name) return null;
    const rows = await CrmCustomer.find().select('name').lean();
    const match = rows.find((row) => samePartyName(row.name, name));
    if (!match?.name) return null;
    return { id: String(match._id), name: cleanText(match.name, 160) };
}

async function resolveInventoryVendor(vendorId) {
    const id = cleanText(vendorId, 40);
    if (!id) return { id: '', name: '' };
    if (!mongoose.isValidObjectId(id)) return null;
    const vendor = await InventoryVendor.findById(id).select('name').lean();
    if (!vendor?.name) return null;
    return { id: String(vendor._id), name: cleanText(vendor.name, 160) };
}

function cleanMoney(value) {
    if (value === '' || value === null || value === undefined) return 0;
    const amount = Number(value);
    if (!Number.isFinite(amount) || amount < 0 || amount > 999999999) return null;
    return Math.round(amount * 100) / 100;
}

const LPO_PDF_MAX_BYTES = 5 * 1024 * 1024;

function isPdfAttachment(name, mime) {
    if (!/\.pdf$/i.test(name)) return false;
    return !mime || mime === 'application/octet-stream' || mime === 'application/pdf' || mime === 'application/x-pdf';
}

function readAttachment(file, { required = false, pdfOnly = false, maxBytes = 4 * 1024 * 1024, label = 'Attachment' } = {}) {
    if (!file || typeof file !== 'object') {
        return required ? { error: `${label} is required` } : null;
    }
    const name = cleanText(file.name, 180).replace(/[/\\]/g, '');
    const mime = cleanText(file.mime, 120) || 'application/octet-stream';
    const raw = String(file.data || '');
    const payload = raw.includes(',') ? raw.slice(raw.indexOf(',') + 1).replace(/\s/g, '') : raw.replace(/\s/g, '');
    if (!name || !payload) {
        return required ? { error: `${label} is required` } : null;
    }
    if (pdfOnly) {
        if (!isPdfAttachment(name, mime)) return { error: `${label} must be a PDF` };
    } else if (!ATTACHMENT_EXT.test(name) && !ATTACHMENT_MIME.has(mime)) {
        return { error: 'Attach a PDF, image, Word, or Excel file' };
    }
    if (!/^[A-Za-z0-9+/=]+$/.test(payload)) {
        return { error: `${label} could not be read` };
    }
    const buffer = Buffer.from(payload, 'base64');
    if (pdfOnly && !buffer.subarray(0, Math.min(buffer.length, 1024)).includes(Buffer.from('%PDF'))) {
        return { error: `${label} must be a PDF` };
    }
    if (!buffer.length || buffer.length > maxBytes) {
        const limitMb = Math.round(maxBytes / (1024 * 1024));
        return { error: `${label} must be ${limitMb} MB or smaller` };
    }
    return { name, mime, data: payload, bytes: buffer.length, buffer };
}

const SUPPORTING_DOCUMENT_FILE = { pdfOnly: true, maxBytes: LPO_PDF_MAX_BYTES, label: 'Supporting document' };

async function closeLpoNotFilledNotice(order) {
    if (!order?._id) return;
    try {
        await DashboardAction.updateMany(
            { requestId: order._id, requestType: 'Work Order LPO', status: 'Pending' },
            { $set: { status: 'Dismissed', actionedDate: new Date(), comment: 'LPO notice closed' } },
        );
    } catch (error) {
        console.error('Could not close the LPO notification:', error);
    }
}

const PROJECT_TASK_REQUEST = 'Work Order Project';
const CHECKLIST_REQUEST = 'Work Order Checklist';
const WORK_ORDER_CHECKLIST = [
    { id: 'create', label: 'Work order create' },
    { id: 'sales', label: 'Sales kick off' },
    { id: 'mom', label: 'MOM' },
    { id: 'boq', label: 'Actual BOQ' },
    { id: 'budget', label: 'Budget' },
    { id: 'lpo', label: 'LPO to vendor' },
    { id: 'delivery', label: 'Delivery' },
    { id: 'bill', label: 'Bill entry' },
    { id: 'review', label: 'Budget review' },
    { id: 'completion', label: 'Completion' },
];
const ATTACHMENT_REQUEST = 'Work Order LPO Attachment';
const ACTUAL_BOQ_REQUEST = 'Work Order Actual BOQ';
const VENDOR_LPO_REQUEST = 'Work Order Vendor LPO';
const ACTUAL_BOQ_UPDATE_REQUEST = 'Work Order Actual BOQ Update';
const MATERIAL_REQUEST = 'Work Order MR';
const MOM_REQUEST = 'Work Order MOM';

function actorKeys(req) {
    return [
        req.user?.id,
        req.user?._id,
        req.user?.employeeId,
        req.user?.employeeObjectId,
    ].filter(Boolean).map(String);
}

function actorMatches(req, ids) {
    const keys = new Set(actorKeys(req));
    return (ids || []).some((id) => keys.has(String(id)));
}

async function isProjectCoordinator(req) {
    const coordinator = await findProjectCoordinator();
    if (!coordinator) return false;
    return actorMatches(req, [coordinator._id, coordinator.employeeId]);
}

async function loadQuotationEstimate(number) {
    return fetchZohoEstimateByNumber(number, { allowClosed: true });
}

async function captureQuotationFile({ estimateId = '', number = '' } = {}) {
    const quoteNumber = String(number || '').trim();
    const quoteId = String(estimateId || '').trim();
    if (!quoteNumber && !quoteId) return null;
    const { buffer, filename } = await fetchZohoEstimatePdf({ estimateId: quoteId, number: quoteNumber });
    if (!buffer?.length || buffer.length > 12 * 1024 * 1024) return null;
    return {
        name: filename || `Quotation-${quoteNumber || quoteId}.pdf`,
        mime: 'application/pdf',
        data: buffer.toString('base64'),
        bytes: buffer.length,
    };
}

const WORK_ORDER_FLOWCHART_ROLES = [
    { category: 'projectcoordinator', label: 'Project Coordinator' },
    { category: 'projectmanager', label: 'Project Manager' },
    { category: 'logisticcontroller', label: 'Logistic Controller' },
];

function flowchartRoleMessage(labels) {
    const names = labels.filter(Boolean);
    const list = names.length <= 1
        ? (names[0] || 'the required roles')
        : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
    return `Assign an active ${list} on the flowchart before creating a work order.`;
}

async function missingWorkOrderFlowchartRoles() {
    const rows = await Flowchart.find({
        category: { $in: WORK_ORDER_FLOWCHART_ROLES.map((role) => role.category) },
    }).select('category status').lean();
    const statusByCategory = new Map();
    for (const row of rows) {
        if (row.status === 'Active' || !statusByCategory.has(row.category)) {
            statusByCategory.set(row.category, row.status);
        }
    }
    return WORK_ORDER_FLOWCHART_ROLES
        .filter((role) => statusByCategory.get(role.category) !== 'Active')
        .map((role) => ({
            ...role,
            label: statusByCategory.get(role.category) === 'Pending'
                ? `${role.label} (pending approval)`
                : role.label,
        }));
}

async function findProjectCoordinator() {
    const row = await Flowchart.findOne({ category: 'projectcoordinator', status: 'Active' })
        .sort({ updatedAt: -1 })
        .select('empObjectId employeeId employeeName companyEmail')
        .lean();
    if (!row) return null;
    let employee = null;
    if (row.empObjectId && mongoose.Types.ObjectId.isValid(String(row.empObjectId))) {
        employee = await EmployeeBasic.findById(row.empObjectId)
            .select('firstName lastName companyEmail workEmail status profileStatus employeeId primaryReportee')
            .populate('primaryReportee', 'companyEmail workEmail status profileStatus')
            .lean();
    }
    if (!employee && row.employeeId) {
        employee = await EmployeeBasic.findOne({ employeeId: row.employeeId })
            .select('firstName lastName companyEmail workEmail status profileStatus employeeId primaryReportee')
            .populate('primaryReportee', 'companyEmail workEmail status profileStatus')
            .lean();
    }
    return employee;
}

async function findAccounts() {
    const row = await Flowchart.findOne({ category: 'accounts', status: 'Active' })
        .sort({ updatedAt: -1 })
        .select('empObjectId employeeId employeeName companyEmail')
        .lean();
    if (!row) return null;
    let employee = null;
    if (row.empObjectId && mongoose.Types.ObjectId.isValid(String(row.empObjectId))) {
        employee = await EmployeeBasic.findById(row.empObjectId)
            .select('firstName lastName companyEmail workEmail status profileStatus employeeId primaryReportee')
            .populate('primaryReportee', 'companyEmail workEmail status profileStatus')
            .lean();
    }
    if (!employee && row.employeeId) {
        employee = await EmployeeBasic.findOne({ employeeId: row.employeeId })
            .select('firstName lastName companyEmail workEmail status profileStatus employeeId primaryReportee')
            .populate('primaryReportee', 'companyEmail workEmail status profileStatus')
            .lean();
    }
    return employee;
}

async function isAccounts(req) {
    const accounts = await findAccounts();
    if (!accounts) return false;
    return actorMatches(req, [accounts._id, accounts.employeeId]);
}

async function accountsName() {
    const row = await Flowchart.findOne({ category: 'accounts', status: 'Active' })
        .sort({ updatedAt: -1 })
        .select('employeeName')
        .lean();
    const fromChart = String(row?.employeeName || '').trim();
    if (fromChart) return fromChart;
    const accounts = await findAccounts();
    return [accounts?.firstName, accounts?.lastName].filter(Boolean).join(' ').trim();
}

async function projectCoordinatorName() {
    const row = await Flowchart.findOne({ category: 'projectcoordinator', status: 'Active' })
        .sort({ updatedAt: -1 })
        .select('employeeName')
        .lean();
    const fromChart = String(row?.employeeName || '').trim();
    if (fromChart) return fromChart;
    const coordinator = await findProjectCoordinator();
    return [coordinator?.firstName, coordinator?.lastName].filter(Boolean).join(' ').trim();
}

async function findProjectManager() {
    const row = await Flowchart.findOne({ category: 'projectmanager', status: 'Active' })
        .sort({ updatedAt: -1 })
        .select('empObjectId employeeId employeeName')
        .lean();
    if (!row) return null;
    let employee = null;
    if (row.empObjectId && mongoose.Types.ObjectId.isValid(String(row.empObjectId))) {
        employee = await EmployeeBasic.findById(row.empObjectId)
            .select('firstName lastName companyEmail workEmail status profileStatus employeeId primaryReportee')
            .populate('primaryReportee', 'companyEmail workEmail status profileStatus')
            .lean();
    }
    if (!employee && row.employeeId) {
        employee = await EmployeeBasic.findOne({ employeeId: row.employeeId })
            .select('firstName lastName companyEmail workEmail status profileStatus employeeId primaryReportee')
            .populate('primaryReportee', 'companyEmail workEmail status profileStatus')
            .lean();
    }
    return employee;
}

async function projectManagerName() {
    const row = await Flowchart.findOne({ category: 'projectmanager', status: 'Active' })
        .sort({ updatedAt: -1 })
        .select('employeeName')
        .lean();
    const fromChart = String(row?.employeeName || '').trim();
    if (fromChart) return fromChart;
    const manager = await findProjectManager();
    return [manager?.firstName, manager?.lastName].filter(Boolean).join(' ').trim();
}

async function isProjectManager(req) {
    const manager = await findProjectManager();
    if (!manager) return false;
    return actorMatches(req, [manager._id, manager.employeeId]);
}

async function closeAttachmentRequest(order, actorName) {
    if (!order?._id) return;
    try {
        await DashboardAction.updateMany(
            { requestId: order._id, requestType: ATTACHMENT_REQUEST, status: 'Pending' },
            { $set: { status: 'Dismissed', actionedDate: new Date(), comment: 'Attachment uploaded' } },
        );
        await finishEmployeeWorkflowTasks(order._id, ATTACHMENT_REQUEST, {
            detail: 'Attachment uploaded.',
            actorName: actorName || 'Employee',
        });
    } catch (error) {
        console.error('Could not close the attachment request:', error);
    }
}

async function openAttachmentRequest(order, senderName) {
    const copy = lpoAttachmentNotice(order.workOrderNo);
    const coordinator = await findProjectCoordinator();
    order.attachmentPending = true;
    order.lpoAlert = {
        active: true,
        kind: 'attachment',
        message: copy.message,
        sentAt: new Date(),
        sentByName: senderName || '',
        sentById: '',
        attachmentName: '',
        attachmentMime: '',
        attachmentData: '',
        attachmentBytes: 0,
        emailed: false,
        emailTo: '',
        forEmployeeIds: coordinator
            ? [String(coordinator._id), String(coordinator.employeeId || '')].filter(Boolean)
            : [],
    };
    let emailed = false;
    let email = '';
    let message = coordinator
        ? copy.message
        : 'Work order created. No active Project Coordinator is set on the flowchart, so the upload notice was not sent.';
    if (coordinator?._id) {
        await syncDashboardAction({
            requestId: order._id,
            requestType: ATTACHMENT_REQUEST,
            assignedTo: coordinator._id,
            status: 'Pending',
            subjectName: order.customer || '',
            requestedByName: senderName || '',
            extra1: copy.extra1,
            extra2: copy.extra2,
            extra3: JSON.stringify({
                path: `${workOrderDetailsPath(order._id, 'lpo')}`,
            }),
        });
        try {
            const notice = await sendWorkOrderAttachmentRequestEmail({
                employee: coordinator,
                workOrderNo: order.workOrderNo,
                workOrderId: String(order._id),
            });
            emailed = Boolean(notice.emailed);
            email = notice.email || '';
            message = notice.message || copy.message;
        } catch (error) {
            console.error('Work order attachment email failed:', error);
            message = 'Email could not be sent. The notification was still saved.';
        }
    }
    order.lpoAlert.emailed = emailed;
    order.lpoAlert.emailTo = email;
    order.markModified('lpoAlert');
    await order.save();
    return { emailed, email, message };
}

async function loadFollowUpEmployee(id) {
    if (!id || !mongoose.Types.ObjectId.isValid(String(id))) return null;
    return EmployeeBasic.findById(id)
        .select('firstName lastName companyEmail workEmail status profileStatus employeeId primaryReportee')
        .populate('primaryReportee', 'companyEmail workEmail status profileStatus')
        .lean();
}

async function closeLpoFollowUps(order, actorName, detail) {
    if (!order?._id) return;
    try {
        await DashboardAction.updateMany(
            {
                requestId: order._id,
                requestType: { $in: ['Work Order LPO', ATTACHMENT_REQUEST, 'Work Order LPO Approval'] },
                status: 'Pending',
            },
            { $set: { status: 'Approved', actionedDate: new Date(), comment: detail || 'LPO follow-up completed' } },
        );
        await finishEmployeeWorkflowTasks(order._id, 'Work Order LPO', {
            detail: detail || 'LPO follow-up completed.',
            actorName: actorName || 'Employee',
        });
        await finishEmployeeWorkflowTasks(order._id, ATTACHMENT_REQUEST, {
            detail: detail || 'LPO follow-up completed.',
            actorName: actorName || 'Employee',
        });
        await finishEmployeeWorkflowTasks(order._id, 'Work Order LPO Approval', {
            detail: detail || 'LPO follow-up completed.',
            actorName: actorName || 'Employee',
        });
    } catch (error) {
        console.error('Could not close the LPO follow-up:', error);
    }
}

async function openSalespersonFollowUp(order, senderName) {
    const notice = salespersonFollowUpNotice(order.workOrderNo);
    const employee = await loadFollowUpEmployee(order.salespersonId);
    const forEmployeeIds = [order.salespersonId, order.salespersonEmployeeId, employee?._id, employee?.employeeId]
        .filter(Boolean)
        .map(String);
    order.lpoFollowUp = 'salesperson';
    order.status = 'LPO Pending';
    order.lpoAlert = {
        active: true,
        kind: 'salesperson',
        message: notice.message,
        sentAt: new Date(),
        sentByName: senderName || '',
        sentById: '',
        attachmentName: order.supportingDocument?.name || '',
        attachmentMime: '',
        attachmentData: '',
        attachmentBytes: order.supportingDocument?.bytes || 0,
        emailed: false,
        emailTo: '',
        forEmployeeIds,
    };
    let emailed = false;
    let email = '';
    let message = employee
        ? notice.message
        : 'Work order created. The salesperson could not be notified.';
    if (employee?._id) {
        await syncDashboardAction({
            requestId: order._id,
            requestType: 'Work Order LPO',
            assignedTo: employee._id,
            status: 'Pending',
            subjectName: order.customer || '',
            requestedByName: senderName || '',
            extra1: notice.extra1,
            extra2: notice.extra2,
            extra3: JSON.stringify({
                path: `${workOrderDetailsPath(order._id, 'lpo')}`,
            }),
        });
        try {
            const sent = await sendWorkOrderFollowUpEmail({
                employee,
                notice,
                workOrderId: String(order._id),
            });
            emailed = Boolean(sent.emailed);
            email = sent.email || '';
            message = sent.message || notice.message;
        } catch (error) {
            console.error('Work order salesperson email failed:', error);
            message = 'Email could not be sent. The notification was still saved.';
        }
    }
    order.lpoAlert.emailed = emailed;
    order.lpoAlert.emailTo = email;
    order.markModified('lpoAlert');
    await order.save();
    return { emailed, email, message };
}

async function ensureCoordinatorProjectTask(order) {
    const coordinator = await findProjectCoordinator();
    if (!coordinator?._id || !order?._id) return;
    const coordinatorName = [coordinator.firstName, coordinator.lastName].filter(Boolean).join(' ').trim()
        || await projectCoordinatorName();
    const number = order.workOrderNo || '';
    const createdTitle = createdWorkOrderTaskName(order);
    await syncDashboardAction({
        requestId: order._id,
        requestType: PROJECT_TASK_REQUEST,
        assignedTo: coordinator._id,
        status: 'Pending',
        subjectName: order.customer || '',
        requestedByName: coordinatorName,
        extra1: createdTitle,
        extra2: number,
        extra3: JSON.stringify({ path: workOrderDetailsPath(order._id, 'overview') }),
    });
    const action = await DashboardAction.findOne({
        requestId: order._id,
        requestType: PROJECT_TASK_REQUEST,
        status: 'Pending',
    }).sort({ updatedAt: -1 });
    if (!action) return;
    const workflow = await TaskManagerTask.findOne({
        sourceDashboardActionId: action._id,
        status: { $nin: ['Cancelled'] },
    }).sort({ updatedAt: -1 });
    const storedNumber = await oneTaskNumber({
        actionId: String(action._id),
        requestDate: action.requestedDate || new Date(),
    });
    if (workflow) {
        if (storedNumber && !String(workflow.taskNumber || '').trim()) workflow.taskNumber = storedNumber;
        if (workflow.taskType !== 'Project Task') workflow.taskType = 'Project Task';
        await workflow.save();
    }
    try {
        await sendProjectCoordinatorTaskEmail({
            employee: coordinator,
            order,
            taskNumber: listedProjectTaskNumber(order.workOrderNo, storedNumber),
            taskName: createdTitle,
            taskStatus: 'Pending',
            assignedBy: coordinatorName,
            assignedTo: coordinatorName,
            actionId: String(action._id),
            remarks: `Created and assigned to ${coordinatorName}.`,
        });
    } catch (error) {
        console.error('Project coordinator task email failed:', error);
    }
}

async function ensureSalesKickOffTask(order, senderName) {
    if (!order?._id) return { emailed: false, message: '' };
    const coordinator = await findProjectCoordinator();
    const coordinatorName = [coordinator?.firstName, coordinator?.lastName].filter(Boolean).join(' ').trim()
        || await projectCoordinatorName();
    if (!coordinator?._id) {
        return {
            emailed: false,
            message: 'Kick off was not assigned. No active Project Coordinator is set on the flowchart.',
        };
    }
    const number = order.workOrderNo || 'this work order';
    await alignOpenWorkOrderKickOffTasks(order._id);
    await syncDashboardAction({
        requestId: order._id,
        requestType: CHECKLIST_REQUEST,
        assignedTo: coordinator._id,
        status: 'Pending',
        subjectName: order.customer || '',
        requestedByName: senderName || coordinatorName,
        extra1: 'Kick off',
        extra2: number,
        extra3: JSON.stringify({
            checklistId: 'sales',
            path: workOrderDetailsPath(order._id, 'workflow'),
        }),
    });
    const notice = {
        extra1: 'Kick off',
        extra2: `Kick off for ${number} is pending with ${coordinatorName || 'the project coordinator'}.`,
        subject: `${number}: kick off`,
        message: `Kick off for ${number} is pending with ${coordinatorName || 'the project coordinator'}.`,
    };
    try {
        const sent = await sendWorkOrderFollowUpEmail({
            employee: coordinator,
            notice,
            workOrderId: String(order._id),
            section: 'workflow',
        });
        return { emailed: Boolean(sent.emailed), message: sent.message || notice.message };
    } catch (error) {
        console.error('Kick off email failed:', error);
        return { emailed: false, message: 'Email could not be sent. The kick off task was still saved.' };
    }
}

async function openAccountsLpoFollowUp(order, senderName) {
    const notice = accountsLpoNotice(order.workOrderNo);
    const accounts = await findAccounts();
    const forEmployeeIds = accounts
        ? [String(accounts._id), String(accounts.employeeId || '')].filter(Boolean)
        : [];
    order.lpoFollowUp = 'accounts';
    order.status = 'LPO Pending';
    order.attachmentPending = false;
    order.lpoAlert = {
        active: true,
        kind: 'accounts',
        message: notice.message,
        sentAt: new Date(),
        sentByName: senderName || '',
        sentById: '',
        attachmentName: '',
        attachmentMime: '',
        attachmentData: '',
        attachmentBytes: 0,
        emailed: false,
        emailTo: '',
        forEmployeeIds,
    };
    let emailed = false;
    let email = '';
    let message = accounts
        ? notice.message
        : 'Work order created. No active Accounts person is set on the flowchart, so the LPO notice was not sent.';
    if (accounts?._id) {
        await syncDashboardAction({
            requestId: order._id,
            requestType: ATTACHMENT_REQUEST,
            assignedTo: accounts._id,
            status: 'Pending',
            subjectName: order.customer || '',
            requestedByName: senderName || '',
            extra1: notice.extra1,
            extra2: notice.extra2,
            extra3: JSON.stringify({
                path: `${workOrderDetailsPath(order._id, 'lpo')}`,
            }),
        });
        try {
            const sent = await sendWorkOrderFollowUpEmail({
                employee: accounts,
                notice,
                workOrderId: String(order._id),
                section: 'lpo',
            });
            emailed = Boolean(sent.emailed);
            email = sent.email || '';
            message = sent.message || notice.message;
        } catch (error) {
            console.error('Work order accounts LPO email failed:', error);
            message = 'Email could not be sent. The notification was still saved.';
        }
    }
    order.lpoAlert.emailed = emailed;
    order.lpoAlert.emailTo = email;
    order.markModified('lpoAlert');
    await order.save();
    return { emailed, email, message };
}

async function canCompleteLpoFollowUp(req, order) {
    if (isJwtSystemSuperUser(req.user)) return true;
    const ids = [
        ...(order.lpoAlert?.forEmployeeIds || []),
        order.salespersonId,
        order.salespersonEmployeeId,
    ];
    if (order.lpoFollowUp === 'salesperson') return actorMatches(req, ids);
    if (order.lpoFollowUp === 'coordinator') {
        if (actorMatches(req, order.lpoAlert?.forEmployeeIds || [])) return true;
        return isProjectCoordinator(req);
    }
    if (order.lpoFollowUp === 'accounts') {
        if (actorMatches(req, order.lpoAlert?.forEmployeeIds || [])) return true;
        return isAccounts(req);
    }
    return false;
}

async function openLpoNotFilledNotice(order, senderName) {
    const notice = lpoNotFilledNotice({
        senderName,
        workOrderNo: order.workOrderNo,
        customer: order.customer,
    });
    if (mongoose.Types.ObjectId.isValid(String(order.salespersonId || ''))) {
        await syncDashboardAction({
            requestId: order._id,
            requestType: 'Work Order LPO',
            assignedTo: order.salespersonId,
            status: 'Pending',
            subjectName: order.customer || '',
            requestedByName: senderName || '',
            extra1: notice.extra1,
            extra2: notice.extra2,
            extra3: JSON.stringify({ path: `${workOrderDetailsPath(order._id)}` }),
        });
    }
    return notice;
}

function presentWorkOrder(order, { includeFiles = false } = {}) {
    const row = order?.toObject ? order.toObject() : { ...order };
    if (Array.isArray(row.lpos)) {
        row.lpos = row.lpos.map((lpo) => {
            const next = { ...lpo };
            if (!includeFiles) delete next.attachmentData;
            return next;
        });
    }
    if (row.lpoAlert) {
        const alert = { ...row.lpoAlert };
        if (!includeFiles) delete alert.attachmentData;
        row.lpoAlert = alert;
    }
    if (row.supportingDocument) {
        const document = { ...row.supportingDocument };
        if (!includeFiles) delete document.data;
        row.supportingDocument = document;
    }
    if (row.lpoApproval) {
        const approval = { ...row.lpoApproval };
        if (!includeFiles) delete approval.attachmentData;
        row.lpoApproval = approval;
    }
    if (row.quotationFile) {
        const file = { ...row.quotationFile };
        delete file.data;
        row.quotationFile = file;
    }
    if (Array.isArray(row.oldDocuments)) {
        row.oldDocuments = row.oldDocuments.map((document) => {
            const next = { ...document };
            if (!includeFiles) delete next.data;
            return next;
        });
    }
    return row;
}

function lpoStatusLabel(mode) {
    if (mode === 'received') return 'LPO received';
    if (mode === 'not_required') return 'Not required';
    if (mode === 'required') return 'Required';
    return '';
}

function archivedFileRow(file, extra) {
    return {
        name: String(file?.name || '').trim(),
        mime: file?.mime || '',
        data: file?.data || '',
        bytes: Number(file?.bytes) || 0,
        kind: extra.kind,
        fromStatus: extra.fromStatus,
        fromLpoMode: extra.fromLpoMode,
        note: extra.note || '',
        reason: extra.reason || '',
        replacedAt: extra.replacedAt,
        replacedByName: extra.replacedByName || '',
    };
}

function archiveRows(order, rows) {
    const stored = rows.filter((row) => row.name || row.note);
    if (!stored.length) return;
    if (!Array.isArray(order.oldDocuments)) order.oldDocuments = [];
    const signature = stored
        .map((row) => [row.kind, row.name, row.bytes, row.fromStatus, row.fromLpoMode, row.note].join('|'))
        .join('||');
    if (order.oldDocuments.some((row) => row.archiveSignature === signature)) return;
    stored.forEach((row) => {
        order.oldDocuments.push({ ...row, archiveSignature: signature });
    });
    order.markModified('oldDocuments');
}

function archivePreviousStatus(order, actorName, reason) {
    const fromStatus = order.status || '';
    const fromLpoMode = order.lpoMode || 'required';
    const replacedAt = new Date();
    const note = String(order.supportingNote || '').trim();
    const extra = {
        fromStatus,
        fromLpoMode,
        replacedAt,
        replacedByName: actorName || '',
        reason: reason || '',
    };
    const rows = [];
    (order.lpos || []).forEach((lpo) => {
        if (!lpo?.attachmentName && !lpo?.lpoNo) return;
        rows.push(archivedFileRow(
            {
                name: lpo.attachmentName || lpo.lpoNo,
                mime: lpo.attachmentMime,
                data: lpo.attachmentData,
                bytes: lpo.attachmentBytes,
            },
            {
                ...extra,
                kind: 'LPO',
                note: [lpo.lpoNo, lpo.lpoDate, note].filter(Boolean).join(' · '),
            },
        ));
    });
    if (order.supportingDocument?.name) {
        rows.push(archivedFileRow(order.supportingDocument, { ...extra, kind: 'Supporting document', note }));
    }
    const alertName = order.lpoAlert?.attachmentName || '';
    if (alertName && alertName !== order.supportingDocument?.name) {
        rows.push(archivedFileRow(
            {
                name: alertName,
                mime: order.lpoAlert.attachmentMime,
                data: order.lpoAlert.attachmentData,
                bytes: order.lpoAlert.attachmentBytes,
            },
            { ...extra, kind: 'LPO notice', note: order.lpoAlert.message || note },
        ));
    }
    if (!rows.length) {
        rows.push(archivedFileRow(
            { name: [fromStatus || 'Status', lpoStatusLabel(fromLpoMode)].filter(Boolean).join(' · ') },
            { ...extra, kind: 'Status', note: note || reason || '' },
        ));
    }
    archiveRows(order, rows);
}

function archiveReplacedFile(order, file, { kind, note, actorName }) {
    if (!file?.name) return;
    archiveRows(order, [archivedFileRow(file, {
        kind,
        fromStatus: order.status || '',
        fromLpoMode: order.lpoMode || '',
        note: note || '',
        reason: 'File replaced',
        replacedAt: new Date(),
        replacedByName: actorName || '',
    })]);
}

function statusOrLpoWillChange(order, body) {
    if (!body) return false;
    if (body.submitLpoUpdate || body.decideLpoApproval || body.saveLpoDraft) return false;
    if (body.completeLpoFollowUp || body.uploadPendingAttachment || body.lpo || body.sendNotRequired) return true;
    if (body.status && body.status !== order.status) return true;
    if (body.lpoMode && body.lpoMode !== order.lpoMode) return true;
    return false;
}

const LPO_WAITING_STATUSES = new Set(['Draft', 'Not Started', 'Awaiting LPO', 'LPO Pending']);

function lpoChoiceLabel(mode) {
    if (mode === 'received') return 'LPO received';
    if (mode === 'not_required') return 'Not required';
    if (mode === 'required') return 'Required';
    return 'Required';
}

function clearedLpoApproval() {
    return {
        status: '',
        stage: '',
        mode: '',
        note: '',
        reason: '',
        requestedByName: '',
        requestedById: '',
        lpoNo: '',
        lpoDate: '',
        lpoValue: 0,
        attachmentName: '',
        attachmentMime: '',
        attachmentData: '',
        attachmentBytes: 0,
    };
}

function storedSupportFile(order) {
    const document = order?.supportingDocument;
    if (!document?.data && !document?.name) return null;
    return {
        name: document.name || '',
        mime: document.mime || '',
        data: document.data || '',
        bytes: document.bytes || 0,
    };
}

function storedLpoRowFile(order) {
    const row = (Array.isArray(order?.lpos) ? order.lpos : []).find((item) => item?.attachmentData || item?.attachmentName);
    if (!row) return null;
    return {
        name: row.attachmentName || '',
        mime: row.attachmentMime || '',
        data: row.attachmentData || '',
        bytes: row.attachmentBytes || 0,
    };
}

function storedApprovalFile(order) {
    const approval = order?.lpoApproval;
    if (!approval?.attachmentName && !approval?.attachmentData) return null;
    return {
        name: approval.attachmentName || '',
        mime: approval.attachmentMime || '',
        data: approval.attachmentData || '',
        bytes: approval.attachmentBytes || 0,
    };
}

function readOptionalFile(raw, options = {}) {
    if (!raw) return null;
    const file = readAttachment(raw, { required: false, ...options });
    if (!file) return null;
    if (file.error) return file;
    return file;
}

function readLpoUpdate(body, order, { draft = false } = {}) {
    const mode = LPO_MODES.has(body?.lpoMode) ? body.lpoMode : '';
    if (!mode) return { error: 'Choose Required, Not required, or LPO received' };
    if (mode === 'required') return { mode };
    if (mode === 'not_required') {
        const note = cleanText(body?.supportingNote, 1000);
        const uploaded = readOptionalFile(body?.attachment, SUPPORTING_DOCUMENT_FILE);
        if (uploaded?.error) {
            return { error: uploaded.error === 'Attachment is required' ? 'Supporting document is required' : uploaded.error };
        }
        const file = uploaded || storedApprovalFile(order) || storedSupportFile(order);
        if (!draft && !note) return { error: 'Reason is required' };
        if (!draft && !file?.data) return { error: 'Supporting document is required' };
        return { mode, note, file };
    }
    const lpoNo = cleanText(body?.lpo?.lpoNo, 80);
    const lpoDate = cleanText(body?.lpo?.lpoDate, 10);
    let lpoValue = cleanMoney(body?.lpo?.lpoValue);
    const quoteTotal = Number(order.value) || 0;
    if (!(lpoValue > 0) && quoteTotal > 0 && !draft) lpoValue = quoteTotal;
    if (quoteTotal > 0 && lpoValue && Math.abs(lpoValue - quoteTotal) > 0.009) {
        return { error: 'LPO value must match the quotation total' };
    }
    if (lpoDate && lpoDate > dubaiDateKey()) return { error: 'LPO date cannot be after today' };
    if (lpoDate && !/^\d{4}-\d{2}-\d{2}$/.test(lpoDate)) return { error: 'LPO date is not valid' };
    const uploaded = readOptionalFile(body?.lpo?.attachment, { pdfOnly: true, maxBytes: LPO_PDF_MAX_BYTES });
    if (uploaded?.error) return { error: uploaded.error };
    const file = uploaded || storedApprovalFile(order) || storedLpoRowFile(order);
    if (!draft && (!lpoNo || !/^\d{4}-\d{2}-\d{2}$/.test(lpoDate) || !(lpoValue > 0) || !file?.data)) {
        return { error: 'LPO number, date, value and attachment are required' };
    }
    return { mode, lpoNo, lpoDate, lpoValue, file };
}

function approvalFromPayload(order, payload, actorName, req, status, stage = '') {
    const previous = order.lpoApproval || {};
    const file = payload.file;
    return {
        status,
        stage: stage || previous.stage || '',
        mode: payload.mode,
        note: payload.note || '',
        reason: '',
        requestedByName: actorName,
        requestedById: req.user?.id ? String(req.user.id) : (previous.requestedById || ''),
        requestedAt: status === 'pending' && previous.requestedAt ? previous.requestedAt : new Date(),
        lpoNo: payload.lpoNo || '',
        lpoDate: payload.lpoDate || '',
        lpoValue: payload.lpoValue || 0,
        attachmentName: file?.name || '',
        attachmentMime: file?.mime || '',
        attachmentData: file?.data || '',
        attachmentBytes: file?.bytes || 0,
    };
}

function clearSavedLpoRows(order) {
    order.lpos = [];
    order.lpoNo = '';
    order.markModified('lpos');
}

function clearSupportingDocument(order) {
    order.supportingNote = '';
    order.supportingDocument = { name: '', mime: '', data: '', bytes: 0 };
    order.markModified('supportingDocument');
}

function applyLpoUpdate(order, payload, actorName) {
    archivePreviousStatus(order, actorName, 'LPO updated');
    if (payload.mode === 'not_required') {
        order.supportingNote = payload.note;
        order.supportingDocument = {
            name: payload.file.name,
            mime: payload.file.mime,
            data: payload.file.data,
            bytes: payload.file.bytes,
        };
        order.markModified('supportingDocument');
        order.lpoMode = 'not_required';
        if (LPO_WAITING_STATUSES.has(order.status)) order.status = 'Created';
        clearSavedLpoRows(order);
    } else if (payload.mode === 'required') {
        order.lpoMode = 'required';
        if (LPO_WAITING_STATUSES.has(order.status)) order.status = 'Created';
        clearSavedLpoRows(order);
        clearSupportingDocument(order);
    } else {
        const row = {
            lpoNo: payload.lpoNo,
            lpoDate: payload.lpoDate,
            lpoValue: payload.lpoValue,
            attachmentName: payload.file.name,
            attachmentMime: payload.file.mime,
            attachmentData: payload.file.data,
            attachmentBytes: payload.file.bytes,
        };
        if (!Array.isArray(order.lpos)) order.lpos = [];
        if (order.lpos.length) order.lpos.splice(0, 1, row);
        else order.lpos.push(row);
        order.lpoNo = payload.lpoNo;
        order.lpoMode = 'received';
        if (LPO_WAITING_STATUSES.has(order.status)) order.status = 'Created';
        order.markModified('lpos');
        clearSupportingDocument(order);
    }
    order.lpoFollowUp = '';
    order.attachmentPending = false;
    order.lpoLocked = true;
    order.lpoApproval = clearedLpoApproval();
    order.markModified('lpoApproval');
    if (order.lpoAlert) {
        order.lpoAlert.active = false;
        order.markModified('lpoAlert');
    }
}

function payloadFromApproval(approval) {
    const file = approval?.attachmentName ? {
        name: approval.attachmentName,
        mime: approval.attachmentMime || '',
        data: approval.attachmentData || '',
        bytes: approval.attachmentBytes || 0,
    } : null;
    if (approval?.mode === 'required') return { mode: 'required' };
    if (approval?.mode === 'not_required') return { mode: 'not_required', note: approval.note || '', file };
    return {
        mode: 'received',
        lpoNo: approval?.lpoNo || '',
        lpoDate: approval?.lpoDate || '',
        lpoValue: approval?.lpoValue || 0,
        file,
    };
}

async function closeLpoApprovalNotice(order) {
    if (!order?._id) return;
    try {
        await removePendingLpoApprovalTasks(order._id);
    } catch (error) {
        console.error('Could not close the LPO approval:', error);
    }
}

function isOrderSalesperson(req, order) {
    return actorMatches(req, [order?.salespersonId, order?.salespersonEmployeeId]);
}

/**
 * Anyone with production permission can send the LPO.
 * Required goes to Accounts, then the project manager.
 * Not required goes to the salesperson, then the project manager.
 * The project manager is the last approval. Sending it as that person saves it.
 */
function lpoWaitingMessage(order) {
    const stage = order?.lpoApproval?.stage || 'manager';
    if (stage === 'accounts') return 'This LPO is waiting for Accounts';
    if (stage === 'salesperson') return 'This LPO is waiting for the salesperson';
    return 'This LPO is waiting for the project manager';
}

async function canDecideLpoApproval(req, order) {
    if (isJwtSystemSuperUser(req.user) || await isProjectManager(req)) return true;
    const stage = order?.lpoApproval?.stage || 'manager';
    if (stage === 'accounts') return isAccounts(req);
    if (stage === 'salesperson') return isOrderSalesperson(req, order);
    return false;
}

async function lpoApprovalRoute(order, payload, req) {
    if (isJwtSystemSuperUser(req.user) || await isProjectManager(req)) return 'apply';
    const current = order?.lpoMode || 'required';
    if (
        payload.mode === 'received'
        && (current === 'required' || order?.lpoFollowUp === 'accounts')
        && !(await isAccounts(req))
    ) {
        return 'accounts';
    }
    const salespersonStep = payload.mode === 'not_required'
        || (payload.mode === 'received' && (current === 'not_required' || order?.lpoFollowUp === 'salesperson'));
    if (salespersonStep && !isOrderSalesperson(req, order)) {
        return 'salesperson';
    }
    return 'manager';
}

async function notifyLpoApprover(order, actorName, payload, employee, roleLabel, forwards) {
    if (!employee?._id) {
        return { emailed: false, message: `Assign an active ${roleLabel} before sending this LPO for approval.` };
    }
    const label = lpoChoiceLabel(payload.mode);
    const notice = {
        message: `Approve the LPO on ${order.workOrderNo}`,
        subject: `${order.workOrderNo}: LPO approval`,
        extra1: `Approve the LPO on ${order.workOrderNo}`,
        extra2: forwards
            ? `${actorName} chose ${label}. Approve to send it to the project manager, or reject with a reason.`
            : `${actorName} chose ${label}. Approve to change the status, or reject with a reason.`,
    };
    const handed = await handLpoApprovalToExistingTask(order, employee, actorName);
    if (!handed) await openLpoApprovalTask(order, employee, actorName);
    let emailed = false;
    let message = notice.message;
    try {
        const sent = await sendWorkOrderFollowUpEmail({
            employee,
            notice,
            workOrderId: String(order._id),
        });
        emailed = Boolean(sent.emailed);
        message = sent.message || notice.message;
    } catch (error) {
        console.error('Work order LPO approval email failed:', error);
        message = 'Email could not be sent. The approval was still saved.';
    }
    return { emailed, message, employee };
}

async function notifyProjectManager(order, actorName, payload) {
    const manager = await findProjectManager();
    return notifyLpoApprover(order, actorName, payload, manager, 'Project Manager on the flowchart', false);
}

async function notifyApprovalRoute(order, actorName, payload, route) {
    if (route === 'accounts') {
        return notifyLpoApprover(order, actorName, payload, await findAccounts(), 'Accounts person on the flowchart', true);
    }
    if (route === 'salesperson') {
        const salesperson = await loadFollowUpEmployee(order.salespersonId);
        return notifyLpoApprover(order, actorName, payload, salesperson, 'salesperson', true);
    }
    return notifyProjectManager(order, actorName, payload);
}

const ACTUAL_BOQ_FIELDS = [
    'slNo', 'category', 'subcategory', 'item', 'brand', 'modelNo',
    'descriptionNew', 'descriptionOld', 'quantity', 'unitPrice', 'total',
    'vendorName', 'paymentTerms',
];
const ACTUAL_BOQ_IDS = ['itemId', 'categoryId', 'subcategoryId', 'itemOptionId', 'brandId'];

function cleanBoqLine(row) {
    const next = { kind: 'line' };
    ACTUAL_BOQ_IDS.forEach((key) => {
        next[key] = cleanText(row?.[key], 40);
    });
    ACTUAL_BOQ_FIELDS.forEach((key) => {
        const value = row?.[key];
        if (key === 'quantity' || key === 'unitPrice' || key === 'total' || key === 'slNo') {
            if (value === '' || value == null) next[key] = '';
            else {
                const amount = Number(value);
                next[key] = Number.isFinite(amount) ? amount : cleanText(value, 40);
            }
        } else {
            next[key] = cleanText(value, 2000);
        }
    });
    const purchaserStatus = cleanText(row?.purchaserItemStatus, 20);
    if (purchaserStatus === 'pending' || purchaserStatus === 'approved' || purchaserStatus === 'rejected') {
        next.purchaserItemStatus = purchaserStatus;
    }
    const itemKey = cleanText(row?.newItemKey, 2000);
    if (itemKey) next.newItemKey = itemKey;
    const unit = cleanText(row?.unitOfMeasure, 40);
    if (unit === 'Box' || unit === 'Metre' || unit === 'Quantity') next.unitOfMeasure = unit;
    next.manufacturerPartNumber = cleanText(row?.manufacturerPartNumber, 160);
    next.hsCode = cleanText(row?.hsCode, 80);
    next.countryOfOrigin = cleanText(row?.countryOfOrigin, 120);
    const reservation = Number(row?.reservationQuantity);
    if (Number.isFinite(reservation) && reservation >= 0) next.reservationQuantity = reservation;
    const clientKey = cleanBoqClientKey(row?.clientKey);
    if (clientKey) next.clientKey = clientKey;
    const rowHeight = cleanBoqRowHeight(row?.rowHeight);
    if (rowHeight) next.rowHeight = rowHeight;
    return next;
}

const BOQ_LAYOUT_COLUMNS = [
    'drag', 'category', 'subcategory', 'item', 'brand', 'modelNo', 'description',
    'availableStock', 'quantity', 'unitPrice', 'total', 'vendorName', 'paymentTerms', 'actions',
];

function cleanBoqClientKey(value) {
    const key = cleanText(value, 40);
    return /^[a-z0-9-]{6,40}$/i.test(key) ? key : '';
}

function cleanBoqRowHeight(value) {
    const height = Math.round(Number(value));
    if (!Number.isFinite(height) || height < 28 || height > 720) return 0;
    return height;
}

function cleanActualBoqLayout(raw) {
    const source = raw?.columns && typeof raw.columns === 'object' ? raw.columns : {};
    const columns = {};
    BOQ_LAYOUT_COLUMNS.forEach((key) => {
        const width = Math.round(Number(source[key]));
        if (Number.isFinite(width) && width >= 24 && width <= 900) columns[key] = width;
    });
    const rowSource = raw?.rows && typeof raw.rows === 'object' && !Array.isArray(raw.rows) ? raw.rows : {};
    const rows = {};
    Object.entries(rowSource).slice(0, 800).forEach(([key, value]) => {
        const id = cleanBoqClientKey(key);
        const height = cleanBoqRowHeight(value);
        if (id && height) rows[id] = height;
    });
    const savedAt = Number(raw?.savedAt);
    const orderedHeights = (Array.isArray(raw?.orderedHeights) ? raw.orderedHeights : [])
        .slice(0, 800)
        .map((value) => cleanBoqRowHeight(value));
    return {
        columns,
        rows,
        orderedHeights,
        savedAt: Number.isFinite(savedAt) && savedAt > 0 ? savedAt : Date.now(),
    };
}

function cleanBoqRowStamps(raw) {
    return (Array.isArray(raw) ? raw : []).slice(0, 800).map((row) => ({
        key: cleanBoqClientKey(row?.key),
        height: cleanBoqRowHeight(row?.height),
    })).filter((row) => row.key);
}

function applyBoqRowStamps(tables, stamps) {
    const list = Array.isArray(tables) ? tables : [];
    const marks = cleanBoqRowStamps(stamps);
    const byKey = new Map(marks.map((row) => [row.key, row]));
    const flatCount = list.reduce((count, table) => count + (Array.isArray(table?.rows) ? table.rows.length : 0), 0);
    const align = flatCount > 0 && flatCount === marks.length;
    let index = 0;
    return list.map((table) => {
        const source = plainMixed(table) || {};
        return {
            ...source,
            rows: (Array.isArray(source.rows) ? source.rows : []).map((raw) => {
                const row = plainMixed(raw) || {};
                const stamp = (row.clientKey && byKey.get(row.clientKey)) || (align ? marks[index] : null);
                index += 1;
                if (!stamp?.key) return row;
                const next = { ...row, clientKey: stamp.key };
                if (stamp.height) next.rowHeight = stamp.height;
                else delete next.rowHeight;
                return next;
            }),
        };
    });
}

const REQUIRED_BOQ_COLUMNS = [
    ['category', 'Category'],
    ['subcategory', 'Subcategory'],
    ['item', 'Item'],
    ['brand', 'Brand'],
    ['modelNo', 'Model no'],
    ['descriptionNew', 'Description'],
    ['quantity', 'Qty'],
    ['unitPrice', 'Unit price'],
    ['total', 'Total'],
    ['vendorName', 'Vendor name'],
    ['paymentTerms', 'Payment terms'],
];

function boqTableGaps(tables) {
    const missing = [];
    let lineCount = 0;
    (Array.isArray(tables) ? tables : []).forEach((table) => {
        (Array.isArray(table?.rows) ? table.rows : []).forEach((row, index) => {
            const rowNo = index + 1;
            if (row?.kind === 'header') {
                if (!cleanText(row?.title, 120)) missing.push(`Row ${rowNo}: header`);
                return;
            }
            lineCount += 1;
            REQUIRED_BOQ_COLUMNS.forEach(([key, label]) => {
                if (String(row?.[key] ?? '').trim() === '') missing.push(`Row ${rowNo}: ${label}`);
            });
        });
    });
    if (!lineCount) return 'Add at least one row and fill every column.';
    if (!missing.length) return '';
    const shown = missing.slice(0, 8);
    const extra = missing.length - shown.length;
    return `Every row and column must be filled. ${shown.join('; ')}${extra ? `; and ${extra} more` : ''}.`;
}

function cleanBoqTables(raw) {
    const tables = Array.isArray(raw) ? raw.slice(0, 30) : [];
    return tables.map((table) => ({
        title: cleanText(table?.title, 120),
        rows: (Array.isArray(table?.rows) ? table.rows : []).slice(0, 400).map((row) => {
            if (row?.kind === 'header') {
                const title = cleanText(row?.title, 120);
                if (!title) return null;
                const header = { kind: 'header', title };
                const clientKey = cleanBoqClientKey(row?.clientKey);
                if (clientKey) header.clientKey = clientKey;
                const rowHeight = cleanBoqRowHeight(row?.rowHeight);
                if (rowHeight) header.rowHeight = rowHeight;
                return header;
            }
            return cleanBoqLine(row);
        }).filter(Boolean),
    })).filter((table) => table.rows.some((row) => row.kind !== 'header'));
}

async function findActorEmployee(req) {
    const objectId = req.user?.employeeObjectId;
    const select = 'firstName lastName companyEmail workEmail status profileStatus employeeId primaryReportee';
    if (objectId && mongoose.Types.ObjectId.isValid(String(objectId))) {
        const employee = await EmployeeBasic.findById(objectId)
            .select(select)
            .populate('primaryReportee', 'companyEmail workEmail status profileStatus')
            .lean();
        if (employee) return employee;
    }
    if (req.user?.employeeId) {
        return EmployeeBasic.findOne({ employeeId: req.user.employeeId })
            .select(select)
            .populate('primaryReportee', 'companyEmail workEmail status profileStatus')
            .lean();
    }
    return null;
}

async function closeActualBoqNotice(order, status, comment) {
    if (!order?._id) return;
    await DashboardAction.updateMany(
        { requestId: order._id, requestType: ACTUAL_BOQ_REQUEST, status: 'Pending' },
        { $set: { status, actionedDate: new Date(), comment: comment || '' } },
    );
}

async function markActualBoqProjectTask(orderId) {
    const action = await DashboardAction.findOne({
        requestId: orderId,
        requestType: ACTUAL_BOQ_REQUEST,
        status: 'Pending',
    }).select('_id').lean();
    if (!action?._id) return;
    const task = await TaskManagerTask.findOne({
        sourceDashboardActionId: action._id,
        status: { $nin: ['Cancelled'] },
    }).sort({ updatedAt: -1 });
    if (!task) return;
    task.taskType = 'Project Task';
    await task.save();
}

async function saveActualBoq(req, res, order, actorName) {
    const tables = cleanBoqTables(req.body?.actualBoqTables);
    if (!tables.length) return res.status(400).json({ message: 'Add at least one actual BOQ row before saving' });
    if (order.actualBoq?.status === 'approved') {
        return res.status(400).json({ message: 'This actual BOQ is already approved' });
    }
    if (order.actualBoq?.status === 'pending') {
        return res.status(400).json({ message: 'This actual BOQ is waiting for the project manager' });
    }
    const actor = await findActorEmployee(req);
    if (!actor?._id) return res.status(400).json({ message: 'Your employee record is required to save this actual BOQ' });

    const submitting = Boolean(req.body?.submitActualBoq);
    let savedTables = tables;
    if (submitting) {
        const gaps = boqTableGaps(tables);
        if (gaps) return res.status(400).json({ message: gaps });
        try {
            savedTables = await lockExistingBoqGroups(tables);
        } catch (error) {
            return res.status(error?.status || 400).json({ message: error?.message || 'Choose an existing category and subcategory.' });
        }
    }
    let storedTables = savedTables;
    try {
        storedTables = await storeBoqLineItems(savedTables, req, actorName);
    } catch (error) {
        const status = error?.status || error?.statusCode || 400;
        return res.status(status).json({ message: error?.message || 'Could not store the new item' });
    }
    const marked = await markPurchaserNewItems(storedTables);
    storedTables = marked.tables;
    const pendingNewItems = marked.pending;
    const purchaser = submitting && pendingNewItems ? await purchaseOfficerRecord() : null;
    const manager = submitting && !pendingNewItems ? await findProjectManager() : null;
    if (submitting && pendingNewItems && !purchaser?.employee?._id) {
        return res.status(400).json({ message: 'Assign an active Purchase Officer on the flowchart before submitting a new item.' });
    }
    if (submitting && !pendingNewItems && !manager?._id) {
        return res.status(400).json({ message: 'Assign an active Project Manager on the flowchart before submitting the actual BOQ.' });
    }

    order.actualBoq = {
        status: submitting ? 'pending' : 'draft',
        approvalStage: submitting ? (pendingNewItems ? 'purchaser' : 'manager') : '',
        tables: storedTables,
        requestedByName: actorName,
        requestedById: String(actor._id),
        requestedAt: new Date(),
        reason: '',
        decidedByName: '',
        decidedAt: null,
        updates: Array.isArray(order.actualBoq?.updates) ? order.actualBoq.updates : [],
        tableLayout: order.actualBoq?.tableLayout || null,
    };
    order.markModified('actualBoq');
    await order.save();

    const assignee = submitting ? (pendingNewItems ? purchaser.employee : manager) : actor;
    const purchaserName = String(
        purchaser?.officer?.employeeName
        || [purchaser?.employee?.firstName, purchaser?.employee?.lastName].filter(Boolean).join(' ')
        || 'the purchaser',
    ).trim();
    const notice = submitting
        ? (pendingNewItems
            ? {
                extra1: `New items pending on ${order.workOrderNo}`,
                extra2: `${actorName} submitted ${pendingNewItems} new item${pendingNewItems === 1 ? '' : 's'}. Each one is Pending for approval on the item page. Approve or reject it there, then approve this actual BOQ.`,
                subject: `${order.workOrderNo}: new item approval`,
                message: `${pendingNewItems} new item${pendingNewItems === 1 ? ' is' : 's are'} pending on the item page for ${purchaserName}.`,
            }
            : {
                extra1: `Approve the actual BOQ on ${order.workOrderNo}`,
                extra2: `${actorName} submitted the actual BOQ. Approve it, or reject with a description.`,
                subject: `${order.workOrderNo}: actual BOQ approval`,
                message: `Approve the actual BOQ on ${order.workOrderNo}`,
            })
        : {
            extra1: `Actual BOQ draft on ${order.workOrderNo}`,
            extra2: `${actorName} saved an actual BOQ draft. Requester and assignee are the same.`,
            subject: `${order.workOrderNo}: actual BOQ draft`,
            message: `Actual BOQ draft on ${order.workOrderNo}`,
        };
    await syncDashboardAction({
        requestId: order._id,
        requestType: ACTUAL_BOQ_REQUEST,
        assignedTo: assignee._id,
        status: 'Pending',
        subjectName: order.customer || '',
        requestedByName: actorName,
        extra1: notice.extra1,
        extra2: notice.extra2,
        extra3: JSON.stringify({ path: `${workOrderDetailsPath(order._id, 'actual-boq')}` }),
    });
    if (submitting) await markActualBoqProjectTask(order._id);

    let emailMessage = submitting ? notice.message : 'Draft saved. The task and notification are assigned to you.';
    if (submitting) {
        try {
            const sent = await sendWorkOrderFollowUpEmail({
                employee: assignee,
                notice,
                workOrderId: String(order._id),
                section: 'actual-boq',
            });
            emailMessage = sent.message || notice.message;
        } catch (error) {
            console.error('Actual BOQ approval email failed:', error);
            emailMessage = pendingNewItems
                ? notice.message
                : 'Email could not be sent. The approval was still saved.';
        }
    }
    return res.status(200).json({
        workOrder: await presentedForViewer(order, req),
        emailMessage,
        actualBoqSaved: true,
    });
}

function mrDescription(row) {
    const live = [row?.brand, row?.item, row?.modelNo, row?.subcategory]
        .map((part) => cleanText(part, 200))
        .filter(Boolean)
        .join(' ');
    if (live) return live;
    const next = cleanText(row?.descriptionNew, 2000);
    if (next) return next;
    const written = cleanText(row?.description, 2000);
    const old = cleanText(row?.descriptionOld, 2000);
    if (written && written !== old) return written;
    return next || written;
}

function cleanMrDate(value) {
    const text = cleanText(value, 10);
    return /^\d{4}-\d{2}-\d{2}$/.test(text) ? text : '';
}

function syncMrTotal(line) {
    const qtyText = String(line?.quantity ?? '').trim();
    const priceText = String(line?.unitPrice ?? '').trim();
    const qty = Number(qtyText);
    const price = Number(priceText);
    const total = qtyText !== '' && priceText !== '' && Number.isFinite(qty) && Number.isFinite(price)
        ? Math.round(qty * price * 100) / 100
        : '';
    return { ...line, total };
}

function mrAmount(value) {
    if (value === '' || value == null) return '';
    const amount = Number(value);
    return Number.isFinite(amount) ? amount : '';
}

function mrGroupRows(tables, keyPrefix) {
    const rows = [];
    (Array.isArray(tables) ? tables : []).forEach((table, tableIndex) => {
        (Array.isArray(table?.rows) ? table.rows : []).forEach((row, rowIndex) => {
            if (row?.kind === 'header') return;
            rows.push(syncMrTotal({
                sourceKey: `${keyPrefix}:${tableIndex}:${rowIndex}`,
                description: mrDescription(row),
                quantity: mrAmount(row?.quantity),
                unitPrice: mrAmount(row?.unitPrice),
                requiredDate: cleanMrDate(row?.requiredDate),
                leadTime: cleanText(row?.leadTime, 80),
                vendorName: cleanText(row?.vendorName, 160),
                paymentTerms: cleanText(row?.paymentTerms, 120),
            }));
        });
    });
    return rows;
}

function approvedMrGroups(order) {
    const groups = [];
    if (order.actualBoq?.status === 'approved') {
        const rows = mrGroupRows(order.actualBoq?.tables, 'boq');
        if (rows.length) groups.push({ sourceKey: 'boq', rows });
    }
    (Array.isArray(order.actualBoq?.updates) ? order.actualBoq.updates : []).forEach((update, updateIndex) => {
        if (update?.status !== 'approved') return;
        const sourceKey = `update:${updateIndex}`;
        const rows = mrGroupRows(update?.tables, sourceKey);
        if (rows.length) groups.push({ sourceKey, rows });
    });
    return groups;
}

function mrRequestType(index) {
    const number = Number(index) + 1;
    return number <= 1 ? MATERIAL_REQUEST : `Work Order MR ${number}`;
}

function mrDocumentNo(workOrderNo, index) {
    const number = String(workOrderNo || '').trim() || 'WO';
    return `MR-${number}-${String(Number(index) + 1).padStart(3, '0')}`;
}

function mrQtyNumber(value) {
    const text = String(value ?? '').trim();
    if (!text) return 0;
    const amount = Number(text);
    if (!Number.isFinite(amount)) return 0;
    return Math.round(amount * 1000) / 1000;
}

function mrGroupKey(sourceKey) {
    const parts = String(sourceKey || '').split(':');
    if (parts[0] === 'update') return `update:${parts[1]}`;
    return parts[0] || '';
}

function actualBoqQtyAllZero(order) {
    const tables = [...(Array.isArray(order.actualBoq?.tables) ? order.actualBoq.tables : [])];
    (Array.isArray(order.actualBoq?.updates) ? order.actualBoq.updates : []).forEach((update) => {
        (Array.isArray(update?.tables) ? update.tables : []).forEach((table) => tables.push(table));
    });
    return !tables.some((table) => (Array.isArray(table?.rows) ? table.rows : []).some((row) => (
        row?.kind !== 'header' && mrQtyNumber(row?.quantity) > 0
    )));
}

function approvedMrLines(order) {
    return approvedMrGroups(order).flatMap((group) => group.rows.map((row) => ({
        ...row,
        boqQuantity: mrAmount(row.boqQuantity ?? row.quantity),
    })));
}

function consumedMrQty(batches, exceptSourceKey) {
    const totals = new Map();
    (Array.isArray(batches) ? batches : []).forEach((batch) => {
        if (batch?.status === 'rejected') return;
        if (exceptSourceKey && batch.sourceKey === exceptSourceKey) return;
        (Array.isArray(batch?.rows) ? batch.rows : []).forEach((row) => {
            const key = cleanText(row?.sourceKey, 80);
            if (!key) return;
            totals.set(key, mrQtyNumber(totals.get(key)) + mrQtyNumber(row?.quantity));
        });
    });
    return totals;
}

function nextMaterialRequest(order, batches) {
    const opened = new Set((batches || []).map((batch) => batch.sourceKey));
    const nextGroup = approvedMrGroups(order).find((group) => (
        !opened.has(group.sourceKey) && group.rows.some((row) => mrQtyNumber(row.quantity) > 0)
    ));
    const consumed = consumedMrQty(batches);
    const rows = [];
    approvedMrLines(order).forEach((row) => {
        const balance = mrQtyNumber(row.boqQuantity) - mrQtyNumber(consumed.get(row.sourceKey));
        if (balance <= 0) return;
        const groupKey = mrGroupKey(row.sourceKey);
        if (groupKey !== nextGroup?.sourceKey && !opened.has(groupKey)) return;
        rows.push(syncMrTotal({
            ...row,
            quantity: balance,
            boqQuantity: mrAmount(row.boqQuantity),
        }));
    });
    return {
        sourceKey: nextGroup?.sourceKey || `balance:${(batches || []).length + 1}`,
        rows,
    };
}

function applyMrBatchRows(order, batches, batch, incoming) {
    const catalog = new Map(approvedMrLines(order).map((row) => [row.sourceKey, row]));
    const consumed = consumedMrQty(batches, batch.sourceKey);
    const seen = new Set();
    const rows = [];
    const list = Array.isArray(incoming) ? incoming : [];
    for (let index = 0; index < list.length; index += 1) {
        const raw = list[index];
        const key = cleanText(raw?.sourceKey, 80);
        const base = key ? catalog.get(key) : null;
        if (!base || seen.has(key)) continue;
        seen.add(key);
        const available = mrQtyNumber(base.boqQuantity) - mrQtyNumber(consumed.get(key));
        const quantity = Math.max(0, mrQtyNumber(raw?.quantity));
        if (quantity > available) {
            const name = base.description || 'A line';
            return { error: `${name} quantity cannot be more than the pending balance of ${available}` };
        }
        rows.push(savedMrOnto(
            { ...base, quantity: available, boqQuantity: base.boqQuantity },
            { ...raw, quantity },
            true,
        ));
    }
    return { rows };
}

function savedMrLines(order) {
    const lines = [];
    (Array.isArray(order.materialRequest?.tables) ? order.materialRequest.tables : []).forEach((table) => {
        (Array.isArray(table?.rows) ? table.rows : []).forEach((row) => {
            if (row?.kind === 'header') return;
            lines.push(row);
        });
    });
    return lines;
}

function savedMrOnto(base, saved, keyed) {
    return syncMrTotal({
        sourceKey: base.sourceKey,
        description: keyed ? cleanText(saved?.description, 2000) : (mrDescription(saved) || base.description),
        quantity: mrAmount(saved?.quantity ?? base.quantity),
        boqQuantity: mrAmount(base.boqQuantity ?? base.quantity),
        unitPrice: mrAmount(saved?.unitPrice ?? base.unitPrice),
        requiredDate: cleanMrDate(saved?.requiredDate),
        leadTime: cleanText(saved?.leadTime, 80),
        vendorName: keyed ? cleanText(saved?.vendorName, 160) : (cleanText(saved?.vendorName, 160) || base.vendorName),
        paymentTerms: keyed ? cleanText(saved?.paymentTerms, 120) : (cleanText(saved?.paymentTerms, 120) || base.paymentTerms),
    });
}

function overlayMrGroup(groupRows, incoming) {
    const byKey = new Map();
    const legacy = [];
    (Array.isArray(incoming) ? incoming : []).forEach((row) => {
        const key = cleanText(row?.sourceKey, 80);
        if (key) byKey.set(key, row);
        else legacy.push(row);
    });
    let legacyIndex = 0;
    return groupRows.map((base) => {
        if (byKey.has(base.sourceKey)) return savedMrOnto(base, byKey.get(base.sourceKey), true);
        if (legacy[legacyIndex]) {
            legacyIndex += 1;
            return savedMrOnto(base, legacy[legacyIndex - 1], false);
        }
        return base;
    });
}

const MR_TRACK_FIELDS = [
    ['description', 'Description'],
    ['quantity', 'Quantity'],
    ['unitPrice', 'Unit price'],
    ['vendorName', 'Vendor name'],
    ['paymentTerms', 'Payment terms'],
    ['requiredDate', 'Required date'],
    ['leadTime', 'Lead time'],
];

function mrShown(value) {
    const text = String(value ?? '').trim();
    return text || 'blank';
}

function cleanMrActivities(rows) {
    if (!Array.isArray(rows)) return [];
    return rows.slice(-200).map((row) => ({
        at: row?.at ? new Date(row.at) : new Date(),
        byName: cleanText(row?.byName, 120) || 'An employee',
        action: cleanText(row?.action, 40),
        item: cleanText(row?.item, 2000),
        detail: cleanText(row?.detail, 2000),
    })).filter((row) => row.action);
}

function pushMrActivity(batch, byName, entry) {
    if (!Array.isArray(batch.activities)) batch.activities = [];
    batch.activities.push({
        at: new Date(),
        byName: cleanText(byName, 120) || 'An employee',
        action: cleanText(entry?.action, 40),
        item: cleanText(entry?.item, 2000),
        detail: cleanText(entry?.detail, 2000),
    });
    if (batch.activities.length > 200) batch.activities = batch.activities.slice(-200);
}

function mrTrackValue(key, value) {
    const text = String(value ?? '').trim();
    if (key !== 'quantity' && key !== 'unitPrice') return text;
    if (!text) return '';
    const amount = Number(text);
    return Number.isFinite(amount) ? String(amount) : text;
}

function mrActorName(employee, fallback) {
    const named = [employee?.firstName, employee?.lastName].filter(Boolean).join(' ').trim();
    return named || cleanText(fallback, 120) || 'An employee';
}

function seedMrActivities(batch) {
    if (Array.isArray(batch.activities) && batch.activities.length) return;
    const seeded = [];
    const requester = cleanText(batch.requestedByName, 120);
    if (requester) {
        seeded.push({
            at: batch.requestedAt ? new Date(batch.requestedAt) : new Date(),
            byName: requester,
            action: 'submitted',
            item: batch.title || '',
            detail: 'Submitted for approval.',
        });
    }
    const decider = cleanText(batch.decidedByName, 120);
    if (decider && (batch.status === 'approved' || batch.status === 'rejected')) {
        seeded.push({
            at: batch.decidedAt ? new Date(batch.decidedAt) : new Date(),
            byName: decider,
            action: batch.status === 'rejected' ? 'rejected' : 'approved',
            item: batch.title || '',
            detail: batch.status === 'rejected' ? cleanText(batch.reason, 1000) : 'Approved this material request.',
        });
    }
    batch.activities = seeded;
}

function mrRowChanges(before, after) {
    const changes = [];
    MR_TRACK_FIELDS.forEach(([key, label]) => {
        const left = mrTrackValue(key, before?.[key]);
        const right = mrTrackValue(key, after?.[key]);
        if (left === right) return;
        changes.push(`${label} ${mrShown(left)} → ${mrShown(right)}`);
    });
    return changes;
}

function recordMrRowDiff(batch, beforeRows, afterRows, byName) {
    const before = new Map((beforeRows || []).map((row, index) => [String(row?.sourceKey || `row:${index}`), row]));
    const after = new Map((afterRows || []).map((row, index) => [String(row?.sourceKey || `row:${index}`), row]));
    after.forEach((row, key) => {
        const name = row?.description || 'Item';
        if (!before.has(key)) {
            pushMrActivity(batch, byName, {
                action: 'added',
                item: name,
                detail: `Quantity ${mrShown(row?.quantity)}`,
            });
            return;
        }
        const changes = mrRowChanges(before.get(key), row);
        if (!changes.length) return;
        pushMrActivity(batch, byName, {
            action: 'updated',
            item: name,
            detail: changes.join('; '),
        });
    });
    before.forEach((row, key) => {
        if (after.has(key)) return;
        pushMrActivity(batch, byName, {
            action: 'removed',
            item: row?.description || 'Item',
            detail: '',
        });
    });
}

function plainMrBatch(batch, index) {
    return {
        sourceKey: cleanText(batch?.sourceKey, 80) || 'boq',
        title: cleanText(batch?.title, 80) || `MR${index + 1}`,
        status: ['open', 'draft', 'pending', 'approved', 'rejected'].includes(batch?.status) ? batch.status : 'open',
        approvalStage: ['', 'purchaser', 'manager'].includes(batch?.approvalStage) ? batch.approvalStage : '',
        rows: Array.isArray(batch?.rows) ? batch.rows : [],
        reason: cleanText(batch?.reason, 1000),
        requestedByName: cleanText(batch?.requestedByName, 120),
        requestedById: cleanText(batch?.requestedById, 40),
        requestedAt: batch?.requestedAt || null,
        decidedByName: cleanText(batch?.decidedByName, 120),
        decidedAt: batch?.decidedAt || null,
        activities: cleanMrActivities(batch?.activities),
    };
}

function loadMrBatches(order) {
    const stored = order.materialRequest?.batches;
    if (Array.isArray(stored) && stored.length) {
        return stored.map((batch, index) => {
            const plain = plainMrBatch(batch, index);
            plain.title = mrDocumentNo(order.workOrderNo, index);
            return plain;
        });
    }
    if (!order.materialRequest?.built) return [];
    return [plainMrBatch({
        sourceKey: 'boq',
        title: mrDocumentNo(order.workOrderNo, 0),
        status: order.materialRequest.status || 'open',
        approvalStage: order.materialRequest.approvalStage || '',
        rows: savedMrLines(order),
        reason: order.materialRequest.reason,
        requestedByName: order.materialRequest.requestedByName,
        requestedById: order.materialRequest.requestedById,
        requestedAt: order.materialRequest.requestedAt,
        decidedByName: order.materialRequest.decidedByName,
        decidedAt: order.materialRequest.decidedAt,
    }, 0)];
}

function persistMrBatches(order, batches) {
    if (!order.materialRequest) order.materialRequest = {};
    order.materialRequest.batches = batches;
    order.materialRequest.built = batches.length > 0;
    const latest = batches[batches.length - 1];
    order.materialRequest.status = latest?.status || order.materialRequest.status || 'open';
    order.materialRequest.approvalStage = latest?.approvalStage || '';
    order.materialRequest.reason = latest?.reason || '';
    order.markModified('materialRequest');
}

function boqItemKey(row) {
    return ['category', 'subcategory', 'item', 'brand', 'modelNo']
        .map((key) => String(row?.[key] || '').trim().toLowerCase())
        .join('|');
}

const PURCHASER_NEW_ITEM_MESSAGE = 'New items are pending on the item page. Approve or reject them there. This actual BOQ can be approved after every new item is decided.';

function boqLines(tables) {
    const lines = [];
    (Array.isArray(tables) ? tables : []).forEach((table) => {
        const plain = plainMixed(table) || {};
        (Array.isArray(plain.rows) ? plain.rows : []).forEach((row) => {
            const line = plainMixed(row) || {};
            if (line?.kind !== 'header') lines.push(line);
        });
    });
    return lines;
}

function boqTablesHavePurchaserItems(tables) {
    return boqLines(tables).some((row) => row.purchaserItemStatus);
}

function boqPurchaserItemsOpen(tables) {
    return boqLines(tables).some((row) => row.purchaserItemStatus && row.purchaserItemStatus !== 'approved');
}

async function namedCatalog(Model, id, name, extra) {
    const label = cleanText(name, 160);
    const key = label ? nameKey(label) : '';
    if (id && mongoose.Types.ObjectId.isValid(String(id))) {
        const row = await Model.findById(id).select('_id nameKey').lean();
        if (row && (!key || row.nameKey === key)) return row;
    }
    if (!key) return null;
    return Model.findOne({ nameKey: key, ...(extra || {}) }).select('_id nameKey').lean();
}

/** A line still needs a decision when Item Master has no matching item, or that item is pending for approval. */
async function boqLineIsNewItem(row) {
    if (row?.itemId && mongoose.Types.ObjectId.isValid(String(row.itemId))) {
        const saved = await InventoryItem.findById(row.itemId).select('_id approvalStatus').lean();
        if (saved) return saved.approvalStatus === 'pending';
    }
    const category = await namedCatalog(ItemCategory, row?.categoryId, row?.category);
    if (!category) return true;
    const subcategory = await namedCatalog(ItemSubcategory, row?.subcategoryId, row?.subcategory, { categoryId: category._id });
    if (!subcategory) return true;
    const brand = await namedCatalog(ItemBrand, row?.brandId, row?.brand);
    if (!brand) return true;
    const option = await namedCatalog(ItemOption, row?.itemOptionId, row?.item, { subcategoryId: subcategory._id });
    if (!option) return true;
    const existing = await findSameItem({
        categoryId: category._id,
        subcategoryId: subcategory._id,
        brandId: brand._id,
        itemOptionId: option._id,
        modelNumber: cleanText(row?.modelNo, 160),
    });
    if (!existing) return true;
    return existing.approvalStatus === 'pending';
}

async function markPurchaserNewItems(tables) {
    const next = [];
    let pending = 0;
    for (const table of Array.isArray(tables) ? tables : []) {
        const source = plainMixed(table) || {};
        const rows = [];
        for (const raw of Array.isArray(source.rows) ? source.rows : []) {
            const row = plainMixed(raw) || {};
            if (row.kind === 'header') {
                rows.push(row);
                continue;
            }
            const isNew = await boqLineIsNewItem(row);
            if (!isNew) {
                const rest = { ...row };
                delete rest.purchaserItemStatus;
                delete rest.newItemKey;
                rows.push(rest);
                continue;
            }
            pending += 1;
            rows.push({
                ...row,
                purchaserItemStatus: 'pending',
                newItemKey: boqItemKey(row),
            });
        }
        next.push({ ...source, rows });
    }
    return { tables: next, pending };
}

async function purchaseOfficerRecord() {
    const officer = await findPurchaseOfficer();
    if (!officer?.empObjectId || !mongoose.Types.ObjectId.isValid(String(officer.empObjectId))) {
        return { officer, employee: null };
    }
    const employee = await EmployeeBasic.findById(officer.empObjectId)
        .select('firstName lastName companyEmail workEmail status profileStatus employeeId primaryReportee')
        .populate('primaryReportee', 'companyEmail workEmail status profileStatus')
        .lean();
    return { officer, employee };
}

function plainMixed(value) {
    if (value && typeof value.toObject === 'function') return value.toObject();
    return value && typeof value === 'object' ? { ...value } : value;
}

function namedCatalogRow(rowsById, rowsByKey, id, name) {
    const key = nameKey(name);
    if (id && mongoose.Types.ObjectId.isValid(String(id)) && rowsById.has(String(id))) {
        const row = rowsById.get(String(id));
        if (!key || row.nameKey === key) return row;
    }
    return key ? rowsByKey.get(key) || null : null;
}

/** Category and subcategory on a BOQ line must already exist. Item, brand, and model can be new. */
async function lockExistingBoqGroups(tables) {
    const source = (Array.isArray(tables) ? tables : []).map((table) => {
        const plain = plainMixed(table) || {};
        return {
            ...plain,
            rows: (Array.isArray(plain.rows) ? plain.rows : []).map((row) => plainMixed(row) || row),
        };
    });
    const lines = source.flatMap((table) => (Array.isArray(table?.rows) ? table.rows : []).filter((row) => row?.kind !== 'header'));
    if (!lines.length) return source;
    const [categories, subcategories] = await Promise.all([
        ItemCategory.find().select('name nameKey').lean(),
        ItemSubcategory.find().select('name nameKey categoryId').lean(),
    ]);
    const categoryById = new Map(categories.map((row) => [String(row._id), row]));
    const categoryByKey = new Map(categories.map((row) => [row.nameKey, row]));
    const subcategoryById = new Map(subcategories.map((row) => [String(row._id), row]));
    const subcategoryByKey = new Map(subcategories.map((row) => [row.nameKey, row]));
    return source.map((table) => ({
        ...table,
        rows: (Array.isArray(table?.rows) ? table.rows : []).map((row) => {
            if (row?.kind === 'header') return row;
            const category = namedCatalogRow(categoryById, categoryByKey, row.categoryId, row.category);
            if (!category) throw httpError(400, 'Choose an existing category.');
            const subcategory = namedCatalogRow(subcategoryById, subcategoryByKey, row.subcategoryId, row.subcategory);
            if (!subcategory || String(subcategory.categoryId) !== String(category._id)) {
                throw httpError(400, 'Choose an existing subcategory for this category.');
            }
            return {
                ...row,
                categoryId: String(category._id),
                category: category.name,
                subcategoryId: String(subcategory._id),
                subcategory: subcategory.name,
            };
        }),
    }));
}

async function ensureBoqInventoryItem(row, cache, catalogStamp = null, itemStamp = null) {
    const category = cleanText(row?.category, 160);
    const subcategory = cleanText(row?.subcategory, 160);
    const itemName = cleanText(row?.item, 160);
    const brand = cleanText(row?.brand, 160);
    const modelNo = cleanText(row?.modelNo, 160);
    if (!category || !subcategory || !itemName || !brand) return { row, created: false, item: null };
    const key = boqItemKey(row);
    if (cache.has(key)) {
        const { item, ...linked } = cache.get(key);
        return { row: { ...row, ...linked }, created: false, item: item || null };
    }
    if (row.itemId && mongoose.Types.ObjectId.isValid(String(row.itemId))) {
        const saved = await InventoryItem.findById(row.itemId).select('_id approvalStatus');
        if (saved) {
            const linked = { itemId: String(saved._id) };
            cache.set(key, { ...linked, item: saved });
            return { row: { ...row, ...linked }, created: false, item: saved };
        }
    }
    const catalog = await resolveItemCatalog({
        categoryId: row.categoryId,
        categoryName: category,
        subcategoryId: row.subcategoryId,
        subcategoryName: subcategory,
        itemOptionId: row.itemOptionId,
        itemName,
        brandId: row.brandId,
        brandName: brand,
        modelNumber: modelNo,
    }, catalogStamp);
    let existing = await findSameItem(catalog);
    if (!existing && modelNo) await assertModelNumberAvailable(modelNo);
    let created = false;
    if (!existing) {
        if (itemStamp?.approvalStatus === 'pending') {
            const officer = await findPurchaseOfficer();
            if (!officer?.empObjectId) {
                throw httpError(400, 'Assign an active Purchase Officer on the flowchart before adding this.');
            }
        }
        const price = Number(row.unitPrice);
        const unit = cleanText(row.unitOfMeasure, 40);
        const reservation = Number(row.reservationQuantity);
        existing = await InventoryItem.create({
            categoryId: catalog.categoryId,
            subcategoryId: catalog.subcategoryId,
            brandId: catalog.brandId,
            itemOptionId: catalog.itemOptionId,
            description: catalog.description,
            moreDescription: cleanText(row.descriptionOld, 2000),
            modelNumber: catalog.modelNumber,
            itemCode: await nextItemCode(),
            unitOfMeasure: unit === 'Box' || unit === 'Metre' || unit === 'Quantity' ? unit : 'Quantity',
            manufacturerPartNumber: cleanText(row.manufacturerPartNumber, 160),
            reservationQuantity: Number.isFinite(reservation) && reservation > 0 ? reservation : 0,
            hsCode: cleanText(row.hsCode, 80),
            countryOfOrigin: cleanText(row.countryOfOrigin, 120),
            availableQuantity: 0,
            pendingStock: false,
            status: 'Out of Stock',
            lastStockPrice: Number.isFinite(price) && price > 0 ? price : 0,
            ...approvalCreateFields(itemStamp),
        });
        created = true;
    }
    const linked = {
        itemId: String(existing._id),
        categoryId: String(catalog.categoryId),
        subcategoryId: String(catalog.subcategoryId),
        itemOptionId: String(catalog.itemOptionId || ''),
        brandId: String(catalog.brandId),
        category: catalog.categoryName,
        subcategory: catalog.subcategoryName,
        item: catalog.itemName,
        brand: catalog.brandName,
        modelNo: catalog.modelNumber || modelNo,
        descriptionNew: catalog.description,
        descriptionOld: cleanText(row.descriptionOld, 2000) || catalog.description,
        unitOfMeasure: existing.unitOfMeasure || 'Quantity',
        manufacturerPartNumber: existing.manufacturerPartNumber || '',
        hsCode: existing.hsCode || '',
        countryOfOrigin: existing.countryOfOrigin || '',
        reservationQuantity: Number(existing.reservationQuantity) || 0,
    };
    cache.set(key, { ...linked, item: existing });
    return { row: { ...row, ...linked }, created, item: existing };
}

/** Save a new BOQ line as an item. The item stays Pending for approval on the item page. */
async function storeBoqLineItems(tables, req, actorName) {
    const catalogStamp = await applyApprovalStamp(req, null, null);
    const itemStamp = catalogStamp.approvalStatus === 'pending'
        ? catalogStamp
        : {
            approvalStatus: 'pending',
            requestedByUserId: String(req.user?.id || req.user?.employeeObjectId || ''),
            requestedByName: actorName || '',
        };
    const cache = new Map();
    const next = [];
    for (const table of Array.isArray(tables) ? tables : []) {
        const source = plainMixed(table) || {};
        const rows = [];
        for (const raw of Array.isArray(source.rows) ? source.rows : []) {
            const row = plainMixed(raw) || {};
            if (row.kind === 'header') {
                rows.push(row);
                continue;
            }
            const categoryName = cleanText(row.category, 160);
            const subcategoryName = cleanText(row.subcategory, 160);
            const itemName = cleanText(row.item, 160);
            const brandName = cleanText(row.brand, 160);
            if (!categoryName || !subcategoryName || !itemName || !brandName) {
                rows.push(row);
                continue;
            }
            const category = await namedCatalog(ItemCategory, row.categoryId, categoryName);
            const subcategory = category
                ? await namedCatalog(ItemSubcategory, row.subcategoryId, subcategoryName, { categoryId: category._id })
                : null;
            if (!category || !subcategory) {
                rows.push(row);
                continue;
            }
            const stored = await ensureBoqInventoryItem(row, cache, catalogStamp, itemStamp);
            if (stored.created && stored.item?.approvalStatus === 'pending') {
                await syncCatalogApprovalTask(stored.item, 'item');
            }
            rows.push(stored.row);
        }
        next.push({ ...source, rows });
    }
    return next;
}

async function storeApprovedBoqItems(tables) {
    const locked = await lockExistingBoqGroups(tables);
    const cache = new Map();
    let created = 0;
    const nextTables = [];
    for (const table of locked) {
        const source = plainMixed(table) || {};
        const rows = [];
        for (const raw of Array.isArray(source.rows) ? source.rows : []) {
            const row = plainMixed(raw) || {};
            if (row.kind === 'header') {
                rows.push(row);
                continue;
            }
            const stored = await ensureBoqInventoryItem(row, cache);
            if (stored.created) created += 1;
            rows.push(stored.row);
        }
        nextTables.push({ title: source.title || '', rows });
    }
    return { tables: nextTables, created };
}

function storedItemNote(created) {
    const count = Number(created) || 0;
    if (!count) return '';
    return `${count} new item${count === 1 ? '' : 's'} stored with the other items as Out of Stock.`;
}

function actualBoqStage(order) {
    const stored = String(order?.actualBoq?.approvalStage || '');
    if (stored === 'purchaser' || stored === 'manager') return stored;
    return boqTablesHavePurchaserItems(order?.actualBoq?.tables) ? 'purchaser' : 'manager';
}

async function forwardActualBoqToManager(req, res, order, actorName) {
    const manager = await findProjectManager();
    if (!manager?._id) {
        return res.status(400).json({ message: 'Assign an active Project Manager on the flowchart before sending the actual BOQ.' });
    }
    order.actualBoq.approvalStage = 'manager';
    order.actualBoq.status = 'pending';
    order.markModified('actualBoq');
    await order.save();
    const managerName = [manager.firstName, manager.lastName].filter(Boolean).join(' ').trim() || 'the project manager';
    const notice = {
        extra1: `Approve the actual BOQ on ${order.workOrderNo}`,
        extra2: `${actorName} approved the actual BOQ. Approve it, or reject with a description.`,
        subject: `${order.workOrderNo}: actual BOQ approval`,
        message: `Approve the actual BOQ on ${order.workOrderNo}`,
    };
    await syncDashboardAction({
        requestId: order._id,
        requestType: ACTUAL_BOQ_REQUEST,
        assignedTo: manager._id,
        status: 'Pending',
        subjectName: order.customer || '',
        requestedByName: actorName,
        extra1: notice.extra1,
        extra2: notice.extra2,
        extra3: JSON.stringify({ path: `${workOrderDetailsPath(order._id, 'actual-boq')}` }),
    });
    await markActualBoqProjectTask(order._id);
    let emailMessage = `Waiting for ${managerName}.`;
    try {
        const sent = await sendWorkOrderFollowUpEmail({
            employee: manager,
            notice,
            workOrderId: String(order._id),
            section: 'actual-boq',
        });
        emailMessage = sent.message || emailMessage;
    } catch (error) {
        console.error('Actual BOQ project manager email failed:', error);
        emailMessage = `The task was sent to ${managerName}. Email could not be sent.`;
    }
    return res.status(200).json({
        workOrder: await presentedForViewer(order, req),
        emailMessage,
        actualBoqSaved: true,
    });
}

async function decideActualBoq(req, res, order, actorName) {
    const stage = actualBoqStage(order);
    if (stage === 'purchaser') {
        const officer = await findPurchaseOfficer();
        const allowed = isJwtSystemSuperUser(req.user) || actorIsPurchaseOfficer(req, officer);
        if (!allowed) return res.status(403).json({ message: 'Only the purchaser can approve this actual BOQ' });
    } else {
        const manager = await isProjectManager(req) || isJwtSystemSuperUser(req.user);
        if (!manager) return res.status(403).json({ message: 'Only the project manager can approve the actual BOQ' });
    }
    if (order.actualBoq?.status !== 'pending') {
        return res.status(400).json({ message: 'This actual BOQ is not waiting for approval' });
    }
    const decision = req.body?.decideActualBoq === 'reject' ? 'reject' : 'approve';
    const reason = cleanText(req.body?.rejectReason, 1000);
    if (decision === 'reject' && !reason) {
        return res.status(400).json({ message: 'A description is required to reject the actual BOQ' });
    }
    if (decision === 'approve' && boqPurchaserItemsOpen(order.actualBoq?.tables)) {
        return res.status(400).json({ message: PURCHASER_NEW_ITEM_MESSAGE });
    }
    if (decision === 'approve') {
        const gaps = boqTableGaps(order.actualBoq?.tables);
        if (gaps) return res.status(400).json({ message: gaps });
    }
    if (decision === 'approve' && stage === 'purchaser') {
        return forwardActualBoqToManager(req, res, order, actorName);
    }
    let storedNote = '';
    if (decision === 'approve') {
        try {
            const stored = await storeApprovedBoqItems(order.actualBoq?.tables);
            order.actualBoq.tables = stored.tables;
            storedNote = storedItemNote(stored.created);
        } catch (error) {
            const status = error?.status || error?.statusCode || 400;
            return res.status(status).json({ message: error?.message || 'Could not store the new item' });
        }
    }
    order.actualBoq.status = decision === 'approve' ? 'approved' : 'rejected';
    order.actualBoq.approvalStage = '';
    order.actualBoq.reason = decision === 'reject' ? reason : '';
    order.actualBoq.decidedByName = actorName;
    order.actualBoq.decidedAt = new Date();
    order.markModified('actualBoq');
    await order.save();
    const closed = decision === 'approve' ? 'Approved' : 'Rejected';
    await closeActualBoqNotice(order, closed, reason || 'Actual BOQ approved');
    await finishEmployeeWorkflowTasks(order._id, ACTUAL_BOQ_REQUEST, {
        taskStatus: decision === 'approve' ? 'Completed' : 'Rejected',
        event: closed,
        detail: decision === 'approve' ? 'Actual BOQ approved.' : reason,
        actorName,
    });
    return res.status(200).json({
        workOrder: await presentedForViewer(order, req),
        emailMessage: decision === 'approve' ? storedNote : '',
        actualBoqSaved: true,
    });
}

function boqRowItemKey(row) {
    return String(row?.newItemKey || boqItemKey(row));
}

function optionalCatalogId(value) {
    const id = cleanText(value, 40);
    return mongoose.Types.ObjectId.isValid(id) ? id : '';
}

function purchaserItemDraft(body) {
    const category = cleanText(body?.categoryName, 160);
    const subcategory = cleanText(body?.subcategoryName, 160);
    const item = cleanText(body?.itemName, 160);
    const brand = cleanText(body?.brandName, 160);
    const modelNo = cleanText(body?.modelNumber, 160);
    const unit = cleanText(body?.unitOfMeasure, 40);
    if (!category || !subcategory || !item || !brand) {
        throw httpError(400, 'Category, sub category, item, and brand are required.');
    }
    if (unit !== 'Box' && unit !== 'Metre' && unit !== 'Quantity') {
        throw httpError(400, 'Choose a unit of measure.');
    }
    const reservation = Number(body?.reservationQuantity ?? 0);
    if (!Number.isFinite(reservation) || reservation < 0) {
        throw httpError(400, 'Reservation quantity must be zero or more.');
    }
    const descriptionNew = [brand, item, modelNo, subcategory].filter(Boolean).join(' ');
    return {
        categoryId: optionalCatalogId(body?.categoryId),
        subcategoryId: optionalCatalogId(body?.subcategoryId),
        itemOptionId: optionalCatalogId(body?.itemOptionId),
        brandId: optionalCatalogId(body?.brandId),
        category,
        subcategory,
        item,
        brand,
        modelNo,
        descriptionNew,
        unitOfMeasure: unit,
        manufacturerPartNumber: cleanText(body?.manufacturerPartNumber, 160),
        reservationQuantity: reservation,
        hsCode: cleanText(body?.hsCode, 80),
        countryOfOrigin: cleanText(body?.countryOfOrigin, 120),
    };
}

function presentBoqNewItem(order, row, itemKey) {
    return {
        id: `${order._id}:${itemKey}`,
        workOrderId: String(order._id),
        workOrderNo: order.workOrderNo || '',
        itemKey,
        itemId: row.itemId || '',
        status: row.purchaserItemStatus || '',
        categoryId: row.categoryId || '',
        subcategoryId: row.subcategoryId || '',
        itemOptionId: row.itemOptionId || '',
        brandId: row.brandId || '',
        category: row.category || '',
        subcategory: row.subcategory || '',
        item: row.item || '',
        brand: row.brand || '',
        modelNo: row.modelNo || '',
        description: row.descriptionNew || row.descriptionOld || '',
        unitOfMeasure: row.unitOfMeasure || '',
        manufacturerPartNumber: row.manufacturerPartNumber || '',
        hsCode: row.hsCode || '',
        countryOfOrigin: row.countryOfOrigin || '',
        reservationQuantity: Number(row.reservationQuantity) || 0,
        unitPrice: row.unitPrice ?? '',
    };
}

export const listBoqNewItems = async (req, res) => {
    try {
        const officer = await findPurchaseOfficer();
        const isOfficer = isJwtSystemSuperUser(req.user) || actorIsPurchaseOfficer(req, officer);
        const orders = await WorkOrder.find({ 'actualBoq.status': 'pending' })
            .select('workOrderNo actualBoq.tables')
            .lean();
        const items = [];
        const seen = new Set();
        orders.forEach((order) => {
            boqLines(order.actualBoq?.tables).forEach((row) => {
                if (row.purchaserItemStatus !== 'pending' && row.purchaserItemStatus !== 'rejected') return;
                const itemKey = boqRowItemKey(row);
                const id = `${order._id}:${itemKey}`;
                if (seen.has(id)) return;
                seen.add(id);
                items.push(presentBoqNewItem(order, row, itemKey));
            });
        });
        return res.status(200).json({ isPurchaseOfficer: isOfficer, items });
    } catch (error) {
        console.error('BOQ new items failed:', error);
        return res.status(500).json({ message: 'Could not load new items' });
    }
};

export const decideBoqNewItem = async (req, res) => {
    try {
        const officer = await findPurchaseOfficer();
        if (!isJwtSystemSuperUser(req.user) && !actorIsPurchaseOfficer(req, officer)) {
            return res.status(403).json({ message: 'Only the purchaser can approve this item' });
        }
        const workOrderId = cleanText(req.body?.workOrderId, 40);
        const itemKey = cleanText(req.body?.itemKey, 2000);
        const decision = req.body?.decision === 'reject' ? 'reject' : req.body?.decision === 'save' ? 'save' : 'approve';
        if (!mongoose.Types.ObjectId.isValid(workOrderId) || !itemKey) {
            return res.status(400).json({ message: 'This new item was not found' });
        }
        const order = await WorkOrder.findById(workOrderId);
        if (!order || order.actualBoq?.status !== 'pending') {
            return res.status(400).json({ message: 'This actual BOQ is not waiting for approval' });
        }
        const tables = (Array.isArray(order.actualBoq.tables) ? order.actualBoq.tables : []).map((table) => plainMixed(table) || {});
        const matches = [];
        tables.forEach((table) => {
            (Array.isArray(table.rows) ? table.rows : []).forEach((raw) => {
                const row = plainMixed(raw) || {};
                if (row.kind !== 'header' && boqRowItemKey(row) === itemKey) matches.push(row);
            });
        });
        if (!matches.length) return res.status(404).json({ message: 'This new item was not found' });
        if (decision !== 'reject' && matches.every((row) => row.purchaserItemStatus === 'approved')) {
            return res.status(200).json({ message: 'Item approved', status: 'approved' });
        }
        if (decision === 'reject') {
            const reason = cleanText(req.body?.reason, 1000);
            if (!reason) return res.status(400).json({ message: 'A reason is required to reject this item.' });
            order.actualBoq.tables = tables.map((table) => ({
                title: table.title || '',
                rows: (Array.isArray(table.rows) ? table.rows : []).filter((raw) => {
                    const row = plainMixed(raw) || {};
                    if (row.kind === 'header') return true;
                    return boqRowItemKey(row) !== itemKey;
                }),
            })).filter((table) => (table.rows || []).some((row) => row?.kind !== 'header'));
            order.markModified('actualBoq');
            await order.save();
            return res.status(200).json({
                message: 'Item rejected',
                status: 'rejected',
                workOrder: await presentedForViewer(order, req),
            });
        }
        let draft = null;
        if (req.body?.item) {
            try {
                draft = purchaserItemDraft(req.body.item);
            } catch (error) {
                const status = error?.status || error?.statusCode || 400;
                return res.status(status).json({ message: error?.message || 'Check the item and try again.' });
            }
        }
        if (decision === 'save' && !draft) {
            return res.status(400).json({ message: 'Category, sub category, item, and brand are required.' });
        }
        let source = { ...matches[0], newItemKey: itemKey };
        if (draft) {
            source = {
                ...source,
                ...draft,
                descriptionOld: cleanText(source.descriptionOld, 2000) || draft.descriptionNew,
                purchaserItemStatus: 'pending',
                newItemKey: itemKey,
            };
        }
        let linked = null;
        if (decision === 'approve') {
            try {
                const stored = await ensureBoqInventoryItem(source, new Map());
                linked = stored.row;
            } catch (error) {
                const status = error?.status || error?.statusCode || 400;
                return res.status(status).json({ message: error?.message || 'Could not store the new item' });
            }
        }
        const savedRow = decision === 'approve'
            ? { ...source, ...linked, purchaserItemStatus: 'approved', newItemKey: itemKey }
            : source;
        order.actualBoq.tables = tables.map((table) => ({
            title: table.title || '',
            rows: (Array.isArray(table.rows) ? table.rows : []).map((raw) => {
                const row = plainMixed(raw) || {};
                if (row.kind === 'header' || boqRowItemKey(row) !== itemKey) return row;
                return { ...row, ...savedRow, newItemKey: itemKey };
            }),
        }));
        order.markModified('actualBoq');
        await order.save();
        return res.status(200).json({
            message: decision === 'approve' ? 'Item approved' : 'BOQ updated',
            status: decision === 'approve' ? 'approved' : 'pending',
            item: presentBoqNewItem(order, savedRow, itemKey),
            workOrder: await presentedForViewer(order, req),
        });
    } catch (error) {
        console.error('BOQ new item decision failed:', error);
        return res.status(500).json({ message: 'Could not update this item' });
    }
};

function boqUpdateTitle(approvedCount) {
    const count = Number(approvedCount) || 0;
    return count <= 0 ? 'Updates' : `Updates ${count + 1}`;
}

function plainBoqUpdate(item) {
    return {
        status: item?.status || 'draft',
        title: item?.title || 'Updates',
        tables: Array.isArray(item?.tables) ? item.tables : [],
        requestedByName: item?.requestedByName || '',
        requestedById: item?.requestedById || '',
        requestedAt: item?.requestedAt || null,
        reason: item?.reason || '',
        decidedByName: item?.decidedByName || '',
        decidedAt: item?.decidedAt || null,
    };
}

async function closeActualBoqUpdateNotice(order, status, comment) {
    if (!order?._id) return;
    await DashboardAction.updateMany(
        { requestId: order._id, requestType: ACTUAL_BOQ_UPDATE_REQUEST, status: 'Pending' },
        { $set: { status, actionedDate: new Date(), comment: comment || '' } },
    );
}

async function saveActualBoqUpdate(req, res, order, actorName) {
    if (order.actualBoq?.status !== 'approved') {
        return res.status(400).json({ message: 'The actual BOQ must be approved before adding updates' });
    }
    if (addBoqPreparationCompleted(order)) {
        return res.status(400).json({ message: 'Add BOQ preparation is completed, so actual BOQ can no longer be added.' });
    }
    const tables = cleanBoqTables(req.body?.actualBoqUpdateTables);
    if (!tables.length) return res.status(400).json({ message: 'Add at least one row before saving this update' });
    const actor = await findActorEmployee(req);
    if (!actor?._id) return res.status(400).json({ message: 'Your employee record is required to save this update' });

    const updates = (Array.isArray(order.actualBoq.updates) ? order.actualBoq.updates : []).map(plainBoqUpdate);
    if (updates.some((item) => item.status === 'pending')) {
        return res.status(400).json({ message: 'This update is waiting for the purchase officer' });
    }
    const last = updates[updates.length - 1];
    const openIndex = last && last.status !== 'approved' ? updates.length - 1 : -1;

    const submitting = Boolean(req.body?.submitActualBoqUpdate);
    let savedTables = tables;
    if (submitting) {
        const gaps = boqTableGaps(tables);
        if (gaps) return res.status(400).json({ message: gaps });
        try {
            savedTables = await lockExistingBoqGroups(tables);
        } catch (error) {
            return res.status(error?.status || 400).json({ message: error?.message || 'Choose an existing category and subcategory.' });
        }
    }
    const officer = submitting ? await findPurchaseOfficer() : null;
    if (submitting && !officer?.empObjectId) {
        return res.status(400).json({ message: 'Assign an active Purchase Officer on the flowchart before submitting this update.' });
    }
    const approvedCount = updates.filter((item) => item.status === 'approved').length;
    const current = openIndex >= 0 ? updates[openIndex] : null;
    const entry = {
        status: submitting ? 'pending' : 'draft',
        title: current?.title || boqUpdateTitle(approvedCount),
        tables: savedTables,
        requestedByName: actorName,
        requestedById: String(actor._id),
        requestedAt: new Date(),
        reason: '',
        decidedByName: '',
        decidedAt: null,
    };
    if (openIndex >= 0) updates[openIndex] = entry;
    else updates.push(entry);
    order.actualBoq.updates = updates;
    order.markModified('actualBoq');
    await order.save();

    const assigneeId = submitting ? officer.empObjectId : actor._id;
    const notice = submitting
        ? {
            extra1: `Approve ${entry.title} on ${order.workOrderNo}`,
            extra2: `${actorName} submitted ${entry.title} on the actual BOQ. Approve it, or reject with a description.`,
            subject: `${order.workOrderNo}: ${entry.title} approval`,
            message: `Approve ${entry.title} on ${order.workOrderNo}`,
        }
        : {
            extra1: `${entry.title} draft on ${order.workOrderNo}`,
            extra2: `${actorName} saved an actual BOQ update draft. Requester and assignee are the same.`,
            subject: `${order.workOrderNo}: ${entry.title} draft`,
            message: `${entry.title} draft on ${order.workOrderNo}`,
        };
    await syncDashboardAction({
        requestId: order._id,
        requestType: ACTUAL_BOQ_UPDATE_REQUEST,
        assignedTo: assigneeId,
        status: 'Pending',
        subjectName: order.customer || '',
        requestedByName: actorName,
        extra1: notice.extra1,
        extra2: notice.extra2,
        extra3: JSON.stringify({ path: `${workOrderDetailsPath(order._id, 'actual-boq')}` }),
    });

    let emailMessage = submitting ? notice.message : 'Draft saved. The task and notification are assigned to you.';
    if (submitting) {
        try {
            const employee = await EmployeeBasic.findById(officer.empObjectId)
                .select('firstName lastName companyEmail workEmail status profileStatus employeeId primaryReportee')
                .populate('primaryReportee', 'companyEmail workEmail status profileStatus')
                .lean();
            const companyEmail = String(officer.companyEmail || employee?.companyEmail || '').trim();
            const sent = await sendWorkOrderFollowUpEmail({
                employee: employee
                    ? { ...employee, companyEmail, workEmail: employee.workEmail || '' }
                    : { companyEmail, firstName: officer.employeeName || '', status: 'Active', profileStatus: 'Active' },
                notice,
                workOrderId: String(order._id),
                section: 'actual-boq',
            });
            emailMessage = sent.message || notice.message;
        } catch (error) {
            console.error('Actual BOQ update approval email failed:', error);
            emailMessage = 'Email could not be sent. The update was still saved.';
        }
    }
    return res.status(200).json({
        workOrder: await presentedForViewer(order, req),
        emailMessage,
        actualBoqSaved: true,
    });
}

async function decideActualBoqUpdate(req, res, order, actorName) {
    const officer = await findPurchaseOfficer();
    const allowed = actorIsPurchaseOfficer(req, officer) || isJwtSystemSuperUser(req.user);
    if (!allowed) return res.status(403).json({ message: 'Only the purchase officer can approve this update' });
    const updates = (Array.isArray(order.actualBoq?.updates) ? order.actualBoq.updates : []).map(plainBoqUpdate);
    const openIndex = updates.findIndex((item) => item.status === 'pending');
    if (openIndex < 0) return res.status(400).json({ message: 'This update is not waiting for approval' });
    const decision = req.body?.decideActualBoqUpdate === 'reject' ? 'reject' : 'approve';
    const reason = cleanText(req.body?.rejectReason, 1000);
    if (decision === 'reject' && !reason) {
        return res.status(400).json({ message: 'A description is required to reject this update' });
    }
    let storedNote = '';
    if (decision === 'approve') {
        const gaps = boqTableGaps(updates[openIndex].tables);
        if (gaps) return res.status(400).json({ message: gaps });
        try {
            const stored = await storeApprovedBoqItems(updates[openIndex].tables);
            updates[openIndex].tables = stored.tables;
            storedNote = storedItemNote(stored.created);
        } catch (error) {
            const status = error?.status || error?.statusCode || 400;
            return res.status(status).json({ message: error?.message || 'Could not store the new item' });
        }
    }
    const title = updates[openIndex].title || 'Updates';
    updates[openIndex] = {
        ...updates[openIndex],
        status: decision === 'approve' ? 'approved' : 'rejected',
        reason: decision === 'reject' ? reason : '',
        decidedByName: actorName,
        decidedAt: new Date(),
    };
    order.actualBoq.updates = updates;
    order.markModified('actualBoq');
    await order.save();
    const closed = decision === 'approve' ? 'Approved' : 'Rejected';
    await closeActualBoqUpdateNotice(order, closed, reason || `${title} approved`);
    await finishEmployeeWorkflowTasks(order._id, ACTUAL_BOQ_UPDATE_REQUEST, {
        taskStatus: decision === 'approve' ? 'Completed' : 'Rejected',
        event: closed,
        detail: decision === 'approve' ? `${title} approved.` : reason,
        actorName,
    });
    return res.status(200).json({
        workOrder: await presentedForViewer(order, req),
        emailMessage: decision === 'approve' ? [storedNote, `${title} approved.`].filter(Boolean).join(' ') : '',
        actualBoqSaved: true,
    });
}

function mrBatchCanPrepare(batch) {
    const status = batch?.status || '';
    return status !== 'pending' && status !== 'approved';
}

function submitterCanRecall(req, actor, batch) {
    if (batch?.status !== 'pending') return false;
    const id = String(batch.requestedById || '');
    if (!id) return false;
    if (actor?._id && String(actor._id) === id) return true;
    return actorMatches(req, [id]);
}

function sameEmployee(left, right) {
    if (!left || !right) return false;
    const ids = [left._id, left.id, left.empObjectId, left.employeeId]
        .filter(Boolean)
        .map((value) => String(value).trim().toLowerCase());
    const other = [right._id, right.id, right.empObjectId, right.employeeId]
        .filter(Boolean)
        .map((value) => String(value).trim().toLowerCase());
    return ids.some((id) => other.includes(id));
}

function mrNoticeExtra3(order, sourceKey) {
    return JSON.stringify({
        mrSourceKey: String(sourceKey || ''),
        path: workOrderDetailsPath(order._id, 'mr'),
    });
}

function parsedNoticeExtra3(value) {
    try {
        const parsed = JSON.parse(value || '{}');
        return parsed && typeof parsed === 'object' ? parsed : {};
    } catch {
        return {};
    }
}

async function materialRequestActionIds(order, index, sourceKey) {
    if (!order?._id) return [];
    const legacyType = mrRequestType(index);
    const wantedKey = String(sourceKey || '');
    const rows = await DashboardAction.find({
        requestId: order._id,
        status: { $in: ['Pending', 'On Hold'] },
        requestType: { $in: [MATERIAL_REQUEST, legacyType] },
    }).select('_id requestType extra3').lean();
    return rows.filter((row) => {
        const key = String(parsedNoticeExtra3(row.extra3).mrSourceKey || '');
        if (key) return key === wantedKey;
        return row.requestType === legacyType;
    }).map((row) => row._id);
}

async function closeMaterialRequestNotice(order, index, sourceKey, status, comment, actorName) {
    const ids = await materialRequestActionIds(order, index, sourceKey);
    if (!ids.length) return;
    await DashboardAction.updateMany(
        { _id: { $in: ids } },
        { $set: { status, actionedDate: new Date(), comment: comment || '' } },
    );
    const taskStatus = status === 'Approved' ? 'Completed' : status === 'Rejected' ? 'Rejected' : 'Cancelled';
    await finishWorkflowTasksForActions(ids, {
        taskStatus,
        event: status === 'Approved' ? 'Approved' : status === 'Rejected' ? 'Rejected' : 'Recalled',
        detail: comment || '',
        actorName: actorName || '',
    });
}

async function purchaseOfficerEmployee() {
    const officer = await findPurchaseOfficer();
    if (!officer?.empObjectId) return { officer, employee: null };
    const employee = await EmployeeBasic.findById(officer.empObjectId)
        .select('firstName lastName companyEmail workEmail status profileStatus employeeId primaryReportee')
        .populate('primaryReportee', 'companyEmail workEmail status profileStatus')
        .lean();
    const companyEmail = String(officer.companyEmail || employee?.companyEmail || '').trim();
    const named = employee
        ? { ...employee, companyEmail, workEmail: employee.workEmail || '' }
        : { companyEmail, firstName: officer.employeeName || '', status: 'Active', profileStatus: 'Active', _id: officer.empObjectId };
    return { officer, employee: named };
}

async function sendMaterialRequestNotice(order, employee, actorName, notice, sourceKey) {
    await syncDashboardAction({
        requestId: order._id,
        requestType: MATERIAL_REQUEST,
        assignedTo: employee?._id,
        status: 'Pending',
        subjectName: order.customer || '',
        requestedByName: actorName,
        extra1: notice.extra1,
        extra2: notice.extra2,
        extra3: mrNoticeExtra3(order, sourceKey),
    });
    await markMaterialRequestProjectTask(order, sourceKey);
    if (!employee) return 'The approval was saved. No employee is assigned.';
    try {
        const sent = await sendWorkOrderFollowUpEmail({
            employee,
            notice,
            workOrderId: String(order._id),
            section: 'mr',
        });
        return sent.message || notice.message;
    } catch (error) {
        console.error('Material request approval email failed:', error);
        return 'Email could not be sent. The approval was still saved.';
    }
}

async function markMaterialRequestProjectTask(order, sourceKey) {
    if (!order?._id) return;
    const action = await DashboardAction.findOne({
        requestId: order._id,
        requestType: MATERIAL_REQUEST,
        status: 'Pending',
        extra3: mrNoticeExtra3(order, sourceKey),
    }).select('_id').lean();
    if (!action?._id) return;
    const task = await TaskManagerTask.findOne({
        sourceDashboardActionId: action._id,
        status: { $nin: ['Cancelled'] },
    }).sort({ updatedAt: -1 });
    if (!task || task.taskType === 'Project Task') return;
    task.taskType = 'Project Task';
    await task.save();
}

function mrApprovalNotice(order, title, detail) {
    return {
        extra1: `${title} pending for approval`,
        extra2: detail,
        subject: `${order.workOrderNo}: ${title} approval`,
        message: `${title} pending for approval`,
    };
}

async function createMaterialRequest(req, res, order, actorName) {
    const actor = await findActorEmployee(req);
    if (!actor?._id) return res.status(400).json({ message: 'Your employee record is required to create the material request' });
    const createdBy = mrActorName(actor, actorName);
    if (order.actualBoq?.status !== 'approved') {
        return res.status(400).json({ message: 'The actual BOQ must be approved before creating the material request' });
    }
    if (!order.materialRequest) order.materialRequest = { status: 'open', createdAt: new Date() };
    if (actualBoqQtyAllZero(order)) {
        return res.status(400).json({ message: 'Create MR is unavailable because every actual BOQ quantity is 0.' });
    }
    const batches = loadMrBatches(order);
    if (batches.length) {
        const last = batches[batches.length - 1];
        if (last.status !== 'pending' && last.status !== 'approved') {
            return res.status(400).json({ message: 'Submit or approve the current material request before creating the next one' });
        }
    }
    const next = nextMaterialRequest(order, batches);
    if (!next.rows.length) {
        return res.status(400).json({ message: 'There is no remaining quantity for another material request' });
    }
    const created = plainMrBatch({
        sourceKey: next.sourceKey,
        title: mrDocumentNo(order.workOrderNo, batches.length),
        status: 'open',
        rows: next.rows,
    }, batches.length);
    pushMrActivity(created, createdBy, { action: 'created', item: created.title, detail: 'Created this material request.' });
    (created.rows || []).forEach((row) => {
        pushMrActivity(created, createdBy, {
            action: 'added',
            item: row.description || 'Item',
            detail: `Quantity ${mrShown(row.quantity)}`,
        });
    });
    batches.push(created);
    if (!order.materialRequest.createdAt) order.materialRequest.createdAt = new Date();
    persistMrBatches(order, batches);
    await order.save();
    return res.status(200).json({
        workOrder: await presentedForViewer(order, req),
        materialRequestSaved: true,
    });
}

async function saveMaterialRequest(req, res, order, actorName) {
    const actor = await findActorEmployee(req);
    if (!actor?._id) return res.status(400).json({ message: 'Your employee record is required to save the material request' });
    if (order.actualBoq?.status !== 'approved') {
        return res.status(400).json({ message: 'The actual BOQ must be approved before editing the material request' });
    }
    const sourceKey = cleanText(req.body?.mrSourceKey, 80);
    const batches = loadMrBatches(order);
    const index = batches.findIndex((batch) => batch.sourceKey === sourceKey);
    const batch = index >= 0 ? batches[index] : null;
    if (!batch) return res.status(400).json({ message: 'This material request was not found' });
    if (!mrBatchCanPrepare(batch)) {
        return res.status(400).json({ message: 'This material request is not open for a draft or submit' });
    }
    const byName = mrActorName(actor, actorName);
    seedMrActivities(batch);
    const applied = applyMrBatchRows(order, batches, batch, req.body?.materialRequestRows);
    if (applied.error) return res.status(400).json({ message: applied.error });
    const previousRows = batch.rows;
    batch.rows = applied.rows;
    recordMrRowDiff(batch, previousRows, batch.rows, byName);
    const submitting = Boolean(req.body?.submitMaterialRequest);
    if (!submitting) {
        batch.status = 'draft';
        batch.approvalStage = '';
        batch.reason = '';
        persistMrBatches(order, batches);
        await order.save();
        return res.status(200).json({
            workOrder: await presentedForViewer(order, req),
            emailMessage: 'Draft saved. No approval was sent.',
            materialRequestSaved: true,
        });
    }

    const manager = await findProjectManager();
    const submitterIsManager = sameEmployee(actor, manager);
    if (!manager?._id) {
        return res.status(400).json({ message: 'Assign an active Project Manager on the flowchart before submitting the material request.' });
    }
    pushMrActivity(batch, byName, { action: 'submitted', item: batch.title, detail: 'Submitted for approval.' });
    batch.requestedByName = actorName;
    batch.requestedById = String(actor._id);
    batch.requestedAt = new Date();
    batch.reason = '';
    if (submitterIsManager) {
        batch.status = 'approved';
        batch.approvalStage = '';
        batch.decidedByName = actorName;
        batch.decidedAt = new Date();
        pushMrActivity(batch, byName, {
            action: 'approved',
            item: batch.title,
            detail: 'The submitter is the approver, so this material request was approved',
        });
        persistMrBatches(order, batches);
        await order.save();
        return res.status(200).json({
            workOrder: await presentedForViewer(order, req),
            emailMessage: `${batch.title} approved. You are the approver, so it was not sent for approval.`,
            materialRequestSaved: true,
        });
    }
    batch.status = 'pending';
    batch.approvalStage = 'manager';
    batch.decidedByName = '';
    batch.decidedAt = null;
    persistMrBatches(order, batches);
    await order.save();
    const notice = mrApprovalNotice(
        order,
        batch.title,
        `${actorName} submitted ${batch.title} for your approval. You can edit the lines, then approve or reject.`,
    );
    const emailMessage = await sendMaterialRequestNotice(
        order,
        manager,
        actorName,
        notice,
        batch.sourceKey,
    );
    return res.status(200).json({
        workOrder: await presentedForViewer(order, req),
        emailMessage,
        materialRequestSaved: true,
    });
}

async function decideMaterialRequest(req, res, order, actorName) {
    const sourceKey = cleanText(req.body?.mrSourceKey, 80);
    const batches = loadMrBatches(order);
    const index = batches.findIndex((batch) => batch.sourceKey === sourceKey);
    const batch = index >= 0 ? batches[index] : null;
    if (!batch || batch.status !== 'pending') {
        return res.status(400).json({ message: 'This material request is not waiting for approval' });
    }
    const stage = batch.approvalStage === 'manager' ? 'manager' : 'purchaser';
    const officerRecord = await purchaseOfficerEmployee();
    const manager = await findProjectManager();
    const superUser = isJwtSystemSuperUser(req.user);
    const allowed = stage === 'purchaser'
        ? superUser || actorIsPurchaseOfficer(req, officerRecord.officer)
        : superUser || actorMatches(req, [manager?._id, manager?.employeeId]);
    if (!allowed) {
        return res.status(403).json({
            message: stage === 'purchaser'
                ? 'Only the purchase officer can approve this material request'
                : 'Only the project manager can approve this material request',
        });
    }
    const decision = req.body?.decideMaterialRequest === 'reject' ? 'reject' : 'approve';
    const reason = cleanText(req.body?.rejectReason, 1000);
    if (decision === 'reject' && !reason) {
        return res.status(400).json({ message: 'A description is required to reject the material request' });
    }
    const actor = await findActorEmployee(req);
    const byName = mrActorName(actor, actorName);
    seedMrActivities(batch);
    const applied = applyMrBatchRows(order, batches, batch, req.body?.materialRequestRows);
    if (applied.error) return res.status(400).json({ message: applied.error });
    const previousRows = batch.rows;
    batch.rows = applied.rows;
    recordMrRowDiff(batch, previousRows, batch.rows, byName);
    batch.decidedByName = actorName;
    batch.decidedAt = new Date();
    if (decision === 'reject') {
        batch.status = 'rejected';
        batch.approvalStage = '';
        batch.reason = reason;
        pushMrActivity(batch, byName, { action: 'rejected', item: batch.title, detail: reason });
        persistMrBatches(order, batches);
        await order.save();
        await closeMaterialRequestNotice(order, index, batch.sourceKey, 'Rejected', reason, actorName);
        return res.status(200).json({
            workOrder: await presentedForViewer(order, req),
            emailMessage: '',
            materialRequestSaved: true,
        });
    }
    if (stage === 'purchaser') {
        if (!manager?._id) {
            return res.status(400).json({ message: 'Assign an active Project Manager on the flowchart before approving the material request.' });
        }
        const managerIsSubmitter = sameEmployee({ _id: batch.requestedById }, manager);
        const managerIsApprover = sameEmployee(actor, manager);
        if (managerIsSubmitter || managerIsApprover) {
            batch.status = 'approved';
            batch.approvalStage = '';
            batch.reason = '';
            pushMrActivity(batch, byName, {
                action: 'approved',
                item: batch.title,
                detail: 'The project manager is the same person, so this material request was approved',
            });
            persistMrBatches(order, batches);
            await order.save();
            await closeMaterialRequestNotice(order, index, batch.sourceKey, 'Approved', `${batch.title} approved`, actorName);
            return res.status(200).json({
                workOrder: await presentedForViewer(order, req),
                emailMessage: `${batch.title} approved. The project manager is the same person, so it was not sent again.`,
                materialRequestSaved: true,
            });
        }
        batch.status = 'pending';
        batch.approvalStage = 'manager';
        batch.reason = '';
        pushMrActivity(batch, byName, { action: 'approved', item: batch.title, detail: 'Approved and sent to the project manager.' });
        persistMrBatches(order, batches);
        await order.save();
        await closeMaterialRequestNotice(order, index, batch.sourceKey, 'Approved', `${batch.title} sent to the project manager`, actorName);
        const notice = mrApprovalNotice(
            order,
            batch.title,
            `${actorName} approved ${batch.title}. It is waiting for your approval. You can edit the lines, then approve or reject.`,
        );
        const emailMessage = await sendMaterialRequestNotice(order, manager, actorName, notice, batch.sourceKey);
        return res.status(200).json({
            workOrder: await presentedForViewer(order, req),
            emailMessage,
            materialRequestSaved: true,
        });
    }
    batch.status = 'approved';
    batch.approvalStage = '';
    batch.reason = '';
    pushMrActivity(batch, byName, { action: 'approved', item: batch.title, detail: 'Approved this material request.' });
    persistMrBatches(order, batches);
    await order.save();
    await closeMaterialRequestNotice(order, index, batch.sourceKey, 'Approved', `${batch.title} approved`, actorName);
    return res.status(200).json({
        workOrder: await presentedForViewer(order, req),
        emailMessage: `${batch.title} approved.`,
        materialRequestSaved: true,
    });
}

async function recallMaterialRequest(req, res, order, actorName) {
    const actor = await findActorEmployee(req);
    if (!actor?._id) return res.status(400).json({ message: 'Your employee record is required to recall the material request' });
    const sourceKey = cleanText(req.body?.mrSourceKey, 80);
    const batches = loadMrBatches(order);
    const index = batches.findIndex((batch) => batch.sourceKey === sourceKey);
    const batch = index >= 0 ? batches[index] : null;
    if (!batch || batch.status !== 'pending') {
        return res.status(400).json({ message: 'This material request is not waiting for approval' });
    }
    if (!submitterCanRecall(req, actor, batch)) {
        return res.status(403).json({ message: 'Only the employee who submitted this material request can recall it' });
    }
    const byName = mrActorName(actor, actorName);
    batch.status = 'draft';
    batch.approvalStage = '';
    batch.reason = '';
    batch.decidedByName = '';
    batch.decidedAt = null;
    pushMrActivity(batch, byName, {
        action: 'recalled',
        item: batch.title,
        detail: 'Recalled this material request. It is back before submission.',
    });
    persistMrBatches(order, batches);
    await order.save();
    await closeMaterialRequestNotice(
        order,
        index,
        batch.sourceKey,
        'Dismissed',
        `${byName} recalled ${batch.title}. It is back before submission.`,
        byName,
    );
    return res.status(200).json({
        workOrder: await presentedForViewer(order, req),
        emailMessage: `${batch.title} is back before submission.`,
        materialRequestSaved: true,
    });
}

async function pendingWorkOrderTasks(order) {
    if (!order?._id) return [];
    const actions = await DashboardAction.find({
        requestId: order._id,
        requestType: /^Work Order /,
    })
        .sort({ createdAt: 1, _id: 1 })
        .select('requestType status extra1 assignedTo createdAt requestedDate taskNumber')
        .lean();
    if (!actions.length) return [];
    const tasks = await TaskManagerTask.find({
        sourceDashboardActionId: { $in: actions.map((item) => item._id) },
    })
        .select('sourceDashboardActionId status taskName assigneeName taskNumber createdAt updatedAt closeRequest.closedAt closeRequest.reviewPending')
        .lean();
    const grouped = new Map();
    for (const task of tasks) {
        const key = String(task.sourceDashboardActionId || '');
        const list = grouped.get(key) || [];
        list.push(task);
        grouped.set(key, list);
    }
    const rows = [];
    const missingIds = [];
    for (const action of actions) {
        const linked = grouped.get(String(action._id)) || [];
        if (!workOrderStepIsOpen(action, linked)) continue;
        const open = linked.filter((task) => !taskIsFinished(task));
        const task = [...open].sort((left, right) => {
            const later = Date.parse(right.updatedAt || right.createdAt || 0) || 0;
            const earlier = Date.parse(left.updatedAt || left.createdAt || 0) || 0;
            return later - earlier;
        })[0] || null;
        const fallback = String(action.requestType || '').replace(/^Work Order\s+/i, '');
        const storedName = task?.taskName || action.extra1 || fallback;
        const rawName = action.requestType === PROJECT_TASK_REQUEST
            ? (workOrderDescriptionLabel(order) || storedName)
            : storedName;
        const label = pendingTaskLabel(rawName, order.workOrderNo);
        const assigneeName = String(task?.assigneeName || '').trim();
        const assignedToId = assigneeName ? '' : String(action.assignedTo || '');
        if (assignedToId) missingIds.push(action.assignedTo);
        const storedNumber = String(task?.taskNumber || action.taskNumber || '').trim();
        rows.push({
            id: String(action._id),
            actionId: String(action._id),
            taskNumber: listedProjectTaskNumber(order.workOrderNo, storedNumber),
            label,
            assigneeName,
            assignedToId,
            at: action.createdAt || action.requestedDate || task?.createdAt || null,
        });
    }
    if (missingIds.length) {
        const people = await EmployeeBasic.find({ _id: { $in: missingIds } })
            .select('firstName lastName')
            .lean();
        const names = new Map(people.map((person) => [
            String(person._id),
            [person.firstName, person.lastName].filter(Boolean).join(' ').trim(),
        ]));
        for (const row of rows) {
            if (!row.assigneeName && row.assignedToId) row.assigneeName = names.get(row.assignedToId) || '';
        }
    }
    rows.sort((left, right) => {
        const earlier = Date.parse(left.at) || 0;
        const later = Date.parse(right.at) || 0;
        if (earlier !== later) return earlier - later;
        return String(left.id).localeCompare(String(right.id));
    });
    return rows.map((row) => ({
        id: row.id,
        actionId: row.actionId,
        taskNumber: row.taskNumber,
        line: pendingTaskLine(row.label, row.assigneeName),
        at: row.at,
    }));
}

function salesChecklistId(action) {
    try {
        return String(JSON.parse(action?.extra3 || '{}')?.checklistId || '').trim();
    } catch {
        return '';
    }
}

function kickOffMeta(action) {
    try {
        const parsed = JSON.parse(action?.extra3 || '{}');
        return parsed && typeof parsed === 'object' ? parsed : {};
    } catch {
        return {};
    }
}

async function salesKickOffAction(order) {
    if (!order?._id) return null;
    await alignOpenWorkOrderKickOffTasks(order._id);
    const actions = await DashboardAction.find({
        requestId: order._id,
        requestType: CHECKLIST_REQUEST,
    })
        .select('status extra1 extra2 extra3 assignedTo assignedToEmpId actionedDate requestedByName')
        .sort({ createdAt: -1 })
        .lean();
    const matches = actions.filter((row) => {
        const label = String(row.extra1 || '').trim();
        return salesChecklistId(row) === 'sales' || label === 'Kick off' || label === 'Sales kick off' || /^approve sales kick off\b/i.test(label);
    });
    return matches.find((row) => row.status === 'Pending') || matches[0] || null;
}

function viewerOwnsKickOff(req, actor, action) {
    if (!action) return false;
    if (actor?._id && String(action.assignedTo || '') === String(actor._id)) return true;
    return actorMatches(req, [action.assignedTo, action.assignedToEmpId]);
}

async function presentSalesKickOff(order, req) {
    const action = await salesKickOffAction(order);
    if (!action) {
        return {
            status: 'unassigned',
            pendingWith: '',
            completedAt: null,
            viewerCanComplete: false,
            viewerCanApprove: false,
            awaitingApproval: false,
        };
    }
    const task = await TaskManagerTask.findOne({ sourceDashboardActionId: action._id })
        .sort({ updatedAt: -1 })
        .select('status assignee assigneeName closeRequest.closedAt closeRequest.reviewPending')
        .lean();
    const done = taskIsFinished(task) || (action.status !== 'Pending' && action.status !== 'On Hold');
    const awaitingApproval = !done && kickOffMeta(action).kickOffApproval === 'pending';
    let pendingWith = String(task?.assigneeName || '').trim();
    if (!pendingWith && action.assignedTo) {
        const person = await EmployeeBasic.findById(action.assignedTo).select('firstName lastName').lean();
        pendingWith = [person?.firstName, person?.lastName].filter(Boolean).join(' ').trim();
    }
    const actor = req ? await findActorEmployee(req) : null;
    const owns = viewerOwnsKickOff(req, actor, action)
        || (actor?._id && task?.assignee && String(task.assignee) === String(actor._id));
    const manager = req ? (await isProjectManager(req) || isJwtSystemSuperUser(req.user)) : false;
    return {
        status: done ? 'completed' : 'pending',
        pendingWith,
        completedAt: done ? (action.actionedDate || null) : null,
        viewerCanComplete: Boolean(owns && !done && !awaitingApproval),
        viewerCanApprove: Boolean(manager && awaitingApproval),
        awaitingApproval,
    };
}

async function completeSalesKickOff(req, res, order, actorName) {
    const action = await salesKickOffAction(order);
    if (!action) return res.status(400).json({ message: 'Sales kick off was not assigned.' });
    if (action.status !== 'Pending' && action.status !== 'On Hold') {
        return res.status(400).json({ message: 'Sales kick off is already complete.' });
    }
    if (kickOffMeta(action).kickOffApproval === 'pending') {
        return res.status(400).json({ message: 'Sales kick off is already waiting for the project manager.' });
    }
    const actor = await findActorEmployee(req);
    const task = await TaskManagerTask.findOne({ sourceDashboardActionId: action._id })
        .sort({ updatedAt: -1 })
        .select('assignee')
        .lean();
    const owns = viewerOwnsKickOff(req, actor, action)
        || (actor?._id && task?.assignee && String(task.assignee) === String(actor._id));
    if (!owns) {
        return res.status(403).json({ message: 'Only the person this sales kick off is pending with can complete it.' });
    }
    const manager = await findProjectManager();
    if (!manager?._id) {
        return res.status(400).json({ message: 'Assign an active Project Manager on the flowchart before completing sales kick off.' });
    }
    const managerName = [manager.firstName, manager.lastName].filter(Boolean).join(' ').trim() || 'the project manager';
    const number = order.workOrderNo || 'this work order';
    const notice = {
        extra1: `Approve sales kick off on ${number}`,
        extra2: `${actorName} completed sales kick off on ${number}. Approve it to mark the step complete.`,
        subject: `${number}: sales kick off approval`,
        message: `Approve sales kick off on ${number}`,
    };
    await DashboardAction.updateOne(
        { _id: action._id },
        {
            $set: {
                assignedTo: manager._id,
                assignedToEmpId: manager.employeeId || '',
                status: 'Pending',
                requestedDate: new Date(),
                extra1: notice.extra1,
                extra2: notice.extra2,
                extra3: JSON.stringify({
                    ...kickOffMeta(action),
                    checklistId: 'sales',
                    path: workOrderDetailsPath(order._id, 'workflow'),
                    kickOffApproval: 'pending',
                    kickOffReturnAssigneeId: String(action.assignedTo || ''),
                }),
            },
        },
    );
    const fresh = await DashboardAction.findById(action._id);
    if (fresh) await ensureEmployeeWorkflowTask(fresh, manager, fresh.requestedByName || actorName);
    let emailMessage = `Sales kick off is waiting for ${managerName}.`;
    try {
        const sent = await sendWorkOrderFollowUpEmail({
            employee: manager,
            notice,
            workOrderId: String(order._id),
            section: 'workflow',
        });
        emailMessage = sent.message || emailMessage;
    } catch (error) {
        console.error('Sales kick off approval email failed:', error);
        emailMessage = 'Email could not be sent. The approval was still saved.';
    }
    return res.status(200).json({
        workOrder: await presentedForViewer(order, req),
        approvalSent: true,
        emailMessage,
    });
}

async function decideSalesKickOff(req, res, order, actorName) {
    const allowed = await isProjectManager(req) || isJwtSystemSuperUser(req.user);
    if (!allowed) return res.status(403).json({ message: 'Only the project manager can approve sales kick off.' });
    const action = await salesKickOffAction(order);
    if (!action || kickOffMeta(action).kickOffApproval !== 'pending') {
        return res.status(400).json({ message: 'Sales kick off is not waiting for approval.' });
    }
    await DashboardAction.updateOne(
        { _id: action._id },
        {
            $set: {
                status: 'Approved',
                actionedDate: new Date(),
                comment: 'Sales kick off approved',
                extra1: 'Kick off',
            },
        },
    );
    await finishWorkflowTasksForActions([action._id], {
        taskStatus: 'Completed',
        event: 'Approved',
        detail: 'Sales kick off approved.',
        actorName,
    });
    return res.status(200).json({
        workOrder: await presentedForViewer(order, req),
        applied: true,
        emailMessage: 'Sales kick off is complete.',
    });
}

async function ensureOpenMaterialRequestApprovals(order) {
    if (!order?._id || !order.materialRequest) return;
    const batches = loadMrBatches(order);
    const manager = await findProjectManager();
    if (!manager?._id) return;
    let changed = false;
    for (let index = 0; index < batches.length; index += 1) {
        const batch = batches[index];
        if (batch.status !== 'pending') continue;
        if (sameEmployee({ _id: batch.requestedById }, manager)) continue;
        if (batch.approvalStage !== 'manager') {
            batch.approvalStage = 'manager';
            changed = true;
        }
        const extra3 = mrNoticeExtra3(order, batch.sourceKey);
        const wantedName = `${batch.title} pending for approval`;
        let kept = await DashboardAction.findOne({
            requestId: order._id,
            requestType: MATERIAL_REQUEST,
            status: { $in: ['Pending', 'On Hold'] },
            extra3,
            assignedTo: manager._id,
        }).select('_id extra1').lean();
        const openTask = kept?._id
            ? await TaskManagerTask.findOne({
                sourceDashboardActionId: kept._id,
                assignee: manager._id,
                status: { $nin: ['Cancelled', 'Completed', 'Rejected', 'Closed'] },
            }).select('status closeRequest.closedAt closeRequest.reviewPending').lean()
            : null;
        if (!kept || !openTask || taskIsFinished(openTask)) {
            const actorName = batch.requestedByName || 'An employee';
            const notice = mrApprovalNotice(
                order,
                batch.title,
                `${actorName} submitted ${batch.title} for your approval. You can edit the lines, then approve or reject.`,
            );
            await syncDashboardAction({
                requestId: order._id,
                requestType: MATERIAL_REQUEST,
                assignedTo: manager._id,
                status: 'Pending',
                subjectName: order.customer || '',
                requestedByName: actorName,
                extra1: notice.extra1,
                extra2: notice.extra2,
                extra3,
            });
            await markMaterialRequestProjectTask(order, batch.sourceKey);
            kept = await DashboardAction.findOne({
                requestId: order._id,
                requestType: MATERIAL_REQUEST,
                status: { $in: ['Pending', 'On Hold'] },
                extra3,
                assignedTo: manager._id,
            }).select('_id extra1').lean();
        }
        if (kept?._id && kept.extra1 !== wantedName) {
            await DashboardAction.updateOne({ _id: kept._id }, { $set: { extra1: wantedName } });
            await TaskManagerTask.updateMany(
                {
                    sourceDashboardActionId: kept._id,
                    status: { $nin: ['Cancelled', 'Completed', 'Rejected', 'Closed'] },
                },
                { $set: { taskName: wantedName, taskType: 'Project Task' } },
            );
            kept.extra1 = wantedName;
        }
        const stale = await DashboardAction.find({
            requestId: order._id,
            status: { $in: ['Pending', 'On Hold'] },
            requestType: { $in: [MATERIAL_REQUEST, mrRequestType(index)] },
            ...(kept?._id ? { _id: { $ne: kept._id } } : {}),
        }).select('_id extra3 requestType').lean();
        const staleIds = stale.filter((row) => {
            const key = String(parsedNoticeExtra3(row.extra3).mrSourceKey || '');
            if (key) return key === String(batch.sourceKey || '');
            return row.requestType === mrRequestType(index);
        }).map((row) => row._id);
        if (!staleIds.length) continue;
        await DashboardAction.updateMany(
            { _id: { $in: staleIds } },
            { $set: { status: 'Dismissed', actionedDate: new Date(), comment: 'Material request approval moved to the project manager' } },
        );
        await finishWorkflowTasksForActions(staleIds, {
            taskStatus: 'Cancelled',
            event: 'Reassigned',
            detail: `${batch.title} is waiting for the project manager.`,
            actorName: batch.requestedByName || 'Employee',
        });
    }
    if (changed) {
        persistMrBatches(order, batches);
        await order.save();
    }
}

async function alignWorkOrderCompletion(orders) {
    const list = (Array.isArray(orders) ? orders : [orders]).filter((order) => order?._id);
    if (!list.length) return;
    const actions = await DashboardAction.find({
        requestId: { $in: list.map((order) => order._id) },
        requestType: /^Work Order /,
    }).select('_id requestId requestType status').lean();
    const tasks = actions.length
        ? await TaskManagerTask.find({
            sourceDashboardActionId: { $in: actions.map((item) => item._id) },
        }).select('sourceDashboardActionId status closeRequest.closedAt closeRequest.reviewPending').lean()
        : [];
    const actionsByOrder = new Map();
    for (const action of actions) {
        const key = String(action.requestId);
        const rows = actionsByOrder.get(key) || [];
        rows.push(action);
        actionsByOrder.set(key, rows);
    }
    const writes = [];
    const docs = [];
    for (const order of list) {
        const next = workOrderStatusForPendings(
            order.status,
            actionsByOrder.get(String(order._id)) || [],
            tasks,
        );
        if (!next || next === order.status) continue;
        order.status = next;
        if (typeof order.save === 'function') docs.push(order);
        else writes.push({ updateOne: { filter: { _id: order._id }, update: { $set: { status: next } } } });
    }
    if (writes.length) await WorkOrder.bulkWrite(writes);
    for (const order of docs) await order.save();
}

const LPO_TASK_TYPES = ['Work Order LPO', 'Work Order LPO Attachment', 'Work Order LPO Approval'];

/** True when every LPO task is finished, false when one is still open, null when this work order has no LPO task. */
async function lpoFollowUpFinished(orderId) {
    if (!orderId) return null;
    const actions = await DashboardAction.find({
        requestId: orderId,
        requestType: { $in: LPO_TASK_TYPES },
    }).select('_id status').lean();
    if (!actions.length) return null;
    const tasks = await TaskManagerTask.find({
        sourceDashboardActionId: { $in: actions.map((action) => action._id) },
        status: { $nin: ['Cancelled'] },
    }).select('status closeRequest.closedAt closeRequest.reviewPending').lean();
    if (!tasks.length) {
        return !actions.some((action) => action.status === 'Pending' || action.status === 'On Hold');
    }
    return tasks.every((task) => taskIsFinished(task));
}

/** Keep one MOM row aligned with the work order LPO and its task manager task. */
async function ensureMomLpoRow(order) {
    if (!order) return;
    const accounts = await findAccounts();
    const accountsPerson = [accounts?.firstName, accounts?.lastName].filter(Boolean).join(' ').trim() || await accountsName();
    const next = buildMomLpoRow(order, {
        accountsId: accounts?._id ? String(accounts._id) : '',
        accountsName: accountsPerson,
    }, await lpoFollowUpFinished(order._id));
    order.lpoMom = next;
    if (!order.momReady) return;
    const live = placeMomLpoRow(order.mom, next);
    const published = order.momPublishedReady ? placeMomLpoRow(order.momPublished, next) : { changed: false, rows: null };
    if (live.changed) order.mom = live.rows;
    if (published.changed) order.momPublished = published.rows;
    if (!live.changed && !published.changed) return;
    if (typeof order.markModified === 'function') {
        if (live.changed) order.markModified('mom');
        if (published.changed) order.markModified('momPublished');
    }
    if (typeof order.save === 'function') {
        await order.save();
        return;
    }
    if (!order._id) return;
    const patch = {};
    if (live.changed) patch.mom = live.rows;
    if (published.changed) patch.momPublished = published.rows;
    await WorkOrder.updateOne({ _id: order._id }, { $set: patch });
}

async function presentedForViewer(order, req) {
    await syncFinishedMomRows(order);
    await ensureMomLpoRow(order);
    await ensureOpenMaterialRequestApprovals(order);
    await alignWorkOrderCompletion(order);
    const presented = presentWorkOrder(order, { includeFiles: true });
    presented.lpoMom = order.lpoMom || null;
    presented.viewerCanCompleteLpo = Boolean(order.lpoFollowUp) && await canCompleteLpoFollowUp(req, order);
    presented.viewerIsProjectManager = await isProjectManager(req);
    presented.viewerIsProjectCoordinator = await isProjectCoordinator(req);
    const viewer = await findActorEmployee(req);
    presented.viewerEmployeeId = viewer?._id ? String(viewer._id) : '';
    const officer = await findPurchaseOfficer();
    presented.viewerIsPurchaseOfficer = isJwtSystemSuperUser(req.user) || actorIsPurchaseOfficer(req, officer);
    presented.viewerSubmitsMaterialRequestToManager = actorIsPurchaseOfficer(req, officer);
    presented.viewerCanApproveMrManager = presented.viewerIsProjectManager || isJwtSystemSuperUser(req.user);
    presented.viewerCanApproveMom = presented.viewerCanApproveMrManager;
    presented.purchaseOfficerName = String(officer?.employeeName || '').trim();
    presented.lpoAssigneeName = order.lpoFollowUp === 'accounts'
        ? await accountsName()
        : await projectCoordinatorName();
    presented.viewerIsAccounts = await isAccounts(req);
    presented.viewerCanGenerateVendorLpo = Boolean(
        presented.viewerIsProjectManager || presented.viewerIsPurchaseOfficer || presented.viewerIsAccounts,
    );
    presented.projectManagerName = await projectManagerName();
    presented.projectTask = await projectTaskNotice(order);
    presented.pendingTasks = await pendingWorkOrderTasks(order);
    presented.salesKickOff = await presentSalesKickOff(order, req);
    await applyMomReassignees(order._id, presented);
    const recallActor = viewer;
    const mrBatchesForViewer = presented.materialRequest?.batches;
    if (Array.isArray(mrBatchesForViewer)) {
        mrBatchesForViewer.forEach((batch) => {
            batch.viewerCanRecall = submitterCanRecall(req, recallActor, batch);
        });
    }
    return presented;
}

async function projectTaskNotice(order) {
    if (!order?._id) return null;
    const action = await DashboardAction.findOne({
        requestId: order._id,
        requestType: PROJECT_TASK_REQUEST,
        status: { $ne: 'Dismissed' },
    }).sort({ createdAt: -1 }).select('taskNumber extra1 status requestedByName').lean();
    if (!action) return null;
    const task = await TaskManagerTask.findOne({ sourceDashboardActionId: action._id })
        .sort({ updatedAt: -1 })
        .select('taskNumber taskName taskType status assigneeName requestedByName closeRequest.closedAt closeRequest.reviewPending')
        .lean();
    if (taskIsFinished(task)) return null;
    if (!task && !['Pending', 'On Hold'].includes(String(action.status || ''))) return null;
    const stored = String(task?.taskNumber || action.taskNumber || '').trim();
    return {
        actionId: String(action._id),
        taskNumber: listedProjectTaskNumber(order.workOrderNo, stored),
        taskName: createdWorkOrderTaskName(order),
        taskType: task?.taskType || 'Project Task',
        status: task?.status || action.status || 'Pending',
        assignedBy: task?.requestedByName || action.requestedByName || '',
        assignedTo: task?.assigneeName || '',
    };
}

async function allocateWorkOrderNo() {
    const year = workOrderYear();
    const rows = await WorkOrder.find({ year }).select('workOrderNo').lean();
    let sequence = nextSequenceForYear(year, rows.map((row) => row.workOrderNo));
    for (let attempt = 0; attempt < 20; attempt += 1) {
        const workOrderNo = formatWorkOrderNo(year, sequence);
        const exists = await WorkOrder.exists({ workOrderNo });
        if (!exists) return { year, sequence, workOrderNo };
        sequence += 1;
    }
    throw new Error('Could not allocate a work order number');
}

export const getNextWorkOrderNo = async (_req, res) => {
    try {
        const allocated = await allocateWorkOrderNo();
        const missing = await missingWorkOrderFlowchartRoles();
        return res.status(200).json({
            workOrderNo: allocated.workOrderNo,
            createdOn: dubaiDateKey(),
            missingFlowchartRoles: missing.map((role) => role.label),
        });
    } catch (error) {
        console.error('Error preparing work order number:', error);
        return res.status(500).json({ message: 'Failed to prepare the work order number' });
    }
};

export const getWorkOrders = async (_req, res) => {
    try {
        const workOrders = await WorkOrder.find()
            .sort({ createdAt: -1 })
            .limit(500)
            .select('-lpos.attachmentData -lpoAlert.attachmentData -oldDocuments.data -budgets -quotationFile.data -lpoApproval.attachmentData')
            .lean();
        await alignWorkOrderCompletion(workOrders);
        return res.status(200).json({ workOrders });
    } catch (error) {
        console.error('Error listing work orders:', error);
        return res.status(500).json({ message: 'Failed to load work orders' });
    }
};

function escapeRegex(value) {
    return String(value || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function duplicateQuoteMessage(workOrderNo) {
    const number = workOrderNo ? ` (${workOrderNo})` : '';
    return `Already work order created with this quote${number}. Check again.`;
}

async function findCreatedWorkOrderForQuote({ quotationRef, quotationId }) {
    const ref = cleanText(quotationRef, 80);
    const quoteId = cleanText(quotationId, 80);
    const or = [];
    if (ref) or.push({ quotationRef: { $regex: `^${escapeRegex(ref)}$`, $options: 'i' } });
    if (quoteId) or.push({ quotationId: quoteId });
    if (!or.length) return null;
    return WorkOrder.findOne({ status: { $ne: 'Draft' }, $or: or })
        .select('workOrderNo quotationRef status')
        .lean();
}

export const getWorkOrderQuotationUse = async (req, res) => {
    try {
        const existing = await findCreatedWorkOrderForQuote({
            quotationRef: req.query?.number || req.query?.quotationRef,
            quotationId: req.query?.quotationId,
        });
        if (!existing) return res.status(200).json({ used: false });
        return res.status(200).json({
            used: true,
            workOrderNo: existing.workOrderNo,
            message: duplicateQuoteMessage(existing.workOrderNo),
        });
    } catch (error) {
        console.error('Error checking the quotation:', error);
        return res.status(500).json({ message: 'Failed to check the quotation' });
    }
};

export const createWorkOrder = async (req, res) => {
    try {
        const missingRoles = await missingWorkOrderFlowchartRoles();
        if (missingRoles.length) {
            return res.status(400).json({
                message: flowchartRoleMessage(missingRoles.map((role) => role.label)),
                missingFlowchartRoles: missingRoles.map((role) => role.label),
            });
        }
        const crmCustomer = await resolveCrmCustomer(req.body?.customerId, req.body?.customer);
        if (!crmCustomer) {
            return res.status(400).json({ message: 'Select a customer that was added in CRM' });
        }
        const customer = crmCustomer.name;

        const intentDraft = req.body?.intent === 'draft' || req.body?.saveAsDraft === true;
        const type = TYPES.has(req.body?.type) ? req.body.type : 'Standalone';
        const value = cleanMoney(req.body?.value);
        const valueExclVat = cleanMoney(req.body?.valueExclVat);
        const vatAmount = cleanMoney(req.body?.vatAmount);
        if (value === null || valueExclVat === null || vatAmount === null) {
            return res.status(400).json({ message: 'Value must be a valid amount' });
        }

        const quotationRef = cleanText(req.body?.quotationRef, 80);
        const salespersonName = cleanText(req.body?.salespersonName, 120);
        const salespersonId = cleanText(req.body?.salespersonId, 80);
        const salespersonCode = cleanText(req.body?.salespersonEmployeeId, 80);
        const lpoMode = LPO_MODES.has(req.body?.lpoMode) ? req.body.lpoMode : 'required';
        const location = cleanText(req.body?.location, 200);
        const description = cleanText(req.body?.description, 1000);
        const confirmationDate = cleanText(req.body?.confirmationDate, 10);
        const projectName = type === 'Standalone' ? '' : cleanText(req.body?.projectName, 160);
        const senderName = cleanText(req.user?.name, 120) || 'An employee';

        let receivedLpo = null;
        let supportingFile = null;
        let supportingNote = '';
        if (lpoMode === 'received') {
            const lpoNo = cleanText(req.body?.lpoNo, 80);
            const lpoDate = cleanText(req.body?.lpoDate, 10);
            let lpoValue = cleanMoney(req.body?.lpoValue);
            if (!(lpoValue > 0) && value > 0) lpoValue = value;
            const file = readAttachment(req.body?.attachment, { required: !intentDraft, pdfOnly: true, maxBytes: LPO_PDF_MAX_BYTES });
            if (file?.error) return res.status(400).json({ message: file.error });
            if (!intentDraft && value > 0 && lpoValue && Math.abs(lpoValue - value) > 0.009) {
                return res.status(400).json({ message: 'LPO value must match the quotation total' });
            }
            if (!intentDraft && lpoDate && lpoDate > dubaiDateKey()) {
                return res.status(400).json({ message: 'LPO date cannot be after today' });
            }
            if (!intentDraft && (!lpoNo || !/^\d{4}-\d{2}-\d{2}$/.test(lpoDate) || !lpoValue)) {
                return res.status(400).json({ message: 'LPO number, date, value and attachment are required' });
            }
            if (lpoNo) {
                receivedLpo = {
                    lpoNo,
                    lpoDate,
                    lpoValue: lpoValue || 0,
                    attachmentName: file?.name || '',
                    attachmentMime: file?.mime || '',
                    attachmentData: file?.data || '',
                    attachmentBytes: file?.bytes || 0,
                };
            }
        } else if (lpoMode === 'not_required') {
            supportingNote = cleanText(req.body?.supportingNote, 1000);
            const file = readAttachment(req.body?.attachment, { required: false, ...SUPPORTING_DOCUMENT_FILE });
            if (file?.error) return res.status(400).json({ message: file.error });
            if (file) supportingFile = file;
        }

        if (!intentDraft) {
            if (!quotationRef) {
                return res.status(400).json({ message: 'A Zoho quotation is required' });
            }
            if (!salespersonName) {
                return res.status(400).json({ message: 'Salesperson is required' });
            }
            if (!location || !description || !confirmationDate) {
                return res.status(400).json({ message: 'Confirmation date, location and description are required' });
            }
        }

        const draftFor = new Set();
        if (req.user?.id) draftFor.add(String(req.user.id));
        if (req.user?.employeeId) draftFor.add(String(req.user.employeeId));
        if (req.user?.employeeObjectId) draftFor.add(String(req.user.employeeObjectId));
        if (salespersonId) draftFor.add(salespersonId);
        if (salespersonCode) draftFor.add(salespersonCode);

        const status = intentDraft ? 'Draft' : (lpoMode === 'received' ? 'Not Started' : 'LPO Pending');
        const lpoFollowUp = intentDraft || lpoMode === 'received'
            ? ''
            : (lpoMode === 'not_required' ? 'salesperson' : 'accounts');

        const quotationId = cleanText(req.body?.quotationId, 80);
        const quotationDate = cleanText(req.body?.quotationDate, 10);
        if (quotationRef || quotationId) {
            const existingQuote = await findCreatedWorkOrderForQuote({ quotationRef, quotationId });
            if (existingQuote) {
                return res.status(400).json({ message: duplicateQuoteMessage(existingQuote.workOrderNo) });
            }
        }
        const quoteFallback = {
            quotationRef,
            quotationId,
            quotationDate,
            customer,
            salespersonName,
            valueExclVat,
            vatAmount,
            value,
        };
        let quotationSnapshot = null;
        if (quotationRef) {
            let estimate;
            try {
                estimate = await fetchZohoEstimateByNumber(quotationRef);
            } catch (error) {
                const status = Number(error?.statusCode) || 400;
                return res.status(status >= 400 && status < 600 ? status : 400).json({
                    message: error?.message || 'Zoho quotation could not be imported.',
                });
            }
            if (!samePartyName(estimate?.customerName, customer)) {
                return res.status(400).json({ message: 'Customer not matching for this quote, please verify your details.' });
            }
            quotationSnapshot = snapshotFromEstimate(estimate, quoteFallback);
        }
        let quotationFile = null;
        if (quotationRef || quotationId) {
            try {
                quotationFile = await captureQuotationFile({
                    estimateId: quotationSnapshot?.id || quotationId,
                    number: quotationRef,
                });
            } catch (error) {
                console.error('Quotation PDF was not stored:', error?.message || error);
            }
        }

        const payload = {
            customer,
            customerId: crmCustomer.id,
            quotationRef,
            quotationId,
            quotationDate,
            quotationSnapshot,
            ...(quotationFile ? { quotationFile } : {}),
            valueExclVat,
            vatAmount,
            lpoMode,
            lpoNo: receivedLpo?.lpoNo || '',
            confirmationDate,
            location,
            description,
            salespersonId,
            salespersonEmployeeId: salespersonCode,
            salespersonName,
            projectName,
            type,
            value,
            lpos: receivedLpo ? [receivedLpo] : [],
            lpoFollowUp,
            supportingNote: lpoMode === 'not_required' ? supportingNote : '',
            ...(supportingFile ? {
                supportingDocument: {
                    name: supportingFile.name,
                    mime: supportingFile.mime,
                    data: supportingFile.data,
                    bytes: supportingFile.bytes,
                },
            } : {}),
            status,
            draftForEmployeeIds: intentDraft ? [...draftFor] : [],
            createdOn: dubaiDateKey(),
            createdBy: req.user?.id ? String(req.user.id) : '',
            createdByName: senderName,
            checklist: WORK_ORDER_CHECKLIST.map((item) => ({ id: item.id, label: item.label })),
        };

        for (let attempt = 0; attempt < 5; attempt += 1) {
            const allocated = await allocateWorkOrderNo();
            try {
                const workOrder = await WorkOrder.create({ ...payload, ...allocated });
                if (!intentDraft) {
                    try {
                        await ensureCoordinatorProjectTask(workOrder);
                    } catch (error) {
                        console.error('Project task was not created:', error);
                    }
                }
                let emailSent = false;
                let emailMessage = '';
                if (!intentDraft) {
                    try {
                        const kickoff = await ensureSalesKickOffTask(workOrder, senderName);
                        emailSent = Boolean(kickoff.emailed);
                        emailMessage = kickoff.message || '';
                    } catch (error) {
                        console.error('Kick off task was not created:', error);
                        emailMessage = 'The work order was created. The kick off task could not be assigned.';
                    }
                }
                if (!intentDraft && lpoMode === 'not_required') {
                    try {
                        const notice = await openSalespersonFollowUp(workOrder, senderName);
                        emailSent = emailSent || Boolean(notice.emailed);
                        emailMessage = [emailMessage, notice.message].filter(Boolean).join(' ');
                    } catch (error) {
                        console.error('Work order salesperson follow-up failed:', error);
                        emailMessage = [emailMessage, 'The work order was created. The salesperson notice could not be sent.'].filter(Boolean).join(' ');
                    }
                } else if (!intentDraft && lpoMode === 'required') {
                    try {
                        const notice = await openAccountsLpoFollowUp(workOrder, senderName);
                        emailSent = emailSent || Boolean(notice.emailed);
                        emailMessage = [emailMessage, notice.message].filter(Boolean).join(' ');
                    } catch (error) {
                        console.error('Work order accounts LPO follow-up failed:', error);
                        emailMessage = [emailMessage, 'The work order was created. The Accounts LPO notice could not be sent.'].filter(Boolean).join(' ');
                    }
                }
                return res.status(201).json({
                    workOrder: presentWorkOrder(workOrder),
                    emailSent,
                    emailMessage,
                });
            } catch (error) {
                if (error?.code !== 11000) throw error;
            }
        }

        return res.status(409).json({ message: 'Could not assign a work order number. Try again.' });
    } catch (error) {
        console.error('Error creating work order:', error);
        return res.status(500).json({ message: 'Failed to create the work order' });
    }
};

export const getWorkOrderActualBoq = async (req, res) => {
    try {
        const { id } = req.params;
        if (!mongoose.Types.ObjectId.isValid(id)) {
            return res.status(404).json({ message: 'Work order was not found' });
        }
        const order = await WorkOrder.findById(id).select('quotationSnapshot vendorId vendorName').lean();
        if (!order) return res.status(404).json({ message: 'Work order was not found' });
        const lines = await buildActualBoq(order);
        return res.status(200).json({ lines });
    } catch (error) {
        console.error('Error loading actual BOQ:', error);
        return res.status(500).json({ message: 'Failed to load the actual BOQ' });
    }
};

function refName(ref) {
    if (!ref || typeof ref !== 'object') return '';
    return cleanText(ref.name, 160);
}

export const getWorkOrderBoqCatalog = async (_req, res) => {
    try {
        const [items, vendors] = await Promise.all([
            InventoryItem.find()
                .select('description moreDescription modelNumber categoryId subcategoryId itemOptionId brandId lastStockPrice pendingStock availableQuantity')
                .populate('categoryId', 'name')
                .populate('subcategoryId', 'name')
                .populate('itemOptionId', 'name')
                .populate('brandId', 'name')
                .lean(),
            InventoryVendor.find().select('name vendorCode status paymentTerms').sort({ name: 1 }).lean(),
        ]);
        return res.status(200).json({
            items: items.map((row) => ({
                id: String(row._id),
                categoryId: row.categoryId?._id ? String(row.categoryId._id) : '',
                subcategoryId: row.subcategoryId?._id ? String(row.subcategoryId._id) : '',
                itemOptionId: row.itemOptionId?._id ? String(row.itemOptionId._id) : '',
                brandId: row.brandId?._id ? String(row.brandId._id) : '',
                categoryName: refName(row.categoryId),
                subcategoryName: refName(row.subcategoryId),
                itemName: refName(row.itemOptionId),
                brandName: refName(row.brandId),
                modelNumber: cleanText(row.modelNumber, 160),
                description: cleanText(row.description, 2000),
                moreDescription: cleanText(row.moreDescription, 2000),
                lastStockPrice: Number(row.lastStockPrice) || 0,
                pendingStock: Boolean(row.pendingStock),
                availableQuantity: Number(row.availableQuantity) || 0,
            })).filter((row) => row.categoryName || row.subcategoryName || row.itemName || row.brandName || row.modelNumber),
            vendors: vendors.map((row) => ({
                id: String(row._id),
                name: cleanText(row.name, 160),
                code: cleanText(row.vendorCode, 80),
                status: row.status || 'Active',
                paymentTerms: cleanText(row.paymentTerms, 160),
            })).filter((row) => row.name),
        });
    } catch (error) {
        console.error('Error loading actual BOQ catalog:', error);
        return res.status(500).json({ message: 'Failed to load actual BOQ choices' });
    }
};

export const getWorkOrder = async (req, res) => {
    try {
        const { id } = req.params;
        if (!mongoose.Types.ObjectId.isValid(id)) {
            return res.status(404).json({ message: 'Work order was not found' });
        }
        const workOrder = await WorkOrder.findById(id).lean();
        if (!workOrder) return res.status(404).json({ message: 'Work order was not found' });
        return res.status(200).json({ workOrder: await presentedForViewer(workOrder, req) });
    } catch (error) {
        console.error('Error loading work order:', error);
        return res.status(500).json({ message: 'Failed to load the work order' });
    }
};

async function findWorkOrder(id) {
    if (!mongoose.Types.ObjectId.isValid(id)) return null;
    return WorkOrder.findById(id);
}

export const getWorkOrderQuotationFile = async (req, res) => {
    try {
        const order = await findWorkOrder(req.params.id);
        if (!order) return res.status(404).json({ message: 'Work order was not found' });
        if (!order.quotationRef && !order.quotationId) {
            return res.status(400).json({ message: 'This work order has no quotation' });
        }

        let file = order.quotationFile?.data ? order.quotationFile : null;
        if (!file) {
            file = await captureQuotationFile({
                estimateId: order.quotationId,
                number: order.quotationRef,
            });
            if (!file?.data) {
                return res.status(502).json({ message: 'Could not store this quotation' });
            }
            order.quotationFile = file;
            order.markModified('quotationFile');
            await order.save();
        }

        const buffer = Buffer.from(file.data, 'base64');
        const filename = String(file.name || `Quotation-${order.quotationRef || 'document'}.pdf`).replace(/"/g, '');
        res.setHeader('Content-Type', file.mime || 'application/pdf');
        res.setHeader('Content-Disposition', `inline; filename="${filename}"`);
        res.setHeader('Content-Length', buffer.length);
        res.setHeader('Cache-Control', 'private, no-store');
        return res.status(200).send(buffer);
    } catch (error) {
        console.error('Error opening the stored quotation:', error);
        const message = error?.message || 'Could not open this quotation';
        return res.status(error.statusCode || 502).json({ message });
    }
};

export const getWorkOrderQuotationChanges = async (req, res) => {
    try {
        const order = await findWorkOrder(req.params.id);
        if (!order) return res.status(404).json({ message: 'Work order was not found' });
        if (!order.quotationRef || !(await isProjectCoordinator(req))) {
            return res.status(200).json({ canUpdate: false, changed: false, changes: [] });
        }
        const estimate = await loadQuotationEstimate(order.quotationRef);
        const changes = quotationChanges(savedQuotation(order), snapshotFromEstimate(estimate, order));
        return res.status(200).json({ canUpdate: true, changed: changes.length > 0, changes });
    } catch (error) {
        console.error('Error comparing the quotation:', error);
        const message = error?.message || 'Could not check this quotation in Zoho';
        return res.status(error.statusCode || 502).json({ message });
    }
};

export const updateWorkOrderBudget = async (req, res) => {
    try {
        const action = String(req.body?.action || '');
        if (!['convert', 'rebudget', 'resync'].includes(action)) {
            return res.status(400).json({ message: 'Choose convert, rebudget, or resync' });
        }
        const order = await findWorkOrder(req.params.id);
        if (!order) return res.status(404).json({ message: 'Work order was not found' });
        if (!order.quotationRef) {
            return res.status(400).json({ message: 'This work order has no quotation' });
        }
        if (action === 'resync' && !isJwtSystemSuperUser(req.user)) {
            return res.status(403).json({ message: 'Only a system admin can resync the budget' });
        }
        if (action === 'convert' && order.budgeted) {
            return res.status(400).json({ message: 'This work order is already a budget. Use Re budget.' });
        }
        if ((action === 'rebudget' || action === 'resync') && !order.budgeted) {
            return res.status(400).json({ message: 'Convert this work order to a budget first' });
        }
        if (action === 'resync' && !order.budgets?.length) {
            return res.status(400).json({ message: 'There is no budget quotation to resync' });
        }

        const estimate = await loadQuotationEstimate(order.quotationRef);
        const quote = snapshotFromEstimate(estimate, order);
        const savedByName = cleanText(req.user?.name, 120);

        if (action === 'resync') {
            const latest = order.budgets[order.budgets.length - 1];
            latest.quote = quote;
            latest.savedAt = new Date();
            latest.savedByName = savedByName;
            latest.action = 'resync';
        } else {
            order.budgets.push({
                revision: order.budgets.length + 1,
                savedAt: new Date(),
                savedByName,
                action,
                quote,
            });
            order.budgeted = true;
        }
        order.markModified('budgets');
        await order.save();
        return res.status(200).json({ workOrder: await presentedForViewer(order, req) });
    } catch (error) {
        console.error('Error updating the work order budget:', error);
        const message = error?.message || 'Could not update the budget from Zoho';
        return res.status(error.statusCode || 502).json({ message });
    }
};

export const applyWorkOrderQuotationChanges = async (req, res) => {
    try {
        const order = await findWorkOrder(req.params.id);
        if (!order) return res.status(404).json({ message: 'Work order was not found' });
        if (!(await isProjectCoordinator(req))) {
            return res.status(403).json({ message: 'Only the project coordinator can update quotation changes' });
        }
        if (!order.quotationRef) {
            return res.status(400).json({ message: 'This work order has no quotation' });
        }
        const estimate = await loadQuotationEstimate(order.quotationRef);
        const changes = quotationChanges(savedQuotation(order), snapshotFromEstimate(estimate, order));
        const { lpoAdjusted } = applyQuotationSnapshot(order, estimate);
        try {
            const quotationFile = await captureQuotationFile({
                estimateId: order.quotationId || estimate?.id,
                number: order.quotationRef,
            });
            if (quotationFile) {
                const actorName = cleanText(req.user?.name, 120) || 'An employee';
                if (order.quotationFile?.name && order.quotationFile.data !== quotationFile.data) {
                    archiveReplacedFile(order, order.quotationFile, {
                        kind: 'Quotation',
                        note: order.quotationRef,
                        actorName,
                    });
                }
                order.quotationFile = quotationFile;
                order.markModified('quotationFile');
            }
        } catch (error) {
            console.error('Quotation PDF was not stored:', error?.message || error);
        }
        await order.save();
        return res.status(200).json({
            workOrder: await presentedForViewer(order, req),
            changes,
            lpoAdjusted,
        });
    } catch (error) {
        console.error('Error updating the quotation:', error);
        const message = error?.message || 'Could not update this quotation from Zoho';
        return res.status(error.statusCode || 502).json({ message });
    }
};

async function momActionIds(order, rowId = '') {
    if (!order?._id) return [];
    const actions = await DashboardAction.find({
        requestId: order._id,
        requestType: MOM_REQUEST,
        status: { $in: ['Pending', 'On Hold'] },
    }).select('_id extra3');
    return actions
        .filter((action) => (rowId ? momRowIdOf(action) === rowId : !momRowIdOf(action)))
        .map((action) => action._id);
}

async function closeMomNotice(order, status, comment) {
    const ids = await momActionIds(order);
    if (!ids.length) return [];
    await DashboardAction.updateMany(
        { _id: { $in: ids } },
        { $set: { status, actionedDate: new Date(), comment: comment || '' } },
    );
    return ids;
}

async function closeMomRowNotice(order, rowId, status, comment, actorName) {
    const ids = await momActionIds(order, rowId);
    if (!ids.length) return;
    await DashboardAction.updateMany(
        { _id: { $in: ids } },
        { $set: { status, actionedDate: new Date(), comment: comment || '' } },
    );
    await finishWorkflowTasksForActions(ids, {
        taskStatus: status === 'Approved' ? 'Completed' : status === 'Rejected' ? 'Rejected' : 'Cancelled',
        event: status === 'Approved' ? 'Approved' : status === 'Rejected' ? 'Rejected' : 'Cancelled',
        detail: comment || '',
        actorName: actorName || '',
    });
}

async function closeRemovedMomRows(order, previous, actorName) {
    const kept = new Set((order?.mom || []).map((row) => String(row?.id || '')));
    for (const row of previous || []) {
        if (row?.taskStatus !== 'pending') continue;
        const id = String(row.id || '');
        if (!id || kept.has(id)) continue;
        await closeMomRowNotice(order, id, 'Dismissed', 'MOM task removed', actorName);
    }
}

async function markMomProjectTask(orderId, rowId = '') {
    const actions = await DashboardAction.find({
        requestId: orderId,
        requestType: MOM_REQUEST,
        status: 'Pending',
    }).select('_id extra3').lean();
    const wanted = String(rowId || '');
    const action = actions.find((row) => momRowIdOf(row) === wanted);
    if (!action?._id) return;
    const task = await TaskManagerTask.findOne({
        sourceDashboardActionId: action._id,
        status: { $nin: ['Cancelled'] },
    }).sort({ updatedAt: -1 });
    if (!task) return;
    task.taskType = 'Project Task';
    await task.save();
}

/** After the MOM is approved, each row becomes a project task for its assignee. */
async function openApprovedMomTasks(order, actorName, onlyIds = null) {
    const rows = (order?.mom || []).filter((row) => (
        String(row?.kind || '') !== 'header'
        && String(row?.taskName || '').trim()
        && String(row?.assigneeId || '').trim()
    ));
    if (!rows.length || !order?._id) return 0;
    const actions = await DashboardAction.find({
        requestId: order._id,
        requestType: MOM_REQUEST,
    }).select('_id extra3 status assignedTo').lean();
    const byRow = new Map();
    for (const action of actions) {
        const id = momRowIdOf(action);
        if (!id) continue;
        const current = byRow.get(id);
        if (!current || action.status === 'Pending' || action.status === 'On Hold') byRow.set(id, action);
    }
    const number = order.workOrderNo || 'this work order';
    let opened = 0;
    for (const row of rows) {
        if (row.taskStatus === 'completed') continue;
        const rowId = String(row.id || '');
        if (rowId === MOM_LPO_ROW_ID) continue;
        if (onlyIds && !onlyIds.has(rowId)) continue;
        const assigneeId = String(row.assigneeId || '').trim();
        if (!mongoose.Types.ObjectId.isValid(assigneeId)) continue;
        const prior = byRow.get(rowId);
        if (prior) {
            const existing = await TaskManagerTask.findOne({
                sourceDashboardActionId: prior._id,
                status: { $nin: ['Cancelled'] },
            }).sort({ updatedAt: -1 }).select('status closeRequest.closedAt closeRequest.reviewPending').lean();
            if (existing && taskIsFinished(existing)) continue;
            const samePerson = String(prior.assignedTo || '') === assigneeId;
            const stillOpen = prior.status === 'Pending' || prior.status === 'On Hold';
            if (existing && samePerson && stillOpen) continue;
        }
        const employee = await EmployeeBasic.findById(assigneeId)
            .select('firstName lastName companyEmail workEmail status profileStatus employeeId primaryReportee')
            .populate('primaryReportee', 'companyEmail workEmail status profileStatus')
            .lean();
        if (!employee?._id) continue;
        const assigneeName = [employee.firstName, employee.lastName].filter(Boolean).join(' ').trim()
            || String(row.assigneeName || '').trim()
            || 'the assignee';
        const notice = {
            extra1: row.taskName,
            extra2: `${actorName} assigned ${row.taskName} on ${number} to ${assigneeName}.`,
            subject: `${number}: ${row.taskName}`,
            message: `${row.taskName} on ${number} is assigned to ${assigneeName}.`,
        };
        await syncDashboardAction({
            requestId: order._id,
            requestType: MOM_REQUEST,
            assignedTo: employee._id,
            status: 'Pending',
            subjectName: order.customer || '',
            requestedByName: actorName,
            extra1: notice.extra1,
            extra2: notice.extra2,
            extra3: JSON.stringify({
                momRowId: rowId,
                path: workOrderDetailsPath(order._id, 'mom'),
            }),
        });
        await markMomProjectTask(order._id, rowId);
        opened += 1;
        try {
            await sendWorkOrderFollowUpEmail({
                employee,
                notice,
                workOrderId: String(order._id),
                section: 'mom',
            });
        } catch (error) {
            console.error('MOM assignee email failed:', error);
        }
    }
    return opened;
}

function momApprovedMessage(opened) {
    if (!opened) return 'MOM approved.';
    return opened === 1
        ? 'MOM approved. 1 task was assigned.'
        : `MOM approved. ${opened} tasks were assigned.`;
}

function storeMomRows(order, raw) {
    order.mom = cleanMomRows(raw, order.mom);
    order.momReady = true;
    order.markModified('mom');
}

function publishMomRows(order) {
    order.momPublished = momRowsSnapshot(order);
    order.momPublishedReady = true;
    order.markModified('momPublished');
}

function revisionTaskIds(revision) {
    if (!revision || Number(revision.number) <= 1) return null;
    return new Set(momContentRows(revision.rows).map((row) => row.id));
}

/**
 * The first submission is MOM. After that MOM is approved, the next submission
 * is MOM 2 and contains only the rows that were added or edited.
 */
function recordMomSubmission(order, incomingRows, { status, actorName, at }) {
    const incoming = momContentRows(incomingRows);
    if (!Array.isArray(order.momRevisions)) order.momRevisions = [];
    const revisions = order.momRevisions;
    const latest = revisions[revisions.length - 1] || null;
    const startingNext = order.momStatus === 'approved' && (!latest || latest.status === 'approved');
    if (startingNext && (order.momPublishedReady || revisions.some((row) => row.status === 'approved'))) {
        const seeding = !revisions.some((row) => row.status === 'approved');
        const baseline = seeding
            ? momContentRows(order.momPublished)
            : approvedMomBaseline(revisions);
        const delta = changedMomRows(baseline, incoming);
        if (!delta.length) {
            return { error: 'Add or edit a row before submitting the next MOM.' };
        }
        if (seeding) {
            revisions.push({
                number: 1,
                status: 'approved',
                rows: baseline,
                requestedByName: order.momRequestedByName || '',
                requestedAt: order.momRequestedAt || null,
                decidedByName: order.momDecidedByName || '',
                decidedAt: order.momDecidedAt || null,
                reason: '',
            });
        }
        const revision = {
            number: nextRevisionNumber(revisions),
            status,
            rows: delta,
            requestedByName: actorName,
            requestedAt: at,
            decidedByName: status === 'approved' ? actorName : '',
            decidedAt: status === 'approved' ? at : null,
            reason: '',
        };
        revisions.push(revision);
        order.markModified('momRevisions');
        return { revision };
    }
    if (latest && latest.status !== 'approved') {
        const approved = revisions.filter((row) => row.status === 'approved');
        const rows = Number(latest.number) > 1
            ? changedMomRows(approvedMomBaseline(approved), incoming)
            : incoming;
        if (Number(latest.number) > 1 && !rows.length) {
            return { error: 'Add or edit a row before submitting the next MOM.' };
        }
        latest.rows = rows;
        latest.status = status;
        latest.requestedByName = actorName;
        latest.requestedAt = at;
        latest.reason = '';
        latest.decidedByName = status === 'approved' ? actorName : '';
        latest.decidedAt = status === 'approved' ? at : null;
        order.markModified('momRevisions');
        return { revision: latest };
    }
    const revision = {
        number: 1,
        status,
        rows: incoming,
        requestedByName: actorName,
        requestedAt: at,
        decidedByName: status === 'approved' ? actorName : '',
        decidedAt: status === 'approved' ? at : null,
        reason: '',
    };
    revisions.push(revision);
    order.markModified('momRevisions');
    return { revision };
}

/** Keep the last submitted MOM on the workflow when a later save stores a draft. */
function keepSubmittedMom(order) {
    if (order.momPublishedReady || !momWasSubmitted(order.momStatus)) return;
    publishMomRows(order);
}

async function saveMomDraft(req, res, order) {
    keepSubmittedMom(order);
    storeMomRows(order, req.body?.mom);
    await order.save();
    return res.status(200).json({
        workOrder: await presentedForViewer(order, req),
        momSaved: true,
    });
}

async function submitMom(req, res, order, actorName) {
    const rows = cleanMomRows(req.body?.mom);
    if (!rows.some((row) => row.taskName)) {
        return res.status(400).json({ message: 'Add at least one MOM task before submitting' });
    }
    const missingAssignee = rows.find((row) => (
        row.id !== MOM_LPO_ROW_ID && row.taskName && !String(row.assigneeId || '').trim()
    ));
    if (missingAssignee) {
        return res.status(400).json({ message: `Choose an assignee for ${missingAssignee.taskName} before submitting the MOM.` });
    }
    const manager = await findProjectManager();
    if (!manager?._id) {
        return res.status(400).json({ message: 'Assign an active Project Manager on the flowchart before submitting the MOM.' });
    }
    const actor = await findActorEmployee(req);
    const previousWorkflow = order.momPublishedReady
        ? (order.momPublished || []).map((row) => (row?.toObject ? row.toObject() : { ...row }))
        : momRowsSnapshot(order);
    const submittedAt = new Date();
    const direct = await isProjectManager(req);
    const recorded = recordMomSubmission(order, rows, {
        status: direct ? 'approved' : 'pending',
        actorName,
        at: submittedAt,
    });
    if (recorded.error) return res.status(400).json({ message: recorded.error });
    storeMomRows(order, rows);
    publishMomRows(order);
    order.momRequestedByName = actorName;
    order.momRequestedById = actor?._id ? String(actor._id) : '';
    order.momRequestedAt = submittedAt;
    if (direct) {
        order.momStatus = 'approved';
        order.momDecidedByName = actorName;
        order.momDecidedAt = new Date();
        order.momReason = '';
        await order.save();
        await closeRemovedMomRows(order, previousWorkflow, actorName);
        const closedIds = await closeMomNotice(order, 'Approved', 'MOM approved by the project manager');
        await finishWorkflowTasksForActions(closedIds, {
            taskStatus: 'Completed',
            event: 'Approved',
            detail: 'MOM approved.',
            actorName,
        });
        const opened = await openApprovedMomTasks(order, actorName, revisionTaskIds(recorded.revision));
        return res.status(200).json({
            workOrder: await presentedForViewer(order, req),
            emailMessage: momApprovedMessage(opened),
            momSaved: true,
        });
    }
    order.momStatus = 'pending';
    order.momDecidedByName = '';
    order.momDecidedAt = null;
    order.momReason = '';
    await order.save();
    await closeRemovedMomRows(order, previousWorkflow, actorName);
    const managerName = [manager.firstName, manager.lastName].filter(Boolean).join(' ').trim() || 'the project manager';
    const number = order.workOrderNo || 'this work order';
    const label = revisionLabel(recorded.revision?.number || 1);
    const notice = label === 'MOM'
        ? {
            extra1: `Approve the MOM on ${number}`,
            extra2: `${actorName} submitted the MOM on ${number} for your approval.`,
            subject: `${number}: MOM approval`,
            message: `Approve the MOM on ${number}`,
        }
        : {
            extra1: `Approve ${label} on ${number}`,
            extra2: `${actorName} submitted ${label} on ${number}. It has only the added or edited rows.`,
            subject: `${number}: ${label} approval`,
            message: `Approve ${label} on ${number}`,
        };
    await syncDashboardAction({
        requestId: order._id,
        requestType: MOM_REQUEST,
        assignedTo: manager._id,
        status: 'Pending',
        subjectName: order.customer || '',
        requestedByName: actorName,
        extra1: notice.extra1,
        extra2: notice.extra2,
        extra3: JSON.stringify({ path: workOrderDetailsPath(order._id, 'mom') }),
    });
    await markMomProjectTask(order._id);
    let emailMessage = label === 'MOM'
        ? `MOM submitted. It is waiting for ${managerName}.`
        : `${label} submitted. It is waiting for ${managerName}.`;
    try {
        const sent = await sendWorkOrderFollowUpEmail({
            employee: manager,
            notice,
            workOrderId: String(order._id),
            section: 'mom',
        });
        emailMessage = sent.message || emailMessage;
    } catch (error) {
        console.error('MOM approval email failed:', error);
        emailMessage = 'Email could not be sent. The approval was still saved.';
    }
    return res.status(200).json({
        workOrder: await presentedForViewer(order, req),
        emailMessage,
        momSaved: true,
    });
}

async function decideMom(req, res, order, actorName) {
    const allowed = await isProjectManager(req) || isJwtSystemSuperUser(req.user);
    if (!allowed) return res.status(403).json({ message: 'Only the project manager can approve the MOM' });
    if (order.momStatus !== 'pending') {
        return res.status(400).json({ message: 'This MOM is not waiting for approval' });
    }
    const decision = req.body?.decideMom === 'reject' ? 'reject' : 'approve';
    const reason = cleanText(req.body?.rejectReason, 1000);
    if (decision === 'reject' && !reason) {
        return res.status(400).json({ message: 'A description is required to reject the MOM' });
    }
    const previousWorkflow = order.momPublishedReady
        ? (order.momPublished || []).map((row) => (row?.toObject ? row.toObject() : { ...row }))
        : momRowsSnapshot(order);
    if (decision === 'reject') keepSubmittedMom(order);
    if (Object.prototype.hasOwnProperty.call(req.body || {}, 'mom')) storeMomRows(order, req.body.mom);
    if (decision === 'approve') publishMomRows(order);
    const latestRevision = Array.isArray(order.momRevisions) ? order.momRevisions[order.momRevisions.length - 1] : null;
    if (latestRevision && latestRevision.status === 'pending') {
        latestRevision.status = decision === 'approve' ? 'approved' : 'rejected';
        latestRevision.decidedByName = actorName;
        latestRevision.decidedAt = new Date();
        latestRevision.reason = decision === 'reject' ? reason : '';
        order.markModified('momRevisions');
    }
    order.momStatus = decision === 'approve' ? 'approved' : 'rejected';
    order.momReason = decision === 'reject' ? reason : '';
    order.momDecidedByName = actorName;
    order.momDecidedAt = new Date();
    await order.save();
    if (decision === 'approve') await closeRemovedMomRows(order, previousWorkflow, actorName);
    const closed = decision === 'approve' ? 'Approved' : 'Rejected';
    const closedIds = await closeMomNotice(order, closed, reason || 'MOM approved');
    await finishWorkflowTasksForActions(closedIds, {
        taskStatus: decision === 'approve' ? 'Completed' : 'Rejected',
        event: closed,
        detail: decision === 'approve' ? 'MOM approved.' : reason,
        actorName,
    });
    const opened = decision === 'approve'
        ? await openApprovedMomTasks(order, actorName, revisionTaskIds(latestRevision))
        : 0;
    return res.status(200).json({
        workOrder: await presentedForViewer(order, req),
        emailMessage: decision === 'approve' ? momApprovedMessage(opened) : '',
        momSaved: true,
    });
}

function momRowsSnapshot(order) {
    return (order?.mom || []).map((row) => (row?.toObject ? row.toObject() : { ...row }));
}

function findMomTask(order, rowId) {
    return (order?.mom || []).find((row) => String(row?.id || '') === rowId && String(row?.kind || '') !== 'header') || null;
}

async function completeMomRow(req, res, order, actorName) {
    const rowId = cleanText(req.body?.completeMomRow, 40);
    if (!rowId) return res.status(400).json({ message: 'Choose a MOM task to complete' });
    if (rowId === MOM_LPO_ROW_ID) {
        return res.status(400).json({ message: 'This LPO row follows its task in Task Manager.' });
    }
    const managerActor = await isProjectManager(req);
    const coordinatorActor = await isProjectCoordinator(req);
    if (!momWasSubmitted(order.momStatus)) {
        return res.status(400).json({ message: 'Submit the MOM at least once before completing a task' });
    }
    keepSubmittedMom(order);
    if (Object.prototype.hasOwnProperty.call(req.body || {}, 'mom')) storeMomRows(order, req.body.mom);
    const row = findMomTask(order, rowId);
    if (!row?.taskName) return res.status(400).json({ message: 'Add a name before completing this MOM task' });
    const actor = await findActorEmployee(req);
    const assigneeActor = Boolean(actor?._id) && String(row.assigneeId || '') === String(actor._id);
    if (!managerActor && !coordinatorActor && !assigneeActor) {
        return res.status(403).json({ message: 'Only this row’s assignee, the project coordinator, or the project manager can complete it' });
    }
    if (!momCompletionIsDue(row.completionDate, dubaiDateKey())) {
        return res.status(400).json({ message: 'Complete is available on the completion date.' });
    }
    if (row.taskStatus === 'pending') {
        return res.status(400).json({ message: 'This task is already waiting for the project manager' });
    }
    if (row.taskStatus === 'completed') {
        return res.status(400).json({ message: 'This task is already completed' });
    }
    if (managerActor) {
        row.taskStatus = 'completed';
        row.pendingWithId = '';
        row.pendingWithName = 'Completed';
        row.rejectReason = '';
        order.markModified('mom');
        await order.save();
        await closeMomRowNotice(order, rowId, 'Approved', 'MOM task completed.', actorName);
        return res.status(200).json({
            workOrder: await presentedForViewer(order, req),
            emailMessage: `${row.taskName} is completed.`,
            momSaved: true,
        });
    }
    const manager = await findProjectManager();
    if (!manager?._id) {
        return res.status(400).json({ message: 'Assign an active Project Manager on the flowchart before completing this task.' });
    }
    const managerName = [manager.firstName, manager.lastName].filter(Boolean).join(' ').trim() || 'the project manager';
    row.taskStatus = 'pending';
    row.rejectReason = '';
    row.pendingWithId = String(manager._id);
    row.pendingWithName = managerName;
    order.markModified('mom');
    await order.save();
    const number = order.workOrderNo || 'this work order';
    const notice = {
        extra1: row.taskName,
        extra2: `${actorName} asked you to approve completion of ${row.taskName} on ${number}.`,
        subject: `${number}: MOM completion`,
        message: `Approve completion of ${row.taskName} on ${number}.`,
    };
    await syncDashboardAction({
        requestId: order._id,
        requestType: MOM_REQUEST,
        assignedTo: manager._id,
        status: 'Pending',
        subjectName: order.customer || '',
        requestedByName: actorName,
        extra1: notice.extra1,
        extra2: notice.extra2,
        extra3: JSON.stringify({
            momRowId: rowId,
            path: workOrderDetailsPath(order._id, 'mom'),
        }),
    });
    await markMomProjectTask(order._id, rowId);
    let emailMessage = `${row.taskName} is waiting for ${managerName}.`;
    try {
        const sent = await sendWorkOrderFollowUpEmail({
            employee: manager,
            notice,
            workOrderId: String(order._id),
            section: 'mom',
        });
        emailMessage = sent.message || emailMessage;
    } catch (error) {
        console.error('MOM completion email failed:', error);
        emailMessage = 'Email could not be sent. The approval was still saved.';
    }
    return res.status(200).json({
        workOrder: await presentedForViewer(order, req),
        emailMessage,
        momSaved: true,
    });
}

async function decideMomRow(req, res, order, actorName) {
    const allowed = await isProjectManager(req) || isJwtSystemSuperUser(req.user);
    if (!allowed) return res.status(403).json({ message: 'Only the project manager can approve this MOM task' });
    const rowId = cleanText(req.body?.momRowId, 40);
    const row = findMomTask(order, rowId);
    if (!row || row.taskStatus !== 'pending') {
        return res.status(400).json({ message: 'This MOM task is not waiting for approval' });
    }
    const decision = req.body?.decideMomRow === 'reject' ? 'reject' : 'approve';
    const reason = cleanText(req.body?.rejectReason, 1000);
    if (decision === 'reject' && !reason) {
        return res.status(400).json({ message: 'A reason is required to reject this MOM task' });
    }
    if (Object.prototype.hasOwnProperty.call(req.body || {}, 'mom')) {
        keepSubmittedMom(order);
        storeMomRows(order, req.body.mom);
    }
    const current = findMomTask(order, rowId);
    if (!current || current.taskStatus !== 'pending') {
        return res.status(400).json({ message: 'This MOM task is not waiting for approval' });
    }
    if (decision === 'approve') {
        current.taskStatus = 'completed';
        current.pendingWithId = '';
        current.pendingWithName = 'Completed';
        current.rejectReason = '';
    } else {
        current.taskStatus = 'rejected';
        current.rejectReason = reason;
    }
    order.markModified('mom');
    await order.save();
    await closeMomRowNotice(
        order,
        rowId,
        decision === 'approve' ? 'Approved' : 'Rejected',
        decision === 'approve' ? 'MOM task completed.' : reason,
        actorName,
    );
    return res.status(200).json({
        workOrder: await presentedForViewer(order, req),
        emailMessage: decision === 'approve' ? 'MOM task completed.' : '',
        momSaved: true,
    });
}

function formatLocationAddress(location) {
    const nested = location?.address || location?.shipping_address || location?.location_address;
    if (typeof nested === 'string' && nested.trim()) return nested.trim();
    const source = nested && typeof nested === 'object' ? nested : {};
    const parts = [
        source.attention,
        source.address,
        source.street_address1 || source.street1,
        source.street_address2 || source.street2,
        source.city,
        source.state,
        source.zip || source.postal_code,
        source.country,
    ].map((part) => cleanText(part, 200)).filter(Boolean);
    return parts.join(', ');
}

function vegaDxbLocation(locations) {
    return (Array.isArray(locations) ? locations : []).find((location) => {
        const name = String(location?.location_name || location?.name || '').replace(/\s+/g, ' ').trim().toLowerCase();
        return name === 'vega dxb' || name.includes('vega dxb');
    }) || null;
}

function deliveryOrgAddressId(location) {
    const address = location?.address && typeof location.address === 'object' ? location.address : {};
    return [
        location?.delivery_org_address_id,
        location?.organization_address_id,
        location?.address_id,
        address.organization_address_id,
        address.address_id,
    ].map((value) => String(value || '').trim()).find(Boolean) || '';
}

function zohoPaymentTerms(label, contact) {
    const contactDays = Number(contact?.payment_terms);
    const contactLabel = cleanText(contact?.payment_terms_label, 160);
    if (contact && Number.isFinite(contactDays) && (contactLabel || contact.payment_terms != null)) {
        return {
            days: contactDays,
            label: contactLabel || cleanText(label, 160) || 'Due on Receipt',
        };
    }
    const text = cleanText(label, 160);
    if (!text) return { days: 0, label: 'Due on Receipt' };
    if (/due on receipt|cash|immediate|\bcod\b|net 0/i.test(text)) return { days: 0, label: text };
    const match = text.match(/(\d+)/);
    return { days: match ? Number(match[1]) : 0, label: text };
}

function mrLinesForVendor(order, vendorName) {
    const wanted = nameKey(vendorName);
    const rows = [];
    loadMrBatches(order).forEach((batch) => {
        if (batch.status !== 'pending' && batch.status !== 'approved') return;
        (Array.isArray(batch.rows) ? batch.rows : []).forEach((row) => {
            if (nameKey(row?.vendorName) !== wanted) return;
            const line = syncMrTotal({
                sourceKey: cleanText(row?.sourceKey, 80),
                mrTitle: cleanText(batch.title, 80),
                description: mrDescription(row) || cleanText(row?.description, 2000),
                quantity: mrAmount(row?.quantity),
                unitPrice: mrAmount(row?.unitPrice),
                paymentTerms: cleanText(row?.paymentTerms, 120),
                vendorName: cleanText(row?.vendorName, 160) || vendorName,
            });
            if (line.description) rows.push(line);
        });
    });
    return rows;
}

async function findInventoryVendorByName(vendorName) {
    const key = nameKey(vendorName);
    if (!key) return null;
    const rows = await InventoryVendor.find({ nameKey: key })
        .select('name zohoContactId paymentTerms status')
        .lean();
    return rows.find((row) => row.status !== 'Inactive') || rows[0] || null;
}

async function vendorLpoContext(order, vendorName) {
    const name = cleanText(vendorName, 160);
    if (!name) return { error: 'Choose the vendor who should receive the LPO', status: 400 };
    const onMr = mrLinesForVendor(order, name);
    const known = loadMrBatches(order).some((batch) => (
        (batch.status === 'pending' || batch.status === 'approved')
        && (batch.rows || []).some((row) => nameKey(row?.vendorName) === nameKey(name))
    ));
    if (!known && !onMr.length) {
        return { error: 'That vendor is not on a submitted material request', status: 400 };
    }
    const vendor = await findInventoryVendorByName(name);
    if (!vendor?.zohoContactId) {
        return { error: 'This vendor is not linked to a Zoho vendor', status: 400 };
    }
    let contact = null;
    try {
        contact = await fetchVendorContact(vendor.zohoContactId);
    } catch (error) {
        console.error('Vendor payment terms could not be loaded from Zoho:', error?.message || error);
    }
    let location = null;
    try {
        location = vegaDxbLocation(await fetchLocations());
    } catch (error) {
        console.error('Zoho locations could not be loaded:', error?.message || error);
    }
    if (!location?.location_id) {
        return { error: 'The VEGA DXB location was not found in Zoho', status: 400 };
    }
    let located = location;
    try {
        located = await fetchLocation(location.location_id) || location;
    } catch (error) {
        console.error('Zoho location address could not be loaded:', error?.message || error);
    }
    const terms = zohoPaymentTerms(vendor.paymentTerms, contact);
    return {
        vendorName: vendor.name || name,
        vendorId: String(vendor.zohoContactId),
        placeOfSupply: 'Dubai',
        placeOfSupplyCode: 'DU',
        locationId: String(located.location_id || location.location_id),
        autonumberGroupId: String(located.autonumbergenerationgroup_id || location.autonumbergenerationgroup_id || '').trim(),
        locationName: String(located.location_name || located.name || location.location_name || 'VEGA DXB').trim(),
        deliveryAddress: formatLocationAddress(located) || formatLocationAddress(location),
        deliveryOrgAddressId: deliveryOrgAddressId(located) || deliveryOrgAddressId(location),
        purchaseOrderNumber: await fetchNextPurchaseOrderNumber(located),
        reference: cleanText(order.workOrderNo, 80),
        date: dubaiDateKey(new Date()),
        paymentTerms: terms.label,
        paymentTermsDays: terms.days,
        rows: onMr,
    };
}

async function assertVendorLpoRole(req, res) {
    const manager = await isProjectManager(req);
    const accounts = await isAccounts(req);
    const officer = await findPurchaseOfficer();
    const purchase = isJwtSystemSuperUser(req.user) || actorIsPurchaseOfficer(req, officer);
    if (manager || accounts || purchase) return true;
    res.status(403).json({ message: 'Only the project manager, purchase officer, or accounts can generate an LPO' });
    return false;
}

export const getVendorLpoDraft = async (req, res) => {
    try {
        if (!await assertVendorLpoRole(req, res)) return;
        const order = await findWorkOrder(req.params.id);
        if (!order) return res.status(404).json({ message: 'Work order was not found' });
        const draft = await vendorLpoContext(order, req.query?.vendorName);
        if (draft.error) return res.status(draft.status || 400).json({ message: draft.error });
        return res.status(200).json({ draft });
    } catch (error) {
        console.error('Error preparing vendor LPO:', error);
        return res.status(500).json({ message: error?.message || 'Could not prepare the purchase order' });
    }
};

function zohoListLabel(value) {
    return String(value || '').replace(/_/g, ' ').trim().toUpperCase();
}

function vendorLpoAmount(rows) {
    return (Array.isArray(rows) ? rows : []).reduce((sum, row) => {
        const amount = Number(row?.total);
        return sum + (Number.isFinite(amount) ? amount : 0);
    }, 0);
}

async function vendorLpoListRow(order, entry) {
    let zoho = null;
    if (entry.zohoPurchaseOrderId) {
        try {
            zoho = await fetchPurchaseOrder(entry.zohoPurchaseOrderId);
        } catch (error) {
            console.error('Vendor LPO could not be loaded from Zoho:', error?.message || error);
        }
    }
    const total = Number(zoho?.total);
    return {
        vendorName: entry.vendorName,
        date: zoho?.date || entry.lpoDate || '',
        location: String(zoho?.location_name || zoho?.location?.location_name || 'VEGA DXB').trim(),
        purchaseOrderNumber: String(zoho?.purchaseorder_number || entry.lpoNo || '').trim(),
        reference: String(zoho?.reference_number || order.workOrderNo || '').trim(),
        status: zohoListLabel(zoho?.status_formatted || zoho?.order_status_formatted || zoho?.status || (entry.status === 'close' ? 'closed' : 'open')),
        billedStatus: zohoListLabel(zoho?.billed_status_formatted || zoho?.billed_status || ''),
        amount: Number.isFinite(total) ? total : vendorLpoAmount(entry.rows),
        currency: String(zoho?.currency_code || 'AED').trim() || 'AED',
        deliveryDate: zoho?.delivery_date || '',
        zohoChanged: purchaseOrderChangedInZoho(entry, zoho),
    };
}

function formatPartyAddress(address) {
    if (!address || typeof address !== 'object') return '';
    return [
        address.attention,
        address.address,
        address.street2,
        address.city,
        address.state,
        address.zip,
        address.country,
        address.phone,
    ].map((part) => cleanText(part, 200)).filter(Boolean).join('\n');
}

function taxChoices(taxes) {
    return (Array.isArray(taxes) ? taxes : [])
        .filter((tax) => tax && String(tax.tax_id || tax.taxId || '').trim())
        .map((tax) => ({
            id: String(tax.tax_id || tax.taxId),
            name: cleanText(tax.tax_name || tax.name, 120),
            percentage: Number(tax.tax_percentage ?? tax.percentage) || 0,
        }));
}

function defaultVatTax(taxes) {
    return taxes.find((tax) => Number(tax.percentage) === 5) || null;
}

function poLineFromZoho(item, vendorName, index) {
    const quantity = Number(item?.quantity);
    const rate = Number(item?.rate);
    return {
        sourceKey: cleanText(item?.line_item_id, 80) || `line-${index + 1}`,
        lineItemId: cleanText(item?.line_item_id, 80),
        description: cleanText(item?.description || item?.name, 2000),
        quantity: Number.isFinite(quantity) ? quantity : '',
        unitPrice: Number.isFinite(rate) ? rate : '',
        accountId: cleanText(item?.account_id, 80),
        accountName: cleanText(item?.account_name, 160),
        taxId: cleanText(item?.tax_id, 80),
        taxName: cleanText(item?.tax_name, 120),
        taxPercentage: Number(item?.tax_percentage) || 0,
        vendorName,
    };
}

function withDefaultTax(rows, tax) {
    if (!tax?.id) return rows;
    return rows.map((row) => (row.taxId ? row : {
        ...row,
        taxId: tax.id,
        taxName: tax.name,
        taxPercentage: tax.percentage,
    }));
}

async function vendorPurchaseForm(order, vendorName) {
    const name = cleanText(vendorName, 160);
    const entry = cleanVendorLpos(order.vendorLpos).find((item) => nameKey(item.vendorName) === nameKey(name)) || null;
    const taxes = taxChoices(await fetchZohoTaxes());
    const vat = defaultVatTax(taxes);
    if (entry?.zohoPurchaseOrderId) {
        const purchaseOrder = await fetchPurchaseOrder(entry.zohoPurchaseOrderId);
        if (!purchaseOrder?.purchaseorder_id) {
            return { error: 'This purchase order was not found in Zoho', status: 404 };
        }
        const vendor = await findInventoryVendorByName(entry.vendorName);
        let contact = null;
        if (vendor?.zohoContactId) {
            try {
                contact = await fetchVendorContact(vendor.zohoContactId);
            } catch (error) {
                console.error('Vendor address could not be loaded from Zoho:', error?.message || error);
            }
        }
        const rows = (Array.isArray(purchaseOrder.line_items) ? purchaseOrder.line_items : [])
            .map((item, index) => poLineFromZoho(item, entry.vendorName, index))
            .filter((row) => row.description);
        return {
            form: {
                mode: 'edit',
                zohoPurchaseOrderId: entry.zohoPurchaseOrderId,
                vendorName: entry.vendorName,
                vendorId: cleanText(purchaseOrder.vendor_id, 80),
                billingAddress: formatPartyAddress(purchaseOrder.billing_address) || formatPartyAddress(contact?.billing_address),
                taxTreatment: cleanText(contact?.tax_treatment_formatted || contact?.tax_treatment || purchaseOrder.tax_treatment, 120),
                placeOfSupplyCode: cleanText(purchaseOrder.place_of_supply || purchaseOrder.source_of_supply, 8) || 'DU',
                locationId: cleanText(purchaseOrder.location_id, 80),
                locationName: cleanText(purchaseOrder.location_name, 120) || 'VEGA DXB',
                deliveryAddress: formatPartyAddress(purchaseOrder.delivery_address) || cleanText(purchaseOrder.delivery_org_address, 500),
                purchaseOrderNumber: cleanText(purchaseOrder.purchaseorder_number, 80) || entry.lpoNo,
                reference: cleanText(purchaseOrder.reference_number, 80) || cleanText(order.workOrderNo, 80),
                date: cleanMrDate(purchaseOrder.date) || entry.lpoDate,
                deliveryDate: cleanMrDate(purchaseOrder.delivery_date),
                paymentTerms: cleanText(purchaseOrder.payment_terms_label, 160),
                paymentTermsDays: Number(purchaseOrder.payment_terms) || 0,
                rows: rows.length ? rows : withDefaultTax(entry.rows || [], vat),
                taxes,
                zohoChanged: purchaseOrderChangedInZoho(entry, purchaseOrder),
            },
        };
    }
    const context = await vendorLpoContext(order, name);
    if (context.error) return context;
    let contact = null;
    try {
        contact = await fetchVendorContact(context.vendorId);
    } catch (error) {
        console.error('Vendor address could not be loaded from Zoho:', error?.message || error);
    }
    const localRows = Array.isArray(entry?.rows) && entry.rows.some((row) => cleanText(row?.description, 20))
        ? entry.rows
        : context.rows;
    return {
        form: {
            mode: 'create',
            zohoPurchaseOrderId: '',
            vendorName: context.vendorName,
            vendorId: context.vendorId,
            billingAddress: formatPartyAddress(contact?.billing_address),
            taxTreatment: cleanText(contact?.tax_treatment_formatted || contact?.tax_treatment, 120),
            placeOfSupplyCode: entry?.placeOfSupplyCode || context.placeOfSupplyCode,
            locationId: entry?.locationId || context.locationId,
            locationName: entry?.locationName || context.locationName,
            deliveryAddress: context.deliveryAddress,
            purchaseOrderNumber: entry?.lpoNo || context.purchaseOrderNumber,
            reference: entry?.reference || context.reference,
            date: entry?.lpoDate || context.date,
            deliveryDate: entry?.deliveryDate || '',
            paymentTerms: entry?.paymentTerms || context.paymentTerms,
            paymentTermsDays: Number.isFinite(Number(entry?.paymentTermsDays)) ? Number(entry.paymentTermsDays) : context.paymentTermsDays,
            approvalStatus: entry?.approvalStatus || '',
            approvalRequestedByName: entry?.approvalRequestedByName || '',
            approvalReason: entry?.approvalReason || '',
            rows: withDefaultTax(localRows, /not registered/i.test(String(contact?.tax_treatment || '')) ? null : vat),
            taxes,
        },
    };
}

export const getVendorLpoForm = async (req, res) => {
    try {
        const order = await findWorkOrder(req.params.id);
        if (!order) return res.status(404).json({ message: 'Work order was not found' });
        const result = await vendorPurchaseForm(order, req.query?.vendorName);
        if (result.error) return res.status(result.status || 400).json({ message: result.error });
        return res.status(200).json({ form: result.form });
    } catch (error) {
        console.error('Error opening vendor purchase order:', error);
        return res.status(500).json({ message: error?.message || 'Could not open the purchase order' });
    }
};

export const getVendorLpoPdf = async (req, res) => {
    try {
        const order = await findWorkOrder(req.params.id);
        if (!order) return res.status(404).json({ message: 'Work order was not found' });
        const name = cleanText(req.query?.vendorName, 160);
        const entry = cleanVendorLpos(order.vendorLpos).find((item) => nameKey(item.vendorName) === nameKey(name));
        if (!entry?.zohoPurchaseOrderId) {
            return res.status(404).json({ message: 'This vendor does not have a Zoho purchase order yet' });
        }
        const { buffer, filename, contentType } = await fetchPurchaseOrderPdf(entry.zohoPurchaseOrderId);
        res.setHeader('Content-Type', contentType || 'application/pdf');
        res.setHeader('Content-Disposition', `inline; filename="${String(filename || 'purchase-order.pdf').replace(/"/g, '')}"`);
        return res.status(200).send(buffer);
    } catch (error) {
        console.error('Error downloading vendor purchase order:', error);
        return res.status(400).json({ message: error?.message || 'Could not download the purchase order' });
    }
};

export const getVendorLpoList = async (req, res) => {
    try {
        const order = await findWorkOrder(req.params.id);
        if (!order) return res.status(404).json({ message: 'Work order was not found' });
        const lpos = cleanVendorLpos(order.vendorLpos);
        const rows = await Promise.all(lpos.map((entry) => vendorLpoListRow(order, entry)));
        rows.sort((left, right) => String(right.date || '').localeCompare(String(left.date || '')));
        return res.status(200).json({ rows });
    } catch (error) {
        console.error('Error listing vendor LPOs:', error);
        return res.status(500).json({ message: error?.message || 'Could not list the purchase orders' });
    }
};

function cleanPoLines(rows, vendorName) {
    return (Array.isArray(rows) ? rows : []).slice(0, 200).map((row) => {
        const description = cleanText(row?.description, 2000);
        const quantity = mrQtyNumber(row?.quantity);
        const price = Number(row?.unitPrice);
        const unitPrice = Number.isFinite(price) ? Math.round(price * 100) / 100 : NaN;
        return syncMrTotal({
            sourceKey: cleanText(row?.sourceKey, 80),
            mrTitle: cleanText(row?.mrTitle, 80),
            description,
            quantity: Number.isFinite(quantity) ? quantity : '',
            unitPrice: Number.isFinite(unitPrice) ? unitPrice : '',
            paymentTerms: cleanText(row?.paymentTerms, 120),
            accountId: cleanText(row?.accountId, 80),
            accountName: cleanText(row?.accountName, 160),
            taxId: cleanText(row?.taxId, 80),
            taxName: cleanText(row?.taxName, 120),
            taxPercentage: Number(row?.taxPercentage) || 0,
            lineItemId: cleanText(row?.lineItemId, 80),
            vendorName: cleanText(row?.vendorName, 160) || vendorName,
        });
    }).filter((row) => row.description);
}

async function purchaseAccountId() {
    const accounts = await fetchBillExpenseAccounts();
    const named = accounts.find((account) => /cost of goods sold/i.test(String(account?.account_name || '')));
    if (named?.account_id) return String(named.account_id);
    const typed = accounts.find((account) => /cost_of_goods_sold|expense/i.test(String(account?.account_type || account?.account_type_formatted || '')));
    if (typed?.account_id) return String(typed.account_id);
    return String(accounts[0]?.account_id || '');
}

async function createVendorZohoLpo(req, res, order, actorName) {
    if (!await assertVendorLpoRole(req, res)) return;
    const officer = await findPurchaseOfficer();
    const direct = isJwtSystemSuperUser(req.user) || actorIsPurchaseOfficer(req, officer);
    if (!direct) return queueVendorZohoLpo(req, res, order, actorName, officer);
    const vendorName = cleanText(req.body?.vendorName, 160);
    const context = await vendorLpoContext(order, vendorName);
    if (context.error) return res.status(context.status || 400).json({ message: context.error });
    const date = cleanMrDate(req.body?.date) || context.date;
    const reference = cleanText(req.body?.reference, 80) || context.reference;
    const rows = cleanPoLines(req.body?.rows, context.vendorName);
    if (!rows.length) return res.status(400).json({ message: 'Add at least one item before creating the purchase order' });
    const invalid = rows.find((row) => mrQtyNumber(row.quantity) <= 0 || !Number.isFinite(Number(row.unitPrice)));
    if (invalid) {
        return res.status(400).json({ message: `${invalid.description} needs a quantity and a rate` });
    }
    let purchaseOrder;
    try {
        const fallbackAccountId = await purchaseAccountId();
        const missingAccount = rows.find((row) => !cleanText(row.accountId, 80) && !fallbackAccountId);
        if (missingAccount) throw new Error(`Choose an account for ${missingAccount.description}`);
        const lineItems = rows.map((row) => {
            const line = {
                description: row.description,
                rate: Number(row.unitPrice),
                quantity: mrQtyNumber(row.quantity),
                account_id: cleanText(row.accountId, 80) || fallbackAccountId,
                location_id: context.locationId,
            };
            if (row.taxId) line.tax_id = row.taxId;
            if (row.lineItemId) line.line_item_id = row.lineItemId;
            return line;
        });
        const deliveryDate = cleanMrDate(req.body?.deliveryDate);
        const placeOfSupply = cleanText(req.body?.placeOfSupplyCode, 8) || context.placeOfSupplyCode;
        const paymentTermsDays = Number(req.body?.paymentTermsDays);
        const paymentTermsLabel = cleanText(req.body?.paymentTerms, 160) || context.paymentTerms;
        const purchaseOrderPayload = {
            vendor_id: context.vendorId,
            reference_number: reference,
            date,
            delivery_date: deliveryDate || undefined,
            location_id: context.locationId,
            place_of_supply: placeOfSupply,
            payment_terms: Number.isFinite(paymentTermsDays) ? paymentTermsDays : context.paymentTermsDays,
            payment_terms_label: paymentTermsLabel,
            is_inclusive_tax: false,
            attention: context.locationName,
            line_items: lineItems,
        };
        const nextPurchaseOrderNumber = cleanText(req.body?.purchaseOrderNumber, 80);
        const purchaseOrderNumber = nextPurchaseOrderNumber && nextPurchaseOrderNumber.toLowerCase() !== 'auto'
            ? nextPurchaseOrderNumber
            : await fetchNextPurchaseOrderNumber({ location_id: context.locationId, autonumbergenerationgroup_id: context.autonumberGroupId });
        if (purchaseOrderNumber) purchaseOrderPayload.purchaseorder_number = purchaseOrderNumber;
        if (context.deliveryOrgAddressId) {
            purchaseOrderPayload.delivery_org_address_id = context.deliveryOrgAddressId;
        }
        purchaseOrder = await createPurchaseOrder(purchaseOrderPayload);
    } catch (error) {
        return res.status(400).json({ message: error?.message || 'Zoho could not create the purchase order' });
    }
    const purchaseOrderId = cleanText(purchaseOrder?.purchaseorder_id, 80);
    const purchaseOrderNumber = cleanText(purchaseOrder?.purchaseorder_number, 80);
    const entry = {
        vendorName: context.vendorName,
        lpoNo: purchaseOrderNumber,
        lpoDate: date,
        status: 'open',
        zohoPurchaseOrderId: purchaseOrderId,
        approvalStatus: 'approved',
        approvalReason: '',
        reference,
        deliveryDate: cleanMrDate(req.body?.deliveryDate),
        placeOfSupplyCode: cleanText(req.body?.placeOfSupplyCode, 8) || context.placeOfSupplyCode,
        paymentTerms: cleanText(req.body?.paymentTerms, 160) || context.paymentTerms,
        paymentTermsDays: Number.isFinite(Number(req.body?.paymentTermsDays)) ? Number(req.body.paymentTermsDays) : context.paymentTermsDays,
        locationId: context.locationId,
        locationName: context.locationName,
        rows: mergeZohoLineIds(
            rows.map((row) => ({ ...row, vendorName: context.vendorName })),
            zohoPurchaseOrderLines(purchaseOrder, context.vendorName),
        ),
        removed: [],
    };
    const current = cleanVendorLpos(order.vendorLpos);
    const next = current.some((item) => nameKey(item.vendorName) === nameKey(entry.vendorName))
        ? current.map((item) => (nameKey(item.vendorName) === nameKey(entry.vendorName) ? { ...item, ...entry } : item))
        : [...current, entry];
    order.vendorLpos = cleanVendorLpos(next);
    order.markModified('vendorLpos');
    await order.save();
    try {
        await closeVendorLpoNotice(order, context.vendorName, 'Approved', 'Purchase order created in Zoho.', actorName);
    } catch (error) {
        console.error('Vendor LPO approval task could not be closed:', error?.message || error);
    }
    return res.status(200).json({
        workOrder: await presentedForViewer(order, req),
        emailMessage: purchaseOrderNumber
            ? `Zoho purchase order ${purchaseOrderNumber} was created.`
            : 'The Zoho purchase order was created.',
        purchaseOrderNumber,
    });
}

function vendorLpoNoticeMeta(order, vendorName) {
    return JSON.stringify({
        path: workOrderDetailsPath(order._id, 'vendor-lpo'),
        vendorKey: nameKey(vendorName),
        vendorName,
    });
}

async function vendorLpoNotice(order, vendorName) {
    const wanted = nameKey(vendorName);
    const actions = await DashboardAction.find({
        requestId: order._id,
        requestType: VENDOR_LPO_REQUEST,
        status: 'Pending',
    }).select('_id extra3').lean();
    return actions.find((action) => {
        try {
            return nameKey(JSON.parse(action.extra3 || '{}').vendorName) === wanted;
        } catch {
            return false;
        }
    }) || null;
}

async function closeVendorLpoNotice(order, vendorName, status, comment, actorName) {
    const action = await vendorLpoNotice(order, vendorName);
    if (!action?._id) return;
    await DashboardAction.findByIdAndUpdate(action._id, {
        $set: { status, actionedDate: new Date(), comment: comment || '' },
    });
    await finishWorkflowTasksForActions([action._id], {
        taskStatus: status === 'Rejected' ? 'Rejected' : 'Completed',
        event: status === 'Rejected' ? 'Rejected' : 'Approved',
        detail: comment || (status === 'Rejected' ? 'The purchase order was rejected.' : 'The purchase order was created in Zoho.'),
        actorName,
    });
}

async function queueVendorZohoLpo(req, res, order, actorName, officer) {
    if (!officer?.empObjectId) {
        return res.status(400).json({ message: 'Assign an active Purchase Officer on the flowchart before sending this purchase order.' });
    }
    const vendorName = cleanText(req.body?.vendorName, 160);
    const context = await vendorLpoContext(order, vendorName);
    if (context.error) return res.status(context.status || 400).json({ message: context.error });
    const existing = cleanVendorLpos(order.vendorLpos).find((item) => nameKey(item.vendorName) === nameKey(context.vendorName));
    if (existing?.zohoPurchaseOrderId) {
        return res.status(400).json({ message: 'This vendor already has a Zoho purchase order' });
    }
    const date = cleanMrDate(req.body?.date) || context.date;
    const reference = cleanText(req.body?.reference, 80) || context.reference;
    const rows = cleanPoLines(req.body?.rows, context.vendorName);
    if (!rows.length) return res.status(400).json({ message: 'Add at least one item before creating the purchase order' });
    const invalid = rows.find((row) => mrQtyNumber(row.quantity) <= 0 || !Number.isFinite(Number(row.unitPrice)));
    if (invalid) return res.status(400).json({ message: `${invalid.description} needs a quantity and a rate` });
    const actor = await findActorEmployee(req);
    const entry = {
        vendorName: context.vendorName,
        lpoNo: cleanText(req.body?.purchaseOrderNumber, 80) || context.purchaseOrderNumber,
        lpoDate: date,
        status: 'open',
        zohoPurchaseOrderId: '',
        approvalStatus: 'pending',
        approvalRequestedByName: actorName,
        approvalRequestedById: actor?._id ? String(actor._id) : '',
        approvalReason: '',
        reference,
        deliveryDate: cleanMrDate(req.body?.deliveryDate),
        placeOfSupplyCode: cleanText(req.body?.placeOfSupplyCode, 8) || context.placeOfSupplyCode,
        paymentTerms: cleanText(req.body?.paymentTerms, 160) || context.paymentTerms,
        paymentTermsDays: Number.isFinite(Number(req.body?.paymentTermsDays)) ? Number(req.body.paymentTermsDays) : context.paymentTermsDays,
        locationId: context.locationId,
        locationName: context.locationName,
        rows: rows.map((row) => ({ ...row, vendorName: context.vendorName })),
        removed: existing?.removed || [],
    };
    const current = cleanVendorLpos(order.vendorLpos);
    const next = current.some((item) => nameKey(item.vendorName) === nameKey(entry.vendorName))
        ? current.map((item) => (nameKey(item.vendorName) === nameKey(entry.vendorName) ? { ...item, ...entry } : item))
        : [...current, entry];
    order.vendorLpos = cleanVendorLpos(next);
    order.markModified('vendorLpos');
    await order.save();
    const officerName = String(officer.employeeName || '').trim() || 'the purchase officer';
    const notice = {
        extra1: `Approve the LPO for ${context.vendorName} on ${order.workOrderNo}`,
        extra2: `${actorName} submitted a purchase order for ${context.vendorName}. Approve it to create it in Zoho.`,
        subject: `${order.workOrderNo}: purchase order approval`,
        message: `Approve the purchase order for ${context.vendorName} on ${order.workOrderNo}`,
    };
    await syncDashboardAction({
        requestId: order._id,
        requestType: VENDOR_LPO_REQUEST,
        assignedTo: officer.empObjectId,
        status: 'Pending',
        subjectName: order.customer || '',
        requestedByName: actorName,
        extra1: notice.extra1,
        extra2: notice.extra2,
        extra3: vendorLpoNoticeMeta(order, context.vendorName),
    });
    let emailMessage = `Waiting for ${officerName}.`;
    try {
        const employee = await EmployeeBasic.findById(officer.empObjectId)
            .select('firstName lastName companyEmail workEmail status profileStatus employeeId primaryReportee')
            .populate('primaryReportee', 'companyEmail workEmail status profileStatus')
            .lean();
        const companyEmail = String(officer.companyEmail || employee?.companyEmail || '').trim();
        const sent = await sendWorkOrderFollowUpEmail({
            employee: employee
                ? { ...employee, companyEmail, workEmail: employee.workEmail || '' }
                : { companyEmail, firstName: officerName, status: 'Active', profileStatus: 'Active' },
            notice,
            workOrderId: String(order._id),
            section: 'vendor-lpo',
        });
        emailMessage = sent.message || emailMessage;
    } catch (error) {
        console.error('Vendor LPO approval email failed:', error);
        emailMessage = `The task was sent to ${officerName}. Email could not be sent.`;
    }
    return res.status(200).json({
        workOrder: await presentedForViewer(order, req),
        emailMessage,
        approvalSent: true,
    });
}

async function decideVendorZohoLpo(req, res, order, actorName) {
    const officer = await findPurchaseOfficer();
    if (!isJwtSystemSuperUser(req.user) && !actorIsPurchaseOfficer(req, officer)) {
        return res.status(403).json({ message: 'Only the purchase officer can approve this purchase order' });
    }
    const vendorName = cleanText(req.body?.vendorName, 160);
    const current = cleanVendorLpos(order.vendorLpos);
    const entry = current.find((item) => nameKey(item.vendorName) === nameKey(vendorName));
    if (!entry || entry.approvalStatus !== 'pending') {
        return res.status(400).json({ message: 'This purchase order is not waiting for the purchase officer' });
    }
    const decision = req.body?.decideVendorZohoLpo === 'reject' ? 'reject' : 'approve';
    const reason = cleanText(req.body?.rejectReason, 1000);
    if (decision === 'reject' && !reason) {
        return res.status(400).json({ message: 'A description is required to reject this purchase order' });
    }
    if (decision === 'reject') {
        const next = current.map((item) => (
            nameKey(item.vendorName) === nameKey(entry.vendorName)
                ? { ...item, approvalStatus: 'rejected', approvalReason: reason }
                : item
        ));
        order.vendorLpos = cleanVendorLpos(next);
        order.markModified('vendorLpos');
        await order.save();
        await closeVendorLpoNotice(order, entry.vendorName, 'Rejected', reason, actorName);
        return res.status(200).json({
            workOrder: await presentedForViewer(order, req),
            emailMessage: 'The purchase order was rejected.',
            approvalSent: false,
        });
    }
    req.body = {
        ...req.body,
        vendorName: entry.vendorName,
        date: req.body?.date || entry.lpoDate,
        reference: req.body?.reference || entry.reference,
        purchaseOrderNumber: req.body?.purchaseOrderNumber || entry.lpoNo,
        deliveryDate: req.body?.deliveryDate || entry.deliveryDate,
        placeOfSupplyCode: req.body?.placeOfSupplyCode || entry.placeOfSupplyCode,
        paymentTerms: req.body?.paymentTerms || entry.paymentTerms,
        paymentTermsDays: req.body?.paymentTermsDays ?? entry.paymentTermsDays,
        rows: Array.isArray(req.body?.rows) && req.body.rows.length ? req.body.rows : entry.rows,
    };
    return createVendorZohoLpo(req, res, order, actorName);
}

function cleanVendorLpoLine(row) {
    return {
        sourceKey: cleanText(row?.sourceKey, 80),
        mrTitle: cleanText(row?.mrTitle, 80),
        description: cleanText(row?.description, 2000),
        quantity: row?.quantity === '' || row?.quantity == null ? '' : row.quantity,
        unitPrice: row?.unitPrice === '' || row?.unitPrice == null ? '' : row.unitPrice,
        total: row?.total === '' || row?.total == null ? '' : row.total,
        paymentTerms: cleanText(row?.paymentTerms, 120),
        accountId: cleanText(row?.accountId, 80),
        accountName: cleanText(row?.accountName, 160),
        taxId: cleanText(row?.taxId, 80),
        taxName: cleanText(row?.taxName, 120),
        taxPercentage: Number(row?.taxPercentage) || 0,
        lineItemId: cleanText(row?.lineItemId, 80),
        vendorName: cleanText(row?.vendorName, 160),
    };
}

async function updateVendorZohoLpo(req, res, order) {
    if (!await assertVendorLpoRole(req, res)) return;
    const vendorName = cleanText(req.body?.vendorName, 160);
    const current = cleanVendorLpos(order.vendorLpos);
    const entry = current.find((item) => nameKey(item.vendorName) === nameKey(vendorName));
    if (!entry?.zohoPurchaseOrderId) {
        return res.status(400).json({ message: 'This vendor does not have a Zoho purchase order to edit' });
    }
    const rows = cleanPoLines(req.body?.rows, entry.vendorName);
    if (!rows.length) return res.status(400).json({ message: 'Add at least one item before saving the purchase order' });
    const invalid = rows.find((row) => mrQtyNumber(row.quantity) <= 0 || !Number.isFinite(Number(row.unitPrice)));
    if (invalid) return res.status(400).json({ message: `${invalid.description} needs a quantity and a rate` });
    const date = cleanMrDate(req.body?.date) || entry.lpoDate;
    const reference = cleanText(req.body?.reference, 80) || cleanText(order.workOrderNo, 80);
    const deliveryDate = cleanMrDate(req.body?.deliveryDate);
    const fallbackAccountId = await purchaseAccountId();
    let purchaseOrder;
    try {
        const lineItems = rows.map((row) => {
            const line = {
                description: row.description,
                rate: Number(row.unitPrice),
                quantity: mrQtyNumber(row.quantity),
                account_id: cleanText(row.accountId, 80) || fallbackAccountId,
                location_id: cleanText(req.body?.locationId, 80) || undefined,
            };
            if (row.lineItemId) line.line_item_id = row.lineItemId;
            if (row.taxId) line.tax_id = row.taxId;
            return line;
        });
        const payload = {
            reference_number: reference,
            date,
            place_of_supply: cleanText(req.body?.placeOfSupplyCode, 8) || undefined,
            payment_terms: Number(req.body?.paymentTermsDays) || 0,
            payment_terms_label: cleanText(req.body?.paymentTerms, 160) || undefined,
            is_inclusive_tax: false,
            line_items: lineItems,
        };
        if (deliveryDate) payload.delivery_date = deliveryDate;
        const purchaseOrderNumber = cleanText(req.body?.purchaseOrderNumber, 80);
        if (purchaseOrderNumber) payload.purchaseorder_number = purchaseOrderNumber;
        purchaseOrder = await updatePurchaseOrder(entry.zohoPurchaseOrderId, payload);
    } catch (error) {
        return res.status(400).json({ message: error?.message || 'Zoho could not update the purchase order' });
    }
    const nextNumber = cleanText(purchaseOrder?.purchaseorder_number, 80) || cleanText(req.body?.purchaseOrderNumber, 80) || entry.lpoNo;
    const next = current.map((item) => (
        nameKey(item.vendorName) === nameKey(entry.vendorName)
            ? {
                ...item,
                lpoNo: nextNumber,
                lpoDate: date,
                reference,
                deliveryDate,
                paymentTerms: cleanText(req.body?.paymentTerms, 160) || item.paymentTerms,
                paymentTermsDays: Number.isFinite(Number(req.body?.paymentTermsDays)) ? Number(req.body.paymentTermsDays) : item.paymentTermsDays,
                placeOfSupplyCode: cleanText(req.body?.placeOfSupplyCode, 8) || item.placeOfSupplyCode,
                locationId: cleanText(req.body?.locationId, 80) || item.locationId,
                rows: mergeZohoLineIds(rows, zohoPurchaseOrderLines(purchaseOrder, entry.vendorName)),
            }
            : item
    ));
    order.vendorLpos = cleanVendorLpos(next);
    order.markModified('vendorLpos');
    await order.save();
    return res.status(200).json({
        workOrder: await presentedForViewer(order, req),
        emailMessage: nextNumber ? `Zoho purchase order ${nextNumber} was updated.` : 'The Zoho purchase order was updated.',
    });
}

async function syncVendorZohoLpo(req, res, order) {
    if (!await assertVendorLpoRole(req, res)) return;
    const vendorName = cleanText(req.body?.vendorName, 160);
    const current = cleanVendorLpos(order.vendorLpos);
    const entry = current.find((item) => nameKey(item.vendorName) === nameKey(vendorName));
    if (!entry?.zohoPurchaseOrderId) {
        return res.status(400).json({ message: 'This vendor does not have a Zoho purchase order to sync' });
    }
    let purchaseOrder;
    try {
        purchaseOrder = await fetchPurchaseOrder(entry.zohoPurchaseOrderId);
    } catch (error) {
        return res.status(400).json({ message: error?.message || 'Zoho could not open this purchase order' });
    }
    if (!purchaseOrder?.purchaseorder_id) {
        return res.status(404).json({ message: 'This purchase order was not found in Zoho' });
    }
    if (!purchaseOrderChangedInZoho(entry, purchaseOrder)) {
        return res.status(200).json({
            workOrder: await presentedForViewer(order, req),
            emailMessage: 'This purchase order already matches Zoho.',
        });
    }
    const zohoLines = zohoPurchaseOrderLines(purchaseOrder, entry.vendorName);
    const mrLines = mrLinesForVendor(order, entry.vendorName);
    const issues = zohoSyncIssues(zohoLines, mrLines, entry.rows || []);
    if (issues.length) {
        return res.status(400).json({ message: issues.join('\n') });
    }
    const rows = rowsFromZoho(zohoLines, entry.rows || [], mrLines);
    const next = current.map((item) => (
        nameKey(item.vendorName) === nameKey(entry.vendorName)
            ? {
                ...item,
                lpoNo: cleanText(purchaseOrder.purchaseorder_number, 80) || item.lpoNo,
                lpoDate: cleanMrDate(purchaseOrder.date) || item.lpoDate,
                reference: cleanText(purchaseOrder.reference_number, 80) || item.reference,
                deliveryDate: cleanMrDate(purchaseOrder.delivery_date) || item.deliveryDate,
                paymentTerms: cleanText(purchaseOrder.payment_terms_label, 160) || item.paymentTerms,
                paymentTermsDays: Number.isFinite(Number(purchaseOrder.payment_terms)) ? Number(purchaseOrder.payment_terms) : item.paymentTermsDays,
                placeOfSupplyCode: cleanText(purchaseOrder.place_of_supply || purchaseOrder.source_of_supply, 8) || item.placeOfSupplyCode,
                locationId: cleanText(purchaseOrder.location_id, 80) || item.locationId,
                locationName: cleanText(purchaseOrder.location_name, 120) || item.locationName,
                rows,
            }
            : item
    ));
    order.vendorLpos = cleanVendorLpos(next);
    order.markModified('vendorLpos');
    await order.save();
    const number = cleanText(purchaseOrder.purchaseorder_number, 80) || entry.lpoNo;
    return res.status(200).json({
        workOrder: await presentedForViewer(order, req),
        emailMessage: number
            ? `Zoho updates on ${number} were saved on this work order.`
            : 'The Zoho purchase order updates were saved on this work order.',
    });
}

function cleanVendorLpos(list) {
    if (!Array.isArray(list)) return [];
    const seen = new Set();
    const cleaned = [];
    list.slice(0, 100).forEach((entry) => {
        const vendorName = cleanText(entry?.vendorName, 160);
        const key = vendorName.toLowerCase();
        if (!vendorName || seen.has(key)) return;
        seen.add(key);
        cleaned.push({
            vendorName,
            lpoNo: cleanText(entry?.lpoNo, 80),
            lpoDate: cleanMrDate(entry?.lpoDate),
            status: entry?.status === 'close' ? 'close' : 'open',
            zohoPurchaseOrderId: cleanText(entry?.zohoPurchaseOrderId, 80),
            approvalStatus: ['pending', 'approved', 'rejected'].includes(entry?.approvalStatus) ? entry.approvalStatus : '',
            approvalRequestedByName: cleanText(entry?.approvalRequestedByName, 120),
            approvalRequestedById: cleanText(entry?.approvalRequestedById, 40),
            approvalReason: cleanText(entry?.approvalReason, 1000),
            reference: cleanText(entry?.reference, 80),
            deliveryDate: cleanMrDate(entry?.deliveryDate),
            placeOfSupplyCode: cleanText(entry?.placeOfSupplyCode, 8),
            paymentTerms: cleanText(entry?.paymentTerms, 160),
            paymentTermsDays: Number(entry?.paymentTermsDays) || 0,
            locationId: cleanText(entry?.locationId, 80),
            locationName: cleanText(entry?.locationName, 120),
            rows: (Array.isArray(entry?.rows) ? entry.rows : []).slice(0, 500).map(cleanVendorLpoLine),
            removed: (Array.isArray(entry?.removed) ? entry.removed : []).slice(0, 500).map(cleanVendorLpoLine),
        });
    });
    return cleaned;
}

async function saveVendorLpos(req, res, order) {
    order.vendorLpos = cleanVendorLpos(req.body?.vendorLpos);
    order.markModified('vendorLpos');
    await order.save();
    return res.status(200).json({
        workOrder: await presentedForViewer(order, req),
        emailMessage: 'Vendor LPO saved.',
    });
}

async function saveActualBoqLayout(req, res, order) {
    const layout = cleanActualBoqLayout(req.body?.actualBoqLayout);
    if (!order.actualBoq) {
        order.actualBoq = { status: '', tables: [], updates: [], tableLayout: null };
    }
    if (Array.isArray(order.actualBoq.tables) && order.actualBoq.tables.length) {
        order.actualBoq.tables = applyBoqRowStamps(order.actualBoq.tables, req.body?.actualBoqLayout?.mainRows);
    }
    const updates = Array.isArray(order.actualBoq.updates) ? order.actualBoq.updates : [];
    for (let index = updates.length - 1; index >= 0; index -= 1) {
        if (updates[index]?.status === 'approved') continue;
        updates[index].tables = applyBoqRowStamps(updates[index].tables, req.body?.actualBoqLayout?.updateRows);
        order.actualBoq.updates = updates;
        break;
    }
    order.actualBoq.tableLayout = layout;
    order.markModified('actualBoq');
    await order.save();
    return res.status(200).json({ workOrder: await presentedForViewer(order, req) });
}

export const updateWorkOrder = async (req, res) => {
    try {
        const { id } = req.params;
        if (!mongoose.Types.ObjectId.isValid(id)) {
            return res.status(404).json({ message: 'Work order was not found' });
        }
        const order = await WorkOrder.findById(id);
        if (!order) return res.status(404).json({ message: 'Work order was not found' });
        const actorName = cleanText(req.user?.name, 120) || 'An employee';
        if (req.body?.saveActualBoqLayout) {
            return saveActualBoqLayout(req, res, order);
        }
        if (req.body?.saveActualBoqDraft || req.body?.submitActualBoq) {
            return saveActualBoq(req, res, order, actorName);
        }
        if (req.body?.decideActualBoq) {
            return decideActualBoq(req, res, order, actorName);
        }
        if (req.body?.saveActualBoqUpdateDraft || req.body?.submitActualBoqUpdate) {
            return saveActualBoqUpdate(req, res, order, actorName);
        }
        if (req.body?.decideActualBoqUpdate) {
            return decideActualBoqUpdate(req, res, order, actorName);
        }
        if (req.body?.completeSalesKickOff) return completeSalesKickOff(req, res, order, actorName);
        if (req.body?.decideSalesKickOff) return decideSalesKickOff(req, res, order, actorName);
        if (req.body?.submitMom) return submitMom(req, res, order, actorName);
        if (req.body?.decideMom) return decideMom(req, res, order, actorName);
        if (req.body?.completeMomRow) return completeMomRow(req, res, order, actorName);
        if (req.body?.decideMomRow) return decideMomRow(req, res, order, actorName);
        if (req.body?.saveMom || Object.prototype.hasOwnProperty.call(req.body || {}, 'mom')) {
            return saveMomDraft(req, res, order);
        }
        if (req.body?.createMaterialRequest) {
            return createMaterialRequest(req, res, order, actorName);
        }
        if (req.body?.saveMaterialRequestDraft || req.body?.submitMaterialRequest) {
            return saveMaterialRequest(req, res, order, actorName);
        }
        if (req.body?.decideMaterialRequest) {
            return decideMaterialRequest(req, res, order, actorName);
        }
        if (req.body?.recallMaterialRequest) {
            return recallMaterialRequest(req, res, order, actorName);
        }
        if (req.body?.createVendorZohoLpo) {
            return createVendorZohoLpo(req, res, order, actorName);
        }
        if (req.body?.decideVendorZohoLpo) {
            return decideVendorZohoLpo(req, res, order, actorName);
        }
        if (req.body?.updateVendorZohoLpo) {
            return updateVendorZohoLpo(req, res, order);
        }
        if (req.body?.syncVendorZohoLpo) {
            return syncVendorZohoLpo(req, res, order);
        }
        if (req.body?.saveVendorLpos) {
            return saveVendorLpos(req, res, order);
        }
        if (req.body?.saveLpoDraft || req.body?.submitLpoUpdate || req.body?.decideLpoApproval) {
            const manager = await isProjectManager(req) || isJwtSystemSuperUser(req.user);
            if (req.body?.saveLpoDraft) {
                const draftUploadsLpo = order.lpoMode === 'not_required' && req.body?.lpoMode === 'received';
                if (order.lpoLocked && !manager && !draftUploadsLpo) {
                    return res.status(403).json({ message: 'Only the project manager can update the LPO' });
                }
                if (order.lpoApproval?.status === 'pending' && !manager) {
                    return res.status(400).json({ message: lpoWaitingMessage(order) });
                }
                const draftPayload = readLpoUpdate(req.body, order, { draft: true });
                if (draftPayload.error) return res.status(400).json({ message: draftPayload.error });
                const previousApproval = order.lpoApproval || {};
                const keepPending = previousApproval.status === 'pending' && manager;
                order.lpoApproval = approvalFromPayload(
                    order,
                    draftPayload,
                    actorName,
                    req,
                    keepPending ? 'pending' : 'draft',
                );
                if (keepPending) {
                    order.lpoApproval.requestedByName = previousApproval.requestedByName || '';
                    order.lpoApproval.requestedById = previousApproval.requestedById || '';
                    order.lpoApproval.requestedAt = previousApproval.requestedAt;
                }
                order.markModified('lpoApproval');
                await order.save();
                return res.status(200).json({
                    workOrder: await presentedForViewer(order, req),
                    draftSaved: true,
                });
            }
            if (req.body?.decideLpoApproval) {
                if (!(await canDecideLpoApproval(req, order))) {
                    return res.status(403).json({ message: lpoWaitingMessage(order) });
                }
                if (order.lpoApproval?.status !== 'pending') {
                    return res.status(400).json({ message: 'This LPO is not waiting for approval' });
                }
                const decision = String(req.body.decision || '').toLowerCase();
                if (decision === 'reject') {
                    const reason = cleanText(req.body.reason, 1000);
                    if (!reason) return res.status(400).json({ message: 'A reason is required to reject the LPO' });
                    order.lpoApproval.reason = reason;
                    order.lpoApproval.status = 'rejected';
                    order.markModified('lpoApproval');
                    await order.save();
                    await returnLpoTaskAfterRejection(order, actorName);
                    await closeHeldLpoApprovalTask(order, actorName);
                    await closeLpoApprovalNotice(order);
                    return res.status(200).json({
                        workOrder: await presentedForViewer(order, req),
                        rejected: true,
                    });
                }
                if (decision !== 'approve') {
                    return res.status(400).json({ message: 'Choose approve or reject' });
                }
                const approved = payloadFromApproval(order.lpoApproval);
                if (approved.mode === 'not_required' && (!approved.note || !approved.file?.data)) {
                    return res.status(400).json({ message: 'Reason and supporting document are required before approval' });
                }
                if (
                    approved.mode === 'received'
                    && (!approved.lpoNo || !/^\d{4}-\d{2}-\d{2}$/.test(approved.lpoDate || '') || !(approved.lpoValue > 0) || !approved.file?.data)
                ) {
                    return res.status(400).json({ message: 'LPO number, date, value and attachment are required before approval' });
                }
                const stage = order.lpoApproval?.stage || 'manager';
                if (stage !== 'manager' && !manager) {
                    order.lpoApproval.stage = 'manager';
                    order.markModified('lpoApproval');
                    await order.save();
                    const notice = await notifyProjectManager(order, actorName, approved);
                    return res.status(200).json({
                        workOrder: await presentedForViewer(order, req),
                        forwarded: true,
                        approvalSent: true,
                        emailMessage: notice.message || 'Sent to the project manager.',
                    });
                }
                applyLpoUpdate(order, approved, actorName);
                await order.save();
                await closeLpoApprovalNotice(order);
                await closeLpoFollowUps(order, actorName, 'LPO approved');
                return res.status(200).json({
                    workOrder: await presentedForViewer(order, req),
                    applied: true,
                });
            }
            if (order.lpoApproval?.status === 'pending' && !manager) {
                return res.status(400).json({ message: lpoWaitingMessage(order) });
            }
            const payload = readLpoUpdate(req.body, order);
            if (payload.error) return res.status(400).json({ message: payload.error });
            if (order.lpoLocked && !manager && !(order.lpoMode === 'not_required' && payload.mode === 'received')) {
                return res.status(403).json({ message: 'Only the project manager can update the LPO' });
            }
            const route = await lpoApprovalRoute(order, payload, req);
            if (route === 'apply') {
                applyLpoUpdate(order, payload, actorName);
                await order.save();
                await closeLpoApprovalNotice(order);
                await closeLpoFollowUps(order, actorName, 'LPO updated');
                return res.status(200).json({
                    workOrder: await presentedForViewer(order, req),
                    applied: true,
                });
            }
            if (route === 'manager' && !(await findProjectManager())?._id) {
                return res.status(400).json({ message: 'Assign an active Project Manager on the flowchart before updating the LPO.' });
            }
            if (route === 'accounts' && !(await findAccounts())?._id) {
                return res.status(400).json({ message: 'Assign an active Accounts person on the flowchart before updating the LPO.' });
            }
            if (route === 'salesperson' && !(await loadFollowUpEmployee(order.salespersonId))?._id) {
                return res.status(400).json({ message: 'The salesperson on this work order could not be found.' });
            }
            order.lpoApproval = approvalFromPayload(order, payload, actorName, req, 'pending', route);
            order.markModified('lpoApproval');
            await order.save();
            const notice = await notifyApprovalRoute(order, actorName, payload, route);
            return res.status(200).json({
                workOrder: await presentedForViewer(order, req),
                approvalSent: true,
                emailMessage: notice.message || '',
            });
        }
        if (statusOrLpoWillChange(order, req.body)) {
            archivePreviousStatus(order, actorName, 'Status or LPO changed');
        }
        const managerForLock = await isProjectManager(req);
        const touchesLpo = Boolean(
            req.body?.completeLpoFollowUp
            || req.body?.uploadPendingAttachment
            || req.body?.lpo
            || req.body?.sendNotRequired
            || (req.body?.lpoMode && req.body.lpoMode !== order.lpoMode),
        );
        if (touchesLpo && order.lpoLocked && !managerForLock) {
            return res.status(403).json({ message: 'Only the project manager can update the LPO' });
        }
        if (touchesLpo && order.lpoApproval?.status === 'pending' && !managerForLock) {
            return res.status(400).json({ message: 'This LPO is waiting for the project manager' });
        }

        if (req.body?.completeLpoFollowUp) {
            if (!order.lpoFollowUp) {
                return res.status(400).json({ message: 'This work order is not waiting on an LPO action' });
            }
            if (!(await canCompleteLpoFollowUp(req, order))) {
                const who = order.lpoFollowUp === 'accounts'
                    ? 'Accounts'
                    : order.lpoFollowUp === 'coordinator'
                        ? 'project coordinator'
                        : 'salesperson';
                return res.status(403).json({ message: `The ${who} completes this step` });
            }
            const mode = LPO_MODES.has(req.body?.lpoMode) ? req.body.lpoMode : order.lpoMode;
            if (mode === 'not_required') {
                const note = cleanText(req.body?.supportingNote, 1000);
                if (!note) return res.status(400).json({ message: 'Note is required' });
                const file = readAttachment(req.body?.attachment, { required: !order.supportingDocument?.name, ...SUPPORTING_DOCUMENT_FILE });
                if (file?.error) return res.status(400).json({ message: file.error });
                if (!file && !order.supportingDocument?.name) {
                    return res.status(400).json({ message: 'Supporting document is required' });
                }
                if (file) {
                    order.supportingDocument = {
                        name: file.name,
                        mime: file.mime,
                        data: file.data,
                        bytes: file.bytes,
                    };
                }
                order.supportingNote = note;
                order.lpoMode = 'not_required';
                order.status = 'Created';
            } else if (mode === 'required') {
                order.lpoMode = 'required';
                order.status = 'Created';
            } else {
                const lpoNo = cleanText(req.body?.lpo?.lpoNo, 80);
                const lpoDate = cleanText(req.body?.lpo?.lpoDate, 10);
                let lpoValue = cleanMoney(req.body?.lpo?.lpoValue);
                const quoteTotal = Number(order.value) || 0;
                if (!(lpoValue > 0) && quoteTotal > 0) lpoValue = quoteTotal;
                if (quoteTotal > 0 && lpoValue && Math.abs(lpoValue - quoteTotal) > 0.009) {
                    return res.status(400).json({ message: 'LPO value must match the quotation total' });
                }
                if (lpoDate && lpoDate > dubaiDateKey()) {
                    return res.status(400).json({ message: 'LPO date cannot be after today' });
                }
                if (!lpoNo || !/^\d{4}-\d{2}-\d{2}$/.test(lpoDate) || !(lpoValue > 0)) {
                    return res.status(400).json({ message: 'LPO number, date and value are required' });
                }
                if (order.lpos.length >= 1) {
                    return res.status(400).json({ message: 'This work order already has one LPO' });
                }
                const file = readAttachment(req.body?.lpo?.attachment, { required: true, pdfOnly: true, maxBytes: LPO_PDF_MAX_BYTES });
                if (file?.error) return res.status(400).json({ message: file.error });
                order.lpos.push({
                    lpoNo,
                    lpoDate,
                    lpoValue,
                    attachmentName: file?.name || '',
                    attachmentMime: file?.mime || '',
                    attachmentData: file?.data || '',
                    attachmentBytes: file?.bytes || 0,
                });
                order.lpoNo = lpoNo;
                order.lpoMode = 'received';
                order.status = 'Created';
            }
            order.lpoFollowUp = '';
            order.attachmentPending = false;
            if (order.lpoAlert) {
                order.lpoAlert.active = false;
                order.markModified('lpoAlert');
            }
            const detail = mode === 'not_required'
                ? 'Supporting document and note saved.'
                : mode === 'required'
                    ? 'Work order created.'
                    : 'LPO received. Work order created.';
            await order.save();
            await closeLpoFollowUps(order, actorName, detail);
            const presented = await presentedForViewer(order, req);
            presented.viewerCanCompleteLpo = false;
            return res.status(200).json({ workOrder: presented });
        }

        if (req.body?.dismissLpoAlert && order.lpoAlert) {
            order.lpoAlert.active = false;
            order.markModified('lpoAlert');
            await closeLpoNotFilledNotice(order);
        }

        if (req.body?.status) {
            if (!STATUSES.has(req.body.status)) {
                return res.status(400).json({ message: 'Status is not valid' });
            }
            order.status = req.body.status;
            if (req.body.status !== 'Draft') order.draftForEmployeeIds = [];
        }

        if (req.body?.convertToProject) {
            if (order.type !== 'Standalone') {
                return res.status(400).json({ message: 'Only a standalone work order can be converted to a project' });
            }
            order.type = 'Main WO';
            if (!String(order.projectName || '').trim()) {
                order.projectName = cleanText(order.customer || order.workOrderNo, 160);
            }
        }

        if (req.body?.uploadPendingAttachment) {
            if (!order.attachmentPending) {
                return res.status(400).json({ message: 'This work order does not need an attachment update' });
            }
            const allowed = order.lpoAlert?.forEmployeeIds || [];
            if (allowed.length && !actorMatches(req, allowed)) {
                return res.status(403).json({ message: 'The project coordinator uploads this attachment' });
            }
            const file = readAttachment(req.body.attachment, { required: true });
            if (!file || file.error) {
                return res.status(400).json({ message: file?.error || 'Attachment is required' });
            }
            const senderName = cleanText(req.user?.name, 120) || 'An employee';
            order.attachmentPending = false;
            order.lpoAlert = {
                ...(order.lpoAlert?.toObject ? order.lpoAlert.toObject() : (order.lpoAlert || {})),
                active: false,
                kind: 'attachment',
                attachmentName: file.name,
                attachmentMime: file.mime,
                attachmentData: file.data,
                attachmentBytes: file.bytes,
            };
            order.markModified('lpoAlert');
            await closeAttachmentRequest(order, senderName);
            await order.save();
            return res.status(200).json({
                workOrder: await presentedForViewer(order, req),
            });
        }

        if (req.body?.lpo) {
            if (order.lpoMode !== 'received') {
                return res.status(400).json({ message: 'Switch to LPO received before adding an LPO' });
            }
            const lpoNo = cleanText(req.body.lpo.lpoNo, 80);
            const lpoDate = cleanText(req.body.lpo.lpoDate, 10);
            let lpoValue = cleanMoney(req.body.lpo.lpoValue);
            const quoteTotal = Number(order.value) || 0;
            if (!(lpoValue > 0) && quoteTotal > 0) lpoValue = quoteTotal;
            if (quoteTotal > 0 && lpoValue && Math.abs(lpoValue - quoteTotal) > 0.009) {
                return res.status(400).json({ message: 'LPO value must match the quotation total' });
            }
            if (lpoDate && lpoDate > dubaiDateKey()) {
                return res.status(400).json({ message: 'LPO date cannot be after today' });
            }
            if (!lpoNo || !/^\d{4}-\d{2}-\d{2}$/.test(lpoDate) || !(lpoValue > 0)) {
                return res.status(400).json({ message: 'LPO number, date and value are required' });
            }
            if (order.lpos.length >= 1) {
                return res.status(400).json({ message: 'This work order already has one LPO' });
            }
            const file = readAttachment(req.body.lpo.attachment, { required: true, pdfOnly: true, maxBytes: LPO_PDF_MAX_BYTES });
            if (file?.error) return res.status(400).json({ message: file.error });
            order.lpos.push({
                lpoNo,
                lpoDate,
                lpoValue,
                attachmentName: file?.name || '',
                attachmentMime: file?.mime || '',
                attachmentData: file?.data || '',
                attachmentBytes: file?.bytes || 0,
            });
            order.lpoNo = lpoNo;
            if (order.lpoAlert?.active) {
                order.lpoAlert.active = false;
                order.markModified('lpoAlert');
            }
            await closeLpoNotFilledNotice(order);
            if (order.attachmentPending) {
                order.attachmentPending = false;
                await closeAttachmentRequest(order, cleanText(req.user?.name, 120) || 'An employee');
            }
        }

        if (req.body?.invoice) {
            const invoiceNo = cleanText(req.body.invoice.invoiceNo, 80);
            const invoiceDate = cleanText(req.body.invoice.invoiceDate, 10);
            const invoiceValue = cleanMoney(req.body.invoice.value);
            if (!invoiceNo || !/^\d{4}-\d{2}-\d{2}$/.test(invoiceDate) || !(invoiceValue > 0)) {
                return res.status(400).json({ message: 'Invoice date, invoice number and value are required' });
            }
            if (!Array.isArray(order.invoices)) order.invoices = [];
            const already = order.invoices.reduce((sum, row) => sum + (Number(row.value) || 0), 0);
            const orderValue = Number(order.value) || 0;
            const nextTotal = Math.round((already + invoiceValue) * 100) / 100;
            if (orderValue > 0 && nextTotal - orderValue > 0.009) {
                return res.status(400).json({ message: 'Invoice total cannot exceed the work order value' });
            }
            order.invoices.push({ invoiceNo, invoiceDate, value: invoiceValue });
            order.markModified('invoices');
            order.invoicedAmount = nextTotal;
        }

        if (Object.prototype.hasOwnProperty.call(req.body || {}, 'vendorId')) {
            const vendor = await resolveInventoryVendor(req.body.vendorId);
            if (!vendor) {
                return res.status(400).json({ message: 'Select a vendor that was added in Vendor Management' });
            }
            order.vendorId = vendor.id;
            order.vendorName = vendor.name;
        }

        let emailResult = null;
        if (req.body?.sendNotRequired) {
            order.lpoMode = 'not_required';
            const file = readAttachment(req.body.attachment, { required: true, ...SUPPORTING_DOCUMENT_FILE });
            if (!file || file.error) {
                return res.status(400).json({ message: file?.error || 'Supporting document is required when LPO is not required' });
            }
            const note = cleanText(req.body?.supportingNote, 1000);
            if (!note) {
                return res.status(400).json({ message: 'Description is required when LPO is not required' });
            }
            if (!order.salespersonId) {
                return res.status(400).json({ message: 'This work order has no salesperson to notify' });
            }
            const senderName = cleanText(req.user?.name, 120) || 'An employee';
            const copy = await openLpoNotFilledNotice(order, senderName);
            try {
                emailResult = await sendWorkOrderLpoNotFilledEmail({
                    salespersonId: order.salespersonId,
                    workOrderId: String(order._id),
                    workOrderNo: order.workOrderNo,
                    customer: order.customer,
                    senderName,
                    attachment: file,
                });
            } catch (error) {
                console.error('Error emailing salesperson about LPO:', error);
                emailResult = {
                    emailed: false,
                    email: '',
                    message: 'Email could not be sent. The notification was still saved.',
                };
            }
            if (order.attachmentPending) {
                order.attachmentPending = false;
                await closeAttachmentRequest(order, senderName);
            }
            order.supportingNote = note;
            order.supportingDocument = {
                name: file.name,
                mime: file.mime,
                data: file.data,
                bytes: file.bytes,
            };
            order.lpoAlert = {
                active: true,
                message: copy.message,
                sentAt: new Date(),
                sentByName: senderName,
                sentById: req.user?.id ? String(req.user.id) : '',
                attachmentName: file.name,
                attachmentMime: file.mime,
                attachmentData: file.data,
                attachmentBytes: file.bytes,
                emailed: Boolean(emailResult?.emailed),
                emailTo: emailResult?.email || '',
                forEmployeeIds: [order.salespersonId, order.salespersonEmployeeId].filter(Boolean).map(String),
            };
            order.markModified('lpoAlert');
        }

        await order.save();
        return res.status(200).json({
            workOrder: await presentedForViewer(order, req),
            emailSent: Boolean(emailResult?.emailed),
            emailMessage: emailResult?.message || '',
        });
    } catch (error) {
        console.error('Error updating work order:', error);
        return res.status(500).json({ message: 'Failed to update the work order' });
    }
};

function partyRows(rows, codeKey) {
    return rows
        .map((row) => ({
            id: String(row._id),
            name: String(row.name || '').trim(),
            code: String(row[codeKey] || '').trim(),
            status: row.status || 'Active',
        }))
        .filter((row) => row.name);
}

export const getWorkOrderCustomers = async (_req, res) => {
    try {
        const rows = await CrmCustomer.find().select('name customerCode status').sort({ name: 1 }).lean();
        return res.status(200).json({ customers: partyRows(rows, 'customerCode') });
    } catch (error) {
        console.error('Error listing work order customers:', error);
        return res.status(500).json({ message: 'Failed to load customers' });
    }
};

export const getWorkOrderVendors = async (_req, res) => {
    try {
        const rows = await InventoryVendor.find().select('name vendorCode status paymentTerms').sort({ name: 1 }).lean();
        const terms = new Map(rows.map((row) => [String(row._id), cleanText(row.paymentTerms, 160)]));
        return res.status(200).json({
            vendors: partyRows(rows, 'vendorCode').map((row) => ({
                ...row,
                paymentTerms: terms.get(row.id) || '',
            })),
        });
    } catch (error) {
        console.error('Error listing work order vendors:', error);
        return res.status(500).json({ message: 'Failed to load vendors' });
    }
};

export const getWorkOrderSalespeople = async (_req, res) => {
    try {
        const employees = await EmployeeBasic.find({
            employeeId: { $ne: 'VEGA-HR-0000' },
            status: { $ne: 'Left User' },
            companyEmail: { $exists: true, $nin: [null, ''] },
        })
            .select('_id employeeId firstName lastName companyEmail')
            .sort({ firstName: 1, lastName: 1 })
            .lean();

        const salespeople = employees
            .filter((employee) => String(employee.companyEmail || '').trim())
            .map((employee) => ({
                id: String(employee._id),
                employeeId: String(employee.employeeId || ''),
                name: [employee.firstName, employee.lastName].filter(Boolean).join(' ').trim(),
                companyEmail: String(employee.companyEmail || '').trim(),
            }))
            .filter((employee) => employee.name);

        return res.status(200).json({ salespeople });
    } catch (error) {
        console.error('Error listing work order salespeople:', error);
        return res.status(500).json({ message: 'Failed to load employees' });
    }
};

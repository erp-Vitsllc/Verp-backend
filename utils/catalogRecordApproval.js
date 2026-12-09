import mongoose from 'mongoose';
import nodemailer from 'nodemailer';
import DashboardAction from '../models/DashboardAction.js';
import PurchaseApproval from '../models/inventory/PurchaseApproval.js';
import ItemCategory from '../models/inventory/ItemCategory.js';
import ItemSubcategory from '../models/inventory/ItemSubcategory.js';
import ItemBrand from '../models/inventory/ItemBrand.js';
import InventoryItem from '../models/inventory/InventoryItem.js';
import { actorIsPurchaseOfficer, findPurchaseOfficer } from '../controllers/inventory/stockApproval.js';
import { httpError } from '../controllers/inventory/http.js';
import { requesterNameForActor, finishEmployeeWorkflowTasks } from './employeeWorkflowTask.js';
import { syncDashboardAction } from './syncDashboard.js';
import { isJwtSystemSuperUser } from './systemSuperUser.js';
import {
    PURCHASE_APPROVAL_TYPE,
    purchaseApprovalLabel,
    requiredRejectReason,
} from './purchaseApprovalKinds.js';

const CATALOG_MODELS = [
    ['category', ItemCategory, 'name'],
    ['subcategory', ItemSubcategory, 'name'],
    ['brand', ItemBrand, 'name'],
    ['item', InventoryItem, 'itemCode'],
];

function appOrigin() {
    return String(process.env.FRONTEND_URL || process.env.CLIENT_URL || 'http://localhost:3000').replace(/\/$/, '');
}

export function approvalQueryMode(value) {
    const text = String(value || 'active').trim().toLowerCase();
    if (text === 'all' || text === 'pending') return text;
    return 'active';
}

export function approvalMongoFilter(mode, includeRaw = '') {
    const include = [...new Set(String(includeRaw || '').split(',').map((id) => id.trim()))]
        .filter((id) => mongoose.isValidObjectId(id));
    const status = mode === 'pending'
        ? { approvalStatus: 'pending' }
        : mode === 'all'
            ? null
            : { approvalStatus: { $ne: 'pending' } };
    if (!status) return {};
    if (!include.length) return status;
    return { $or: [status, { _id: { $in: include } }] };
}

export function approvalView(row) {
    const pending = row?.approvalStatus === 'pending';
    return {
        approvalStatus: pending ? 'pending' : 'active',
        approvalLabel: pending ? 'Pending for approval' : 'Active',
        requestedByUserId: row?.requestedByUserId || '',
        requestedByName: row?.requestedByName || '',
    };
}

export function actorIds(req) {
    return [req.user?.id, req.user?.employeeObjectId, req.user?._id]
        .map((value) => String(value || '').trim())
        .filter(Boolean);
}

export function isPendingCreator(req, row) {
    if (row?.approvalStatus !== 'pending') return false;
    const owner = String(row.requestedByUserId || '');
    return Boolean(owner) && actorIds(req).includes(owner);
}

export async function savesDirectly(req) {
    const officer = await findPurchaseOfficer();
    return isJwtSystemSuperUser(req.user) || actorIsPurchaseOfficer(req, officer);
}

async function actorName(req) {
    const lookedUp = await requesterNameForActor(req.user?.employeeObjectId || req.user?.id);
    return lookedUp || String(req.user?.name || '').trim() || 'An employee';
}

export async function assertPurchaserAvailable(req) {
    if (await savesDirectly(req)) return;
    const officer = await findPurchaseOfficer();
    if (!officer?.empObjectId) {
        throw httpError(400, 'Assign an active Purchase Officer on the flowchart before adding this.');
    }
}

export async function assertCanChangePending(req, row) {
    if (!row || row.approvalStatus !== 'pending') return;
    if (await savesDirectly(req)) return;
    if (isPendingCreator(req, row)) return;
    throw httpError(403, 'Only the person who submitted this can change it while it is pending for approval.');
}

export async function applyApprovalStamp(req, existing, snapshot) {
    if (await savesDirectly(req)) {
        return {
            approvalStatus: 'active',
            requestedByUserId: '',
            requestedByName: '',
            approvedSnapshot: null,
        };
    }
    const pendingAlready = existing?.approvalStatus === 'pending';
    return {
        approvalStatus: 'pending',
        requestedByUserId: pendingAlready && existing.requestedByUserId
            ? String(existing.requestedByUserId)
            : String(req.user?.id || ''),
        requestedByName: pendingAlready && existing.requestedByName
            ? existing.requestedByName
            : await actorName(req),
        approvedSnapshot: pendingAlready ? (existing.approvedSnapshot || null) : (snapshot || null),
    };
}

export function approvalCreateFields(stamp) {
    if (!stamp || stamp.approvalStatus !== 'pending') return {};
    return {
        approvalStatus: 'pending',
        requestedByUserId: stamp.requestedByUserId || '',
        requestedByName: stamp.requestedByName || '',
        approvedSnapshot: null,
    };
}

export function hasApprovedSnapshot(row) {
    return Boolean(row?.approvedSnapshot && typeof row.approvedSnapshot === 'object' && !Array.isArray(row.approvedSnapshot));
}

export async function restoreApprovedRecord(row) {
    Object.assign(row, row.approvedSnapshot);
    row.approvalStatus = 'active';
    row.requestedByUserId = '';
    row.requestedByName = '';
    row.approvedSnapshot = null;
    row.markModified('approvedSnapshot');
    await row.save();
}

function catalogTaskPath(kind, id) {
    const tab = kind === 'item' ? 'items' : kind;
    return `/inventory/item-master?tab=${encodeURIComponent(tab)}&approval=pending&recordId=${encodeURIComponent(id)}`;
}

function recordTitle(record, kind) {
    return String(record?.name || record?.itemCode || record?.itemName || record?.description || purchaseApprovalLabel(kind)).trim()
        || purchaseApprovalLabel(kind);
}

async function mailOfficer({ officer, subject, text }) {
    const email = String(officer?.companyEmail || '').trim().toLowerCase();
    if (!email || !email.includes('@')) return;
    const user = process.env.EMAIL_USER;
    const pass = process.env.EMAIL_PASS;
    if (!user || !pass) return;
    const transporter = nodemailer.createTransport({
        host: process.env.SMTP_HOST || 'smtp.office365.com',
        port: Number(process.env.SMTP_PORT || 587),
        secure: false,
        auth: { user, pass },
    });
    await transporter.sendMail({
        from: `"VERP" <${user}>`,
        to: email,
        subject,
        text,
    });
}

export async function syncCatalogApprovalTask(record, kind, { mail = true } = {}) {
    const officer = await findPurchaseOfficer();
    if (!officer?.empObjectId || !record?._id) return;
    const label = purchaseApprovalLabel(kind);
    const title = recordTitle(record, kind);
    const path = catalogTaskPath(kind, record._id);
    const summary = `${record.requestedByName || 'An employee'} submitted ${label.toLowerCase()} "${title}" and it is waiting for your approval.`;
    await syncDashboardAction({
        requestId: record._id,
        requestType: PURCHASE_APPROVAL_TYPE,
        assignedTo: officer.empObjectId,
        status: 'Pending',
        requestedByName: record.requestedByName || '',
        subjectName: title,
        extra1: `${label}: ${title}`,
        extra2: summary,
        extra3: JSON.stringify({ path, recordId: String(record._id) }),
    });
    if (!mail) return;
    try {
        await mailOfficer({
            officer,
            subject: `${label} approval: ${title}`,
            text: [
                `Hello ${officer.employeeName || 'Purchase Officer'},`,
                '',
                summary,
                'Open the record and approve or reject it there:',
                `${appOrigin()}${path}`,
                '',
                'VERP',
            ].join('\n'),
        });
    } catch (error) {
        console.error('Purchase approval email failed:', error);
    }
}

export async function closeCatalogApprovalTask(recordId, status, actorId, actorName, detail) {
    try {
        await syncDashboardAction({
            requestId: recordId,
            requestType: PURCHASE_APPROVAL_TYPE,
            status,
            actionedBy: actorId || undefined,
            comment: detail || '',
        });
        await finishEmployeeWorkflowTasks(recordId, PURCHASE_APPROVAL_TYPE, {
            taskStatus: status === 'Rejected' ? 'Rejected' : 'Completed',
            event: status === 'Rejected' ? 'Rejected' : 'Completed',
            detail: detail || (status === 'Rejected' ? 'The request was rejected.' : 'Approved.'),
            actorName: actorName || 'Purchase Officer',
        });
    } catch (error) {
        console.error('Could not close the purchase approval task:', error);
    }
}

export async function publishCatalogSave(req, existing, saved, kind) {
    const wasPending = existing?.approvalStatus === 'pending';
    const nowPending = saved?.approvalStatus === 'pending';
    if (nowPending) {
        await syncCatalogApprovalTask(saved, kind, { mail: !wasPending });
        return;
    }
    if (wasPending) {
        const name = await actorName(req);
        await closeCatalogApprovalTask(saved._id, 'Approved', req.user?.id, name, 'Approved.');
    }
}

export async function withdrawCatalogTask(req, recordId) {
    const name = await actorName(req);
    await closeCatalogApprovalTask(
        recordId,
        'Rejected',
        req.user?.id,
        name,
        'Withdrawn by the person who submitted it.',
    );
}

export async function decideCatalogRecord(req, model, { onRemove } = {}) {
    if (!(await savesDirectly(req))) {
        throw httpError(403, 'Only the purchase officer can approve or reject this.');
    }
    if (!mongoose.isValidObjectId(req.params.id)) throw httpError(404, 'This record was not found.');
    const row = await model.findById(req.params.id);
    if (!row) throw httpError(404, 'This record was not found.');
    if (row.approvalStatus !== 'pending') throw httpError(400, 'This is already active.');
    const decision = String(req.body?.decision || '').trim().toLowerCase();
    const name = await actorName(req);
    if (decision === 'approve') {
        row.approvalStatus = 'active';
        row.requestedByUserId = '';
        row.requestedByName = '';
        row.approvedSnapshot = null;
        row.markModified('approvedSnapshot');
        await row.save();
        await closeCatalogApprovalTask(row._id, 'Approved', req.user?.id, name, 'Approved.');
        return { row, removed: false };
    }
    if (decision === 'reject') {
        const reason = requiredRejectReason(req.body?.reason);
        if (hasApprovedSnapshot(row)) {
            await restoreApprovedRecord(row);
            await closeCatalogApprovalTask(row._id, 'Rejected', req.user?.id, name, reason);
            return { row, removed: false, restored: true };
        }
        if (onRemove) await onRemove(row);
        else await model.deleteOne({ _id: row._id });
        await closeCatalogApprovalTask(row._id, 'Rejected', req.user?.id, name, reason);
        return { row, removed: true };
    }
    throw httpError(400, 'Choose approve or reject.');
}

export async function heldRows(kind) {
    return PurchaseApproval.find({ status: 'pending', kind }).sort({ createdAt: -1 }).limit(100).lean();
}

export function heldCatalogView(kind, row) {
    const body = row?.payload && typeof row.payload === 'object' ? row.payload : {};
    const image = body.image && typeof body.image === 'object' ? body.image : {};
    const base = {
        _id: `hold:${row._id}`,
        held: true,
        approvalId: String(row._id),
        name: body.name || row.title || '',
        imageName: image.name || '',
        ...approvalView({ approvalStatus: 'pending', requestedByUserId: row.requestedByUserId, requestedByName: row.requestedByName }),
    };
    if (kind === 'subcategory') {
        return {
            ...base,
            categoryId: body.categoryId || row.parentId || '',
            reservationQuantity: body.reservationQuantity == null ? null : body.reservationQuantity,
            categoryCount: 0,
            brandCount: 0,
            itemCount: 0,
            stockQuantity: 0,
            stockAmount: 0,
        };
    }
    if (kind === 'brand') {
        return {
            ...base,
            categoryCount: 0,
            subcategoryCount: 0,
            itemCount: 0,
            stockQuantity: 0,
            stockAmount: 0,
            inStock: false,
        };
    }
    return {
        ...base,
        subcategoryCount: 0,
        brandCount: 0,
        itemCount: 0,
        stockQuantity: 0,
        stockAmount: 0,
    };
}

export function heldItemView(row) {
    const body = row?.payload && typeof row.payload === 'object' ? row.payload : {};
    return {
        _id: `hold:${row._id}`,
        held: true,
        approvalId: String(row._id),
        href: `/inventory/item-master/add?approvalId=${encodeURIComponent(row._id)}`,
        itemCode: '',
        description: body.description || row.detail || '',
        modelNumber: body.modelNumber || '',
        availableQuantity: 0,
        status: 'Pending for approval',
        categoryId: String(body.categoryId || ''),
        subcategoryId: String(body.subcategoryId || ''),
        itemOptionId: String(body.itemOptionId || ''),
        brandId: String(body.brandId || ''),
        categoryName: body.categoryName || '',
        subcategoryName: body.subcategoryName || '',
        itemName: body.itemName || row.title || '',
        brandName: body.brandName || '',
        ...approvalView({
            approvalStatus: 'pending',
            requestedByUserId: row.requestedByUserId,
            requestedByName: row.requestedByName,
        }),
    };
}

const CATALOG_KINDS = new Set(CATALOG_MODELS.map(([kind]) => kind));

/** Pending category, subcategory, brand, and item records for the item bell. */
export async function listPendingCatalogRecords(kinds = []) {
    const wanted = (Array.isArray(kinds) ? kinds : []).filter((kind) => CATALOG_KINDS.has(kind));
    if (!wanted.length) return [];
    const records = [];
    for (const [kind, Model] of CATALOG_MODELS) {
        if (!wanted.includes(kind)) continue;
        const rows = await Model.find({ approvalStatus: 'pending' })
            .select('name itemCode itemName description categoryId requestedByUserId requestedByName updatedAt createdAt')
            .sort({ updatedAt: -1 })
            .limit(100)
            .lean();
        for (const row of rows) {
            const label = purchaseApprovalLabel(kind);
            const title = recordTitle(row, kind);
            records.push({
                id: String(row._id),
                kind,
                catalogRecord: {
                    _id: String(row._id),
                    name: row.name || row.itemName || title,
                    itemName: row.itemName || '',
                    description: row.description || '',
                    categoryId: row.categoryId ? String(row.categoryId) : '',
                    approvalStatus: 'pending',
                    requestedByUserId: row.requestedByUserId || '',
                    requestedByName: row.requestedByName || '',
                },
                kindLabel: label,
                title,
                detail: 'Pending for approval',
                requestedByName: row.requestedByName || '',
                requestedByUserId: row.requestedByUserId || '',
                createdAt: row.updatedAt || row.createdAt || null,
                path: catalogTaskPath(kind, row._id),
            });
        }
    }
    return records;
}

export async function backfillCatalogApprovalTasks() {
    const officer = await findPurchaseOfficer();
    if (!officer?.empObjectId) return;
    for (const [kind, Model] of CATALOG_MODELS) {
        const rows = await Model.find({ approvalStatus: 'pending' })
            .select('name itemCode description requestedByName')
            .limit(100)
            .lean();
        if (!rows.length) continue;
        const actions = await DashboardAction.find({
            requestId: { $in: rows.map((row) => row._id) },
            requestType: PURCHASE_APPROVAL_TYPE,
            status: 'Pending',
        }).select('requestId').lean();
        const covered = new Set(actions.map((row) => String(row.requestId)));
        for (const row of rows) {
            if (covered.has(String(row._id))) continue;
            await syncCatalogApprovalTask(row, kind, { mail: false });
        }
    }
}

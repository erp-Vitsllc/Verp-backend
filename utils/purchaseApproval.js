import nodemailer from 'nodemailer';
import PurchaseApproval from '../models/inventory/PurchaseApproval.js';
import { actorIsPurchaseOfficer, findPurchaseOfficer } from '../controllers/inventory/stockApproval.js';
import { httpError } from '../controllers/inventory/http.js';
import { requesterNameForActor, finishEmployeeWorkflowTasks } from './employeeWorkflowTask.js';
import { listPendingCatalogRecords } from './catalogRecordApproval.js';
import { syncDashboardAction } from './syncDashboard.js';
import { isJwtSystemSuperUser } from './systemSuperUser.js';
import {
    PURCHASE_APPROVAL_TYPE,
    isPurchaseApprovalKind,
    purchaseApprovalLabel,
    purchaseApprovalPath,
    purchaseApprovalWaitingText,
    requiredRejectReason,
} from './purchaseApprovalKinds.js';

function appOrigin() {
    return String(process.env.FRONTEND_URL || process.env.CLIENT_URL || 'http://localhost:3000').replace(/\/$/, '');
}

function approvalSummary(row) {
    const body = row?.payload && typeof row.payload === 'object' ? row.payload : {};
    const clip = (value) => String(value || '').replace(/\s+/g, ' ').trim().slice(0, 160);
    return {
        name: clip(body.name || body.itemName),
        itemName: clip(body.itemName),
        brandName: clip(body.brandName),
        modelNumber: clip(body.modelNumber),
        categoryName: clip(body.categoryName),
        subcategoryName: clip(body.subcategoryName),
        categoryId: clip(body.categoryId),
        subcategoryId: clip(body.subcategoryId),
        itemOptionId: clip(body.itemOptionId),
        brandId: clip(body.brandId),
    };
}

function reviewPayload(payload) {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return {};
    const copy = { ...payload };
    if (copy.image && typeof copy.image === 'object') {
        copy.image = { name: String(copy.image.name || '') };
    }
    if (copy.attachment && typeof copy.attachment === 'object') {
        copy.attachment = {
            name: String(copy.attachment.name || ''),
            mimeType: String(copy.attachment.mimeType || ''),
        };
    }
    return copy;
}

function presentApproval(row) {
    return {
        id: String(row._id),
        kind: row.kind,
        kindLabel: purchaseApprovalLabel(row.kind),
        title: row.title || purchaseApprovalLabel(row.kind),
        detail: row.detail || '',
        parentId: row.parentId || '',
        requestedByName: row.requestedByName || '',
        requestedByUserId: row.requestedByUserId || '',
        createdAt: row.createdAt || null,
        path: purchaseApprovalPath(row.kind, { parentId: row.parentId, approvalId: row._id }),
        summary: approvalSummary(row),
        payload: reviewPayload(row.payload),
    };
}

async function requesterName(req) {
    const lookedUp = await requesterNameForActor(req.user?.employeeObjectId || req.user?.id);
    return lookedUp || String(req.user?.name || '').trim() || 'An employee';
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

async function openNotice(row, officer) {
    const path = purchaseApprovalPath(row.kind, { parentId: row.parentId, approvalId: row._id });
    const label = purchaseApprovalLabel(row.kind);
    const title = row.title || label;
    const summary = purchaseApprovalWaitingText(row);
    await syncDashboardAction({
        requestId: row._id,
        requestType: PURCHASE_APPROVAL_TYPE,
        assignedTo: officer.empObjectId,
        status: 'Pending',
        requestedByName: row.requestedByName || '',
        subjectName: title,
        extra1: `${label}: ${title}`,
        extra2: summary,
        extra3: JSON.stringify({ path, approvalId: String(row._id) }),
    });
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

async function closeNotice(row, status, actorId, actorName, detail) {
    try {
        await syncDashboardAction({
            requestId: row._id,
            requestType: PURCHASE_APPROVAL_TYPE,
            status,
            actionedBy: actorId || undefined,
            comment: detail || '',
        });
        await finishEmployeeWorkflowTasks(row._id, PURCHASE_APPROVAL_TYPE, {
            taskStatus: status === 'Rejected' ? 'Rejected' : 'Completed',
            event: status === 'Rejected' ? 'Rejected' : 'Completed',
            detail: detail || (status === 'Rejected' ? 'The request was rejected.' : 'Approved and saved.'),
            actorName: actorName || 'Purchase Officer',
        });
    } catch (error) {
        console.error('Could not close the purchase approval task:', error);
    }
}

export async function cancelHeldRecord(id) {
    if (!id) return;
    const row = await PurchaseApproval.findOneAndDelete({ _id: id, status: 'pending' });
    if (!row) return;
    await closeNotice(row, 'Rejected', '', 'VERP', 'This request was withdrawn before approval.');
}

export async function holdNewRecord(req, spec) {
    const kind = String(spec?.kind || '');
    if (!isPurchaseApprovalKind(kind)) throw httpError(400, 'This approval type is not supported.');
    const officer = await findPurchaseOfficer();
    if (isJwtSystemSuperUser(req.user) || actorIsPurchaseOfficer(req, officer)) return null;
    if (!officer?.empObjectId) {
        throw httpError(400, 'Assign an active Purchase Officer on the flowchart before adding this.');
    }
    const requestedByName = await requesterName(req);
    const row = await PurchaseApproval.create({
        kind,
        title: String(spec.title || '').trim().slice(0, 200),
        detail: String(spec.detail || '').trim().slice(0, 300),
        parentId: String(spec.parentId || '').trim(),
        payload: spec.payload,
        requestedByUserId: String(req.user?.id || ''),
        requestedByName,
        status: 'pending',
    });
    try {
        await openNotice(row, officer);
    } catch (error) {
        await PurchaseApproval.deleteOne({ _id: row._id });
        throw error;
    }
    return {
        pendingApproval: true,
        message: 'Sent to the purchase officer for approval.',
        approvalId: String(row._id),
    };
}

function kindsFromQuery(value) {
    return String(value || '')
        .split(',')
        .map((kind) => kind.trim())
        .filter((kind) => isPurchaseApprovalKind(kind));
}

export async function listHeldPurchaseApprovals(req) {
    const kinds = kindsFromQuery(req.query?.kinds);
    const parentId = String(req.query?.parentId || '').trim();
    const filter = { status: 'pending' };
    if (kinds.length) filter.kind = { $in: kinds };
    if (parentId) filter.parentId = parentId;
    const officer = await findPurchaseOfficer();
    const isPurchaseOfficer = actorIsPurchaseOfficer(req, officer);
    const viewerCanDecide = isJwtSystemSuperUser(req.user) || isPurchaseOfficer;
    const rows = await PurchaseApproval.find(filter).sort({ createdAt: -1 }).limit(100).lean();
    const catalogKinds = (kinds.length ? kinds : ['category', 'subcategory', 'brand', 'item'])
        .filter((kind) => ['category', 'subcategory', 'brand', 'item'].includes(kind));
    const catalogRecords = await listPendingCatalogRecords(catalogKinds);
    return {
        viewerCanDecide,
        isPurchaseOfficer,
        approvals: [...catalogRecords, ...rows.map(presentApproval)],
    };
}

async function applyApproval(row, actor = {}) {
    const body = row.payload || {};
    if (row.kind === 'category') {
        const { storeCategory } = await import('../controllers/inventory/categories.js');
        return storeCategory(body);
    }
    if (row.kind === 'subcategory') {
        const { storeSubcategory } = await import('../controllers/inventory/subcategories.js');
        return storeSubcategory(body);
    }
    if (row.kind === 'brand') {
        const { storeBrand } = await import('../controllers/inventory/itemBrands.js');
        return storeBrand(body);
    }
    if (row.kind === 'item') {
        const { storeInventoryItem } = await import('../controllers/inventory/items.js');
        return storeInventoryItem(body);
    }
    if (row.kind === 'vendor') {
        const { storeVendor } = await import('../controllers/inventory/vendors.js');
        return storeVendor(body);
    }
    if (row.kind === 'vendorContact') {
        const { applyVendorContactUpdate, storeVendorContact } = await import('../controllers/inventory/vendorContacts.js');
        if (body.action === 'update' && body.contactId) {
            return applyVendorContactUpdate(row.parentId, body.contactId, body);
        }
        return storeVendorContact(row.parentId, body);
    }
    if (row.kind === 'customer') {
        const { storeCustomer } = await import('../controllers/crm/customers.js');
        return storeCustomer(body);
    }
    if (row.kind === 'customerContact') {
        const { applyCustomerContactUpdate, storeCustomerContact } = await import('../controllers/crm/customerContacts.js');
        if (body.action === 'update' && body.contactId) {
            return applyCustomerContactUpdate(row.parentId, body.contactId, body);
        }
        return storeCustomerContact(row.parentId, body);
    }
    if (row.kind === 'delivery') {
        const { commitApprovedDelivery } = await import('../controllers/inventory/deliveries.js');
        return commitApprovedDelivery(body, {
            createdBy: row.requestedByUserId,
            createdByName: row.requestedByName,
            createdAt: row.createdAt,
            approverName: actor.approverName,
            approvedBy: actor.approvedBy,
            approvedAt: new Date(),
        });
    }
    throw httpError(400, 'This approval type is not supported.');
}

async function claimPending(id) {
    if (!/^[a-f\d]{24}$/i.test(String(id || ''))) throw httpError(404, 'This approval was not found.');
    const row = await PurchaseApproval.findOneAndDelete({ _id: id, status: 'pending' });
    if (!row) throw httpError(404, 'This approval was not found.');
    return row;
}

async function restorePending(row) {
    try {
        await PurchaseApproval.create({
            _id: row._id,
            kind: row.kind,
            title: row.title,
            detail: row.detail,
            parentId: row.parentId,
            payload: row.payload,
            requestedByUserId: row.requestedByUserId,
            requestedByName: row.requestedByName,
            status: 'pending',
            createdAt: row.createdAt,
        });
    } catch (error) {
        console.error('Could not restore the purchase approval:', error);
    }
}

async function assertDecider(req) {
    const officer = await findPurchaseOfficer();
    if (!isJwtSystemSuperUser(req.user) && !actorIsPurchaseOfficer(req, officer)) {
        throw httpError(403, 'Only the purchase officer can decide this.');
    }
    return officer;
}

export async function approveHeldPurchaseApproval(req) {
    const officer = await assertDecider(req);
    const row = await claimPending(req.params.id);
    const actorName = officer?.employeeName || String(req.user?.name || '').trim() || 'Purchase Officer';
    try {
        await applyApproval(row, {
            approverName: actorName,
            approvedBy: String(req.user?.id || ''),
        });
    } catch (error) {
        await restorePending(row);
        throw error;
    }
    await closeNotice(row, 'Approved', req.user?.employeeObjectId || req.user?.id, actorName, 'Approved and saved.');
    return { ok: true };
}

export async function rejectHeldPurchaseApproval(req) {
    const officer = await assertDecider(req);
    const reason = requiredRejectReason(req.body?.reason);
    const row = await claimPending(req.params.id);
    const actorName = officer?.employeeName || String(req.user?.name || '').trim() || 'Purchase Officer';
    await closeNotice(row, 'Rejected', req.user?.employeeObjectId || req.user?.id, actorName, reason);
    return { ok: true };
}

function ownsHeld(req, row) {
    const ids = [req.user?.id, req.user?.employeeObjectId, req.user?._id]
        .map((value) => String(value || '').trim())
        .filter(Boolean);
    return ids.includes(String(row?.requestedByUserId || ''));
}

async function canReviseHeld(req, row) {
    if (ownsHeld(req, row)) return true;
    try {
        await assertDecider(req);
        return true;
    } catch (error) {
        if (error?.status === 403) return false;
        throw error;
    }
}

export async function readHeldPurchaseApproval(req) {
    if (!/^[a-f\d]{24}$/i.test(String(req.params.id || ''))) throw httpError(404, 'This approval was not found.');
    const row = await PurchaseApproval.findOne({ _id: req.params.id, status: 'pending' });
    if (!row) throw httpError(404, 'This approval was not found.');
    if (!(await canReviseHeld(req, row))) {
        throw httpError(403, 'Only the purchase officer or the person who submitted this can change it while it is pending for approval.');
    }
    const officer = await findPurchaseOfficer();
    return {
        ...presentApproval(row),
        viewerCanDecide: isJwtSystemSuperUser(req.user) || actorIsPurchaseOfficer(req, officer),
        payload: row.payload && typeof row.payload === 'object' ? row.payload : {},
    };
}

export async function updateHeldPurchaseApproval(req) {
    if (!/^[a-f\d]{24}$/i.test(String(req.params.id || ''))) throw httpError(404, 'This approval was not found.');
    const row = await PurchaseApproval.findOne({ _id: req.params.id, status: 'pending' });
    if (!row) throw httpError(404, 'This approval was not found.');
    if (!(await canReviseHeld(req, row))) {
        throw httpError(403, 'Only the purchase officer or the person who submitted this can change it while it is pending for approval.');
    }
    const incoming = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
    const previous = row.payload && typeof row.payload === 'object' && !Array.isArray(row.payload) ? row.payload : {};
    const body = { ...previous, ...incoming };
    if (!incoming.image?.data && previous.image?.data) body.image = previous.image;
    if (row.kind === 'vendorContact') {
        const { readContactBody } = await import('../controllers/inventory/vendorContacts.js');
        await readContactBody(body);
    }
    row.payload = body;
    row.markModified('payload');
    row.title = String(body.name || body.itemName || row.title || '').trim().slice(0, 200);
    await row.save();
    return presentApproval(row);
}

export async function withdrawHeldPurchaseApproval(req) {
    if (!/^[a-f\d]{24}$/i.test(String(req.params.id || ''))) throw httpError(404, 'This approval was not found.');
    const row = await PurchaseApproval.findOne({ _id: req.params.id, status: 'pending' });
    if (!row) throw httpError(404, 'This approval was not found.');
    if (!(await canReviseHeld(req, row))) {
        throw httpError(403, 'Only the purchase officer or the person who submitted this can change it while it is pending for approval.');
    }
    await cancelHeldRecord(row._id);
    return { ok: true };
}

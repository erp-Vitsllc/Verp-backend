import mongoose from 'mongoose';
import User from '../models/User.js';
import EmployeeBasic from '../models/EmployeeBasic.js';
import { downloadS3ObjectBytes } from './s3Upload.js';
import { findPurchaseOfficer } from '../controllers/inventory/stockApproval.js';

const signatureCache = new Map();
const SIGNATURE_TTL_MS = 10 * 60 * 1000;

function clean(value) {
    return String(value || '').replace(/\s+/g, ' ').trim();
}

function sameName(left, right) {
    return clean(left).toLowerCase() === clean(right).toLowerCase();
}

/** Confirmed deliveries keep an approval time. A purchaser who created it uses the create time. */
export function approvalStamp(row) {
    const confirmed = row?.status === 'Confirmed' || Boolean(row?.stockApplied);
    if (row?.approvedAt) return row.approvedAt;
    if (!confirmed) return null;
    const approver = clean(row?.approverName);
    if (!approver) return null;
    const creator = clean(row?.createdByName);
    if (creator && sameName(approver, creator)) return row.createdAt || null;
    return row.updatedAt || null;
}

function sniffMime(buffer) {
    if (!buffer || buffer.length < 4) return 'image/png';
    if (buffer[0] === 0xff && buffer[1] === 0xd8) return 'image/jpeg';
    if (buffer[0] === 0x89 && buffer[1] === 0x50) return 'image/png';
    if (buffer.slice(0, 4).toString('ascii') === 'RIFF') return 'image/webp';
    return 'image/png';
}

async function signatureDataUrl(signature) {
    if (!signature || typeof signature !== 'object') return '';
    const raw = clean(signature.publicId || signature.url || signature.data);
    if (!raw) return '';
    if (raw.startsWith('data:image/')) return raw;
    const hit = signatureCache.get(raw);
    if (hit && Date.now() - hit.at < SIGNATURE_TTL_MS) return hit.dataUrl;
    const buffer = await downloadS3ObjectBytes(raw);
    if (!buffer?.length) return '';
    const mime = clean(signature.mimeType) || sniffMime(buffer);
    const dataUrl = `data:${mime};base64,${buffer.toString('base64')}`;
    signatureCache.set(raw, { at: Date.now(), dataUrl });
    return dataUrl;
}

async function employeesForUsers(userIds) {
    const ids = [...new Set(userIds.map((id) => clean(id)).filter((id) => mongoose.isValidObjectId(id)))];
    if (!ids.length) return new Map();
    const users = await User.find({ _id: { $in: ids } }).select('employeeId name').lean();
    const codes = users.map((user) => clean(user.employeeId)).filter(Boolean);
    const objectIds = codes.filter((code) => mongoose.isValidObjectId(code));
    const query = [];
    if (codes.length) query.push({ employeeId: { $in: codes } });
    if (objectIds.length) query.push({ _id: { $in: objectIds } });
    const employees = query.length
        ? await EmployeeBasic.find({ $or: query }).select('employeeId signature firstName lastName').lean()
        : [];
    const byCode = new Map();
    const byId = new Map();
    employees.forEach((employee) => {
        const code = clean(employee.employeeId).toLowerCase();
        if (code) byCode.set(code, employee);
        byId.set(String(employee._id), employee);
    });
    const byUser = new Map();
    users.forEach((user) => {
        const code = clean(user.employeeId);
        const employee = byId.get(code) || byCode.get(code.toLowerCase()) || null;
        if (employee) byUser.set(String(user._id), employee);
    });
    return byUser;
}

/**
 * Fills preparedSignature and approvedSignature on presented delivery rows.
 * Prepared is the creator. Approved is the purchaser who approved it.
 */
export async function enrichDeliverySigners(rows = []) {
    const list = Array.isArray(rows) ? rows : [];
    if (!list.length) return list;
    const userIds = [];
    list.forEach((row) => {
        userIds.push(row?.createdBy, row?.approvedBy);
    });
    const byUser = await employeesForUsers(userIds);
    let officerEmployee = null;
    const needsOfficer = list.some((row) => clean(row?.approverName) && !byUser.get(clean(row?.approvedBy)));
    if (needsOfficer) {
        const officer = await findPurchaseOfficer();
        if (officer?.empObjectId && mongoose.isValidObjectId(String(officer.empObjectId))) {
            officerEmployee = await EmployeeBasic.findById(officer.empObjectId).select('signature firstName lastName').lean();
            officerEmployee = officerEmployee
                ? { ...officerEmployee, employeeName: officer.employeeName || '' }
                : null;
        }
    }
    await Promise.all(list.map(async (row) => {
        const preparedEmployee = byUser.get(clean(row?.createdBy)) || null;
        let approvedEmployee = byUser.get(clean(row?.approvedBy)) || null;
        if (!approvedEmployee && officerEmployee && sameName(row?.approverName, officerEmployee.employeeName)) {
            approvedEmployee = officerEmployee;
        }
        if (!approvedEmployee && sameName(row?.approverName, row?.createdByName)) {
            approvedEmployee = preparedEmployee;
        }
        const [preparedSignature, approvedSignature] = await Promise.all([
            signatureDataUrl(preparedEmployee?.signature),
            signatureDataUrl(approvedEmployee?.signature),
        ]);
        row.preparedSignature = preparedSignature;
        row.approvedSignature = approvedSignature || (sameName(row?.approverName, row?.createdByName) ? preparedSignature : '');
    }));
    return list;
}

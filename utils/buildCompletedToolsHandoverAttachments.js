import AssetItem from '../models/AssetItem.js';
import EmployeeBasic from '../models/EmployeeBasic.js';
import {
    buildAssignmentHandoverEmailAttachments,
    buildFullySignedHandoverCtx,
    hodDisplayFromEmployee,
} from './buildAssignmentHandoverEmailAttachments.js';
import { isToolsAssetItem } from './sendToolsAssetWhatsAppReport.js';

function employeeName(emp) {
    if (!emp || typeof emp !== 'object') return '—';
    return `${emp.firstName || ''} ${emp.lastName || ''}`.trim() || emp.employeeId || '—';
}

/**
 * Signed tools handover PDF for a completed assignment (accepted or force assigned).
 */
export async function buildCompletedToolsHandoverAttachments(assetIds, filenameBase = 'tools-handover') {
    const ids = [...new Set((assetIds || []).map(String).filter(Boolean))];
    if (!ids.length) return [];

    const assets = await AssetItem.find({ _id: { $in: ids } })
        .populate('assignedBy', 'firstName lastName employeeId signature')
        .populate({
            path: 'assignedTo',
            select: 'firstName lastName employeeId department signature primaryReportee',
            populate: [{ path: 'primaryReportee', select: 'firstName lastName employeeId' }],
        })
        .populate('assignedCompany', 'name companyId')
        .populate('typeId', 'name')
        .lean();

    const tools = assets.filter((row) => isToolsAssetItem(row));
    if (!tools.length) return [];

    const first = tools[0];
    const assignee = first.assignedTo && typeof first.assignedTo === 'object' ? first.assignedTo : null;
    let assigneeDoc = assignee;
    if (assignee?._id && !assignee.signature) {
        assigneeDoc = await EmployeeBasic.findById(assignee._id)
            .select('firstName lastName employeeId department signature primaryReportee')
            .populate('primaryReportee', 'firstName lastName employeeId')
            .lean()
            .catch(() => assignee);
    }

    const ctx = buildFullySignedHandoverCtx({
        assigner: first.assignedBy,
        assignee: assigneeDoc,
        assigneeName: employeeName(assigneeDoc),
        employeeCode: assigneeDoc?.employeeId || '—',
        department: (assigneeDoc?.department && String(assigneeDoc.department).trim()) || '—',
        hodName: hodDisplayFromEmployee(assigneeDoc),
        handoverDate: first.assignedDate || new Date(),
    });

    return buildAssignmentHandoverEmailAttachments(null, tools.map((row) => String(row._id)), {
        ...ctx,
        assigner: first.assignedBy,
        assignee: assigneeDoc,
        filenameBase,
    });
}

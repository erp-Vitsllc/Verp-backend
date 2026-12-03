import EmployeeBasic from '../models/EmployeeBasic.js';
import { sendWorkOrderNoticeEmail } from './sendProjectTaskEmail.js';
import { workOrderNoInText } from './workOrderNumber.js';

export function lpoNotFilledNotice({ senderName, workOrderNo, customer }) {
    const who = senderName || 'An employee';
    const job = customer ? ` for ${customer}` : '';
    const number = workOrderNo || 'this work order';
    return {
        message: `${who} did not fill the LPO on ${number}${job}. Number, date and value were left empty.`,
        subject: `${number}: LPO was not filled`,
        extra1: `LPO was not filled on ${number}`,
        extra2: `${customer || 'Work order'} — number, date and value were left empty.`,
    };
}

export function salespersonFollowUpNotice(workOrderNo) {
    const number = workOrderNo || 'this work order';
    const message = `Add the supporting document and note on ${number}`;
    return {
        message,
        subject: `${number}: supporting document needed`,
        extra1: message,
        extra2: `Open ${number}, add the supporting document and note, then click Create.`,
    };
}

export function accountsLpoNotice(workOrderNo) {
    const number = workOrderNo || 'this work order';
    const message = `Add the LPO on ${number}`;
    return {
        message,
        subject: `${number}: add the LPO`,
        extra1: message,
        extra2: `Open ${number} and add the LPO number, date, value and attachment.`,
    };
}

export function coordinatorFollowUpNotice(workOrderNo) {
    const number = workOrderNo || 'this work order';
    const message = `Create work order ${number}`;
    return {
        message,
        subject: `${number}: create the work order`,
        extra1: message,
        extra2: `Open ${number} and click Create. Change the LPO option first if the fields should be different.`,
    };
}

export function lpoAttachmentNotice(workOrderNo) {
    const number = workOrderNo || 'this work order';
    const message = `Upload attachment to the work order ${number}`;
    return {
        message,
        subject: message,
        extra1: message,
        extra2: `Open ${number} and upload the attachment in LPO Details.`,
    };
}

export async function sendWorkOrderAttachmentRequestEmail({
    employee,
    workOrderNo,
    workOrderId,
}) {
    const notice = lpoAttachmentNotice(workOrderNo);
    if (!employee) {
        return { emailed: false, email: '', message: notice.message, notice };
    }
    const sent = await sendWorkOrderNoticeEmail({
        employee,
        workOrderId,
        workOrderNo,
        notificationTitle: notice.extra1,
        taskName: notice.extra1,
        taskDescription: notice.extra2,
        remarks: notice.message,
        section: 'lpo',
        missingEmailMessage: 'Project coordinator has no company email. The notification was still saved.',
    });
    return { ...sent, notice };
}

export async function sendWorkOrderFollowUpEmail({ employee, notice, workOrderId, section = 'lpo' }) {
    const workOrderNo = workOrderNoInText(notice?.extra1, notice?.extra2, notice?.message, notice?.subject);
    return sendWorkOrderNoticeEmail({
        employee,
        workOrderId,
        workOrderNo,
        notificationTitle: notice?.extra1 || notice?.subject || notice?.message,
        taskName: notice?.extra1 || notice?.message,
        taskDescription: notice?.extra2 || notice?.message,
        remarks: notice?.message,
        section,
    });
}

export async function sendWorkOrderLpoNotFilledEmail({
    salespersonId,
    workOrderId,
    workOrderNo,
    customer,
    senderName,
    attachment,
}) {
    if (!salespersonId) {
        return { emailed: false, email: '', message: 'No salesperson is set on this work order.' };
    }

    const employee = await EmployeeBasic.findById(salespersonId)
        .select('firstName lastName companyEmail workEmail status profileStatus employeeId primaryReportee')
        .populate('primaryReportee', 'companyEmail workEmail status profileStatus')
        .lean();

    if (!employee) {
        return { emailed: false, email: '', message: 'Salesperson was not found.' };
    }

    const notice = lpoNotFilledNotice({ senderName, workOrderNo, customer });
    return sendWorkOrderNoticeEmail({
        employee,
        workOrderId,
        workOrderNo,
        notificationTitle: notice.extra1,
        taskName: notice.extra1,
        taskDescription: notice.extra2,
        remarks: `${notice.message} The attachment is included with this email.`,
        assignedBy: senderName,
        section: 'lpo',
        attachments: attachment?.buffer
            ? [{
                filename: attachment.name || 'attachment',
                content: attachment.buffer,
                contentType: attachment.mime || 'application/octet-stream',
            }]
            : [],
        missingEmailMessage: 'Salesperson has no company email. The notification was still saved.',
    });
}

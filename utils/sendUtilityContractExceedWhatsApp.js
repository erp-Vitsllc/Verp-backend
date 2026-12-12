import EmployeeBasic from '../models/EmployeeBasic.js';
import UtilityEntry from '../models/UtilityEntry.js';
import WhatsAppMessage from '../models/WhatsAppMessage.js';
import { getEventChannels } from './notificationEmailPermission.js';
import { resolveEmployeeWhatsAppPhone } from './sendToolsAssetWhatsAppReport.js';
import { AUTOMATED_WHATSAPP, sendAutomatedWhatsApp } from './whatsappAutomation.js';

export const UTILITY_CONTRACT_EXCEED_EVENT = 'hrm.utility.contract_exceed';

function money(value) {
    const amount = Number(value);
    const safe = Number.isFinite(amount) ? amount : 0;
    return `AED ${safe.toLocaleString('en-US', {
        minimumFractionDigits: 2,
        maximumFractionDigits: 2,
    })}`;
}

function monthLabel(billMonth) {
    const match = /^(\d{4})-(\d{2})$/.exec(String(billMonth || '').trim());
    if (!match) return String(billMonth || '').trim();
    const date = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, 1));
    return new Intl.DateTimeFormat('en-US', {
        month: 'long',
        year: 'numeric',
        timeZone: 'UTC',
    }).format(date);
}

function plainBill(bill) {
    return typeof bill?.toObject === 'function' ? bill.toObject() : bill || {};
}

/** Contract exists and the bill is higher than that contract. A missing contract is not an exceed. */
export function billContractExceeded(bill = {}) {
    const contract = Number(bill.monthlyRental ?? bill.contractAmount ?? 0);
    const actual = Number(bill.amount ?? bill.actualAmount ?? 0);
    if (!Number.isFinite(contract) || contract <= 0.009) return false;
    if (!Number.isFinite(actual)) return false;
    return actual - contract > 0.009;
}

/**
 * The employee who uses the number. The account assignee wins.
 * Otherwise the employee set to pay the bill.
 */
export function exceedNoticeEmployeeId(bill = {}, entry = null) {
    if (String(entry?.assignedToType || '').trim() === 'Employee') {
        const assigned = String(entry?.assignedToId || '').trim();
        if (assigned) return assigned;
    }
    const payBy = String(bill?.payByEmployeeId || '').trim();
    if (payBy) return payBy;
    const lines = Array.isArray(bill?.zohoLineItems) ? bill.zohoLineItems : [];
    for (const line of lines) {
        const lineId = String(line?.payByEmployeeId || '').trim();
        if (lineId) return lineId;
    }
    return '';
}

export function utilityExceedNoticeParts(bill = {}) {
    const contract = Number(bill.monthlyRental ?? bill.contractAmount ?? 0);
    const actual = Number(bill.amount ?? bill.actualAmount ?? 0);
    const number = String(bill.accountNo || '').trim() || 'this number';
    const context = [bill.utilityType, bill.provider, monthLabel(bill.billMonth)]
        .map((part) => String(part || '').trim())
        .filter(Boolean)
        .join(', ');
    return {
        numberLabel: context ? `${number} (${context})` : number,
        contractLabel: money(contract),
        actualLabel: money(actual),
    };
}

export function buildUtilityExceedWhatsAppText(bill = {}) {
    const parts = utilityExceedNoticeParts(bill);
    return `You used more than the contract amount for number ${parts.numberLabel}. Contract ${parts.contractLabel}, bill ${parts.actualLabel}. Please check it.`;
}

export function utilityExceedTemplateParams(bill = {}) {
    const parts = utilityExceedNoticeParts(bill);
    return [parts.numberLabel, parts.contractLabel, parts.actualLabel];
}

async function resolveEmployee(rawId) {
    const id = String(rawId || '').trim();
    if (!id) return null;
    const or = [{ employeeId: id }];
    if (/^[0-9a-fA-F]{24}$/.test(id)) or.push({ _id: id });
    return EmployeeBasic.findOne({ $or: or })
        .select('employeeId firstName lastName')
        .lean();
}

/**
 * One WhatsApp per employee per exceeded number and amount.
 * Does not block bill save when WhatsApp is off or the number is missing.
 */
export async function notifyUtilityContractExceedWhatsApp({ bills = [] } = {}) {
    try {
        const list = (Array.isArray(bills) ? bills : []).map(plainBill).filter(billContractExceeded);
        if (!list.length) return { sent: 0 };

        const channels = await getEventChannels(UTILITY_CONTRACT_EXCEED_EVENT);
        if (!channels.whatsapp) return { sent: 0, reason: 'permission_off' };

        const entryIds = [
            ...new Set(list.map((bill) => String(bill.entryId || '').trim()).filter(Boolean)),
        ];
        const entries = entryIds.length
            ? await UtilityEntry.find({ _id: { $in: entryIds } })
                  .select('assignedToType assignedToId')
                  .lean()
            : [];
        const entryById = new Map(entries.map((entry) => [String(entry._id), entry]));

        let sent = 0;
        for (const bill of list) {
            const entry = entryById.get(String(bill.entryId || ''));
            const rawId = exceedNoticeEmployeeId(bill, entry);
            const account = String(bill.accountNo || bill.entryId || '').trim();
            if (!rawId) {
                console.warn('[UtilityExceedWhatsApp] No employee for', account);
                continue;
            }
            const employee = await resolveEmployee(rawId);
            const employeeId = String(employee?.employeeId || '').trim();
            if (!employeeId) {
                console.warn('[UtilityExceedWhatsApp] Employee not found for', account);
                continue;
            }
            const phone = await resolveEmployeeWhatsAppPhone(employeeId);
            if (!phone) {
                console.warn('[UtilityExceedWhatsApp] No WhatsApp number for', employeeId);
                continue;
            }

            const text = buildUtilityExceedWhatsAppText(bill);
            const already = await WhatsAppMessage.findOne({
                employeeId,
                direction: 'out',
                body: text,
                status: { $in: ['queued', 'sent', 'delivered', 'read'] },
            })
                .select('_id')
                .lean();
            if (already) continue;

            const result = await sendAutomatedWhatsApp({
                phone,
                templateName: AUTOMATED_WHATSAPP.utilityExceed,
                bodyParams: utilityExceedTemplateParams(bill),
                extras: {
                    source: 'auto',
                    eventKey: UTILITY_CONTRACT_EXCEED_EVENT,
                    skipPaidChannelCheck: true,
                    employeeId,
                    contactName: [employee.firstName, employee.lastName].filter(Boolean).join(' ').trim(),
                    logBody: text,
                },
            });
            if (!result?.success) {
                console.warn(
                    '[UtilityExceedWhatsApp] send failed',
                    employeeId,
                    result?.error || '',
                );
                continue;
            }
            sent += 1;
        }
        return { sent };
    } catch (error) {
        console.warn('[UtilityExceedWhatsApp]', error?.message || error);
        return { sent: 0, reason: 'failed' };
    }
}

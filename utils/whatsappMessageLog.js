import WhatsAppMessage from '../models/WhatsAppMessage.js';
import EmployeeContact from '../models/EmployeeContact.js';
import EmployeeBasic from '../models/EmployeeBasic.js';
import { normalizeWhatsAppPhone } from './normalizeWhatsAppPhone.js';
import { getWhatsAppBusinessIdentity } from '../config/whatsapp.js';

function actorName(actor) {
    if (!actor || typeof actor !== 'object') return '';
    return (
        String(actor.name || '').trim() ||
        [actor.firstName, actor.lastName].filter(Boolean).join(' ').trim() ||
        String(actor.username || '').trim() ||
        (actor.isSystemSuperUser ? 'Super User' : '')
    );
}

function actorId(actor) {
    if (!actor || typeof actor !== 'object') return '';
    return String(actor.id || actor._id || '').trim();
}

const WHATSAPP_MESSAGE_SOURCES = ['manual', 'auto', 'broadcast', 'template', 'webhook'];

export function isAutoWhatsAppSource(source) {
    const value = String(source || '').trim().toLowerCase();
    return value === 'auto' || value === 'broadcast' || value === 'template';
}

/** Inbox rows only accept the stored source names. Any other send label is saved as auto. */
export function inboxWhatsAppSource(source, fallback = 'auto') {
    const value = String(source || '').trim().toLowerCase();
    if (WHATSAPP_MESSAGE_SOURCES.includes(value)) return value;
    return WHATSAPP_MESSAGE_SOURCES.includes(fallback) ? fallback : 'auto';
}

export async function resolveWhatsAppContact(phone) {
    const conversationPhone = normalizeWhatsAppPhone(phone);
    if (!conversationPhone) return { conversationPhone: '', employeeId: '', contactName: '' };

    const contacts = await EmployeeContact.find({
        whatsappNumber: { $exists: true, $nin: [null, ''] },
    })
        .select('employeeId whatsappNumber')
        .lean();
    const match = contacts.find(
        (row) => normalizeWhatsAppPhone(row.whatsappNumber) === conversationPhone,
    );
    if (!match?.employeeId) {
        return { conversationPhone, employeeId: '', contactName: '' };
    }

    const employee = await EmployeeBasic.findOne({ employeeId: match.employeeId })
        .select('employeeId firstName lastName')
        .lean();
    const contactName = employee
        ? [employee.firstName, employee.lastName].filter(Boolean).join(' ').trim()
        : '';
    return {
        conversationPhone,
        employeeId: String(match.employeeId),
        contactName,
    };
}

export async function logOutboundWhatsAppMessage({
    phone,
    body = '',
    messageType = 'text',
    source = 'manual',
    templateName = '',
    mediaFileName = '',
    mediaUrl = '',
    result = null,
    actor = null,
    employeeId = '',
    contactName = '',
} = {}) {
    const conversationPhone = normalizeWhatsAppPhone(phone);
    if (!conversationPhone) return null;

    const success = result?.success === true;
    const loggedSource = inboxWhatsAppSource(source, 'auto');
    let contact = { employeeId: '', contactName: '' };
    try {
        contact = await resolveWhatsAppContact(conversationPhone);
    } catch (error) {
        console.warn('[WhatsApp] contact lookup for log failed:', error?.message || error);
    }
    let fromPhone = '';
    try {
        const account = await getWhatsAppBusinessIdentity();
        fromPhone = account?.displayPhone || '';
    } catch (error) {
        console.warn('[WhatsApp] sender lookup for log failed:', error?.message || error);
    }

    const payload = {
        waMessageId: String(result?.messageId || '').trim(),
        conversationPhone,
        direction: 'out',
        source: loggedSource,
        status: success ? 'sent' : 'failed',
        messageType,
        body: String(body || '').trim(),
        mediaFileName: String(mediaFileName || '').trim(),
        mediaUrl: String(mediaUrl || '').trim(),
        templateName: String(templateName || '').trim(),
        fromPhone,
        toPhone: conversationPhone,
        contactName: String(contactName || contact.contactName || '').trim(),
        employeeId: String(employeeId || contact.employeeId || '').trim(),
        sentByUserId: actorId(actor),
        sentByName: actorName(actor) || (isAutoWhatsAppSource(loggedSource) ? 'Auto send' : 'ERP'),
        error: success ? '' : formatWhatsAppFailure(result?.error, result?.metaError?.code),
        occurredAt: new Date(),
    };

    try {
        return await WhatsAppMessage.create(payload);
    } catch (error) {
        console.warn('[WhatsApp] outbound log failed:', error?.message || error);
        try {
            return await WhatsAppMessage.create({
                ...payload,
                source: 'auto',
                messageType: String(messageType || 'text').trim() || 'text',
            });
        } catch (retryError) {
            console.warn('[WhatsApp] outbound log retry failed:', retryError?.message || retryError);
            return null;
        }
    }
}

export async function logInboundWhatsAppMessage({
    phone,
    waMessageId = '',
    body = '',
    messageType = 'text',
    contactName = '',
    occurredAt = null,
    toPhone = '',
} = {}) {
    try {
        const conversationPhone = normalizeWhatsAppPhone(phone);
        if (!conversationPhone) return null;

        const id = String(waMessageId || '').trim();
        if (id) {
            const existing = await WhatsAppMessage.findOne({
                waMessageId: id,
                direction: 'in',
            }).lean();
            if (existing) return existing;
        }

        const contact = await resolveWhatsAppContact(conversationPhone);
        const account = await getWhatsAppBusinessIdentity();
        const inboundBody = String(body || '').trim();
        if (!inboundBody && !id) return null;
        return WhatsAppMessage.create({
            waMessageId: id,
            conversationPhone,
            direction: 'in',
            source: 'webhook',
            status: 'received',
            messageType: String(messageType || 'text').trim() || 'text',
            body: inboundBody || `[${String(messageType || 'message')}]`,
            fromPhone: conversationPhone,
            toPhone: normalizeWhatsAppPhone(toPhone) || account.displayPhone || '',
            contactName: String(contactName || contact.contactName || '').trim(),
            employeeId: contact.employeeId || '',
            occurredAt: occurredAt instanceof Date && !Number.isNaN(occurredAt.getTime())
                ? occurredAt
                : new Date(),
        });
    } catch (error) {
        console.warn('[WhatsApp] inbound log failed:', error?.message || error);
        return null;
    }
}

const STATUS_RANK = { queued: 0, sent: 1, delivered: 2, read: 3 };

/** Later receipts must not move a message backwards. A failure replaces only an unconfirmed send. */
export function shouldApplyWhatsAppStatus(currentStatus, nextStatus) {
    const current = String(currentStatus || '').trim().toLowerCase();
    const next = String(nextStatus || '').trim().toLowerCase();
    if (!['sent', 'delivered', 'read', 'failed'].includes(next)) return false;
    if (next === 'failed') return current === '' || current === 'queued' || current === 'sent';
    return (STATUS_RANK[next] ?? 0) >= (STATUS_RANK[current] ?? 0);
}

export function formatWhatsAppFailure(message, code) {
    const text = String(message || '').trim() || 'Send failed';
    if (code == null || code === '') return text;
    const label = String(code).trim();
    if (!label || text.includes(label)) return text;
    return `[${label}] ${text}`;
}

export async function applyWhatsAppDeliveryStatus({
    waMessageId = '',
    status = '',
    recipientPhone = '',
    occurredAt = null,
    errorMessage = '',
    errorCode = null,
} = {}) {
    try {
        const id = String(waMessageId || '').trim();
        const mapped = String(status || '').trim().toLowerCase();
        if (!id || !['sent', 'delivered', 'read', 'failed'].includes(mapped)) return null;

        const when =
            occurredAt instanceof Date && !Number.isNaN(occurredAt.getTime())
                ? occurredAt
                : new Date();
        const existing = await WhatsAppMessage.findOne({ waMessageId: id }).select('status').lean();
        if (!existing) return null;
        if (!shouldApplyWhatsAppStatus(existing.status, mapped)) return existing;

        const update = { status: mapped };
        if (mapped === 'failed') {
            update.error = formatWhatsAppFailure(
                String(errorMessage || '').trim() || 'Delivery failed. The message did not reach the phone.',
                errorCode,
            );
        }

        const doc = await WhatsAppMessage.findOneAndUpdate(
            { waMessageId: id, status: existing.status },
            { $set: update },
            { new: true },
        );
        if (doc) return doc;

        // Do not create empty outbound rows for delivery receipts — they hide real content.
        void recipientPhone;
        void when;
        return null;
    } catch (error) {
        console.warn('[WhatsApp] status log failed:', error?.message || error);
        return null;
    }
}

export function inboundMessageBody(message) {
    if (!message || typeof message !== 'object') return '';
    const type = String(message.type || 'text').trim() || 'text';
    if (typeof message.body === 'string' && message.body.trim()) return message.body.trim();
    if (typeof message.text === 'string' && message.text.trim()) return message.text.trim();
    if (type === 'text') return String(message.text?.body || '').trim();
    if (type === 'button') return String(message.button?.text || message.button?.payload || '').trim();
    if (type === 'interactive') {
        return String(
            message.interactive?.button_reply?.title ||
                message.interactive?.list_reply?.title ||
                '',
        ).trim();
    }
    if (type === 'image' || type === 'video' || type === 'document' || type === 'audio') {
        const caption = String(message[type]?.caption || '').trim();
        const filename = String(message.document?.filename || '').trim();
        if (caption && filename) return `${caption}\n${filename}`;
        if (caption) return caption;
        if (filename) return filename;
        return `[${type}]`;
    }
    if (type === 'sticker') return '[sticker]';
    if (type === 'location') {
        const name = String(message.location?.name || '').trim();
        const address = String(message.location?.address || '').trim();
        return [name, address].filter(Boolean).join(' · ') || '[location]';
    }
    if (type === 'contacts') {
        const names = (Array.isArray(message.contacts) ? message.contacts : [])
            .map((row) => String(row?.name?.formatted_name || '').trim())
            .filter(Boolean);
        return names.length ? names.join(', ') : '[contact]';
    }
    if (type === 'reaction') {
        return String(message.reaction?.emoji || '[reaction]').trim();
    }
    if (type === 'system') return String(message.system?.body || '[system]').trim();
    if (message[type]?.caption) return String(message[type].caption).trim();
    return type ? `[${type}]` : '';
}

export function templateParameterTexts(components = []) {
    const params = [];
    for (const component of Array.isArray(components) ? components : []) {
        for (const param of Array.isArray(component?.parameters) ? component.parameters : []) {
            if (param?.text) params.push(String(param.text).trim());
        }
    }
    return params;
}

export function fillTemplateText(templateText, components = []) {
    let text = String(templateText || '');
    const params = templateParameterTexts(components);
    params.forEach((value, index) => {
        text = text.split(`{{${index + 1}}}`).join(value);
    });
    return text.trim();
}

export function templateMessagePreview(templateName, components = [], templateText = '') {
    const name = String(templateName || '').trim() || 'template';
    const filled = fillTemplateText(templateText, components);
    if (filled) return filled;
    const params = templateParameterTexts(components);
    if (!params.length) return `Template: ${name}`;
    return [`Template: ${name}`, ...params].join('\n');
}

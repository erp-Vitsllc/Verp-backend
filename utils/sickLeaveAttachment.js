const SICK_LEAVE_PDF_MAX_BYTES = 5 * 1024 * 1024;

function decodedAttachment(data) {
    const raw = String(data || '').trim();
    const match = /^data:([^;,]+);base64,([\s\S]*)$/i.exec(raw);
    const mime = String(match?.[1] || '').toLowerCase();
    const base64 = (match ? match[2] : raw).replace(/\s/g, '');
    const padding = base64.endsWith('==') ? 2 : base64.endsWith('=') ? 1 : 0;
    const bytes = base64 ? Math.max(0, Math.floor((base64.length * 3) / 4) - padding) : 0;
    return { raw, mime, base64, bytes };
}

function pdfHeader(base64) {
    try {
        return Buffer.from(String(base64 || '').slice(0, 24), 'base64').toString('utf8').startsWith('%PDF');
    } catch {
        return false;
    }
}

/**
 * Sick leave files are PDF only, at most 5 MB.
 * Returns an error message, or '' when the file is acceptable.
 * An empty file is an error only when `required` is true.
 */
export function sickLeaveAttachmentError(data, name, { required = true } = {}) {
    const info = decodedAttachment(data);
    if (!info.raw) {
        return required ? 'An attachment is required for sick leave.' : '';
    }

    const fileName = String(name || '').trim().toLowerCase();
    const mime = info.mime;
    const namedPdf = fileName.endsWith('.pdf');
    const mimeAllowed =
        !mime ||
        mime === 'application/pdf' ||
        mime === 'application/x-pdf' ||
        mime === 'application/octet-stream';
    if (!mimeAllowed || (mime && mime !== 'application/pdf' && mime !== 'application/x-pdf' && !namedPdf)) {
        return 'Only PDF files are allowed (max 5 MB).';
    }
    if (mime !== 'application/pdf' && mime !== 'application/x-pdf' && !namedPdf) {
        return 'Only PDF files are allowed (max 5 MB).';
    }
    if (!pdfHeader(info.base64)) {
        return 'Only PDF files are allowed (max 5 MB).';
    }
    if (info.bytes > SICK_LEAVE_PDF_MAX_BYTES) {
        return 'PDF must be 5 MB or less.';
    }
    return '';
}

export { SICK_LEAVE_PDF_MAX_BYTES };

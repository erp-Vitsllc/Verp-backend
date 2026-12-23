/**
 * Card sent when Complete Service is submitted.
 * Details, workflow history, and documents are filled from the service record.
 */

function esc(value) {
    return String(value ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
}

function display(value) {
    const text = String(value ?? '').trim();
    return text || '—';
}

export function vehicleServiceCompletedSubject(vehicle = '', vsr = '') {
    const name = String(vehicle || '').trim();
    const number = String(vsr || '').trim();
    if (name && number) return `Vehicle Service Completed – ${name} – ${number}`;
    if (number) return `Vehicle Service Completed – ${number}`;
    if (name) return `Vehicle Service Completed – ${name}`;
    return 'Vehicle Service Completed';
}

export const VEHICLE_SERVICE_COMPLETED_SUBJECT = 'Vehicle Service Completed';

function historyRowsHtml(history = []) {
    const rows = Array.isArray(history) ? history.filter((row) => row?.label) : [];
    if (!rows.length) {
        return `<p style="margin:0;font-family:Arial,Helvetica,sans-serif;font-size:13px;color:#64748b;">—</p>`;
    }
    return rows
        .map((row, index) => {
            const last = index === rows.length - 1;
            return `
            <tr>
                <td width="28" valign="top" style="padding:0 8px 14px 0;">
                    <div style="width:18px;height:18px;border-radius:50%;background:#16a34a;color:#ffffff;font-family:Arial,Helvetica,sans-serif;font-size:12px;line-height:18px;text-align:center;">✓</div>
                    ${last ? '' : '<div style="width:2px;height:22px;background:#86efac;margin:4px auto 0;"></div>'}
                </td>
                <td valign="top" style="padding:0 0 14px;">
                    <div style="font-family:Arial,Helvetica,sans-serif;font-size:14px;font-weight:700;color:#0f172a;">${esc(row.label)}</div>
                    <div style="font-family:Arial,Helvetica,sans-serif;font-size:12px;color:#64748b;margin-top:2px;">${esc(display(row.detail))}</div>
                </td>
            </tr>`;
        })
        .join('');
}

function documentDisplayName(name, url) {
    const named = String(name || '').trim();
    if (named && !/^https?:\/\//i.test(named)) return named;
    const source = String(url || named).trim().split('?')[0];
    const base = decodeURIComponent((source.split('/').pop() || '').trim());
    if (!base || /^https?:/i.test(base)) return 'Document.pdf';
    return base.replace(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}-/i, '') || base;
}

function documentRowsHtml(documents = []) {
    const rows = Array.isArray(documents) ? documents.filter((row) => row?.name || row?.url) : [];
    if (!rows.length) {
        return `<p style="margin:12px 0 0;font-family:Arial,Helvetica,sans-serif;font-size:13px;color:#64748b;">—</p>`;
    }
    return rows
        .map((row) => {
            const href = String(row.url || '').trim();
            const name = esc(display(documentDisplayName(row.name, href)));
            const label = href
                ? `<a href="${esc(href)}" style="color:#0f172a;text-decoration:none;">${name}</a>`
                : name;
            return `
            <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:8px 0 0;">
                <tr>
                    <td style="font-family:Arial,Helvetica,sans-serif;font-size:13px;color:#0f172a;">📄 ${label}</td>
                    <td align="right" style="font-family:Arial,Helvetica,sans-serif;font-size:13px;color:#94a3b8;">📎</td>
                </tr>
            </table>`;
        })
        .join('');
}

export function buildVehicleServiceCompletedEmailHtml(p = {}) {
    const detailsUrl = String(p.detailsUrl || '').trim();
    const subtitle = [p.vehicleName, p.serviceType, p.serviceNumber].map((part) => String(part || '').trim()).filter(Boolean).join(' | ');
    const button = detailsUrl
        ? `<a href="${esc(detailsUrl)}" style="display:block;background:#2563eb;color:#ffffff;text-decoration:none;font-family:Arial,Helvetica,sans-serif;font-size:14px;font-weight:700;text-align:center;padding:14px 16px;border-radius:8px;">View Complete Service Record</a>
                            <p style="margin:12px 0 0;font-family:Arial,Helvetica,sans-serif;font-size:13px;line-height:1.5;color:#1e293b;"><strong>Open Vehicle Service Request:</strong> <a href="${esc(detailsUrl)}">${esc(detailsUrl)}</a></p>`
        : '';

    return `<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>Vehicle Service Completed</title>
</head>
<body style="margin:0;padding:0;background:#f1f5f9;">
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f1f5f9;padding:16px 0;">
        <tr>
            <td align="center">
                <table role="presentation" width="560" cellpadding="0" cellspacing="0" style="width:560px;max-width:560px;background:#ffffff;border:1px solid #e2e8f0;border-radius:12px;overflow:hidden;">
                    <tr>
                        <td style="background:#0f2744;padding:14px 20px;">
                            <table role="presentation" width="100%" cellpadding="0" cellspacing="0">
                                <tr>
                                    <td style="font-family:Arial,Helvetica,sans-serif;font-size:13px;font-weight:700;letter-spacing:0.6px;color:#ffffff;">VEGA DIGITAL</td>
                                    <td align="right" style="font-family:Arial,Helvetica,sans-serif;font-size:13px;font-weight:700;letter-spacing:0.6px;color:#ffffff;">VERP</td>
                                </tr>
                            </table>
                        </td>
                    </tr>
                    <tr>
                        <td style="padding:20px 22px 8px;">
                            <table role="presentation" cellpadding="0" cellspacing="0">
                                <tr>
                                    <td valign="middle" style="padding-right:10px;">
                                        <div style="width:28px;height:28px;border-radius:50%;border:2px solid #16a34a;color:#16a34a;font-family:Arial,Helvetica,sans-serif;font-size:16px;line-height:26px;text-align:center;">✓</div>
                                    </td>
                                    <td valign="middle">
                                        <div style="font-family:Arial,Helvetica,sans-serif;font-size:20px;font-weight:700;color:#0f172a;">Vehicle Service Completed</div>
                                        <div style="font-family:Arial,Helvetica,sans-serif;font-size:13px;color:#64748b;margin-top:2px;">${esc(display(subtitle))}</div>
                                    </td>
                                </tr>
                            </table>
                        </td>
                    </tr>
                    <tr>
                        <td style="padding:12px 22px 4px;">
                            <table role="presentation" width="100%" cellpadding="0" cellspacing="0">
                                <tr>
                                    <td width="50%" valign="top" style="padding:8px 8px 8px 0;">
                                        <div style="font-family:Arial,Helvetica,sans-serif;font-size:12px;color:#64748b;">Actual Service Cost</div>
                                        <div style="font-family:Arial,Helvetica,sans-serif;font-size:18px;font-weight:700;color:#0f172a;margin-top:4px;">${esc(display(p.actualCost))}</div>
                                    </td>
                                    <td width="50%" valign="top" style="padding:8px 0 8px 8px;">
                                        <div style="font-family:Arial,Helvetica,sans-serif;font-size:12px;color:#64748b;">Current Status</div>
                                        <div style="font-family:Arial,Helvetica,sans-serif;font-size:16px;font-weight:700;color:#ea580c;margin-top:4px;">${esc(display(p.currentStatus))}</div>
                                    </td>
                                </tr>
                                <tr>
                                    <td width="50%" valign="top" style="padding:8px 8px 8px 0;">
                                        <div style="font-family:Arial,Helvetica,sans-serif;font-size:12px;color:#64748b;">Service Start Date</div>
                                        <div style="font-family:Arial,Helvetica,sans-serif;font-size:14px;font-weight:700;color:#0f172a;margin-top:4px;">${esc(display(p.serviceStart))}</div>
                                    </td>
                                    <td width="50%" valign="top" style="padding:8px 0 8px 8px;">
                                        <div style="font-family:Arial,Helvetica,sans-serif;font-size:12px;color:#64748b;">Service Completed</div>
                                        <div style="font-family:Arial,Helvetica,sans-serif;font-size:14px;font-weight:700;color:#0f172a;margin-top:4px;">${esc(display(p.serviceCompleted))}</div>
                                    </td>
                                </tr>
                            </table>
                        </td>
                    </tr>
                    <tr>
                        <td style="padding:8px 22px 4px;">
                            <div style="border-top:1px solid #e2e8f0;padding-top:14px;font-family:Arial,Helvetica,sans-serif;font-size:14px;font-weight:700;color:#0f172a;">Workflow History</div>
                            <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin-top:12px;">
                                ${historyRowsHtml(p.history)}
                            </table>
                        </td>
                    </tr>
                    <tr>
                        <td style="padding:4px 22px 16px;">
                            <div style="border-top:1px solid #e2e8f0;padding-top:12px;">
                                ${documentRowsHtml(p.documents)}
                            </div>
                        </td>
                    </tr>
                    <tr>
                        <td style="padding:0 22px 22px;">
                            ${button}
                        </td>
                    </tr>
                </table>
            </td>
        </tr>
    </table>
</body>
</html>`;
}

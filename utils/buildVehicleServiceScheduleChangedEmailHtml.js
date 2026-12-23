/**
 * Letter sent to the assigned employee when the Vehicle Admin changes a saved schedule.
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

export function vehicleServiceScheduleChangedSubject(vehicle = '', vsr = '') {
    const name = String(vehicle || '').trim();
    const number = String(vsr || '').trim();
    if (name && number) return `Vehicle Service Schedule Changed – ${name} – ${number}`;
    if (number) return `Vehicle Service Schedule Changed – ${number}`;
    return 'Vehicle Service Schedule Changed';
}

export function buildVehicleServiceScheduleChangedEmailHtml(p = {}) {
    const employeeName = String(p.employeeName || 'Employee').trim() || 'Employee';
    const detailsUrl = String(p.detailsUrl || '').trim();
    const fallback = String(p.fallbackNoteHtml || '').trim();
    const documents = Array.isArray(p.documents) ? p.documents.filter((row) => row?.name || row?.url) : [];
    const documentHtml = documents.length
        ? documents
            .map((row) => {
                const name = esc(display(row.name));
                const href = String(row.url || '').trim();
                return href ? `<a href="${esc(href)}">${name}</a>` : name;
            })
            .join('<br/>')
        : '—';

    return `
        ${fallback}
        <div style="font-family:Segoe UI,sans-serif;color:#1e293b;line-height:1.6;max-width:640px;">
            <p>Dear ${esc(employeeName)},</p>
            <p>The service schedule for your assigned vehicle has been updated by the Vehicle Admin.</p>
            <p>Please follow the revised schedule below.</p>
            <p><strong>Vehicle Service Details</strong></p>
            <p>
                Vehicle Name: ${esc(display(p.vehicleName))}<br/>
                Vehicle Number: ${esc(display(p.vehicleNumber))}<br/>
                Service Number: ${esc(display(p.serviceNumber))}<br/>
                Asset Number: ${esc(display(p.assetNumber))}<br/>
                Service Type: ${esc(display(p.serviceType))}<br/>
                Requested By: ${esc(display(p.requestedBy))}<br/>
                Requested Date: ${esc(display(p.requestedDate))}
            </p>
            <p><strong>Problem Description:</strong><br/>${esc(display(p.problemDescription)).replace(/\n/g, '<br/>')}</p>
            <p><strong>Updated Service Schedule</strong></p>
            <table style="width:100%;border-collapse:collapse;margin:8px 0 16px;">
                <tr>
                    <th align="left" style="padding:8px;border-bottom:1px solid #e2e8f0;">Information</th>
                    <th align="left" style="padding:8px;border-bottom:1px solid #e2e8f0;">Previous Schedule</th>
                    <th align="left" style="padding:8px;border-bottom:1px solid #e2e8f0;">Revised Schedule</th>
                </tr>
                <tr>
                    <td style="padding:8px;border-bottom:1px solid #f1f5f9;">Garage Name</td>
                    <td style="padding:8px;border-bottom:1px solid #f1f5f9;">${esc(display(p.previousGarage))}</td>
                    <td style="padding:8px;border-bottom:1px solid #f1f5f9;">${esc(display(p.newGarage))}</td>
                </tr>
                <tr>
                    <td style="padding:8px;border-bottom:1px solid #f1f5f9;">Service Start</td>
                    <td style="padding:8px;border-bottom:1px solid #f1f5f9;">${esc(display(p.previousStart))}</td>
                    <td style="padding:8px;border-bottom:1px solid #f1f5f9;">${esc(display(p.newStart))}</td>
                </tr>
                <tr>
                    <td style="padding:8px;">Expected Completion</td>
                    <td style="padding:8px;">${esc(display(p.previousEnd))}</td>
                    <td style="padding:8px;">${esc(display(p.newEnd))}</td>
                </tr>
            </table>
            <p><strong>Updated Garage Information</strong></p>
            <ul>
                <li>Garage Location: ${esc(display(p.garageLocation))}</li>
                <li>Contact Person: ${esc(display(p.contactPerson))}</li>
                <li>Contact Number: ${esc(display(p.contactNumber))}</li>
                <li>Reason for Schedule Change: ${esc(display(p.reason))}</li>
                <li>Additional Instructions: ${esc(display(p.instructions))}</li>
                <li>Documents: ${documentHtml}</li>
            </ul>
            <p>Please proceed according to the revised schedule.</p>
            <p><strong>View Updated Service Schedule:</strong> <a href="${esc(detailsUrl)}">${esc(detailsUrl)}</a></p>
            <p>Regards,<br/>VERP – Vehicle Management System</p>
        </div>`;
}

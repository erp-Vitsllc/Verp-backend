/**
 * Vehicle service scheduled letter sent to the assigned employee
 * after Admin completes Schedule / Reschedule.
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

export function vehicleServiceScheduledSubject(serviceType, vehicle = '', vsr = '') {
    const type = String(serviceType || '').trim() || 'Service';
    const name = String(vehicle || '').trim();
    const number = String(vsr || '').trim();
    if (name && number) return `Vehicle Service Scheduled – ${name} – ${number}`;
    if (number) return `Vehicle Service Scheduled – ${number}`;
    return `Vehicle Service Scheduled – ${type}`;
}

export const VEHICLE_SERVICE_SCHEDULED_SUBJECT = 'Vehicle Service Scheduled';

/**
 * @param {object} p
 * @param {string} p.employeeName
 * @param {string} p.serviceType
 * @param {string} [p.vehicleName]
 * @param {string} [p.vehicleNumber]
 * @param {string} [p.serviceNumber]
 * @param {string} [p.assetNumber]
 * @param {string} [p.requestedBy]
 * @param {string} [p.requestedDate]
 * @param {string} [p.problemDescription]
 * @param {string} [p.garageName]
 * @param {string} [p.garageLocation]
 * @param {string} [p.mapLink]
 * @param {string} [p.contactPerson]
 * @param {string} [p.contactNumber]
 * @param {string} [p.serviceStartDate]
 * @param {string} [p.serviceStartTime]
 * @param {string} [p.serviceEndDate]
 * @param {string} [p.serviceEndTime]
 * @param {string} [p.instructions]
 * @param {Array<{name:string,url:string}>} [p.documents]
 * @param {string} [p.detailsUrl]
 * @param {string} [p.fallbackNoteHtml]
 */
export function buildVehicleServiceScheduledEmailHtml(p = {}) {
    const employeeName = String(p.employeeName || 'Employee').trim() || 'Employee';
    const serviceType = String(p.serviceType || 'Service').trim() || 'Service';
    const detailsUrl = String(p.detailsUrl || '').trim();
    const fallback = String(p.fallbackNoteHtml || '').trim();
    const mapLink = String(p.mapLink || '').trim();
    const documents = Array.isArray(p.documents) ? p.documents.filter((row) => row?.name || row?.url) : [];
    const documentHtml = documents.length
        ? documents
            .map((row) => {
                const name = esc(display(row.name));
                const href = String(row.url || '').trim();
                return href
                    ? `<a href="${esc(href)}">${name}</a>`
                    : name;
            })
            .join('<br/>')
        : '—';
    const mapHtml = mapLink
        ? `<a href="${esc(mapLink)}">${esc(mapLink)}</a>`
        : '—';

    return `
        ${fallback}
        <div style="font-family:Segoe UI,sans-serif;color:#1e293b;line-height:1.6;max-width:640px;">
            <p>Dear ${esc(employeeName)},</p>
            <p>Your assigned vehicle has been scheduled for <strong>${esc(serviceType)}</strong>.</p>
            <p>Please proceed with the vehicle service according to the following schedule.</p>
            <p><strong>Vehicle Service Details</strong></p>
            <p>
                Vehicle Name: ${esc(display(p.vehicleName))}<br/>
                Vehicle Number: ${esc(display(p.vehicleNumber))}<br/>
                Service Number: ${esc(display(p.serviceNumber))}<br/>
                Asset Number: ${esc(display(p.assetNumber))}<br/>
                Service Type: ${esc(serviceType)}<br/>
                Requested By: ${esc(display(p.requestedBy))}<br/>
                Requested Date: ${esc(display(p.requestedDate))}
            </p>
            <p><strong>Problem Description:</strong><br/>${esc(display(p.problemDescription)).replace(/\n/g, '<br/>')}</p>
            <p><strong>Service Schedule</strong></p>
            <ul>
                <li>Garage Name: ${esc(display(p.garageName))}</li>
                <li>Garage Location: ${esc(display(p.garageLocation))}</li>
                <li>Google Maps Location: ${mapHtml}</li>
                <li>Contact Person: ${esc(display(p.contactPerson))}</li>
                <li>Contact Number: ${esc(display(p.contactNumber))}</li>
                <li>Service Start Date: ${esc(display(p.serviceStartDate))}</li>
                <li>Service Start Time: ${esc(display(p.serviceStartTime))}</li>
                <li>Expected Completion Date: ${esc(display(p.serviceEndDate))}</li>
                <li>Expected Completion Time: ${esc(display(p.serviceEndTime))}</li>
            </ul>
            <p><strong>Additional Instructions</strong><br/>${esc(display(p.instructions)).replace(/\n/g, '<br/>')}</p>
            <p><strong>Documents to Submit</strong><br/>${documentHtml}</p>
            <p>Please ensure the vehicle is delivered to the garage as scheduled.</p>
            <p><strong>View Service Schedule:</strong> <a href="${esc(detailsUrl)}">${esc(detailsUrl)}</a></p>
            <p>Regards,<br/>VERP – Vehicle Management System</p>
        </div>`;
}

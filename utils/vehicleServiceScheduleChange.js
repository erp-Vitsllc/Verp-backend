/** Snapshot the live schedule so a later reschedule email can show previous and revised values. */

function text(value) {
    return String(value || '').trim();
}

export function vehicleServiceScheduleSnapshot(remark = {}) {
    return {
        garageName: text(remark.garageName || remark.vendorName),
        garageLocation: text(remark.garageLocation),
        garageMapLink: text(remark.garageMapLink),
        contactPerson: text(remark.garageContactPerson),
        contactNumber: text(remark.garageContact),
        startDate: text(remark.serviceStartDate || remark.scheduledServiceDate).slice(0, 10),
        startTime: text(remark.serviceStartTime),
        endDate: text(remark.serviceEndDate || remark.serviceWindowEndDate).slice(0, 10),
        endTime: text(remark.serviceEndTime),
        instructions: text(remark.serviceInstructions || remark.scheduleDescription),
    };
}

export function vehicleServiceScheduleAlreadySaved(remark = {}) {
    return Boolean(
        text(remark.garageSubmittedByName)
        || remark.garageSubmittedAt
        || text(remark.serviceScheduleCompletedAt)
        || text(remark.oilServiceScheduledAt)
        || ['submitted', 'resubmitted'].includes(text(remark.scheduleSubmitStatus).toLowerCase()),
    );
}

export function scheduleChangeReasonFromUpdates(serviceUpdates = {}) {
    const raw = serviceUpdates?.remark;
    let parsed = raw;
    if (typeof raw === 'string') {
        try {
            parsed = JSON.parse(raw);
        } catch {
            parsed = {};
        }
    }
    return text(parsed?.scheduleChangeReason || serviceUpdates?.scheduleChangeReason);
}

export function rememberPreviousVehicleServiceSchedule(targetRemark, previousRemark) {
    if (!targetRemark || !previousRemark) return false;
    if (!vehicleServiceScheduleAlreadySaved(previousRemark)) return false;
    targetRemark.previousSchedule = vehicleServiceScheduleSnapshot(previousRemark);
    const reason = text(targetRemark.scheduleChangeReason || previousRemark.scheduleChangeReason);
    if (reason) targetRemark.scheduleChangeReason = reason;
    return true;
}

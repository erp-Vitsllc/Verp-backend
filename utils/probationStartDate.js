function parseDate(value) {
    if (!value) return null;
    const d = new Date(value);
    return Number.isNaN(d.getTime()) ? null : d;
}

/** Probation / Permanent anchor — contract joining date, then date of joining. */
export function resolveProbationStartDate(employeeBasic = {}) {
    return parseDate(employeeBasic?.contractJoiningDate) || parseDate(employeeBasic?.dateOfJoining);
}

export function isProbationPeriodComplete(startDate, probationMonths = 6, today = new Date()) {
    const start = parseDate(startDate);
    if (!start) return null;

    const months = Number(probationMonths);
    if (!Number.isFinite(months) || months < 0) return null;

    start.setHours(0, 0, 0, 0);
    const end = new Date(start);
    end.setMonth(end.getMonth() + months);
    end.setHours(0, 0, 0, 0);

    const t = new Date(today);
    t.setHours(0, 0, 0, 0);
    return t.getTime() >= end.getTime();
}

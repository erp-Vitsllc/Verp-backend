const TIME_ZONE = "Asia/Dubai";

export function dubaiDateKey(value = new Date()) {
    const date = value instanceof Date ? value : new Date(value);
    if (Number.isNaN(date.getTime())) return "";
    return new Intl.DateTimeFormat("en-CA", {
        timeZone: TIME_ZONE,
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
    }).format(date);
}

export function dubaiDisplayDate(value = new Date()) {
    const date = value instanceof Date ? value : new Date(value);
    if (Number.isNaN(date.getTime())) return "";
    return new Intl.DateTimeFormat("en-GB", {
        timeZone: TIME_ZONE,
        weekday: "long",
        day: "2-digit",
        month: "long",
        year: "numeric",
    }).format(date);
}

export function dubaiShortDate(value) {
    if (!value) return "";
    const date = value instanceof Date ? value : new Date(value);
    if (Number.isNaN(date.getTime())) return "";
    return new Intl.DateTimeFormat("en-GB", {
        timeZone: TIME_ZONE,
        day: "2-digit",
        month: "short",
        year: "numeric",
    }).format(date);
}

function weekdayIndex(dateKey) {
    const [year, month, day] = String(dateKey || "").split("-").map(Number);
    if (!year || !month || !day) return -1;
    const utc = new Date(Date.UTC(year, month - 1, day, 12, 0, 0));
    const label = new Intl.DateTimeFormat("en-US", { timeZone: "UTC", weekday: "short" }).format(utc);
    return ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"].indexOf(label);
}

export function addDateKey(dateKey, days) {
    const [year, month, day] = String(dateKey || "").split("-").map(Number);
    const utc = new Date(Date.UTC(year, month - 1, day + days, 12, 0, 0));
    return utc.toISOString().slice(0, 10);
}

export function reportingWeek(todayKey) {
    const index = weekdayIndex(todayKey);
    const mondayOffset = index < 0 ? 0 : index;
    const monday = addDateKey(todayKey, -mondayOffset);
    return {
        monday,
        saturday: addDateKey(monday, 5),
        sunday: addDateKey(monday, 6),
    };
}

export function daysBetween(fromKey, toKey) {
    const from = Date.parse(`${fromKey}T12:00:00Z`);
    const to = Date.parse(`${toKey}T12:00:00Z`);
    if (Number.isNaN(from) || Number.isNaN(to)) return 0;
    return Math.round((to - from) / 86400000);
}

export function classifyPendingTask(dueKey, todayKey) {
    if (!dueKey) return "";
    if (dueKey < todayKey) return "overdue";
    if (dueKey === todayKey) return "dueToday";
    const tomorrow = addDateKey(todayKey, 1);
    if (dueKey === tomorrow) return "dueTomorrow";
    const week = reportingWeek(todayKey);
    if (dueKey > tomorrow && dueKey >= week.monday && dueKey <= week.saturday) return "remainingWeek";
    return "";
}

export function overdueDays(dueKey, todayKey) {
    if (!dueKey || !todayKey || dueKey >= todayKey) return 0;
    return daysBetween(dueKey, todayKey);
}

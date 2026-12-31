import {
    getCalendarPartsInTz,
    getScheduledEmailTimeZone,
    getZonedParts,
    zonedWallTimeToUtc,
} from "./scheduleDailyAtMidnight.js";

function nextRunAt(hour, minute, from = new Date(), timeZone = getScheduledEmailTimeZone()) {
    const today = getCalendarPartsInTz(from, timeZone);
    let runAt = zonedWallTimeToUtc(
        { year: today.year, month: today.month, day: today.day, hour, minute, second: 0 },
        timeZone,
    );
    if (runAt.getTime() <= from.getTime()) {
        const tomorrowProbe = new Date(Date.UTC(today.year, today.month - 1, today.day + 1, 12, 0, 0));
        const tomorrow = getCalendarPartsInTz(tomorrowProbe, timeZone);
        runAt = zonedWallTimeToUtc(
            { year: tomorrow.year, month: tomorrow.month, day: tomorrow.day, hour, minute, second: 0 },
            timeZone,
        );
    }
    return runAt;
}

/** Run `fn` every day at the given Asia/Dubai wall-clock time. */
export function scheduleDailyAtHour(fn, { name = "DailyHourJob", hour = 7, minute = 0, timeZone = getScheduledEmailTimeZone() } = {}) {
    let timeoutId = null;
    let cancelled = false;

    const arm = () => {
        if (cancelled) return;
        const runAt = nextRunAt(hour, minute, new Date(), timeZone);
        const delayMs = Math.max(1000, runAt.getTime() - Date.now());
        const clock = getZonedParts(runAt, timeZone);
        console.log(
            `[${name}] next run at ${runAt.toISOString()} (${timeZone} ${String(clock.hour).padStart(2, "0")}:${String(clock.minute).padStart(2, "0")}, in ${Math.round(delayMs / 1000)}s)`,
        );
        timeoutId = setTimeout(async () => {
            if (cancelled) return;
            try {
                await fn();
            } catch (error) {
                console.error(`[${name}] run failed:`, error?.message || error);
            }
            arm();
        }, delayMs);
    };

    arm();
    return () => {
        cancelled = true;
        if (timeoutId) clearTimeout(timeoutId);
    };
}

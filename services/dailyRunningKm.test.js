import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { dailyRunningKmByDate, runningKmSumForDeviceInRange } from './locatorSnapshotService.js';

function at(year, month, day, hours = 0, minutes = 0, seconds = 0, ms = 0) {
    return new Date(year, month - 1, day, hours, minutes, seconds, ms);
}

function row(meters, when, extra = {}) {
    return { odometer: meters, capturedAt: when, ...extra };
}

function monthDates(year, month, days) {
    return Array.from({ length: days }, (_, index) => {
        const day = String(index + 1).padStart(2, '0');
        return `${year}-${String(month).padStart(2, '0')}-${day}`;
    });
}

function dayBounds(date) {
    const [year, month, day] = date.split('-').map(Number);
    return {
        start: new Date(year, month - 1, day),
        end: new Date(year, month - 1, day + 1),
    };
}

function expectSameDays(rows, dates) {
    const actual = dailyRunningKmByDate(rows, dates);
    for (const date of dates) {
        const { start, end } = dayBounds(date);
        const expected = runningKmSumForDeviceInRange(rows, start, end) || 0;
        assert.equal(actual[date], expected, date);
    }
    return actual;
}

describe('daily running kilometers', () => {
    it('keeps the same daily totals as the per-day odometer walk', () => {
        const rows = [
            row(100_000, at(2026, 12, 1, 8)),
            row(150_000, at(2026, 12, 1, 18)),
            row(160_000, at(2026, 12, 2, 8)),
            row(170_000, at(2026, 12, 2, 12)),
            row(180_000, at(2026, 12, 3, 1)),
            row(190_000, at(2026, 12, 4, 10)),
        ];
        const days = expectSameDays(rows, monthDates(2026, 12, 4));
        assert.equal(days['2026-12-01'], 50);
        assert.equal(days['2026-12-02'], 20);
        assert.equal(days['2026-12-03'], 10);
        assert.equal(days['2026-12-04'], 0);
    });

    it('drops a jump above 600 km per day and keeps the next reading', () => {
        const rows = [
            row(10_000, at(2026, 12, 1, 8)),
            row(710_000, at(2026, 12, 1, 9)),
            row(720_000, at(2026, 12, 1, 10)),
        ];
        const days = expectSameDays(rows, ['2026-12-01']);
        assert.equal(days['2026-12-01'], 10);
    });

    it('uses total distance when the odometer is empty and ignores a zero reading', () => {
        const rows = [
            { odometer: 0, totalDistanceM: 5_000, capturedAt: at(2026, 12, 1, 9) },
            { odometer: 0, totalDistanceM: 0, capturedAt: at(2026, 12, 1, 10) },
            { odometer: 0, totalDistanceM: 8_000, capturedAt: at(2026, 12, 1, 11) },
        ];
        const days = expectSameDays(rows, ['2026-12-01']);
        assert.equal(days['2026-12-01'], 3);
    });

    it('matches a full month of minute samples', () => {
        const rows = [row(999_000, at(2026, 11, 30, 20))];
        let meters = 1_000_000;
        for (let day = 1; day <= 31; day += 1) {
            for (let minute = 0; minute < 24 * 60; minute += 1) {
                meters += minute % 17 === 0 ? 0 : 40;
                if (minute % 500 === 0) meters += 900_000;
                rows.push(row(meters, at(2026, 12, day, 0, minute)));
            }
        }
        expectSameDays(rows, monthDates(2026, 12, 31));
    });
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { momAgingDays, momCompletionIsDue } from './momRow.js';

test('aging is the days after the completion date, and a future date is 0', () => {
    assert.equal(momAgingDays('2026-11-28', '2026-11-30'), 2);
    assert.equal(momAgingDays('2026-11-30', '2026-11-30'), 0);
    assert.equal(momAgingDays('2026-12-02', '2026-11-30'), 0);
    assert.equal(momAgingDays('', '2026-11-30'), 0);
});

test('complete is enabled on the completion date and afterwards', () => {
    assert.equal(momCompletionIsDue('2026-11-30', '2026-11-30'), true);
    assert.equal(momCompletionIsDue('2026-11-28', '2026-11-30'), true);
    assert.equal(momCompletionIsDue('2026-12-01', '2026-11-30'), false);
    assert.equal(momCompletionIsDue('', '2026-11-30'), false);
});

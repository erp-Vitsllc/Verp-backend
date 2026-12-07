import test from 'node:test';
import assert from 'node:assert/strict';
import { addBoqPreparationCompleted, momAgingDays, momCompletionIsDue, momWasSubmitted, workflowMomRows } from './momRow.js';

test('aging is the days after the completion date, and a future date is 0', () => {
    assert.equal(momAgingDays('2026-11-28', '2026-11-30'), 2);
    assert.equal(momAgingDays('2026-11-30', '2026-11-30'), 0);
    assert.equal(momAgingDays('2026-12-02', '2026-11-30'), 0);
    assert.equal(momAgingDays('', '2026-11-30'), 0);
});

test('complete is allowed only after the MOM has been submitted once', () => {
    assert.equal(momWasSubmitted(''), false);
    assert.equal(momWasSubmitted('draft'), false);
    assert.equal(momWasSubmitted('pending'), true);
    assert.equal(momWasSubmitted('approved'), true);
    assert.equal(momWasSubmitted('rejected'), true);
});

test('a saved MOM stays off the workflow until it is submitted', () => {
    const draft = [{ id: 'draft', taskName: 'Draft task' }];
    const submitted = [{ id: 'live', taskName: 'Submitted task' }];
    assert.equal(workflowMomRows({ momReady: true, momStatus: '', mom: draft }), null);
    assert.deepEqual(workflowMomRows({ momReady: true, momStatus: 'approved', mom: submitted }), submitted);
    assert.deepEqual(workflowMomRows({
        momReady: true,
        momStatus: 'approved',
        mom: draft,
        momPublishedReady: true,
        momPublished: submitted,
    }), submitted);
});

test('actual BOQ add closes only after Add BOQ preparation is completed', () => {
    const open = { momStatus: 'approved', momReady: true, mom: [{ taskName: 'Add BOQ preparation', taskStatus: '' }] };
    const done = { momStatus: 'approved', momReady: true, mom: [{ taskName: 'Add BOQ preparation', taskStatus: 'completed' }] };
    assert.equal(addBoqPreparationCompleted(open), false);
    assert.equal(addBoqPreparationCompleted(done), true);
    assert.equal(addBoqPreparationCompleted({
        mom: [{ taskName: 'Add BOQ preparation', taskStatus: 'completed' }],
        momPublished: [{ taskName: 'Add BOQ preparation', taskStatus: '' }],
    }), true);
    assert.equal(addBoqPreparationCompleted({
        mom: [{ taskName: 'MR completion', taskStatus: 'completed' }],
        momPublished: [{ taskName: 'Add BOQ preparation', taskStatus: '' }],
    }), false);
});

test('complete is enabled on the completion date and afterwards', () => {
    assert.equal(momCompletionIsDue('2026-11-30', '2026-11-30'), true);
    assert.equal(momCompletionIsDue('2026-11-28', '2026-11-30'), true);
    assert.equal(momCompletionIsDue('2026-12-01', '2026-11-30'), false);
    assert.equal(momCompletionIsDue('', '2026-11-30'), false);
});

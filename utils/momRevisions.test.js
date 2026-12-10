import test from 'node:test';
import assert from 'node:assert/strict';
import { approvedMomBaseline, changedMomRows, nextRevisionNumber, revisionLabel } from './momRevisions.js';

const boq = {
    id: 'boq',
    taskName: 'Add BOQ preparation',
    assigneeId: 'a1',
    assigneeName: 'Raseel Muhammad',
    completionDate: '2026-12-10',
};

test('the first revision is MOM and the next one is MOM 2', () => {
    assert.equal(revisionLabel(1), 'MOM');
    assert.equal(revisionLabel(2), 'MOM 2');
    assert.equal(nextRevisionNumber([{ number: 1 }]), 2);
});

test('only an added or edited row is included in the next MOM', () => {
    const next = changedMomRows(
        [boq, { id: 'mr', taskName: 'MR completion', assigneeId: 'a2', assigneeName: 'Vishnu', completionDate: '2026-12-11' }],
        [
            boq,
            { id: 'mr', taskName: 'MR completion', assigneeId: 'a3', assigneeName: 'Nesmi', completionDate: '2026-12-11' },
            { id: 'site', taskName: 'Site visit', assigneeId: 'a4', assigneeName: 'Raseel Muhammad', completionDate: '2026-12-18' },
            { id: 'mom-lpo', taskName: 'LPO (Required)', assigneeId: 'a5', assigneeName: 'Accounts', completionDate: '' },
        ],
    );
    assert.deepEqual(next.map((row) => row.id), ['mr', 'site']);
});

test('an approved later revision replaces that row in the next comparison', () => {
    const baseline = approvedMomBaseline([
        { number: 1, status: 'approved', rows: [boq] },
        { number: 2, status: 'approved', rows: [{ ...boq, assigneeId: 'a9', assigneeName: 'Nesmi' }] },
        { number: 3, status: 'pending', rows: [{ id: 'draft', taskName: 'Draft', assigneeName: 'A' }] },
    ]);
    const changes = changedMomRows(baseline, [
        { ...boq, assigneeId: 'a9', assigneeName: 'Nesmi' },
        { id: 'extra', taskName: 'Extra', assigneeId: 'a1', assigneeName: 'Raseel Muhammad', completionDate: '2026-12-20' },
    ]);
    assert.deepEqual(changes.map((row) => row.taskName), ['Extra']);
});

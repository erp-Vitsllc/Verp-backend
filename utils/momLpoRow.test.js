import test from 'node:test';
import assert from 'node:assert/strict';
import { MOM_LPO_ROW_ID, buildMomLpoRow, placeMomLpoRow } from './momLpoRow.js';

test('a required LPO row is assigned to accounts and stays open while the task is open', () => {
    const row = buildMomLpoRow(
        { lpoMode: 'required', lpoFollowUp: 'accounts', confirmationDate: '2026-12-01' },
        { accountsId: 'acc', accountsName: 'Accounts Person' },
        false,
    );
    assert.equal(row.id, MOM_LPO_ROW_ID);
    assert.equal(row.taskName, 'LPO (Required)');
    assert.equal(row.assigneeId, 'acc');
    assert.equal(row.assigneeName, 'Accounts Person');
    assert.equal(row.completionDate, '');
    assert.equal(row.taskStatus, '');
});

test('a received LPO row uses the saved date and salesperson, and is completed when no task is open', () => {
    const row = buildMomLpoRow({
        lpoMode: 'received',
        lpoFollowUp: '',
        salespersonId: 'sp',
        salespersonName: 'Raseel Muhammad',
        lpos: [{ lpoDate: '2026-12-02' }],
    }, {}, null);
    assert.equal(row.taskName, 'LPO (Received)');
    assert.equal(row.assigneeId, 'sp');
    assert.equal(row.assigneeName, 'Raseel Muhammad');
    assert.equal(row.completionDate, '2026-12-02');
    assert.equal(row.taskStatus, 'completed');
    assert.equal(row.pendingWithName, 'Completed');
});

test('a not-required LPO row uses the salesperson and the confirmation date', () => {
    const row = buildMomLpoRow({
        lpoMode: 'not_required',
        lpoFollowUp: 'salesperson',
        salespersonId: 'sp',
        salespersonName: 'Sales Person',
        confirmationDate: '2026-12-03',
    }, {}, false);
    assert.equal(row.taskName, 'LPO (Not required)');
    assert.equal(row.assigneeId, 'sp');
    assert.equal(row.assigneeName, 'Sales Person');
    assert.equal(row.completionDate, '2026-12-03');
    assert.equal(row.taskStatus, '');
});

test('a finished task manager task completes the LPO row and keeps the LPO date', () => {
    const row = buildMomLpoRow({
        lpoMode: 'required',
        lpoFollowUp: 'accounts',
        lpos: [{ lpoDate: '2026-12-04' }],
    }, { accountsId: 'acc', accountsName: 'Accounts Person' }, true);
    assert.equal(row.taskStatus, 'completed');
    assert.equal(row.completionDate, '2026-12-04');
    assert.equal(row.assigneeName, 'Accounts Person');
});

test('the LPO row is added once, at the top, and a repeat leaves it unchanged', () => {
    const next = buildMomLpoRow(
        { lpoMode: 'required', lpoFollowUp: 'accounts' },
        { accountsId: 'acc', accountsName: 'Accounts Person' },
        false,
    );
    const first = placeMomLpoRow([{ id: 'boq', taskName: 'Add BOQ preparation' }], next);
    assert.equal(first.changed, true);
    assert.equal(first.rows[0].id, MOM_LPO_ROW_ID);
    assert.equal(first.rows[1].taskName, 'Add BOQ preparation');
    const again = placeMomLpoRow(first.rows, next);
    assert.equal(again.changed, false);
    assert.equal(again.rows.filter((row) => row.id === MOM_LPO_ROW_ID).length, 1);
});

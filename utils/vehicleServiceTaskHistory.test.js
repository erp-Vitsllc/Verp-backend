import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { buildActionTracks } from './taskActionTracks.js';
import { vehicleServiceAssignmentEvents } from './vehicleServiceTaskHistory.js';

function titles(steps) {
    return steps.map((step) => [step.title, step.status]);
}

describe('vehicle service task history', () => {
    it('lists every person who received the task, in order', () => {
        const events = vehicleServiceAssignmentEvents({
            currentAssignee: 'NESMI SHAMSUDEEN',
            history: [
                { action: 'approve', stage: 'pending_admin_officer', byName: 'NESMI SHAMSUDEEN', at: '2026-12-17T07:36:00.000Z', note: 'Approved' },
                { action: 'approve', stage: 'pending_hr', byName: 'Raseel Muhammad', at: '2026-12-17T07:44:00.000Z', note: 'HR approved' },
                { action: 'approve', stage: 'pending_accounts', byName: 'MOHAMMED RAMEES K A', at: '2026-12-17T07:50:00.000Z', note: 'Accounts approved' },
            ],
            activity: [
                { type: 'hr_approved', byName: 'Raseel Muhammad', at: '2026-12-17T07:44:20.000Z', note: 'HR approved schedule' },
            ],
        });
        const steps = buildActionTracks({
            requesterName: 'Raseel Muhammad',
            assigneeName: 'NESMI SHAMSUDEEN',
            status: 'In Progress',
            requestDate: '2026-12-17T07:25:00.000Z',
            history: events,
        });
        assert.deepEqual(titles(steps), [
            ['Requested by Raseel Muhammad', 'Completed'],
            ['Assigned to NESMI SHAMSUDEEN', 'Completed'],
            ['Accepted by NESMI SHAMSUDEEN', 'Accepted'],
            ['Assigned to Raseel Muhammad', 'Completed'],
            ['Accepted by Raseel Muhammad', 'Accepted'],
            ['Assigned to MOHAMMED RAMEES K A', 'Completed'],
            ['Accepted by MOHAMMED RAMEES K A', 'Accepted'],
            ['Assigned to NESMI SHAMSUDEEN', 'In Progress'],
        ]);
    });

    it('keeps a rejection and shows who received the task next', () => {
        const events = vehicleServiceAssignmentEvents({
            currentAssignee: 'NESMI SHAMSUDEEN',
            history: [
                { action: 'approve', stage: 'pending_hr', byName: 'Raseel Muhammad', at: '2026-12-17T07:44:00.000Z' },
                { action: 'reject', stage: 'pending_accounts', byName: 'MOHAMMED RAMEES K A', at: '2026-12-17T07:45:00.000Z', note: 'Need another quote' },
            ],
        });
        const steps = buildActionTracks({
            requesterName: 'Raseel Muhammad',
            assigneeName: 'NESMI SHAMSUDEEN',
            status: 'In Progress',
            history: events,
        });
        assert.equal(steps.some((step) => step.title === 'Rejected by MOHAMMED RAMEES K A'), true);
        assert.equal(steps.at(-1).title, 'Pending with NESMI SHAMSUDEEN');
        assert.equal(steps.at(-1).status, 'In Progress');
    });
});

import assert from 'node:assert/strict';
import test from 'node:test';
import {
    QUOTE_DRAFT,
    QUOTE_EXPIRED,
    QUOTE_NOT_APPROVED,
    QUOTE_OLDER_THAN_THREE_MONTHS,
    QUOTE_STATUS_BLOCKED,
    QUOTE_VOID_OR_DECLINED,
    quoteImportBlockReason,
} from './zohoService.js';

const today = '2026-11-28';

test('an approved, sent, accepted, or invoiced quote from the last 3 months can be added', () => {
    assert.equal(quoteImportBlockReason({ status: 'approved', date: '2026-08-28' }, today), '');
    assert.equal(quoteImportBlockReason({ status: 'Approved', date: '2026-11-01' }, today), '');
    assert.equal(quoteImportBlockReason({ status: 'sent', date: '2026-11-01' }, today), '');
    assert.equal(quoteImportBlockReason({ status: 'Sent', date: '2026-11-01' }, today), '');
    assert.equal(quoteImportBlockReason({ status: 'accepted', date: '2026-11-01' }, today), '');
    assert.equal(quoteImportBlockReason({ status: 'invoiced', date: '2026-11-01' }, today), '');
    assert.equal(quoteImportBlockReason({ status: 'partially_invoiced', date: '2026-11-01' }, today), '');
});

test('a draft, expired, closed, or unknown quote is blocked', () => {
    assert.equal(quoteImportBlockReason({ status: 'draft', date: '2026-11-01' }, today), QUOTE_DRAFT);
    assert.equal(quoteImportBlockReason({ status: 'Draft', date: '2026-11-01' }, today), QUOTE_DRAFT);
    assert.equal(quoteImportBlockReason({ status: 'expired', date: '2026-11-01' }, today), QUOTE_EXPIRED);
    assert.equal(quoteImportBlockReason({ status: 'declined', date: '2026-11-01' }, today), QUOTE_VOID_OR_DECLINED);
    assert.equal(quoteImportBlockReason({ status: 'void', date: '2026-11-01' }, today), QUOTE_VOID_OR_DECLINED);
    assert.equal(quoteImportBlockReason({ status: 'pending_approval', date: '2026-11-01' }, today), QUOTE_NOT_APPROVED);
    assert.equal(quoteImportBlockReason({ status: 'rejected', date: '2026-11-01' }, today), QUOTE_NOT_APPROVED);
    assert.equal(quoteImportBlockReason({ status: '', date: '2026-11-01' }, today), QUOTE_STATUS_BLOCKED);
});

test('an approved quote older than 3 months is blocked', () => {
    assert.equal(
        quoteImportBlockReason({ status: 'approved', date: '2026-08-27' }, today),
        QUOTE_OLDER_THAN_THREE_MONTHS,
    );
    assert.equal(
        quoteImportBlockReason({ status: 'approved', date: '' }, today),
        QUOTE_OLDER_THAN_THREE_MONTHS,
    );
});

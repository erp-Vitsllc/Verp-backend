import test from 'node:test';
import assert from 'node:assert/strict';
import {
    PURCHASE_APPROVAL_TYPE,
    purchaseApprovalLabel,
    purchaseApprovalPath,
    requiredRejectReason,
} from './purchaseApprovalKinds.js';

test('purchase approval labels and pages stay on the matching module', () => {
    assert.equal(PURCHASE_APPROVAL_TYPE, 'Purchase Approval');
    assert.equal(purchaseApprovalLabel('vendorContact'), 'Vendor contact');
    assert.equal(
        purchaseApprovalPath('category', { approvalId: 'abc' }),
        '/inventory/item-master?approvalId=abc',
    );
    assert.equal(
        purchaseApprovalPath('vendorContact', { parentId: 'vendor1', approvalId: 'abc' }),
        '/inventory/vendor-management/vendor1?approvalId=abc',
    );
    assert.equal(
        purchaseApprovalPath('customer', { approvalId: 'abc' }),
        '/CRM/Customer?approvalId=abc',
    );
    assert.equal(purchaseApprovalPath('delivery', { approvalId: 'do 1' }), '/inventory/delivery?approvalId=do%201');
});

test('rejecting a purchase approval requires a reason', () => {
    assert.equal(requiredRejectReason('  duplicate name  '), 'duplicate name');
    assert.throws(() => requiredRejectReason('   '), { message: 'A reject reason is required.' });
});

import test from 'node:test';
import assert from 'node:assert/strict';
import {
    mergeZohoLineIds,
    purchaseOrderChangedInZoho,
    rowsFromZoho,
    zohoSyncIssues,
} from './vendorLpoZohoSync.js';

function entry(rows, extra = {}) {
    return {
        zohoPurchaseOrderId: 'po-1',
        vendorName: 'ADM',
        lpoNo: 'PO-03932',
        lpoDate: '2026-08-12',
        reference: 'WO-26-010',
        deliveryDate: '2026-08-20',
        paymentTerms: 'Due On Receipt',
        paymentTermsDays: 0,
        rows,
        ...extra,
    };
}

function zoho(lines, extra = {}) {
    return {
        purchaseorder_number: 'PO-03932',
        date: '2026-08-12',
        reference_number: 'WO-26-010',
        delivery_date: '2026-08-20',
        payment_terms_label: 'Due on Receipt',
        payment_terms: 0,
        line_items: lines,
        ...extra,
    };
}

const lock = (quantity, extra = {}) => ({
    description: 'E Lock 300 LBS Single 300',
    quantity,
    rate: 100,
    line_item_id: 'z1',
    account_id: 'acc',
    tax_id: 'vat',
    ...extra,
});

test('an unchanged Zoho purchase order does not ask for a sync', () => {
    const saved = entry([{
        description: 'E Lock 300 LBS\nSingle 300',
        quantity: 5,
        unitPrice: 100,
        accountId: 'acc',
        taxId: 'vat',
    }]);
    assert.equal(purchaseOrderChangedInZoho(saved, zoho([lock(5)])), false);
});

test('a quantity edited in Zoho is a direct Zoho change', () => {
    const saved = entry([{ description: 'E Lock 300 LBS Single 300', quantity: 5, unitPrice: 100 }]);
    assert.equal(purchaseOrderChangedInZoho(saved, zoho([lock(8)])), true);
});

test('a line added or removed in Zoho is a direct Zoho change', () => {
    const saved = entry([{ description: 'E Lock 300 LBS Single 300', quantity: 5, unitPrice: 100 }]);
    assert.equal(purchaseOrderChangedInZoho(saved, zoho([
        lock(5),
        lock(1, { description: 'Cable', line_item_id: 'z2' }),
    ])), true);
    assert.equal(purchaseOrderChangedInZoho(saved, zoho([])), true);
});

test('line ids and an empty stored reference are not treated as a Zoho edit', () => {
    const saved = entry([{
        description: 'E Lock 300 LBS Single 300',
        quantity: '5',
        unitPrice: '100.00',
    }], { reference: '', deliveryDate: '' });
    assert.equal(purchaseOrderChangedInZoho(saved, zoho([lock(5, { line_item_id: 'new' })])), false);
});

test('a stored delivery date that Zoho changed is a direct Zoho change', () => {
    const saved = entry([{ description: 'E Lock 300 LBS Single 300', quantity: 5, unitPrice: 100 }]);
    assert.equal(purchaseOrderChangedInZoho(saved, zoho([lock(5)], { delivery_date: '2026-09-01' })), true);
});

test('a purchase order that is not in Zoho cannot sync', () => {
    assert.equal(purchaseOrderChangedInZoho({ zohoPurchaseOrderId: '', rows: [] }, zoho([lock(1)])), false);
});

test('sync rejects a Zoho item that is not on the material request', () => {
    const issues = zohoSyncIssues(
        [{ description: 'Cable', quantity: 1, lineItemId: 'z2' }],
        [{ description: 'E Lock 300 LBS Single 300', quantity: 5, sourceKey: 'boq:0:1' }],
    );
    assert.equal(issues.length, 1);
    assert.match(issues[0], /Cable is not on the material request/);
});

test('sync rejects a Zoho quantity above the material request', () => {
    const issues = zohoSyncIssues(
        [{ description: 'E Lock 300 LBS Single 300', quantity: 8, lineItemId: 'z1' }],
        [{ description: 'E Lock 300 LBS Single 300', quantity: 5, sourceKey: 'boq:0:1' }],
    );
    assert.equal(issues.length, 1);
    assert.match(issues[0], /quantity on Zoho is 8/);
    assert.match(issues[0], /only has 5/);
});

test('sync accepts a Zoho quantity that the material request still has', () => {
    const issues = zohoSyncIssues(
        [{ description: 'E Lock 300 LBS Single 300', quantity: 4, lineItemId: 'z1' }],
        [{ description: 'E Lock 300 LBS Single 300', quantity: 5, sourceKey: 'boq:0:1' }],
    );
    assert.deepEqual(issues, []);
});

test('a renamed Zoho line still counts against the material request line it came from', () => {
    const issues = zohoSyncIssues(
        [{ description: 'E Lock renamed', quantity: 5, lineItemId: 'z1' }],
        [{ description: 'E Lock 300 LBS Single 300', quantity: 5, sourceKey: 'boq:0:1' }],
        [{ description: 'E Lock 300 LBS Single 300', quantity: 5, lineItemId: 'z1', sourceKey: 'boq:0:1' }],
    );
    assert.deepEqual(issues, []);
    const tooMany = zohoSyncIssues(
        [{ description: 'E Lock renamed', quantity: 9, lineItemId: 'z1' }],
        [{ description: 'E Lock 300 LBS Single 300', quantity: 5, sourceKey: 'boq:0:1' }],
        [{ description: 'E Lock 300 LBS Single 300', quantity: 5, lineItemId: 'z1', sourceKey: 'boq:0:1' }],
    );
    assert.match(tooMany[0], /only has 5/);
});

test('synced rows keep the material request source and the Zoho line id', () => {
    const rows = rowsFromZoho(
        [{ description: 'E Lock 300 LBS Single 300', quantity: 4, unitPrice: 100, lineItemId: 'z1', accountId: 'acc' }],
        [{ description: 'E Lock 300 LBS Single 300', quantity: 5, sourceKey: 'boq:0:1', lineItemId: 'z1', mrTitle: 'MR-1' }],
        [{ description: 'E Lock 300 LBS Single 300', quantity: 5, sourceKey: 'boq:0:1', mrTitle: 'MR-1' }],
    );
    assert.equal(rows[0].sourceKey, 'boq:0:1');
    assert.equal(rows[0].lineItemId, 'z1');
    assert.equal(rows[0].quantity, 4);
    assert.equal(rows[0].mrTitle, 'MR-1');
});

test('new Zoho line ids are copied onto the rows the ERP sent', () => {
    const rows = mergeZohoLineIds(
        [{ description: 'E Lock 300 LBS Single 300', quantity: 5, sourceKey: 'boq:0:1' }],
        [{ description: 'E Lock 300 LBS Single 300', quantity: 5, lineItemId: 'z1' }],
    );
    assert.equal(rows[0].lineItemId, 'z1');
    assert.equal(rows[0].sourceKey, 'boq:0:1');
});

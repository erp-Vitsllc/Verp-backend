import test from 'node:test';
import assert from 'node:assert/strict';
import {
    buildToolsAssetEmailHtml,
    buildToolsAssetEmailSubject,
    buildToolsTransactionId,
    isToolsEmailAsset,
    toolsAssetsOnly,
} from './toolsAssetNotification.js';

test('tools email asset detection uses VEGA-ASSET ids', () => {
    assert.equal(isToolsEmailAsset({ assetId: 'VEGA-ASSET-214', name: 'Phone' }), true);
    assert.equal(isToolsEmailAsset({ assetId: 'VEGA-VHCL-001', plateNumber: 'A123' }), false);
});

test('individual and bulk share one template with a details table and count', () => {
    const html = buildToolsAssetEmailHtml({
        requestNumber: 'REQ-1',
        action: 'Return Asset',
        requester: { firstName: 'Asha', lastName: 'Khan' },
        performedBy: { firstName: 'Ravi', lastName: 'Nair' },
        date: new Date('2026-12-23T12:00:00Z'),
        status: 'Rejected',
        remarks: 'Return Asset request was rejected by authority.',
        assets: [
            { assetId: 'VEGA-ASSET-214', name: 'Samsung galaxy Note-9', status: 'Assigned' },
            { assetId: 'VEGA-ASSET-215', name: 'Laptop', status: 'Assigned' },
        ],
        link: 'https://erp.example/HRM/Asset',
    });
    assert.match(html, /VEGA DIGITAL/);
    assert.match(html, /Environment/);
    assert.match(html, /Request number/);
    assert.match(html, /REQ-1/);
    assert.match(html, /Return Asset/);
    assert.match(html, /Asha Khan/);
    assert.match(html, /Ravi Nair/);
    assert.match(html, /Rejected/);
    assert.match(html, /Total assets/);
    assert.match(html, />2</);
    assert.match(html, /VEGA-ASSET-214/);
    assert.match(html, /VEGA-ASSET-215/);
    assert.match(html, /Open in ERP/);
});

test('transaction id is stable for the same bulk set regardless of order', () => {
    const a = buildToolsTransactionId({
        action: 'Bulk Reassign',
        status: 'Pending',
        assets: [
            { _id: 'bbb', assetId: 'VEGA-ASSET-2' },
            { _id: 'aaa', assetId: 'VEGA-ASSET-1' },
        ],
    });
    const b = buildToolsTransactionId({
        action: 'Bulk Reassign',
        status: 'Pending',
        assets: [
            { _id: 'aaa', assetId: 'VEGA-ASSET-1' },
            { _id: 'bbb', assetId: 'VEGA-ASSET-2' },
        ],
    });
    assert.equal(a, b);
});

test('tools subjects say requested or done, then who did what to whom', () => {
    assert.equal(
        buildToolsAssetEmailSubject({
            action: 'Return Asset',
            status: 'Pending Approval',
            employeeName: 'NESMI NESMI',
            targetName: 'Asset Controller',
            assets: [
                { assetId: 'VEGA-ASSET-020' },
                { assetId: 'VEGA-ASSET-026' },
            ],
        }),
        'Requested NESMI NESMI Return Asset to Asset Controller — 2 assets',
    );
    assert.equal(
        buildToolsAssetEmailSubject({
            action: 'Assign Asset',
            status: 'Assigned',
            employeeName: 'Asset Controller',
            targetName: 'NESMI NESMI',
            assets: [{ assetId: 'VEGA-ASSET-020' }],
        }),
        'Done Asset Controller Assign Asset to NESMI NESMI — VEGA-ASSET-020',
    );
});

test('toolsAssetsOnly drops fleet rows', () => {
    const rows = toolsAssetsOnly([
        { assetId: 'VEGA-ASSET-1' },
        { assetId: 'VEGA-VHCL-9', plateNumber: 'DXB1' },
    ]);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].assetId, 'VEGA-ASSET-1');
});

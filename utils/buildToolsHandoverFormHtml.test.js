import test from 'node:test';
import assert from 'node:assert/strict';
import { buildToolsHandoverFormHtml } from './buildToolsHandoverFormHtml.js';

test('tools handover HTML uses the VEGA assignment form layout', () => {
    const html = buildToolsHandoverFormHtml(
        [
            {
                assetId: 'VEGA-ASSET-253',
                name: 'DELL LAPTOP',
                assetValue: 5950,
                quantity: 1,
                accessories: [
                    { name: 'Charger', accessoryId: 'VEGA-ASSET-253A', amount: 0, status: 'Attached' },
                    { name: 'Bag', accessoryId: 'VEGA-ASSET-253B', amount: 0, status: 'Attached' },
                ],
            },
        ],
        {
            assigneeName: 'AFSAL PONAKKUZHI ASARAF',
            employeeCode: 'VEGA-HR-00004',
            department: '',
            hodName: '',
            assignerName: 'Raseel Muhammad',
            handoverDate: new Date('2026-12-25T00:00:00Z'),
            showAssigneeSignature: false,
        },
    );

    assert.match(html, /Asset handover form/);
    assert.match(html, /Employee &amp; handover details|Employee & handover details/);
    assert.match(html, /AFSAL PONAKKUZHI ASARAF/);
    assert.match(html, /VEGA-ASSET-253/);
    assert.match(html, /Attached accessories/);
    assert.match(html, /TOTAL ASSET VALUE/);
    assert.match(html, /Signature pending/);
    assert.match(html, /Not recorded/);
    assert.match(html, /bulk-assignment-handover-pdf/);
});

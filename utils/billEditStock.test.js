import test from 'node:test';
import assert from 'node:assert/strict';
import { billEditStockBlocked } from './billEditStock.js';

function previous(onHand, oldQty, id = 'item-1') {
    return {
        totals: new Map([[id, oldQty]]),
        availableByItem: new Map([[id, onHand]]),
    };
}

function next(qty, id = 'item-1') {
    return new Map([[id, qty]]);
}

test('editing a bill counts on-hand stock plus the quantity still on the bill', () => {
    assert.equal(billEditStockBlocked(previous(0, 120), next(120)), false);
    assert.equal(billEditStockBlocked(previous(50, 120), next(120)), false);
    assert.equal(billEditStockBlocked(previous(50, 120), next(150)), false);
    assert.equal(billEditStockBlocked(previous(50, 120), next(80)), false);
    assert.equal(billEditStockBlocked(previous(50, 120), next(70)), false);
    assert.equal(billEditStockBlocked(previous(200, 120), next(0)), false);
});

test('a bill edit is blocked when it removes more than the stock still on hand', () => {
    assert.equal(billEditStockBlocked(previous(50, 120), next(69)), true);
    assert.equal(billEditStockBlocked(previous(0, 120), next(119)), true);
    assert.equal(billEditStockBlocked(previous(10, 120), next(0)), true);
    assert.equal(billEditStockBlocked(null, next(120)), true);
    assert.equal(billEditStockBlocked(previous(50, 120), null), true);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveGarageZohoPayableLines } from './syncVehicleGarageServiceToZoho.js';

test('Make Payment posts the invoice amount to the selected Chart of Accounts only', () => {
    const lines = resolveGarageZohoPayableLines(
        { value: 6000 },
        {
            payAccountId: 'vehicle-maintenance',
            payAccountName: 'Vehicle Maintenance 8207',
            invoiceAmount: 6000,
            garageBillAmount: 6000,
            billingTotalAmount: 6000,
            billingPayables: [
                {
                    partyType: 'company',
                    payAccountId: 'vehicle-maintenance',
                    amount: 3000,
                },
                {
                    partyType: 'employee',
                    employeeId: 'emp-1',
                    payAccountId: 'salary-payable-akash',
                    amount: 1000,
                },
                {
                    partyType: 'employee',
                    employeeId: 'emp-2',
                    payAccountId: 'salary-payable-raseel',
                    amount: 1000,
                },
                {
                    partyType: 'employee',
                    employeeId: 'emp-3',
                    payAccountId: 'salary-payable-vishnu',
                    amount: 1000,
                },
            ],
        },
    );

    assert.equal(lines.length, 1);
    assert.equal(lines[0].accountId, 'vehicle-maintenance');
    assert.equal(lines[0].amount, 6000);
    assert.equal(lines[0].name, 'Vehicle Maintenance 8207');
});

test('Accident bill cards keep their own amount on the selected Chart of Accounts', () => {
    const lines = resolveGarageZohoPayableLines(
        { value: 1234 },
        {
            payAccountId: 'vehicle-maintenance',
            payAccountName: 'Vehicle Maintenance 8207',
            billingTotalAmount: 200,
            garageBillAmount: 200,
            invoiceAmount: 1234,
            billingPayables: [
                { partyType: 'employee', payAccountId: 'salary-payable-adarsh', amount: 97 },
                { partyType: 'company', payAccountId: 'vehicle-maintenance', amount: 103 },
            ],
        },
    );

    assert.equal(lines.length, 1);
    assert.equal(lines[0].accountId, 'vehicle-maintenance');
    assert.equal(lines[0].amount, 200);
});

test('Legacy payable-from rows still work when no payment-card account is selected', () => {
    const lines = resolveGarageZohoPayableLines(
        { value: 1500 },
        {
            billingPayables: [
                { payAccountId: 'acct-a', amount: 1000, payableTo: 'Account A' },
                { payAccountId: 'acct-b', amount: 500, payableTo: 'Account B' },
            ],
        },
    );

    assert.equal(lines.length, 2);
    assert.equal(lines[0].accountId, 'acct-a');
    assert.equal(lines[1].amount, 500);
});

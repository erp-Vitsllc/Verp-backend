import test from 'node:test';
import assert from 'node:assert/strict';
import { isUtilityTypePaymentNotice } from './utilityReminderTask.js';
import {
    collectUnpaidUtilityTypeMonths,
    dueUnpaidBillMonths,
    entryMonthHasUnpaidBill,
    simCreatedBeforeBillMonth,
    unpaidMonthsSinceSimCreated,
    entryMonthBillNotCreated,
    utilityTypeNoticeId,
    utilityTypePaymentMessage,
    utilityVendorUnpaidMessage,
    previousCalendarMonthKey,
    previousMonthPayReminderDue,
    utilityMonthBillIsInZoho,
    utilityMonthBillIsSettled,
} from './processUtilityBillPaymentDayReminders.js';

test('a month with no bill is not settled', () => {
    assert.equal(utilityMonthBillIsSettled([]), false);
});

test('not updated or prepaid months are not taken', () => {
    assert.equal(entryMonthHasUnpaidBill([]), false);
    assert.equal(entryMonthHasUnpaidBill([{ status: 'Paid', amount: 50 }]), false);
    assert.equal(
        entryMonthHasUnpaidBill([{ status: 'Approved', amount: 50, zohoBillStatus: 'paid' }]),
        false,
    );
    assert.equal(entryMonthHasUnpaidBill([{ status: 'Approved', amount: 50 }]), true);
    const rows = collectUnpaidUtilityTypeMonths([
        {
            utilityType: 'SIM cards',
            months: ['2026-07', '2026-08', '2026-09'],
            settledMonths: ['2026-07', '2026-08', '2026-09'],
        },
    ]);
    assert.deepEqual(rows[0].unpaid, []);
});

test('a saved bill of 0 is not paid, so the reminder stays open', () => {
    assert.equal(
        utilityMonthBillIsSettled([{ status: 'Approved', amount: 0 }]),
        false,
    );
    assert.equal(utilityMonthBillIsSettled([{ status: 'Pending', amount: 0 }]), false);
});

test('unpaid months through the previous month are the ones Accounts is notified for', () => {
    assert.deepEqual(dueUnpaidBillMonths('2026-07', 2026, 11), [
        '2026-07',
        '2026-08',
        '2026-09',
        '2026-10',
    ]);
    assert.deepEqual(dueUnpaidBillMonths('2026-11', 2026, 11), []);
    assert.deepEqual(dueUnpaidBillMonths('2026-10', 2026, 11), ['2026-10']);
});

test('only the utility-type bell is a task, not each SIM or account', () => {
    assert.equal(
        isUtilityTypePaymentNotice({
            requestType: 'Utility Bill Payment Reminder',
            extra3: JSON.stringify({ entryId: 'utility-type:internet bills', utilityTypeNotice: true }),
        }),
        true,
    );
    assert.equal(
        isUtilityTypePaymentNotice({
            requestType: 'Utility Bill Payment Reminder',
            extra3: JSON.stringify({ entryId: '507f1f77bcf86cd799439011' }),
        }),
        false,
    );
});

test('please pay the bill is only when the bill was not created', () => {
    assert.equal(entryMonthBillNotCreated([]), true);
    assert.equal(entryMonthBillNotCreated([{ status: 'Rejected', amount: 50 }]), true);
    assert.equal(entryMonthBillNotCreated([{ status: 'Approved', amount: 108.87 }]), false);
    assert.equal(entryMonthBillNotCreated([{ status: 'Paid', amount: 50 }]), false);
    assert.equal(
        entryMonthBillNotCreated([{ status: 'Approved', amount: 108.87, zohoBillStatus: 'open' }]),
        false,
    );
});

test('an unpaid vendor payment is separate from a missing bill', () => {
    const createdUnpaid = [{ status: 'Approved', amount: 108.87, zohoBillStatus: 'open' }];
    assert.equal(entryMonthHasUnpaidBill(createdUnpaid), true);
    assert.equal(entryMonthBillNotCreated(createdUnpaid), false);
    assert.equal(entryMonthHasUnpaidBill([]), false);
    assert.equal(
        utilityVendorUnpaidMessage('SIM cards', '2026-07'),
        'July vendor payment — SIM cards, vendor payment not paid',
    );
    assert.equal(utilityTypeNoticeId('SIM cards', 'vendor-unpaid'), 'utility-type:sim cards:vendor-unpaid');
    assert.notEqual(utilityTypeNoticeId('SIM cards', 'vendor-unpaid'), utilityTypeNoticeId('SIM cards'));
});

test('the 1st notice is one per utility, not one per SIM number', () => {
    assert.equal(utilityTypeNoticeId('SIM cards'), 'utility-type:sim cards');
    assert.equal(utilityTypeNoticeId('SIM cards'), utilityTypeNoticeId('sim cards'));
    assert.equal(
        utilityTypePaymentMessage('Internet Bills', '2026-10'),
        'October bill payment — Internet Bills, please pay the bill',
    );
    assert.match(utilityTypePaymentMessage('SIM cards', '2026-10'), /October/);
    assert.doesNotMatch(utilityTypePaymentMessage('SIM cards', '2026-10'), /050/);
});

test('a paid later month does not hide an older unpaid month', () => {
    const rows = collectUnpaidUtilityTypeMonths([
        {
            utilityType: 'SIM cards',
            months: ['2026-07', '2026-08', '2026-09', '2026-10'],
            settledMonths: new Set(['2026-10']),
        },
    ]);
    assert.deepEqual(rows, [
        {
            utilityType: 'SIM cards',
            unpaid: ['2026-07', '2026-08', '2026-09'],
            checked: ['2026-07', '2026-08', '2026-09', '2026-10'],
        },
    ]);
});

test('one notice per utility type even when several SIMs share the month', () => {
    const rows = collectUnpaidUtilityTypeMonths([
        {
            utilityType: 'SIM cards',
            months: ['2026-09'],
            settledMonths: ['2026-09'],
        },
        {
            utilityType: 'sim cards',
            months: ['2026-08', '2026-09'],
            settledMonths: [],
        },
    ]);
    assert.equal(rows.length, 1);
    assert.deepEqual(rows[0].unpaid, ['2026-08', '2026-09']);
});

test('a newly added SIM is not checked for months before it existed', () => {
    assert.equal(simCreatedBeforeBillMonth('2026-11', '2026-10'), false);
    assert.equal(simCreatedBeforeBillMonth('2026-11', '2026-11'), false);
    assert.equal(simCreatedBeforeBillMonth('2026-07', '2026-07'), false);
    assert.equal(simCreatedBeforeBillMonth('2026-07', '2026-08'), true);
    assert.deepEqual(unpaidMonthsSinceSimCreated('2026-11', 2026, 11), []);
    assert.deepEqual(unpaidMonthsSinceSimCreated('2026-10', 2026, 11), []);
    assert.deepEqual(unpaidMonthsSinceSimCreated('2026-07', 2026, 11), [
        '2026-08',
        '2026-09',
        '2026-10',
    ]);
});

test('a real unpaid bill with no Zoho link stays open', () => {
    assert.equal(
        utilityMonthBillIsSettled([{ status: 'Approved', amount: 108.87 }]),
        false,
    );
});

test('a paid bill is settled; a Zoho upload that is still open is not', () => {
    assert.equal(utilityMonthBillIsSettled([{ status: 'Paid', amount: 50 }]), true);
    assert.equal(
        utilityMonthBillIsSettled([
            { status: 'Approved', amount: 50, zohoBillId: 'zb-1', zohoBillStatus: 'open' },
        ]),
        false,
    );
    assert.equal(
        utilityMonthBillIsSettled([
            { status: 'Approved', amount: 50, zohoBillId: 'zb-1', zohoBillStatus: 'paid' },
        ]),
        true,
    );
});

test('the 1st notifies Accounts for the previous month by name', () => {
    assert.equal(previousCalendarMonthKey(2026, 11), '2026-10');
    assert.equal(previousCalendarMonthKey(2026, 1), '2025-12');
    assert.deepEqual(
        previousMonthPayReminderDue('2026-10', { year: 2026, month: 11, day: 1, alreadySent: false }),
        { open: true, send: true },
    );
    assert.deepEqual(
        previousMonthPayReminderDue('2026-10', { year: 2026, month: 11, day: 7, alreadySent: false }),
        { open: true, send: true },
    );
    assert.deepEqual(
        previousMonthPayReminderDue('2026-10', { year: 2026, month: 11, day: 7, alreadySent: true }),
        { open: true, send: false },
    );
    assert.deepEqual(
        previousMonthPayReminderDue('2026-11', { year: 2026, month: 11, day: 1, alreadySent: false }),
        { open: false, send: false },
    );
});

test('a Zoho-linked bill is the gate for the accounts task', () => {
    assert.equal(utilityMonthBillIsInZoho([{ status: 'Approved', amount: 50 }]), false);
    assert.equal(
        utilityMonthBillIsInZoho([{ status: 'Approved', amount: 50, zohoBillId: 'zb-1' }]),
        true,
    );
});

test('a rejected zero bill does not settle the month', () => {
    assert.equal(
        utilityMonthBillIsSettled([{ status: 'Rejected', amount: 0 }]),
        false,
    );
});

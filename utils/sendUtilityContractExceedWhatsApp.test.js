import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
    billContractExceeded,
    buildUtilityExceedWhatsAppText,
    exceedNoticeEmployeeId,
    utilityExceedTemplateParams,
} from './sendUtilityContractExceedWhatsApp.js';

describe('utility contract exceed WhatsApp', () => {
    it('is only when a contract exists and the bill is higher', () => {
        assert.equal(billContractExceeded({ monthlyRental: 50, amount: 80 }), true);
        assert.equal(billContractExceeded({ contractAmount: 50, actualAmount: 50 }), false);
        assert.equal(billContractExceeded({ monthlyRental: 50, amount: 40 }), false);
        assert.equal(billContractExceeded({ monthlyRental: 0, amount: 80 }), false);
    });

    it('uses the employee assigned to the number', () => {
        const bill = { payByEmployeeId: 'VEGA-HR-00002' };
        const entry = { assignedToType: 'Employee', assignedToId: 'VEGA-HR-00018' };
        assert.equal(exceedNoticeEmployeeId(bill, entry), 'VEGA-HR-00018');
        assert.equal(exceedNoticeEmployeeId(bill, { assignedToType: 'Company' }), 'VEGA-HR-00002');
        assert.equal(
            exceedNoticeEmployeeId(
                { zohoLineItems: [{ payByEmployeeId: 'VEGA-HR-00035' }] },
                null,
            ),
            'VEGA-HR-00035',
        );
    });

    it('tells that employee the number went over the contract', () => {
        const bill = {
            accountNo: '0505039841',
            utilityType: 'SIM cards',
            provider: 'Etisalat',
            billMonth: '2026-11',
            monthlyRental: 50,
            amount: 80,
        };
        assert.equal(
            buildUtilityExceedWhatsAppText(bill),
            'You used more than the contract amount for number 0505039841 (SIM cards, Etisalat, November 2026). Contract AED 50.00, bill AED 80.00. Please check it.',
        );
        assert.deepEqual(utilityExceedTemplateParams(bill), [
            '0505039841 (SIM cards, Etisalat, November 2026)',
            'AED 50.00',
            'AED 80.00',
        ]);
    });
});

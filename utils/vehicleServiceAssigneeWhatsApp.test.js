import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
    scheduledServiceMapQuery,
    scheduledServiceWhatsAppParams,
    scheduledTemplateUsesNewDetails,
} from './vehicleServiceAssigneeWhatsApp.js';

describe('Scheduled service WhatsApp details', () => {
    it('fills the new template blanks in Meta order', () => {
        assert.deepEqual(
            scheduledServiceWhatsAppParams({
                employeeName: 'Melvin Shijo Tharsis',
                plate: 'Dubai V 40394',
                vehicleName: 'Yaris',
                serviceType: 'Mechanical Work',
                remark: {
                    garageLocation: '5a Street Dubai',
                    garageName: 'AL Qamarain Garage',
                    garageContactPerson: 'Raseel',
                    garageContact: '0555907064',
                },
            }),
            [
                'Melvin Shijo Tharsis',
                'Dubai V 40394',
                'Yaris',
                'Mechanical Work',
                '5a Street Dubai',
                'AL Qamarain Garage',
                'Raseel 0555907064',
                'N/A',
            ],
        );
    });

    it('marks the attachment as Attached when a schedule file is stored', () => {
        const params = scheduledServiceWhatsAppParams({
            employeeName: 'Melvin',
            plate: 'Dubai V 40394',
            vehicleName: 'Yaris',
            serviceType: 'Mechanical Work',
            remark: { garageAttachmentUrl: 'asset-services/quote.pdf' },
        });
        assert.equal(params[7], 'Attached');
    });

    it('uses the place name for the Open map button', () => {
        assert.equal(
            scheduledServiceMapQuery({
                garageLocation: '5a Street Dubai',
                garageMapLink: 'https://www.google.com/maps/search/?api=1&query=5a%20Street%20Dubai',
            }),
            '5a Street Dubai',
        );
    });

    it('switches to the new details only when the live template has 8 blanks', () => {
        assert.equal(scheduledTemplateUsesNewDetails({ bodyParamCount: 4 }), false);
        assert.equal(scheduledTemplateUsesNewDetails({ bodyParamCount: 8 }), true);
    });
});

import { assertServiceKmReading } from './utils/vehicleServiceKmReading.js';

const asset = { currentKilometer: 62502.3 };
const service = { currentKm: 62470 };

for (const reading of [62470, 62501.8, 62600, '']) {
    try {
        const remark = { serviceKmReading: reading };
        assertServiceKmReading(asset, remark, service);
        console.log('ok', reading);
    } catch (error) {
        console.log('fail', reading, error.message);
    }
}

export function assertServiceKmReading(asset, remark = {}, service = null) {
    const raw = remark.serviceKmReading;
    const reading = Number(raw);
    if (raw == null || String(raw).trim() === '' || !Number.isFinite(reading) || reading < 0) {
        throw new Error('KM reading during service is required.');
    }
    const previousKm = Number(service?.currentKm);
    if (Number.isFinite(previousKm) && previousKm >= 0 && reading <= previousKm) {
        throw new Error(`KM reading during service must be greater than ${previousKm} km.`);
    }
    const vehicleKm = Number(asset?.currentKilometer ?? asset?.locator?.currentKilometer);
    if (Number.isFinite(vehicleKm) && reading > vehicleKm) {
        throw new Error('Update your GPS before complete this service');
    }
    remark.serviceKmReading = reading;
    remark.currentKm = reading;
    return reading;
}

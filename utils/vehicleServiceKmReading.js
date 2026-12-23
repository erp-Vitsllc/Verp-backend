export function assertServiceKmReading(asset, remark = {}, service = null) {
    const raw = remark.serviceKmReading;
    const reading = Number(raw);
    if (raw == null || String(raw).trim() === '' || !Number.isFinite(reading) || reading < 0) {
        throw new Error('KM reading during service is required.');
    }
    const vehicleKm = Number(asset?.currentKilometer ?? asset?.locator?.currentKilometer);
    if (Number.isFinite(vehicleKm) && reading > vehicleKm) {
        throw new Error('Update locator first');
    }
    remark.serviceKmReading = reading;
    remark.currentKm = reading;
    return reading;
}

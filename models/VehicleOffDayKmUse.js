import mongoose from 'mongoose';

/** How a weekend or holiday kilometer day was classified by the project coordinator. */
const vehicleOffDayKmUseSchema = new mongoose.Schema(
    {
        vehicleId: { type: mongoose.Schema.Types.ObjectId, ref: 'AssetItem', required: true, index: true },
        date: { type: String, required: true, trim: true },
        plate: { type: String, default: '', trim: true },
        employeeId: { type: String, default: '', trim: true },
        employeeName: { type: String, default: '', trim: true },
        km: { type: Number, default: 0 },
        kind: { type: String, default: '', trim: true },
        useType: { type: String, enum: ['company', 'personal'], required: true },
        siteName: { type: String, default: '', trim: true },
        reason: { type: String, default: '', trim: true },
        personalKind: { type: String, enum: ['', 'informed', 'uninformed'], default: '' },
        billName: { type: String, default: '', trim: true },
        billUrl: { type: String, default: '' },
        billPublicId: { type: String, default: '' },
        fineConfirmed: { type: Boolean, default: false },
        fineId: { type: mongoose.Schema.Types.ObjectId, ref: 'Fine', default: null },
        fineNumber: { type: String, default: '', trim: true },
        submittedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'EmployeeBasic', default: null },
        submittedByName: { type: String, default: '', trim: true },
    },
    { timestamps: true },
);

vehicleOffDayKmUseSchema.index({ vehicleId: 1, date: 1 }, { unique: true });

export default mongoose.model('VehicleOffDayKmUse', vehicleOffDayKmUseSchema);

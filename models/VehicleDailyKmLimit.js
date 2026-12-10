import mongoose from 'mongoose';

/** Daily kilometer allowance for one fleet vehicle. Days above this count as excess. */
const vehicleDailyKmLimitSchema = new mongoose.Schema(
    {
        vehicleId: {
            type: mongoose.Schema.Types.ObjectId,
            ref: 'AssetItem',
            required: true,
            unique: true,
            index: true,
        },
        plate: { type: String, default: '', trim: true },
        employeeId: { type: String, default: '', trim: true },
        employeeName: { type: String, default: '', trim: true },
        limitValue: { type: Number, required: true },
        updatedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    },
    { timestamps: true },
);

export default mongoose.model('VehicleDailyKmLimit', vehicleDailyKmLimitSchema);

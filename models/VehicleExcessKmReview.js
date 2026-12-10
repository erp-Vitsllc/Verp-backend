import mongoose from 'mongoose';

/** Admin officer's reason for one vehicle day that went over its kilometer limit. HR approves or rejects it. */
const vehicleExcessKmReviewSchema = new mongoose.Schema(
    {
        vehicleId: { type: mongoose.Schema.Types.ObjectId, ref: 'AssetItem', required: true, index: true },
        date: { type: String, required: true, trim: true },
        plate: { type: String, default: '', trim: true },
        employeeName: { type: String, default: '', trim: true },
        km: { type: Number, default: 0 },
        limitValue: { type: Number, default: 0 },
        excess: { type: Number, default: 0 },
        reason: { type: String, default: '', trim: true },
        status: { type: String, enum: ['Pending', 'Approved', 'Rejected'], default: 'Pending' },
        submitCount: { type: Number, default: 1 },
        submittedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'EmployeeBasic', default: null },
        submittedByName: { type: String, default: '', trim: true },
        hrEmployeeId: { type: mongoose.Schema.Types.ObjectId, ref: 'EmployeeBasic', default: null },
        hrName: { type: String, default: '', trim: true },
        hrNote: { type: String, default: '', trim: true },
        dashboardActionId: { type: mongoose.Schema.Types.ObjectId, ref: 'DashboardAction', default: null },
        taskId: { type: mongoose.Schema.Types.ObjectId, ref: 'TaskManagerTask', default: null },
    },
    { timestamps: true },
);

vehicleExcessKmReviewSchema.index({ vehicleId: 1, date: 1 }, { unique: true });

export default mongoose.model('VehicleExcessKmReview', vehicleExcessKmReviewSchema);

import mongoose from 'mongoose';

const purchaseApprovalSchema = new mongoose.Schema(
    {
        kind: { type: String, required: true, trim: true },
        title: { type: String, default: '', trim: true },
        detail: { type: String, default: '', trim: true },
        parentId: { type: String, default: '', trim: true },
        payload: { type: mongoose.Schema.Types.Mixed, required: true },
        requestedByUserId: { type: String, default: '', trim: true },
        requestedByName: { type: String, default: '', trim: true },
        status: { type: String, enum: ['pending'], default: 'pending' },
    },
    { timestamps: true },
);

purchaseApprovalSchema.index({ status: 1, kind: 1, createdAt: -1 });

export default mongoose.model('PurchaseApproval', purchaseApprovalSchema);

import mongoose from 'mongoose';

const itemCategorySchema = new mongoose.Schema(
    {
        name: { type: String, required: true, trim: true },
        nameKey: { type: String, required: true, unique: true },
        imageData: { type: String, default: '' },
        imageName: { type: String, default: '' },
        approvalStatus: { type: String, enum: ['active', 'pending'], default: 'active' },
        requestedByUserId: { type: String, default: '' },
        requestedByName: { type: String, default: '' },
        approvedSnapshot: { type: mongoose.Schema.Types.Mixed, default: null },
    },
    { timestamps: true },
);

export default mongoose.model('InventoryItemCategory', itemCategorySchema);

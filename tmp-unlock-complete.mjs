import dotenv from 'dotenv';
import mongoose from 'mongoose';
import fs from 'fs';

dotenv.config();
await mongoose.connect(process.env.MONGO_URI);

const vehicleId = new mongoose.Types.ObjectId('6a427e0a708f21d13937c9d9');
const serviceId = '6a75acb821d594d93dbe1580';
const mode = process.argv[2] || 'backup';
const backupPath = new URL('./tmp-vsr016-backup.json', import.meta.url);

const col = mongoose.connection.collection('assetitems');
const asset = await col.findOne({ _id: vehicleId });
const service = (asset.services || []).find((s) => String(s._id) === serviceId);
if (!service) throw new Error('service not found');

if (mode === 'backup' || mode === 'unlock') {
    const backup = {
        remark: service.remark,
        workflowSnapshot: service.workflowSnapshot,
        activeServiceWorkflow: asset.activeServiceWorkflow,
    };
    fs.writeFileSync(backupPath, JSON.stringify(backup, null, 2));
}

if (mode === 'unlock') {
    const remark = JSON.parse(service.remark || '{}');
    remark.workflowStage = 'scheduled_service';
    remark.vehicleServiceCompleted = '';
    remark.vehicleServiceCompletedAt = '';
    remark.billingStatus = '';
    remark.newConditionImages = [];
    remark.serviceKmReading = '';
    const snap = { ...(service.workflowSnapshot || {}), stage: 'scheduled_service' };
    const active = { ...(asset.activeServiceWorkflow || {}), stage: 'scheduled_service' };
    await col.updateOne(
        { _id: vehicleId, 'services._id': service._id },
        {
            $set: {
                'services.$.remark': JSON.stringify(remark),
                'services.$.workflowSnapshot': snap,
                activeServiceWorkflow: active,
            },
        },
    );
    console.log('unlocked');
}

if (mode === 'restore') {
    const backup = JSON.parse(fs.readFileSync(backupPath, 'utf8'));
    await col.updateOne(
        { _id: vehicleId, 'services._id': service._id },
        {
            $set: {
                'services.$.remark': backup.remark,
                'services.$.workflowSnapshot': backup.workflowSnapshot,
                activeServiceWorkflow: backup.activeServiceWorkflow,
            },
        },
    );
    console.log('restored');
}

await mongoose.disconnect();

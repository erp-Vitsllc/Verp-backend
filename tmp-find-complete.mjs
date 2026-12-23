import dotenv from 'dotenv';
import mongoose from 'mongoose';

dotenv.config();
await mongoose.connect(process.env.MONGO_URI);

const ids = [
    ['6a4e250d07f3e2578073aa34', '6a71c8652d69c255797ecba3'],
    ['6a4e250d07f3e2578073aa34', '6a71c8a12d69c255797ed121'],
    ['6a427e0a708f21d13937c9d9', '6a83fa38b68fce9afa642f35'],
    ['6a4f9897399bd2b51278cc51', '6a73355d4a093ee0792f3412'],
    ['6a427e0a708f21d13937c9d9', '6a75acb821d594d93dbe1580'],
];

for (const [vehicleId, serviceId] of ids) {
    const asset = await mongoose.connection.collection('assetitems').findOne(
        { _id: new mongoose.Types.ObjectId(vehicleId) },
        { projection: { assetId: 1, currentKilometer: 1, activeServiceWorkflow: 1, services: 1 } },
    );
    const service = (asset.services || []).find((s) => String(s._id) === serviceId);
    let remark = {};
    try { remark = JSON.parse(service.remark || '{}'); } catch {}
    console.log(JSON.stringify({
        assetId: asset.assetId,
        no: service.serviceReqNo,
        type: service.serviceType,
        startKm: service.currentKm,
        vehicleKm: asset.currentKilometer,
        snap: service.workflowSnapshot,
        remarkKeys: Object.keys(remark),
        workflowStage: remark.workflowStage,
        completed: remark.vehicleServiceCompleted,
        completedAt: remark.vehicleServiceCompletedAt,
        scheduled: remark.scheduledServiceDate || remark.serviceScheduledDate,
        returnDate: remark.returnDate,
        active: asset.activeServiceWorkflow,
    }, null, 2));
}

await mongoose.disconnect();

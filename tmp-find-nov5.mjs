import mongoose from 'mongoose';
import dotenv from 'dotenv';

dotenv.config();
await mongoose.connect(process.env.MONGO_URI);
const db = mongoose.connection.db;
const days = db.collection('attendancedays');
console.log('attendancedays', await days.countDocuments({}));
const sample = await days.find({}).limit(3).toArray();
console.log(JSON.stringify(sample, null, 2).slice(0, 2000));
const Attendance = db.collection('attendances');
const punched = await Attendance.find({
    date: { $regex: '^2026-11' },
    timeIn: { $nin: ['', null] },
}).project({ employeeId: 1, date: 1, statusKey: 1, timeIn: 1, timeOut: 1 }).limit(40).toArray();
console.log('punched nov', JSON.stringify(punched, null, 2));
await mongoose.disconnect();

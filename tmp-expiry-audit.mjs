import fs from 'fs';
import mongoose from 'mongoose';

const env = fs.readFileSync('.env', 'utf8');
const uri = (env.match(/^MONGO_URI=(.*)$/m) || [])[1];
await mongoose.connect(uri.trim());

const actions = mongoose.connection.collection('dashboardactions');
const users = mongoose.connection.collection('users');
const employees = mongoose.connection.collection('employeebasics');

const pending = await actions
    .find({ requestType: 'Vehicle Document Expiry Reminder', status: 'Pending' })
    .project({ extra1: 1, extra2: 1, assignedTo: 1, assignedToEmpId: 1, extra3: 1, subjectEmployeeId: 1 })
    .toArray();

for (const row of pending.slice(0, 5)) {
    const user = row.assignedTo ? await users.findOne({ _id: row.assignedTo }, { projection: { name: 1, email: 1, employeeId: 1 } }) : null;
    const emp = row.assignedTo ? await employees.findOne({ _id: row.assignedTo }, { projection: { employeeId: 1, firstName: 1, lastName: 1 } }) : null;
    console.log(JSON.stringify({
        extra1: row.extra1,
        extra2: row.extra2,
        assignedTo: String(row.assignedTo || ''),
        assignedToEmpId: row.assignedToEmpId || '',
        user: user ? { name: user.name, email: user.email, employeeId: user.employeeId } : null,
        emp: emp ? { employeeId: emp.employeeId, name: `${emp.firstName || ''} ${emp.lastName || ''}`.trim() } : null,
        extra3: row.extra3,
    }));
}

const assets = mongoose.connection.collection('assetitems');
const v14 = await assets.findOne({ assetId: 'VEGA-VHCL-014' }, { projection: { documents: 1, vehicleProfileActivationStatus: 1 } });
console.log('VHCL-014', JSON.stringify((v14.documents || []).map((d) => ({
    id: String(d._id),
    type: d.type,
    issue: d.issueDate,
    expiry: d.expiryDate,
    status: d.status || null,
    description: d.description,
})), null, 2));

await mongoose.disconnect();

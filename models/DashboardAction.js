import mongoose from "mongoose";
import { guardStoredTaskNumber } from "../utils/taskNumber.js";

const dashboardActionSchema = new mongoose.Schema({
    assignedTo: { type: mongoose.Schema.Types.ObjectId, ref: 'EmployeeBasic', required: true },
    assignedToEmpId: { type: String }, // Human-readable ID (e.g., VITS001) for easier querying
    requestId: { type: mongoose.Schema.Types.ObjectId, required: true },
    requestType: {
        type: String,
        required: true,
        enum: ['Loan', 'Reward', 'Fine', 'Group Fine Request', 'Profile Activation', 'Profile Incomplete', 'Profile HR Submit Reminder', 'Notice Request', 'Company Activation', 'Company Activation Incomplete', 'Asset', 'Asset Overdue', 'Asset Value Missing', 'Asset Approval', 'Asset Assignment', 'Asset Assignment Escalation', 'Asset Transfer', 'Asset Loss Damage', 'Asset End of Life', 'Asset Accessory', 'Asset Accessory Approval', 'Asset Accessory Unattach', 'Asset Return', 'Responsibility Approval', 'Asset Leave', 'Asset Bulk Action', 'Asset Owner On Duty', 'Asset On Duty Request', 'Payment Approval', 'Utility Bill Payment', 'Utility Bill Payment Reminder', 'Utility Contract Expiry', 'Utility Entry Status Change', 'Vehicle Service Request', 'Vehicle Profile Activation', 'Vehicle Profile Edit', 'Vehicle Inspection', 'Vehicle Assignment Photo Review', 'Vehicle Handover Images Missing', 'Vehicle Mortgage Close', 'Vehicle Disposition Request', 'Vehicle Delete Request', 'Vehicle Document Expiry Reminder', 'Vehicle Profile Incomplete', 'Vehicle Value Missing', 'Vehicle Access Fuel Reminder', 'Vehicle Excess Fuel Limit', 'Vehicle Excess Km Approval', 'Vehicle Off Day Km', 'Document Expiry Reminder', 'Employee Document Expiry Reminder', 'Probation Change', 'Left User Request', 'Attendance Suspension Request', 'Company Document Not Renew', 'Employee Document Not Renew', 'Card Deleted Progress', 'Attendance Leave Request', 'Attendance Change Request', 'Attendance Off Day Work', 'Hour Approval Request', 'Flexible OT Request', 'Employee Leave Request', 'Employee Fine Request', 'Employee Advance Request', 'Employee Asset Request', 'Employee Vehicle Request', 'Employee Utility Request', 'Employee Loan Request', 'Employee Salary Request', 'Employee Certificate Request', 'Employee Request Resend', 'Salary Enrollment', 'Salary DMF Approval', 'Salary Month Open', 'Task Manager', 'Work Order LPO', 'Work Order LPO Attachment', 'Work Order LPO Approval', 'Work Order Project', 'Work Order Checklist', 'Work Order Actual BOQ', 'Work Order Actual BOQ Update', 'Work Order MR', 'Work Order MOM', 'Stock Approval', 'Inventory Bill Draft', 'Delivery Approval', 'Purchase Approval']
    },
    status: {
        type: String,
        enum: ['Pending', 'Approved', 'Rejected', 'On Hold', 'Dismissed', 'Cancelled'],
        default: 'Pending'
    },
    subjectEmployeeId: { type: String }, // The employee the request is ABOUT (e.g. VITS002)
    subjectName: { type: String }, // firstName + lastName
    requestedDate: { type: Date, default: Date.now },
    requestedByName: { type: String }, // Name of person who initiated the request
    actionedDate: { type: Date },
    actionedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'EmployeeBasic' },
    comment: { type: String },
    // Metadata for dashboard display
    extra1: { type: String },
    extra2: { type: String },
    extra3: { type: String }, // For bulk transfer info (JSON string)
    lastResentAt: { type: Date, default: null },
    isGlobal: { type: Boolean, default: false },
    taskNumber: { type: String },
}, { timestamps: true });

// Index for fast dashboard fetching
dashboardActionSchema.index({ assignedTo: 1, status: 1 });
dashboardActionSchema.index({ assignedToEmpId: 1, status: 1 });
dashboardActionSchema.index({ requestId: 1 });
dashboardActionSchema.index({ status: 1, requestType: 1, assignedTo: 1, requestedDate: -1 });
dashboardActionSchema.index({ status: 1, requestType: 1, assignedToEmpId: 1, requestedDate: -1 });
dashboardActionSchema.index({ status: 1, requestType: 1, requestedDate: -1 });
dashboardActionSchema.index({ taskNumber: 1 });
guardStoredTaskNumber(dashboardActionSchema);

export default mongoose.model("DashboardAction", dashboardActionSchema);

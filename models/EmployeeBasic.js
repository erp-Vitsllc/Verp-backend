import mongoose from "mongoose";

/**
 * EmployeeBasic - Core employee information
 * Contains: Basic info, Login & Access, Employment info
 */
const employeeBasicSchema = new mongoose.Schema(
    {
        // BASIC INFO
        firstName: { type: String, required: true },
        lastName: { type: String, required: true },
        employeeId: { type: String, required: true, unique: true }, // Ex: VITS001
        role: { type: String, default: '' }, // HR Manager, Developer…
        department: { type: String, default: '' }, // Administration, HR, IT…
        designation: { type: String, default: '' },
        /** Attendance grouping key from WorkLocation catalog (office, site, or custom). */
        staffType: {
            type: String,
            default: 'office',
            trim: true,
            lowercase: true,
        },
        company: { type: mongoose.Schema.Types.ObjectId, ref: "Company", default: null },
        /** Zoho Chart of Accounts row for Work Details → Category. */
        zohoCategoryOrganizationId: { type: String, default: "", trim: true },
        zohoCategoryAccountId: { type: String, default: "", trim: true },
        zohoCategoryAccountName: { type: String, default: "", trim: true },
        status: {
            type: String,
            enum: ["Probation", "Permanent", "Temporary", "Notice", "Left User"],
            default: "Probation",
        },
        probationPeriod: {
            type: Number,
            enum: [1, 2, 3, 4, 5, 6],
            default: null,
        },
        reportingAuthority: { type: mongoose.Schema.Types.ObjectId, ref: "EmployeeBasic", default: null },
        primaryReportee: { type: mongoose.Schema.Types.ObjectId, ref: "EmployeeBasic", default: null },
        secondaryReportee: { type: mongoose.Schema.Types.ObjectId, ref: "EmployeeBasic", default: null },
        overtime: { type: Boolean, default: false },
        /** Attendance account. Active by default. Suspension is a date window and does not rewrite attendance rows. */
        attendanceAccountStatus: {
            type: String,
            enum: ['active', 'suspended'],
            default: 'active',
        },
        attendanceSuspension: {
            mode: { type: String, enum: ['permanent', 'range', ''], default: '' },
            fromDate: { type: String, default: '', trim: true },
            untilDate: { type: String, default: '', trim: true },
            description: { type: String, default: '', trim: true },
            suspendedAt: { type: Date, default: null },
            suspendedByName: { type: String, default: '', trim: true },
            attachments: [{
                name: { type: String, default: '' },
                url: { type: String, default: '' },
                publicId: { type: String, default: '' },
                mimeType: { type: String, default: '' },
            }],
        },
        profileApprovalStatus: {
            type: String,
            enum: ["draft", "submitted", "active", "rejected"],
            default: "draft"
        },
        profileStatus: {
            type: String,
            enum: ["active", "inactive"],
            default: "inactive"
        },
        // SNAPSHOT: Manager who received the profile submission
        profileSubmittedTo: { type: mongoose.Schema.Types.ObjectId, ref: "EmployeeBasic", default: null },
        /** EmployeeBasic _id of the portal user who clicked "Send for Activation" (hold / resubmit UX is for them only, not primary reportee). */
        profileActivationSubmittedBy: { type: mongoose.Schema.Types.ObjectId, ref: "EmployeeBasic", default: null },
        /** Who last queued activation changes before submit — only they (and profile subject) see draft pending UI. */
        profileActivationDraftEditor: { type: mongoose.Schema.Types.ObjectId, ref: "EmployeeBasic", default: null },
        /** Last HR rejection reason — shown to the submitter on Resubmit. Cleared on the next Send for Activation. */
        profileActivationLastRejectReason: { type: String, default: "" },

        // NEW: Profile Workflow Array
        profileWorkflow: [{
            role: { type: String, required: true }, // e.g. 'Manager'
            assignedTo: { type: mongoose.Schema.Types.ObjectId, ref: 'EmployeeBasic' },
            status: { type: String, enum: ['submitted', 'active', 'rejected'], default: 'submitted' },
            assignedAt: { type: Date, default: Date.now },
            actionedAt: { type: Date },
            comment: { type: String },
            reason: { type: String, default: '' },
            description: { type: String, default: '' },
            attachment: { type: String, default: '' },
            attachmentName: { type: String, default: '' }
        }],
        pendingReactivationChanges: [
            {
                card: { type: String, default: "" },
                reason: { type: String, default: "" },
                section: { type: String, default: "" },
                changeType: { type: String, enum: ["add", "update", "delete", ""], default: "" },
                targetIndex: { type: Number, default: null },
                isRenewal: { type: Boolean, default: false },
                replacedVisaType: { type: String, default: "" },
                previousData: { type: mongoose.Schema.Types.Mixed, default: null },
                proposedData: { type: mongoose.Schema.Types.Mixed, default: null },
                changedAt: { type: Date, default: Date.now },
            }
        ],

        /** Pending HR approval for archiving a manual employee document ("Not renew") */
        pendingNotRenewRequests: [
            {
                requestId: { type: String, required: true },
                kind: {
                    type: String,
                    enum: [
                        "manualDocument",
                        "passport",
                        "visa",
                        "emiratesId",
                        "labourCard",
                        "medicalInsurance",
                        "drivingLicense",
                    ],
                    required: true,
                },
                label: { type: String, default: "" },
                documentIndex: { type: Number },
                documentItemId: { type: String, default: "" },
                visaType: { type: String, default: "" },
                reason: { type: String, required: true },
                supportingAttachmentKey: { type: String, default: "" },
                supportingAttachmentName: { type: String, default: "" },
                status: { type: String, enum: ["pending", "approved", "rejected"], default: "pending" },
                submittedByUserId: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
                submittedByName: { type: String, default: "" },
                submittedByEmployeeId: { type: String, default: "" },
                submittedAt: { type: Date, default: Date.now },
                hrComment: { type: String, default: "" },
                actionedAt: { type: Date },
                actionedByUserId: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
            },
        ],

        /** Set when HR uses partial hold — profile stays submitted/inactive until full approval or resubmit. */
        profileActivationHold: {
            type: new mongoose.Schema(
                {
                    heldAt: { type: Date },
                    unapprovedEntryIds: [{ type: String }],
                    unapprovedCards: [{ type: String }],
                    /** Queue entry ids (string) the employee has corrected by saving the matching section again. */
                    resolvedEntryIds: [{ type: String }],
                    comment: { type: String, default: "" },
                    /** entryId (_id string) -> optional HR instructions for that unchecked requested-change row */
                    rowNotesByEntryId: { type: mongoose.Schema.Types.Mixed, default: undefined },
                },
                { _id: false },
            ),
            default: undefined,
        },

        // LOGIN & ACCESS
        email: { type: String, required: true, unique: true, trim: true, lowercase: true },
        companyEmail: { type: String, default: '', trim: true, lowercase: true },
        password: { type: String }, // hashed (only if enablePortalAccess is true)
        enablePortalAccess: { type: Boolean, default: false },
        loginThrough: {
            portalApp: { type: Boolean },
            web: { type: Boolean },
        },

        // EMPLOYMENT INFO
        dateOfJoining: { type: Date, required: true },
        /** uae keeps AED and UAE office time. outside_uae pays in the working country's currency. */
        workLocation: {
            type: String,
            enum: ['uae', 'outside_uae'],
            default: 'uae',
        },
        workingFromCountry: { type: String, default: '', trim: true },
        workingFromCountryCode: { type: String, default: '', trim: true, uppercase: true },
        salaryCurrency: { type: String, default: 'AED', trim: true, uppercase: true },
        workTimeZone: { type: String, default: 'Asia/Dubai', trim: true },
        contractJoiningDate: { type: Date }, // Auto from first visa issue date; flowchart HR may override
        contractExpiryDate: { type: Date }, // Optional field for contract end date

        // PROFILE PICTURE
        profilePicture: { type: String }, // Storage URL

        // SIGNATURE
        signature: {
            url: { type: String }, // Storage URL (IDrive/S3)
            publicId: { type: String }, // Storage object key
            name: { type: String },
            mimeType: { type: String },
            format: { type: String },
            signedAt: { type: Date },
            ipAddress: { type: String }
        },

        // DOCUMENTS
        documents: [
            {
                type: { type: String },
                documentName: { type: String },
                description: { type: String },
                issueDate: { type: Date },
                expiryDate: { type: Date },
                countryIssued: { type: String, default: "" },
                outsideUaeIdentity: { type: Boolean, default: false },
                cost: { type: Number, default: null },
                basicSalary: { type: Number, default: null },
                houseRentAllowance: { type: Number, default: null },
                vehicleAllowance: { type: Number, default: null },
                fuelAllowance: { type: Number, default: null },
                otherAllowance: { type: Number, default: null },
                totalSalary: { type: Number, default: null },
                createdAt: { type: Date, default: Date.now },
                document: {
                    url: { type: String }, // Storage URL (preferred)
                    publicId: { type: String }, // Durable S3 key (same as oldDocuments)
                    data: { type: String }, // Base64 data (legacy/fallback)
                    name: { type: String },
                    mimeType: { type: String }
                }
            }
        ],

        // Archived versions of manual documents (replaced/deleted)
        oldDocuments: [
            {
                type: { type: String },
                documentName: { type: String },
                description: { type: String },
                issueDate: { type: Date },
                expiryDate: { type: Date },
                cost: { type: Number, default: null },
                basicSalary: { type: Number, default: null },
                houseRentAllowance: { type: Number, default: null },
                vehicleAllowance: { type: Number, default: null },
                fuelAllowance: { type: Number, default: null },
                otherAllowance: { type: Number, default: null },
                totalSalary: { type: Number, default: null },
                bankName: { type: String, default: null },
                accountNumber: { type: String, default: null },
                createdAt: { type: Date },
                archivedAt: { type: Date, default: Date.now },
                // Why archived:
                // - Replaced: superseded by renew action
                // - Deleted: manually removed
                // - Not Renewed: explicitly archived without renewal
                archiveReason: { type: String, enum: ['Replaced', 'Deleted', 'Not Renewed'], default: 'Replaced' },
                document: {
                    url: { type: String },
                    publicId: { type: String },
                    data: { type: String },
                    name: { type: String },
                    mimeType: { type: String }
                }
            }
        ],

        // NOTICE REQUEST
        noticeRequest: {
            duration: { type: String }, // "1 Month", "2 Months", "3 Months"
            exitDate: { type: Date },
            reason: { type: String, enum: ["Termination", "Resignation", "Notice Period"] },
            attachment: {
                url: { type: String },
                name: { type: String },
                mimeType: { type: String },
                data: { type: String }
            },
            status: { type: String, enum: ["Pending", "Approved", "Rejected"] },
            originalStatus: { type: String }, // To revert if rejected
            requestedBy: { type: mongoose.Schema.Types.ObjectId, ref: "EmployeeBasic" },
            // SNAPSHOT: Manager who received the request
            submittedTo: { type: mongoose.Schema.Types.ObjectId, ref: "EmployeeBasic" },
            requestedAt: { type: Date, default: Date.now },
            actionedAt: { type: Date },
            actionedBy: { type: mongoose.Schema.Types.ObjectId, ref: "EmployeeBasic" },

            // NEW: Notice Workflow Array
            workflow: [{
                role: { type: String, required: true },
                assignedTo: { type: mongoose.Schema.Types.ObjectId, ref: 'EmployeeBasic' },
                status: { type: String, enum: ['Pending', 'Approved', 'Rejected'], default: 'Pending' },
                assignedAt: { type: Date, default: Date.now },
                actionedAt: { type: Date },
                comment: { type: String }
            }]
        },

        // PROBATION TO PERMANENT WORKFLOW
        probationChangeRequest: {
            status: {
                type: String,
                enum: ['none', 'pending_hod', 'pending_employee', 'pending_hr_final', 'approved', 'rejected'],
                default: 'none'
            },
            probationEndDate: { type: Date, default: null },
            requestedAt: { type: Date, default: null }, // auto request after probation completion
            hodConfirmedAt: { type: Date, default: null },
            hodConfirmedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'EmployeeBasic', default: null },
            hrSubmittedAt: { type: Date, default: null },
            hrSubmittedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'EmployeeBasic', default: null },
            employeeDecisionAt: { type: Date, default: null },
            employeeDecisionBy: { type: mongoose.Schema.Types.ObjectId, ref: 'EmployeeBasic', default: null },
            rejectionReason: { type: String, default: '' },
            workflow: [{
                role: { type: String, enum: ['HR', 'Admin', 'HOD', 'Employee'], required: true },
                assignedTo: { type: mongoose.Schema.Types.ObjectId, ref: 'EmployeeBasic', default: null },
                status: { type: String, enum: ['pending', 'approved', 'rejected', 'notified'], default: 'pending' },
                assignedAt: { type: Date, default: Date.now },
                actionedAt: { type: Date, default: null },
                comment: { type: String, default: '' }
            }]
        },

        // TRAINING DETAILS
        trainingDetails: [
            {
                trainingName: { type: String },
                trainingDetails: { type: String },
                provider: { type: String },
                trainingDate: { type: Date },
                trainingCost: { type: Number },
                certificate: {
                    url: { type: String }, // Cloudinary URL (preferred)
                    data: { type: String }, // Base64 data (legacy/fallback)
                    name: { type: String },
                    mimeType: { type: String }
                }
            }
        ],
    },
    { timestamps: true }
);

// Index for faster queries
// Note: employeeId and email already have indexes from unique: true
employeeBasicSchema.index({ department: 1 });
employeeBasicSchema.index({ status: 1 });
employeeBasicSchema.index({ designation: 1 });
employeeBasicSchema.index({ profileStatus: 1 });
employeeBasicSchema.index({ staffType: 1 });
employeeBasicSchema.index({ createdAt: -1 }); // For sorting
// Critical for Company.aggregate $lookup employee count — avoids COLLSCAN per company
employeeBasicSchema.index({ company: 1, employeeId: 1 });
employeeBasicSchema.index({ company: 1, status: 1, employeeId: 1 });
employeeBasicSchema.index({ companyEmail: 1 });
employeeBasicSchema.index({ status: 1, profileStatus: 1, createdAt: -1 });
// Compound indexes for common query patterns
employeeBasicSchema.index({ department: 1, status: 1 });
employeeBasicSchema.index({ status: 1, profileStatus: 1 });
employeeBasicSchema.index({ firstName: 1, lastName: 1 }); // For search queries

export default mongoose.model("EmployeeBasic", employeeBasicSchema);

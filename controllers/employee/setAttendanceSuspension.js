import EmployeeBasic from '../../models/EmployeeBasic.js';
import { emptyAttendanceSuspension } from '../../utils/attendanceSuspension.js';
import { notifyAttendanceSuspensionPendingHr } from '../../utils/employeeLeftUserWorkflow.js';
import { isRequestUserDesignatedFlowchartHr } from '../../utils/isDesignatedFlowchartHr.js';
import { queueOrTriggerProfileChange } from '../../utils/pushPendingReactivationChange.js';
import { uploadDocumentToS3 } from '../../utils/s3Upload.js';
import { canRequestAttendanceSuspension } from '../../utils/workDetailsHrAccess.js';

function isDateKey(value) {
    return /^\d{4}-\d{2}-\d{2}$/.test(String(value || '').trim());
}

export async function setAttendanceSuspension(req, res) {
    try {
        if (!(await canRequestAttendanceSuspension(req))) {
            return res.status(403).json({
                message: 'Work Details edit is required to change attendance suspension.',
            });
        }

        const employee = await EmployeeBasic.findById(req.params.id);
        if (!employee) return res.status(404).json({ message: 'Employee not found.' });

        const isHr = await isRequestUserDesignatedFlowchartHr(req);
        const action = String(req.body?.action || '').trim().toLowerCase();
        const previousData = {
            attendanceAccountStatus: employee.attendanceAccountStatus || 'active',
            attendanceSuspension: employee.attendanceSuspension || emptyAttendanceSuspension(),
        };

        let proposedData;
        let summary;
        if (action === 'activate') {
            proposedData = {
                attendanceAccountStatus: 'active',
                attendanceSuspension: emptyAttendanceSuspension(),
            };
            summary = 'Activate attendance';
        } else {
            const mode = String(req.body?.mode || 'range').trim().toLowerCase() === 'permanent'
                ? 'permanent'
                : 'range';
            const fromDate = String(req.body?.fromDate || '').trim();
            const untilDate = mode === 'permanent' ? '' : String(req.body?.untilDate || '').trim();
            const description = String(req.body?.description || '').trim();
            if (!isDateKey(fromDate)) {
                return res.status(400).json({ message: 'Choose the date attendance becomes suspended.' });
            }
            if (mode === 'range' && (!isDateKey(untilDate) || untilDate < fromDate)) {
                return res.status(400).json({ message: 'Choose a to date on or after the from date.' });
            }
            if (description.length < 3) {
                return res.status(400).json({ message: 'Enter a description before suspending attendance.' });
            }

            const incoming = Array.isArray(req.body?.attachments) ? req.body.attachments.slice(0, 5) : [];
            const attachments = [];
            for (const file of incoming) {
                const data = String(file?.data || '').trim();
                const name = String(file?.name || 'attachment').trim().slice(0, 180);
                if (!data) continue;
                const uploaded = await uploadDocumentToS3(
                    data,
                    `employee-attendance-suspension/${employee.employeeId || employee._id}`,
                    name,
                    'auto',
                );
                attachments.push({
                    name,
                    url: uploaded.url || uploaded.publicId,
                    publicId: uploaded.publicId,
                    mimeType: String(file?.mimeType || '').trim(),
                });
            }

            proposedData = {
                attendanceAccountStatus: 'suspended',
                attendanceSuspension: {
                    mode,
                    fromDate,
                    untilDate,
                    description,
                    suspendedAt: new Date(),
                    suspendedByName: String(req.user?.name || req.user?.username || 'User').trim(),
                    attachments,
                },
            };
            summary = mode === 'permanent'
                ? `Suspend attendance from ${fromDate}. ${description}`
                : `Suspend attendance ${fromDate} to ${untilDate}. ${description}`;
        }

        if (!isHr) {
            await queueOrTriggerProfileChange({
                employeeId: employee.employeeId,
                actor: req.user,
                reason: action === 'activate'
                    ? 'Attendance activation requested'
                    : 'Attendance suspension requested',
                employeeBasic: employee.toObject(),
                changeEntry: {
                    card: 'Work Details',
                    reason: action === 'activate' ? 'Activate attendance' : 'Suspend attendance',
                    section: 'attendanceSuspension',
                    changeType: 'update',
                    targetIndex: null,
                    previousData,
                    proposedData,
                },
            });
            try {
                await notifyAttendanceSuspensionPendingHr({
                    req,
                    employee: {
                        _id: employee._id,
                        employeeId: employee.employeeId,
                        firstName: employee.firstName,
                        lastName: employee.lastName,
                        status: employee.status,
                    },
                    summary,
                });
            } catch (notifyErr) {
                console.error('[setAttendanceSuspension] notify HR:', notifyErr);
            }
            return res.json({
                message: 'Sent to HR for approval. Attendance stays unchanged until HR accepts.',
                queuedForHrApproval: true,
                attendanceAccountStatus: employee.attendanceAccountStatus || 'active',
                attendanceSuspension: employee.attendanceSuspension || emptyAttendanceSuspension(),
            });
        }

        employee.attendanceAccountStatus = proposedData.attendanceAccountStatus;
        employee.attendanceSuspension = proposedData.attendanceSuspension;
        await employee.save();
        return res.json({
            message: action === 'activate' ? 'Attendance is active.' : 'Attendance suspended.',
            queuedForHrApproval: false,
            attendanceAccountStatus: employee.attendanceAccountStatus,
            attendanceSuspension: employee.attendanceSuspension,
        });
    } catch (error) {
        return res.status(500).json({ message: error.message || 'Failed to update attendance suspension.' });
    }
}

import EmployeeSalary from '../../models/EmployeeSalary.js';
import SalaryEnrollment from '../../models/SalaryEnrollment.js';
import SalaryMonthDmf from '../../models/SalaryMonthDmf.js';
import {
    approveCurrentDmfStep,
    buildDmfViewerContext,
    buildInitialDmf,
    dmfError,
    MONTH_SALARY_DMF_STEP_DEFS,
    rejectDmf,
    resolveDmfAssignees,
    serializeDmf,
    viewerCanActOnDmf,
    recallMonthPayroll,
    returnMonthPayrollToHr,
    viewerCanRecallMonthPayroll,
    viewerCanSubmitMonthPayroll,
} from '../../utils/salaryDmfApproval.js';
import {
    closeSalaryDmfInbox,
    notifyAccountsPayrollBell,
    notifySalaryDmfStep,
    notifySalaryMonthRejected,
    notifySalaryMonthSlotReady,
} from '../../utils/salaryDmfNotify.js';
import { syncSalaryDmfToZoho } from '../../utils/syncSalaryDmfToZoho.js';
import { notifySalaryMonthApprovedEmployees } from '../../utils/notifySalaryMonthApprovedEmployees.js';
import { pendingPayrollTaskNames } from './getSalaryRegister.js';

function actor(req) {
    return {
        id: req.user?.id || req.user?._id || null,
        name: req.user?.username || req.user?.name || req.user?.email || '',
        employeeId: req.user?.employeeId || '',
    };
}

function monthKeyOf(value) {
    const raw = String(value || '').trim();
    if (/^\d{4}-\d{2}$/.test(raw)) return raw;
    const iso = raw.match(/^(\d{4}-\d{2})/);
    return iso ? iso[1] : '';
}

function toYearMonth(value) {
    if (!value) return '';
    if (value instanceof Date && !Number.isNaN(value.getTime())) {
        return `${value.getFullYear()}-${String(value.getMonth() + 1).padStart(2, '0')}`;
    }
    return monthKeyOf(value);
}

function assertCanStart(dmf) {
    const status = String(dmf?.status || 'idle');
    if (status === 'pending') {
        throw dmfError(400, 'A DMF approval is already in progress.');
    }
    if (status === 'approved') {
        throw dmfError(400, 'This DMF is already approved.');
    }
}

async function persistAndNotify({
    req,
    doc,
    field,
    requestId,
    kind,
    employeeId,
    monthKey,
    subjectEmployee,
    who,
    nextStep,
    completed,
    zohoCompany,
    zohoBillNumber,
    zohoNotes,
}) {
    const dmf = doc[field];
    if (completed) {
        await syncSalaryDmfToZoho(dmf, {
            company: zohoCompany,
            billNumber: zohoBillNumber,
            notes: zohoNotes,
        });
        doc.markModified(field);
        await doc.save();
        await closeSalaryDmfInbox({
            requestId,
            status: 'Approved',
            actionedBy: who.id,
            comment: 'DMF approved — sent to Zoho Books',
        });
        if (kind === 'month' && monthKey) {
            void notifySalaryMonthApprovedEmployees({ monthKey }).catch((err) => {
                console.error('[notifySalaryMonthApprovedEmployees]', err?.message || err);
            });
            void notifySalaryMonthSlotReady({ req, dmf, monthKey }).catch((err) => {
                console.error('[notifySalaryMonthSlotReady]', err?.message || err);
            });
            await notifyAccountsPayrollBell({
                requestId,
                dmf,
                monthKey,
                phase: 'zoho',
            });
        }
        return;
    }

    doc.markModified(field);
    await doc.save();
    await closeSalaryDmfInbox({
        requestId,
        status: 'Approved',
        actionedBy: who.id,
        comment: `Approved ${dmf.currentStepKey || ''}`.trim(),
    });
    if (nextStep) {
        await notifySalaryDmfStep({
            req,
            requestId,
            dmf,
            subjectEmployee,
            kind,
            employeeId,
            monthKey,
            requestedByName: who.name,
        });
    }
}

export async function startHistoricalSalaryDmf(req, res) {
    return res.status(400).json({
        message: 'Historical salary uses HR approval only.',
    });
}

export async function approveHistoricalSalaryDmf(req, res) {
    return res.status(400).json({
        message: 'Historical salary uses HR approval only.',
    });
}

export async function rejectHistoricalSalaryDmf(req, res) {
    return res.status(400).json({
        message: 'Historical salary uses HR approval only.',
    });
}

async function monthPayrollAmount(monthKey) {
    const enrollments = await SalaryEnrollment.find({})
        .select('employeeId fromMonth monthKey createdAt')
        .lean();
    const codes = [
        ...new Set(
            (enrollments || [])
                .filter((row) => {
                    const from =
                        toYearMonth(row.fromMonth) ||
                        toYearMonth(row.monthKey) ||
                        toYearMonth(row.createdAt);
                    return Boolean(from && from <= monthKey);
                })
                .map((row) => String(row.employeeId || '').trim())
                .filter(Boolean),
        ),
    ];
    if (!codes.length) return 0;
    const docs = await EmployeeSalary.find({ employeeId: { $in: codes } })
        .select('monthlySalary basic basicSalary')
        .lean();
    const total = (docs || []).reduce((sum, row) => {
        return sum + (Number(row.monthlySalary ?? row.basic ?? row.basicSalary) || 0);
    }, 0);
    return Number(total.toFixed(2));
}

async function serializeMonthDmfRow(req, doc, monthKey) {
    const ctx = await buildDmfViewerContext(req, doc?.dmfApproval);
    const view = serializeDmf(doc?.dmfApproval, { ready: true, ctx: { ...ctx, monthKey }, flow: 'month' });
    return {
        ...view,
        zohoJournalUpdated: Boolean(doc?.zohoJournalUpdatedAt),
    };
}

export async function getMonthSalaryDmf(req, res) {
    try {
        const monthKey = monthKeyOf(req.params?.monthKey);
        if (!monthKey) return res.status(400).json({ message: 'Invalid salary month.' });
        const doc = await SalaryMonthDmf.findOne({ monthKey }).lean();
        return res.status(200).json({ monthKey, dmf: await serializeMonthDmfRow(req, doc, monthKey) });
    } catch (error) {
        console.error('[getMonthSalaryDmf]', error);
        return res.status(error.statusCode || 500).json({
            message: error.message || 'Failed to load month DMF.',
        });
    }
}

export async function startMonthSalaryDmf(req, res) {
    try {
        const monthKey = monthKeyOf(req.params?.monthKey);
        if (!monthKey) return res.status(400).json({ message: 'Invalid salary month.' });

        // Readiness gate commented so Accounts can submit before every employee is Ready.
        // if (!(await monthPayrollIsClear(monthKey))) {
        //     return res.status(400).json({
        //         message:
        //             'Submit is available only when readiness is 100% and every employee is Ready.',
        //     });
        // }

        let doc = await SalaryMonthDmf.findOne({ monthKey });
        if (!doc) {
            doc = new SalaryMonthDmf({ monthKey });
        }
        const startCtx = await buildDmfViewerContext(req, doc.dmfApproval);
        if (!viewerCanSubmitMonthPayroll(doc.dmfApproval, startCtx)) {
            const status = String(doc.dmfApproval?.status || '');
            return res.status(403).json({
                message:
                    status === 'pending'
                        ? 'This payroll is already with an approver.'
                        : status === 'approved'
                          ? 'This payroll is already approved.'
                          : 'Only the flowchart Accounts assignee can submit this payroll.',
            });
        }
        assertCanStart(doc.dmfApproval);

        const who = actor(req);
        const assignees = await resolveDmfAssignees({ req, subjectEmployee: null });
        const amount = await monthPayrollAmount(monthKey);
        doc.dmfApproval = buildInitialDmf({
            assignees,
            amount,
            billLabel: `Salary ${monthKey}`,
            actor: who,
            stepDefs: MONTH_SALARY_DMF_STEP_DEFS,
        });
        approveCurrentDmfStep(doc.dmfApproval, {
            actor: who,
            comment: 'Submitted',
        });
        doc.markModified('dmfApproval');
        await doc.save();

        await notifySalaryDmfStep({
            req,
            requestId: doc._id,
            dmf: doc.dmfApproval,
            subjectEmployee: {
                employeeId: monthKey,
                firstName: monthKey,
                lastName: 'payroll',
            },
            kind: 'month',
            monthKey,
            requestedByName: who.name,
        });

        return res.status(200).json({ monthKey, dmf: await serializeMonthDmfRow(req, doc, monthKey) });
    } catch (error) {
        console.error('[startMonthSalaryDmf]', error);
        return res.status(error.statusCode || 500).json({
            message: error.message || 'Failed to start month approval.',
        });
    }
}

export async function approveMonthSalaryDmf(req, res) {
    try {
        const monthKey = monthKeyOf(req.params?.monthKey);
        if (!monthKey) return res.status(400).json({ message: 'Invalid salary month.' });

        const doc = await SalaryMonthDmf.findOne({ monthKey });
        if (!doc?.dmfApproval) {
            return res.status(404).json({ message: 'DMF approval was not found.' });
        }

        const ctx = await buildDmfViewerContext(req);
        if (!viewerCanActOnDmf(doc.dmfApproval, ctx)) {
            return res.status(403).json({ message: 'You are not the current DMF approver.' });
        }

        const pendingNames = await pendingPayrollTaskNames(monthKey);
        if (pendingNames.length) {
            return res.status(400).json({
                message: `${pendingNames.join(', ')} are task pending`,
            });
        }

        const who = actor(req);
        const { completed, nextStep } = approveCurrentDmfStep(doc.dmfApproval, {
            actor: who,
            comment: String(req.body?.comment || '').trim(),
        });

        await persistAndNotify({
            req,
            doc,
            field: 'dmfApproval',
            requestId: doc._id,
            kind: 'month',
            monthKey,
            subjectEmployee: {
                employeeId: monthKey,
                firstName: monthKey,
                lastName: 'payroll',
            },
            who,
            nextStep,
            completed,
            zohoBillNumber: `SAL-DMF-${monthKey}`,
            zohoNotes: `Salary month DMF — ${monthKey}`,
        });

        return res.status(200).json({ monthKey, dmf: await serializeMonthDmfRow(req, doc, monthKey) });
    } catch (error) {
        console.error('[approveMonthSalaryDmf]', error);
        return res.status(error.statusCode || 500).json({
            message: error.message || 'Failed to approve month DMF.',
        });
    }
}

export async function recallMonthSalaryDmf(req, res) {
    try {
        const monthKey = monthKeyOf(req.params?.monthKey);
        if (!monthKey) return res.status(400).json({ message: 'Invalid salary month.' });
        const doc = await SalaryMonthDmf.findOne({ monthKey });
        if (!doc?.dmfApproval) {
            return res.status(404).json({ message: 'DMF approval was not found.' });
        }
        const ctx = await buildDmfViewerContext(req);
        if (!viewerCanRecallMonthPayroll(doc.dmfApproval, ctx)) {
            return res.status(403).json({ message: 'You cannot recall this payroll.' });
        }
        const result = recallMonthPayroll(doc.dmfApproval);
        doc.markModified('dmfApproval');
        await doc.save();
        if (result.returnedTo === 'hr') {
            await notifySalaryDmfStep({
                req,
                requestId: doc._id,
                dmf: doc.dmfApproval,
                subjectEmployee: {
                    employeeId: monthKey,
                    firstName: monthKey,
                    lastName: 'payroll',
                },
                kind: 'month',
                monthKey,
                requestedByName: actor(req).name,
                silent: true,
            });
        } else {
            await closeSalaryDmfInbox({
                requestId: doc._id,
                status: 'Dismissed',
                actionedBy: actor(req).id,
                comment: 'Recalled to Accounts',
            });
            await notifyAccountsPayrollBell({
                requestId: doc._id,
                dmf: doc.dmfApproval,
                monthKey,
                phase: 'accounts',
            });
        }
        return res.status(200).json({
            message: result.returnedTo === 'hr'
                ? 'Payroll is back with HR.'
                : 'Payroll is back with Accounts.',
            monthKey,
            dmf: await serializeMonthDmfRow(req, doc, monthKey),
        });
    } catch (error) {
        console.error('[recallMonthSalaryDmf]', error);
        return res.status(error.statusCode || 500).json({
            message: error.message || 'Failed to recall the payroll.',
        });
    }
}

export async function rejectMonthSalaryDmf(req, res) {
    try {
        const monthKey = monthKeyOf(req.params?.monthKey);
        if (!monthKey) return res.status(400).json({ message: 'Invalid salary month.' });

        const doc = await SalaryMonthDmf.findOne({ monthKey });
        if (!doc?.dmfApproval) {
            return res.status(404).json({ message: 'DMF approval was not found.' });
        }

        const ctx = await buildDmfViewerContext(req);
        if (!viewerCanActOnDmf(doc.dmfApproval, ctx)) {
            return res.status(403).json({ message: 'You are not the current DMF approver.' });
        }

        const who = actor(req);
        const reason = String(req.body?.reason || req.body?.comment || '').trim();
        if (!reason) return res.status(400).json({ message: 'A rejection reason is required.' });
        const returningToHr = String(doc.dmfApproval.currentStepKey || '') === 'management';
        if (returningToHr) {
            returnMonthPayrollToHr(doc.dmfApproval, { actor: who, reason });
        } else {
            rejectDmf(doc.dmfApproval, { actor: who, reason });
        }
        doc.markModified('dmfApproval');
        await doc.save();
        await closeSalaryDmfInbox({
            requestId: doc._id,
            status: 'Rejected',
            actionedBy: who.id,
            comment: reason,
        });
        if (returningToHr) {
            await notifySalaryDmfStep({
                req,
                requestId: doc._id,
                dmf: doc.dmfApproval,
                subjectEmployee: {
                    employeeId: monthKey,
                    firstName: monthKey,
                    lastName: 'payroll',
                },
                kind: 'month',
                monthKey,
                requestedByName: who.name,
                returnReason: reason,
                returnedByName: who.name,
            });
        } else {
            await notifySalaryMonthRejected({
                req,
                dmf: doc.dmfApproval,
                monthKey,
                rejectedByName: who.name,
                reason,
            });
            await notifyAccountsPayrollBell({
                requestId: doc._id,
                dmf: doc.dmfApproval,
                monthKey,
                phase: 'accounts',
            });
        }

        return res.status(200).json({ monthKey, dmf: await serializeMonthDmfRow(req, doc, monthKey) });
    } catch (error) {
        console.error('[rejectMonthSalaryDmf]', error);
        return res.status(error.statusCode || 500).json({
            message: error.message || 'Failed to reject month DMF.',
        });
    }
}

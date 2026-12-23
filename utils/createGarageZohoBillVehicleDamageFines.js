/**
 * Vehicle Damage fines for shop services (Tire / Mechanical / Body / Accident).
 *
 * Fines are created after Accounts payment and bill, when an employee is liable.
 * Payables come from HR pay split (employeeLiabilityRows) or saved billingPayables.
 *
 * - 1 payable party → individual fine
 * - 2+ payable parties → group fine (shared base id with -A/-B…)
 * - Defaults: payableDuration = 1, monthStart = current YYYY-MM
 * - Workflow: HR/Accounts/Management auto-approved (tracker fully checked)
 * - Employee party → fineStatus Approved, paidAmount 0 (still owes on profile)
 * - Company-only payable → no fine created
 * - Split or employee-only → fine created for employee share only
 */

import EmployeeBasic from '../models/EmployeeBasic.js';
import User from '../models/User.js';
import Fine from '../models/Fine.js';
import Company from '../models/Company.js';
import { getDepartmentHOD } from './getDepartmentHOD.js';
import { generateFineIdInternal } from '../controllers/fine/addFine.js';
import { dispatchFineApprovedNotification } from './dispatchFineApprovedNotification.js';
import { isCompanyFineParty } from './fineGroupClassification.js';

const COMPANY_PARTY_ID = 'VEGA-HR-0000';
const SUPPORTED_LABELS = new Set([
    'Oil Service',
    'Tire Change',
    'Mechanical Work',
    'Body Work',
    'Accident Repair',
]);

function parseRemark(service) {
    try {
        return service?.remark ? JSON.parse(service.remark) : {};
    } catch {
        return {};
    }
}

function money(value) {
    const n = Number(value);
    return Number.isFinite(n) ? n : 0;
}

function remarkHasVehicleDamageFine(remark = {}) {
    const ids = [];
    const push = (value) => {
        const id = String(value || '').trim();
        if (id) ids.push(id);
    };
    for (const id of Array.isArray(remark.serviceCompletionVehicleDamageFineIds)
        ? remark.serviceCompletionVehicleDamageFineIds
        : []) {
        push(id);
    }
    for (const row of Array.isArray(remark.zohoBillVehicleDamageFines) ? remark.zohoBillVehicleDamageFines : []) {
        for (const id of Array.isArray(row?.fineIds) ? row.fineIds : []) push(id);
    }
    return ids.length > 0 || Boolean(String(remark.vehicleDamageFinesCreatedAt || '').trim());
}

function isCarWashPaymentRemark(remark = {}) {
    return Boolean(
        String(remark.carWashMonth || '').trim()
        || String(remark.carWashType || '').trim()
        || String(remark.carWashPaymentStatus || '').trim(),
    );
}

/** Stop a payment that raises the employee share or does not add up to the invoice. */
export function assertVehicleServicePaymentReady(remark = {}) {
    const hasFinal =
        remark.finalCompanyLiability != null ||
        remark.finalEmployeeLiability != null ||
        remark.finalThirdParty != null;
    if (!hasFinal) return;
    const company = money(remark.finalCompanyLiability);
    const employee = money(remark.finalEmployeeLiability);
    const third = money(remark.finalThirdParty);
    const invoice = money(remark.invoiceAmount || remark.garageBillAmount || remark.billingTotalAmount);
    if (!(invoice > 0)) throw new Error('Invoice amount is required.');
    const sum = Math.round((company + employee + third) * 100) / 100;
    const target = Math.round(invoice * 100) / 100;
    if (Math.abs(sum - target) > 0.02) {
        throw new Error('Company, employee, and third-party amounts must equal the invoice amount.');
    }
    const approved = money(remark.approvedEmployeeShare ?? remark.employeeShare ?? remark.hrReviewEmployeePay ?? 0);
    if (employee > approved + 0.009 && !String(remark.employeeLiabilityIncreaseApprovedAt || '').trim()) {
        throw new Error(
            'Employee liability is above the approved share. Additional financial approval is required before payment can be finalized.',
        );
    }
    if (!isCarWashPaymentRemark(remark) && employee > 0 && !remarkHasVehicleDamageFine(remark)) {
        throw new Error('Add the Vehicle Damage Fine before finalizing this service.');
    }
}

function currentMonthStart() {
    return new Date().toISOString().slice(0, 7);
}

function currentMonthLabel(monthStart = currentMonthStart()) {
    const [y, m] = String(monthStart || '').split('-').map((x) => Number(x));
    if (!y || !m) return monthStart || '';
    try {
        return new Date(Date.UTC(y, m - 1, 1)).toLocaleString('en-US', {
            month: 'long',
            year: 'numeric',
            timeZone: 'UTC',
        });
    } catch {
        return monthStart;
    }
}

function partySuffix(index, count) {
    return count > 1 ? `-${String.fromCharCode(65 + index)}` : '';
}

async function resolveAutoApprovedWorkflow(hrHOD) {
    const now = new Date();
    const hrUser = hrHOD
        ? await User.findOne({ employeeId: hrHOD.employeeId }).select('_id').lean()
        : null;
    const accountsHOD = await getDepartmentHOD('accounts').catch(() => null);
    const accountsUser = accountsHOD
        ? await User.findOne({ employeeId: accountsHOD.employeeId }).select('_id').lean()
        : null;

    const step = (role, assignedTo, comment) => ({
        role,
        assignedTo: assignedTo || undefined,
        status: 'Approved',
        assignedAt: now,
        actionedAt: now,
        comment,
    });

    return {
        submittedTo: hrUser?._id || null,
        workflow: [
            step('HR', hrUser?._id, 'Auto-approved after service completion'),
            step('Accounts', accountsUser?._id, 'Auto-approved after service completion'),
            step('Management', hrUser?._id || accountsUser?._id, 'Auto-approved after service completion'),
        ],
    };
}

function isCompanyPayableLine(row) {
    const partyType = String(row?.partyType || '').trim().toLowerCase();
    if (partyType === 'company') return true;
    if (partyType === 'employee') return false;
    if (String(row?.employeeId || '').trim() === COMPANY_PARTY_ID) return true;
    if (!String(row?.employeeId || '').trim() && partyType !== 'employee') return true;
    return false;
}

function remarkEmployeeRows(remark = {}) {
    const rows = [];
    for (const source of [remark.employeeLiabilityRows, remark.hrReviewEmployeeRows]) {
        if (!Array.isArray(source)) continue;
        for (const row of source) {
            if (row) rows.push(row);
        }
    }
    return rows;
}

function fallbackEmployeeIdFromRemark(remark = {}, party = {}) {
    const rows = remarkEmployeeRows(remark).filter((row) => String(row?.employeeId || '').trim());
    const partyName = String(party.partyName || party.employeeName || '').trim().toLowerCase();
    if (partyName) {
        const named = rows.find((row) => String(row?.employeeName || row?.name || '').trim().toLowerCase() === partyName);
        if (named) return String(named.employeeId).trim();
    }
    const amount = money(party.amount);
    if (amount > 0) {
        const amountMatches = rows.filter((row) => Math.abs(money(row?.paidAmount) - amount) < 0.02);
        if (amountMatches.length === 1) return String(amountMatches[0].employeeId).trim();
    }
    if (rows.length === 1) return String(rows[0].employeeId).trim();
    return String(remark.vehicleDrivenById || remark.carDrivenByEmployeeId || '').trim();
}

function fillMissingEmployeeIds(lines = [], remark = {}) {
    return (Array.isArray(lines) ? lines : []).map((row) => {
        if (isCompanyPayableLine(row) || String(row?.employeeId || '').trim()) return row;
        const employeeId = fallbackEmployeeIdFromRemark(remark, {
            partyName: row?.partyName || row?.description || row?.employeeName,
            amount: row?.amount,
        });
        return employeeId ? { ...row, employeeId } : row;
    });
}

function escapeRegex(value) {
    return String(value || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

async function findEmployeeForFineParty(party = {}) {
    const populate = (query) =>
        query
            .populate(
                'primaryReportee',
                'firstName lastName employeeId companyEmail workEmail personalEmail email',
            )
            .populate('company', 'name nickName companyName')
            .lean()
            .catch(() => null);

    const id = String(party.employeeId || '').trim();
    if (id) {
        if (/^[a-fA-F0-9]{24}$/.test(id)) {
            const byMongoId = await populate(EmployeeBasic.findById(id));
            if (byMongoId) return byMongoId;
        }
        const byCode = await populate(EmployeeBasic.findOne({ employeeId: id }));
        if (byCode) return byCode;
    }

    const name = String(party.partyName || '').trim();
    if (!name || /^employee$/i.test(name)) return null;
    const parts = name.split(/\s+/).filter(Boolean);
    if (parts.length < 2) return null;
    const matches = await EmployeeBasic.find({
        firstName: new RegExp(`^${escapeRegex(parts[0])}$`, 'i'),
        lastName: new RegExp(`^${escapeRegex(parts.slice(1).join(' '))}$`, 'i'),
    })
        .populate(
            'primaryReportee',
            'firstName lastName employeeId companyEmail workEmail personalEmail email',
        )
        .populate('company', 'name nickName companyName')
        .limit(2)
        .lean()
        .catch(() => []);
    return matches.length === 1 ? matches[0] : null;
}

/**
 * Map billingPayables → fine parties (amount > 0).
 */
export function resolveFinePartiesFromBillingPayables(lines = []) {
    const parties = [];
    for (const row of Array.isArray(lines) ? lines : []) {
        const amount = money(row?.amount);
        if (!(amount > 0)) continue;
        const company = isCompanyPayableLine(row);
        const employeeId = company
            ? COMPANY_PARTY_ID
            : String(row?.employeeId || '').trim();
        const partyName = String(row?.partyName || row?.description || '').trim();
        if (!company && !employeeId && !partyName) continue;
        parties.push({
            employeeId: employeeId || (company ? COMPANY_PARTY_ID : ''),
            partyName: partyName || (company ? 'Company' : 'Employee'),
            amount,
            isCompany: company,
        });
    }
    return parties;
}

function resolveServicePaymentByMode(remark = {}) {
    const raw = String(remark.paymentByMode || remark.liableOn || '').toLowerCase().trim();
    if (raw === 'person' || raw === 'employee') return 'person';
    if (raw === 'split' || raw === 'both') return 'split';
    if (raw === 'company') return 'company';

    const companyPay = money(remark.hrReviewCompanyPay ?? remark.companyPayAmount);
    const employeePay = money(remark.hrReviewEmployeePay ?? remark.employeePayAmount);
    const empRows = Array.isArray(remark.employeeLiabilityRows) ? remark.employeeLiabilityRows : [];
    const hasEmployeeRows = empRows.some((row) => money(row?.paidAmount) > 0);

    if (hasEmployeeRows || employeePay > 0) {
        return companyPay > 0 ? 'split' : 'person';
    }
    return 'company';
}

/**
 * Fine-eligible parties: employee share only when payable by Employee or Both (split).
 * Company-only liability never creates a fine.
 */
export function resolveEmployeeFinePartiesForService(remark = {}, service = {}) {
    const mode = resolveServicePaymentByMode(remark);
    if (mode === 'company') return [];

    const payables = resolveServiceCompletionBillingPayables(remark, service);
    const employeePayables = payables.filter((row) => !isCompanyPayableLine(row));
    return resolveFinePartiesFromBillingPayables(employeePayables);
}

function resolveServiceCompletionBillingPayables(remark = {}, service = {}) {
    const mode = resolveServicePaymentByMode(remark);
    if (mode === 'company') return [];

    const existingLines = Array.isArray(remark.billingPayables) ? remark.billingPayables : [];
    if (existingLines.some((row) => money(row?.amount) > 0)) {
        return fillMissingEmployeeIds(
            existingLines.filter((row) => money(row?.amount) > 0),
            remark,
        );
    }

    const lines = [];
    const companyPay = money(remark.hrReviewCompanyPay ?? remark.companyPayAmount);
    const includeCompany = companyPay > 0 && mode === 'split';

    if (includeCompany) {
        const label =
            String(remark.companyPayPartyName || remark.companyName || 'Company').trim() || 'Company';
        lines.push({
            partyType: 'company',
            partyName: label,
            description: label,
            amount: companyPay,
        });
    }

    const empSource =
        Array.isArray(remark.hrReviewEmployeeRows) && remark.hrReviewEmployeeRows.length
            ? remark.hrReviewEmployeeRows
            : Array.isArray(remark.employeeLiabilityRows)
              ? remark.employeeLiabilityRows
              : [];

    if (mode !== 'company') {
        for (const row of empSource) {
            const amount = money(row?.paidAmount);
            if (!(amount > 0)) continue;
            lines.push({
                partyType: 'employee',
                partyName: String(row?.employeeName || row?.name || 'Employee').trim() || 'Employee',
                description: String(row?.employeeName || row?.name || 'Employee').trim() || 'Employee',
                employeeId: String(row?.employeeId || '').trim(),
                amount,
            });
        }
    }

    if (lines.length) return lines;

    const company = money(remark.hrReviewCompanyPay ?? remark.companyPayAmount);
    const employee = money(remark.hrReviewEmployeePay ?? remark.employeePayAmount);
    const splitSum = company + employee;
    const total =
        money(remark.billingTotalAmount) ||
        money(remark.garageBillAmount) ||
        money(remark.hrReviewApprovedAmount) ||
        money(remark.estimatedCost) ||
        money(remark.approvedAmount) ||
        money(remark.totalServiceCharge) ||
        money(service?.value) ||
        (splitSum > 0 ? splitSum : 0);

    if (total > 0 && mode === 'split') {
        const label =
            String(remark.companyPayPartyName || remark.companyName || 'Company').trim() || 'Company';
        return [
            {
                partyType: 'company',
                partyName: label,
                description: label,
                amount: total,
            },
        ];
    }

    return [];
}

async function dispatchVehicleDamageFineNotifications(created = [], reqUser = null) {
    const { syncDashboardAction } = await import('./syncDashboard.js');
    const { fineDashboardRequest, fineStillNeedsApprovalInbox } = await import('./fineStageAuth.js');
    for (const fine of created) {
        const pending = (fine.workflow || []).find((step) => step.status === 'Pending');
        if (!pending?.assignedTo || !fineStillNeedsApprovalInbox(fine)) continue;
        try {
            const kind = fineDashboardRequest([fine]);
            await syncDashboardAction({
                requestId: fine._id,
                requestType: kind.requestType || 'Fine',
                assignedTo: pending.assignedTo,
                status: 'Pending',
                requestedByName: reqUser?.name || '',
                extra1: fine.fineType || 'Vehicle Damage',
                extra2: `AED ${fine.fineAmount || 0}`,
            });
        } catch (err) {
            console.error('[VehicleServiceFine] Fine approval notice failed for', fine.fineId, err?.message || err);
        }
    }
}

/**
 * Bill units that need Vehicle Damage fines after Zoho success.
 * Accident: one unit per zohoBills[] row with zohoBillId.
 * Others: single unit from top-level / first bill.
 */
export function resolveZohoBillFineUnits(remark = {}, serviceTypeLabel = '') {
    const label = String(serviceTypeLabel || '').trim();
    const multi = Array.isArray(remark.zohoBills) ? remark.zohoBills.filter(Boolean) : [];
    const already = Array.isArray(remark.zohoBillVehicleDamageFines)
        ? remark.zohoBillVehicleDamageFines
        : [];
    const alreadyIds = new Set(
        already.map((row) => String(row?.zohoBillId || '').trim()).filter(Boolean),
    );

    if (label === 'Accident Repair' && multi.length) {
        return multi
            .map((bill, index) => {
                const zohoBillId = String(bill?.zohoBillId || '').trim();
                if (!zohoBillId || alreadyIds.has(zohoBillId)) return null;
                return {
                    key: String(bill?.id || bill?.costKey || `bill-${index + 1}`),
                    zohoBillId,
                    zohoBillNumber: String(bill?.zohoBillNumber || '').trim(),
                    costLabel: String(bill?.costLabel || '').trim(),
                    garageName: String(bill?.garageName || bill?.vendorName || remark.garageName || '').trim(),
                    billingPayables: Array.isArray(bill?.billingPayables)
                        ? bill.billingPayables
                        : [],
                };
            })
            .filter(Boolean);
    }

    const singleId =
        String(remark.zohoBillId || '').trim() ||
        String(multi[0]?.zohoBillId || '').trim();
    if (!singleId || alreadyIds.has(singleId)) return [];

    const payables =
        (Array.isArray(remark.billingPayables) && remark.billingPayables.length
            ? remark.billingPayables
            : null) ||
        (Array.isArray(multi[0]?.billingPayables) ? multi[0].billingPayables : []) ||
        [];

    return [
        {
            key: 'primary',
            zohoBillId: singleId,
            zohoBillNumber: String(
                remark.zohoBillNumber || multi[0]?.zohoBillNumber || '',
            ).trim(),
            costLabel: '',
            garageName: String(
                remark.garageName || remark.vendorName || multi[0]?.garageName || '',
            ).trim(),
            billingPayables: payables,
        },
    ];
}

async function createFineGroupForBillUnit({
    asset,
    service,
    remark,
    unit,
    serviceTypeLabel,
    reqUser,
    hrHOD,
    monthStart,
    settlementContext = 'service_completion',
}) {
    const mode = resolveServicePaymentByMode(remark);
    if (mode === 'company') {
        return { created: [], skipped: true, reason: 'company_only_liability' };
    }

    let parties = resolveFinePartiesFromBillingPayables(fillMissingEmployeeIds(unit.billingPayables, remark));
    parties = parties.filter((party) => !party.isCompany);
    parties = parties.map((party) => ({
        ...party,
        employeeId: String(party.employeeId || '').trim() || fallbackEmployeeIdFromRemark(remark, party),
    }));
    if (!parties.length) {
        return { created: [], skipped: true, reason: 'no_employee_liability' };
    }

    const isGroup = parties.length > 1;
    const baseFineId = await generateFineIdInternal();
    const monthLabel = currentMonthLabel(monthStart);
    const now = new Date();
    const costBit = unit.costLabel ? ` — ${unit.costLabel}` : '';
    const billBit =
        settlementContext === 'zoho_bill'
            ? unit.zohoBillNumber
                ? ` (Zoho ${unit.zohoBillNumber})`
                : unit.zohoBillId
                  ? ` (Zoho ${unit.zohoBillId})`
                  : ''
            : '';
    const description = `${serviceTypeLabel} Vehicle Damage${costBit}${billBit} — ${
        asset.assetId || asset.name || 'Vehicle'
    } — ${monthLabel}`;
    const atCompletion = settlementContext === 'service_completion';

    const created = [];
    let companyObjectId = null;
    let companyName = '';

    const partyCompanyId = String(remark.companyPayPartyId || '').trim();
    const partyCompanyName = String(
        remark.companyPayPartyName || remark.companyName || '',
    ).trim();
    if (partyCompanyId && /^[a-fA-F0-9]{24}$/.test(partyCompanyId)) {
        const companyDoc = await Company.findById(partyCompanyId)
            .select('name nickName companyName companyShortName tradeName')
            .lean()
            .catch(() => null);
        if (companyDoc?._id) {
            companyObjectId = companyDoc._id;
            companyName =
                companyDoc.nickName ||
                companyDoc.companyShortName ||
                companyDoc.companyName ||
                companyDoc.tradeName ||
                companyDoc.name ||
                partyCompanyName ||
                '';
        }
    }
    if (!companyName && partyCompanyName && !/^Company$/i.test(partyCompanyName)) {
        companyName = partyCompanyName;
    }

    for (let i = 0; i < parties.length; i += 1) {
        const party = parties[i];
        const emp = party.isCompany ? null : await findEmployeeForFineParty(party);
        const resolvedEmployeeId = party.isCompany
            ? COMPANY_PARTY_ID
            : String(emp?.employeeId || party.employeeId || '').trim();
        if (!resolvedEmployeeId) {
            throw new Error('Employee is required for the Vehicle Damage Fine.');
        }

        const empName = party.isCompany
            ? party.partyName || companyName || 'Company'
            : `${emp?.firstName || ''} ${emp?.lastName || ''}`.trim() ||
              party.partyName ||
              party.employeeId;

        if (!companyObjectId && emp?.company?._id) {
            companyObjectId = emp.company._id;
            if (!companyName) {
                companyName =
                    emp.company.nickName || emp.company.companyName || emp.company.name || '';
            }
        }

        const isCompanyParty = Boolean(party.isCompany);
        const fineStatus = 'Pending';
        const paidAmount = 0;

        const finePayload = {
            fineId: `${baseFineId}${partySuffix(i, parties.length)}`,
            assignedEmployees: [
                {
                    employeeId: resolvedEmployeeId,
                    employeeName: empName,
                    daysWorked: 0,
                    individualAmount: party.amount,
                    approvalStatus: 'Pending',
                },
            ],
            fineType: 'Vehicle Damage',
            fineStatus,
            fineAmount: party.amount,
            totalFineAmount: party.amount,
            paidAmount,
            employeeAmount: isCompanyParty ? 0 : party.amount,
            companyAmount: isCompanyParty ? party.amount : 0,
            serviceCharge: 0,
            payableDuration: 1,
            monthStart,
            originalMonthStart: monthStart,
            originalPayableDuration: 1,
            description,
            awardedDate: now,
            remarks: isCompanyParty
                ? atCompletion
                    ? `${serviceTypeLabel} company liability — service completed`
                    : `${serviceTypeLabel} company liability settled with Zoho bill${
                          unit.zohoBillId ? ` ${unit.zohoBillId}` : ''
                      } — auto-marked Paid`
                : atCompletion
                  ? `${serviceTypeLabel} employee liability — service completed, awaiting payment`
                  : `${serviceTypeLabel} employee liability from Zoho bill${
                        unit.zohoBillId ? ` ${unit.zohoBillId}` : ''
                    } — approved, awaiting employee payment`,
            category: 'Damage',
            subCategory: 'Vehicle Damage',
            vehicleId: asset.assetId || '',
            assetId: asset._id,
            assetName: asset.name || '',
            company: companyObjectId,
            companyName,
            fineSource: unit.garageName || remark.garageName || serviceTypeLabel,
            sourceOfIncome: 'Salary',
            responsibleFor: isCompanyParty ? 'Company' : 'Employee',
            createdBy: reqUser?._id || reqUser?.id,
        };

        const { applyInitialFineRoute } = await import('./fineAdminCreateGate.js');
        const routed = await applyInitialFineRoute(finePayload, { creator: reqUser });
        if (!routed.ok) {
            throw new Error(routed.message || 'Fine approval route is not configured.');
        }
        const saved = await new Fine(finePayload).save();
        created.push(saved);
    }

    // No pending dashboard action — workflow already fully approved.

    return { created, skipped: false, isGroup };
}

/**
 * Create Vehicle Damage fines when Complete Service marks the visit complete.
 * Idempotent via remark.vehicleDamageFinesCreatedAt.
 */
export async function createVehicleServiceCompletionDamageFines({
    asset,
    service,
    reqUser = null,
    serviceTypeLabel = '',
    appendActivity = null,
} = {}) {
    const label = String(serviceTypeLabel || service?.serviceType || '').trim();
    if (!SUPPORTED_LABELS.has(label)) {
        return { ok: true, skipped: true, created: [], message: 'Service type not eligible.' };
    }
    if (!asset || !service) {
        return { ok: false, created: [], message: 'Asset and service are required.' };
    }

    const remark = parseRemark(service);
    if (String(remark.vehicleDamageFinesCreatedAt || '').trim()) {
        return {
            ok: true,
            skipped: true,
            created: [],
            message: 'Vehicle Damage fines already created for this service.',
        };
    }

    const paymentMode = resolveServicePaymentByMode(remark);
    if (paymentMode === 'company') {
        return {
            ok: true,
            skipped: true,
            created: [],
            message: 'Company-only payment — no fines to create.',
        };
    }

    const parties = resolveEmployeeFinePartiesForService(remark, service);
    if (!parties.length) {
        return {
            ok: true,
            skipped: true,
            created: [],
            message: 'No employee liability — no fines to create.',
        };
    }

    const payables = resolveServiceCompletionBillingPayables(remark, service).filter(
        (row) => !isCompanyPayableLine(row),
    );
    const hrHOD = await getDepartmentHOD('hr');
    const monthStart = currentMonthStart();
    const unit = {
        key: 'service_completion',
        garageName: String(remark.garageName || remark.vendorName || '').trim(),
        billingPayables: payables,
    };

    let allCreated = [];
    try {
        const result = await createFineGroupForBillUnit({
            asset,
            service,
            remark,
            unit,
            serviceTypeLabel: label,
            reqUser,
            hrHOD,
            monthStart,
            settlementContext: 'service_completion',
        });
        allCreated = result.created || [];
    } catch (err) {
        console.error(
            '[VehicleServiceFine] Vehicle Damage fine failed on service completion:',
            err?.message || err,
        );
        return {
            ok: false,
            created: [],
            message: err?.message || 'Vehicle Damage fine create failed',
        };
    }

    if (allCreated.length) {
        remark.vehicleDamageFinesCreatedAt = new Date().toISOString();
        remark.serviceCompletionVehicleDamageFineIds = allCreated.map((f) => f.fineId);
        service.remark = JSON.stringify(remark);
        asset.markModified('services');

        if (typeof appendActivity === 'function') {
            appendActivity(service, {
                type: 'vehicle_damage_fines_created',
                byName: reqUser?.name || '',
                note:
                    allCreated.length === 1
                        ? `Vehicle Damage fine created (${allCreated[0].fineId})`
                        : `Vehicle Damage fine(s) created (${allCreated.length})`,
            });
        }

        await dispatchVehicleDamageFineNotifications(allCreated, reqUser);
        await asset.save().catch((error) => {
            console.error('[VehicleServiceFine] Could not store fine reference:', error?.message || error);
        });
    }

    return {
        ok: true,
        created: allCreated,
        count: allCreated.length,
        message: allCreated.length
            ? `Created ${allCreated.length} Vehicle Damage fine(s) on service completion.`
            : 'No Vehicle Damage fines created from pay split.',
    };
}

export async function submitLinkedVehicleDamageFine(req, res) {
    try {
        const AssetItem = (await import('../models/AssetItem.js')).default;
        const asset = await AssetItem.findById(req.params.id);
        if (!asset) return res.status(404).json({ message: 'Asset not found' });
        const service = asset.services?.id?.(req.params.serviceId);
        if (!service) return res.status(404).json({ message: 'Service not found' });
        const result = await createVehicleServiceCompletionDamageFines({
            asset,
            service,
            reqUser: req.user,
            serviceTypeLabel: service.serviceType,
        });
        if (!result?.ok) {
            return res.status(400).json({ message: result?.message || 'Could not submit the fine' });
        }
        const fresh = await AssetItem.findById(asset._id);
        const freshService = fresh?.services?.id?.(service._id) || service;
        const remark = parseRemark(freshService);
        const fineIds = result.created?.length
            ? result.created.map((row) => row.fineId)
            : remark.serviceCompletionVehicleDamageFineIds || [];
        if (fineIds.length) {
            try {
                const { sendVehicleServiceDamageFineApprovalEmails } = await import(
                    './sendVehicleServiceWorkflowEmail.js'
                );
                const mailed = await sendVehicleServiceDamageFineApprovalEmails({
                    asset: fresh || asset,
                    service: freshService,
                    remark,
                    fines: result.created || [],
                    fineIds,
                    reqUser: req.user,
                });
                if (mailed?.ok && !mailed.skipped) {
                    freshService.remark = JSON.stringify({
                        ...parseRemark(freshService),
                        vehicleDamageFineApprovalEmailAt: new Date().toISOString(),
                    });
                    fresh.markModified('services');
                    await fresh.save();
                }
            } catch (mailErr) {
                console.error('[VehicleDamageFine] Approver email failed:', mailErr?.message || mailErr);
            }
        }
        return res.json({
            message: result.message,
            fineIds,
            asset: fresh,
        });
    } catch (error) {
        return res.status(400).json({ message: error?.message || 'Could not submit the fine' });
    }
}

/**
 * Legacy: Zoho-bill-triggered fines. Skipped when fines were already created at Complete Service.
 * @deprecated Fines are created at Complete Service; kept for idempotent retries only.
 */
export async function createGarageZohoBillVehicleDamageFines({
    asset,
    service,
    reqUser = null,
    serviceTypeLabel = '',
} = {}) {
    const label = String(serviceTypeLabel || service?.serviceType || '').trim();
    if (!SUPPORTED_LABELS.has(label)) {
        return { ok: true, skipped: true, created: [], message: 'Service type not eligible.' };
    }
    if (!asset || !service) {
        return { ok: false, created: [], message: 'Asset and service are required.' };
    }

    const remark = parseRemark(service);
    if (String(remark.vehicleDamageFinesCreatedAt || '').trim()) {
        return {
            ok: true,
            skipped: true,
            created: [],
            message: 'Vehicle Damage fines already created at service completion.',
        };
    }

    const units = resolveZohoBillFineUnits(remark, label);
    if (!units.length) {
        return {
            ok: true,
            skipped: true,
            created: [],
            message: 'No new Zoho bills need Vehicle Damage fines.',
        };
    }

    const hrHOD = await getDepartmentHOD('hr');
    const monthStart = currentMonthStart();
    const allCreated = [];
    const stamp = Array.isArray(remark.zohoBillVehicleDamageFines)
        ? [...remark.zohoBillVehicleDamageFines]
        : [];

    for (const unit of units) {
        try {
            const result = await createFineGroupForBillUnit({
                asset,
                service,
                remark,
                unit,
                serviceTypeLabel: label,
                reqUser,
                hrHOD,
                monthStart,
                settlementContext: 'zoho_bill',
            });
            if (result.created?.length) {
                allCreated.push(...result.created);
                stamp.push({
                    zohoBillId: unit.zohoBillId,
                    zohoBillNumber: unit.zohoBillNumber || '',
                    costLabel: unit.costLabel || '',
                    fineIds: result.created.map((f) => f.fineId),
                    fineMongoIds: result.created.map((f) => String(f._id)),
                    isGroup: Boolean(result.isGroup),
                    monthStart,
                    createdAt: new Date().toISOString(),
                });
            } else {
                // Mark bill so we don't retry empty company-only forever without stamp?
                // Only stamp when we actually created, so payables fixed later can still create.
            }
        } catch (err) {
            console.error(
                '[GarageZohoFine] Vehicle Damage fine failed for bill',
                unit.zohoBillId,
                err?.message || err,
            );
        }
    }

    if (stamp.length !== (remark.zohoBillVehicleDamageFines || []).length || allCreated.length) {
        remark.zohoBillVehicleDamageFines = stamp;
        remark.vehicleDamageFinesCreatedAt = new Date().toISOString();
        service.remark = JSON.stringify(remark);
        asset.markModified('services');
    }

    await dispatchVehicleDamageFineNotifications(allCreated, reqUser);

    return {
        ok: true,
        created: allCreated,
        count: allCreated.length,
        message: allCreated.length
            ? `Created ${allCreated.length} Vehicle Damage fine(s) for ${units.length} Zoho bill(s).`
            : 'No Vehicle Damage fines created from bill payables.',
    };
}

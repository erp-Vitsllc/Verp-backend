import { getCompleteEmployee, findEmployeeBasicByRouteId } from "../../services/employeeService.js";
import { checkLeftUserEligibility } from "../../utils/employeeLeftUserEligibility.js";
import { applyEmployeeLeftUserStatus, LEFT_USER_STATUS, applyEmployeeReturnFromLeftUser } from "../../utils/applyEmployeeLeftUserStatus.js";
import { isRequestUserDesignatedFlowchartHr } from "../../utils/isDesignatedFlowchartHr.js";
import { queueOrTriggerProfileChange } from "../../utils/pushPendingReactivationChange.js";
import { notifyLeftUserPendingHr, queueLeftUserReturnForHr } from "../../utils/employeeLeftUserWorkflow.js";
import { canRequestLeftUserChange } from "../../utils/workDetailsHrAccess.js";

export const getLeftUserEligibility = async (req, res) => {
    try {
        if (!(await canRequestLeftUserChange(req))) {
            return res.status(403).json({
                message: "Work Details edit is required to set or update Left User.",
            });
        }
        const employee = await getCompleteEmployee(req.params.id);
        if (!employee) {
            return res.status(404).json({ message: "Employee not found" });
        }

        const result = await checkLeftUserEligibility(employee);
        return res.status(200).json(result);
    } catch (err) {
        console.error(err);
        return res.status(500).json({ message: err.message });
    }
};

export const markEmployeeLeftUser = async (req, res) => {
    try {
        if (!(await canRequestLeftUserChange(req))) {
            return res.status(403).json({
                message: "Work Details edit is required to set Left User.",
            });
        }
        const employee = await findEmployeeBasicByRouteId(req.params.id);

        if (!employee) {
            return res.status(404).json({ message: "Employee not found" });
        }

        if (employee.status === LEFT_USER_STATUS) {
            return res.status(400).json({ message: "Employee is already marked as Left User." });
        }

        if (req.body?.gratuityPaidConfirmed !== true) {
            return res.status(400).json({
                message: "Confirm that employee gratuity is paid before marking Left User.",
            });
        }

        const fullEmployee = await getCompleteEmployee(employee.employeeId);
        const { eligible, blockers, checks } = await checkLeftUserEligibility(fullEmployee);

        if (!eligible) {
            return res.status(400).json({
                message: blockers[0]?.message || "Employee cannot be marked as Left User.",
                blockers,
                checks,
            });
        }

        const isDesignatedHr = await isRequestUserDesignatedFlowchartHr(req);

        if (!isDesignatedHr) {
            await queueOrTriggerProfileChange({
                employeeId: employee.employeeId,
                actor: req.user,
                reason: "Left User status requested",
                employeeBasic: employee.toObject ? employee.toObject() : employee,
                changeEntry: {
                    card: "Work Details",
                    reason: "Mark as Left User",
                    section: "workDetails",
                    changeType: "update",
                    targetIndex: null,
                    previousData: { status: employee.status },
                    proposedData: { status: LEFT_USER_STATUS },
                },
            });

            try {
                await notifyLeftUserPendingHr({
                    req,
                    employee: {
                        _id: employee._id,
                        employeeId: employee.employeeId,
                        firstName: employee.firstName,
                        lastName: employee.lastName,
                        status: employee.status,
                    },
                    previousStatus: employee.status,
                });
            } catch (notifyErr) {
                console.error("[markEmployeeLeftUser] notifyLeftUserPendingHr:", notifyErr);
            }

            const completeEmployee = await getCompleteEmployee(employee.employeeId);
            delete completeEmployee.password;

            return res.status(200).json({
                message: "Left User change queued for HR activation approval.",
                queuedForHrApproval: true,
                employee: completeEmployee,
            });
        }

        await applyEmployeeLeftUserStatus(employee);

        const completeEmployee = await getCompleteEmployee(employee.employeeId);
        delete completeEmployee.password;

        return res.status(200).json({
            message: "Employee marked as Left User.",
            queuedForHrApproval: false,
            employee: completeEmployee,
        });
    } catch (err) {
        console.error(err);
        return res.status(500).json({ message: err.message });
    }
};

export const returnEmployeeFromLeftUser = async (req, res) => {
    try {
        if (!(await canRequestLeftUserChange(req))) {
            return res.status(403).json({
                message: "Work Details edit is required to update Left User status.",
            });
        }

        const employee = await findEmployeeBasicByRouteId(req.params.id);

        if (!employee) {
            return res.status(404).json({ message: "Employee not found" });
        }

        if (employee.status !== LEFT_USER_STATUS) {
            return res.status(400).json({ message: "Employee is not marked as Left User." });
        }

        const isDesignatedHr = await isRequestUserDesignatedFlowchartHr(req);
        if (!isDesignatedHr) {
            await queueLeftUserReturnForHr({ req, employee });
            const completeEmployee = await getCompleteEmployee(employee.employeeId);
            delete completeEmployee.password;
            return res.status(200).json({
                message: "Return from Left User queued for HR approval. Status stays Left User until HR accepts.",
                queuedForHrApproval: true,
                employee: completeEmployee,
            });
        }

        await applyEmployeeReturnFromLeftUser(employee);

        const completeEmployee = await getCompleteEmployee(employee.employeeId);
        delete completeEmployee.password;

        return res.status(200).json({
            message:
                "Employee returned to Probation with inactive profile. Prior data archived to Old Documents; documents with a valid expiry date remain on Live Documents.",
            queuedForHrApproval: false,
            employee: completeEmployee,
        });
    } catch (err) {
        console.error(err);
        return res.status(500).json({ message: err.message });
    }
};

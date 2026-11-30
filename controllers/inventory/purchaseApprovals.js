import { sendError } from './http.js';
import {
    approveHeldPurchaseApproval,
    listHeldPurchaseApprovals,
    rejectHeldPurchaseApproval,
} from '../../utils/purchaseApproval.js';

export async function listPurchaseApprovals(req, res) {
    try {
        res.json(await listHeldPurchaseApprovals(req));
    } catch (error) {
        sendError(res, error);
    }
}

export async function approvePurchaseApproval(req, res) {
    try {
        res.json(await approveHeldPurchaseApproval(req));
    } catch (error) {
        sendError(res, error);
    }
}

export async function rejectPurchaseApproval(req, res) {
    try {
        res.json(await rejectHeldPurchaseApproval(req));
    } catch (error) {
        sendError(res, error);
    }
}

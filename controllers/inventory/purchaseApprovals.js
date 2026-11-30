import { sendError } from './http.js';
import {
    approveHeldPurchaseApproval,
    listHeldPurchaseApprovals,
    rejectHeldPurchaseApproval,
    readHeldPurchaseApproval,
    updateHeldPurchaseApproval,
    withdrawHeldPurchaseApproval,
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

export async function getPurchaseApproval(req, res) {
    try {
        res.json(await readHeldPurchaseApproval(req));
    } catch (error) {
        sendError(res, error);
    }
}

export async function updatePurchaseApproval(req, res) {
    try {
        res.json(await updateHeldPurchaseApproval(req));
    } catch (error) {
        sendError(res, error);
    }
}

export async function withdrawPurchaseApproval(req, res) {
    try {
        res.json(await withdrawHeldPurchaseApproval(req));
    } catch (error) {
        sendError(res, error);
    }
}

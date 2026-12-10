import express from 'express';
import { protect } from '../middleware/authMiddleware.js';
import { checkPermission, checkPermissionAny } from '../middleware/permissionMiddleware.js';
import {
    applyWorkOrderQuotationChanges,
    createWorkOrder,
    getNextWorkOrderNo,
    getWorkOrder,
    getWorkOrderActualBoq,
    getWorkOrderBoqCatalog,
    getWorkOrderCustomers,
    getWorkOrderQuotationChanges,
    getWorkOrderQuotationFile,
    getWorkOrderQuotationUse,
    getWorkOrderSalespeople,
    getWorkOrderVendors,
    getVendorLpoDraft,
    getVendorLpoForm,
    getVendorLpoList,
    getVendorLpoPdf,
    getWorkOrders,
    updateWorkOrder,
    updateWorkOrderBudget,
} from '../controllers/workOrderController.js';

const router = express.Router();

router.use(protect);

router.get('/next-no', checkPermission('production', 'view'), getNextWorkOrderNo);
router.get('/salespeople', checkPermission('production', 'view'), getWorkOrderSalespeople);
router.get('/customers', checkPermission('production', 'view'), getWorkOrderCustomers);
router.get('/vendors', checkPermission('production', 'view'), getWorkOrderVendors);
router.get('/boq-catalog', checkPermission('production', 'view'), getWorkOrderBoqCatalog);
router.get('/quotation-used', checkPermission('production', 'view'), getWorkOrderQuotationUse);
router.get('/', checkPermission('production', 'view'), getWorkOrders);
router.post('/', checkPermissionAny('production', ['create', 'view']), createWorkOrder);
router.post('/:id/budget', checkPermissionAny('production', ['edit', 'create', 'view']), updateWorkOrderBudget);
router.get('/:id/quotation-changes', checkPermission('production', 'view'), getWorkOrderQuotationChanges);
router.get('/:id/quotation-file', checkPermission('production', 'view'), getWorkOrderQuotationFile);
router.get('/:id/actual-boq', checkPermission('production', 'view'), getWorkOrderActualBoq);
router.get('/:id/vendor-lpo-draft', checkPermission('production', 'view'), getVendorLpoDraft);
router.get('/:id/vendor-lpo-form', checkPermission('production', 'view'), getVendorLpoForm);
router.get('/:id/vendor-lpo-pdf', checkPermission('production', 'view'), getVendorLpoPdf);
router.get('/:id/vendor-lpos', checkPermission('production', 'view'), getVendorLpoList);
router.post('/:id/quotation-changes', checkPermissionAny('production', ['edit', 'create', 'view']), applyWorkOrderQuotationChanges);
router.get('/:id', checkPermission('production', 'view'), getWorkOrder);
router.patch('/:id', checkPermissionAny('production', ['edit', 'create', 'view']), updateWorkOrder);

export default router;

const express = require('express');
const router = express.Router();
const tenantController = require('../controllers/tenantController');
const { verifyToken, requireSuperAdmin } = require('../middleware/auth');

router.use(verifyToken, requireSuperAdmin);

router.post('/run-autopay-sync-all', tenantController.runAutoPaySyncAll);
router.get('/', tenantController.getTenants);
router.get('/:id', tenantController.getTenantById);
router.post('/', tenantController.createTenant);
router.put('/:id', tenantController.updateTenant);
router.delete('/:id', tenantController.deleteTenant);
router.post('/:id/subscription', tenantController.extendSubscription);
router.post('/:id/grant-booster', tenantController.grantBooster);
router.post('/:id/reconcile-payments', tenantController.reconcileTenantPayments);

module.exports = router;

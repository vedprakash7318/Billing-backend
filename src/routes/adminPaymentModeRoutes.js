const express = require('express');
const router = express.Router();
const controller = require('../controllers/adminPaymentModeController');
const { verifyToken, requireAdmin, requireStoreOwner, attachTenant, requireActiveSubscription } = require('../middleware/auth');

router.use(verifyToken, requireAdmin, attachTenant);

router.get('/', controller.getPaymentModes);
router.post('/', requireStoreOwner, requireActiveSubscription, controller.createPaymentMode);
router.put('/:id/toggle', requireStoreOwner, requireActiveSubscription, controller.togglePaymentMode);
router.delete('/:id', requireStoreOwner, requireActiveSubscription, controller.deletePaymentMode);

module.exports = router;

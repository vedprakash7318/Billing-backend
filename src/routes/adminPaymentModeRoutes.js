const express = require('express');
const router = express.Router();
const controller = require('../controllers/adminPaymentModeController');
const { verifyToken, requireAdmin, requireStoreOwner, attachTenant } = require('../middleware/auth');

router.use(verifyToken, requireAdmin, attachTenant);

router.get('/', controller.getPaymentModes);
router.post('/', requireStoreOwner, controller.createPaymentMode);
router.put('/:id/toggle', requireStoreOwner, controller.togglePaymentMode);
router.delete('/:id', requireStoreOwner, controller.deletePaymentMode);

module.exports = router;

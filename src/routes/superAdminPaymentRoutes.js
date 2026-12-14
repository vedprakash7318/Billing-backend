const express = require('express');
const router = express.Router();
const superAdminPaymentController = require('../controllers/superAdminPaymentController');
const { verifyToken, requireSuperAdmin } = require('../middleware/auth');

router.use(verifyToken, requireSuperAdmin);

router.get('/', superAdminPaymentController.getPaymentRecords);
router.get('/autopay-users', superAdminPaymentController.getAutoPayUsers);

module.exports = router;

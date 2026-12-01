const express = require('express');
const router = express.Router();
const billSettingController = require('../controllers/billSettingController');
const { verifyToken, requireStoreOwner, attachTenant } = require('../middleware/auth');

router.use(verifyToken, requireStoreOwner, attachTenant);

router.get('/', billSettingController.getBillSettings);
router.put('/', billSettingController.updateBillSettings);

module.exports = router;

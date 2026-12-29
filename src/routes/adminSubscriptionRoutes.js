const express = require('express');
const router = express.Router();
const adminSubscriptionController = require('../controllers/adminSubscriptionController');
const { verifyToken, requireStoreOwner, attachTenant } = require('../middleware/auth');

router.use(verifyToken, requireStoreOwner, attachTenant);

router.get('/', adminSubscriptionController.getSubscriptionOverview);
router.post('/create-order', adminSubscriptionController.createRazorpayOrder);
router.post('/verify-payment', adminSubscriptionController.verifyRazorpayPayment);
router.post('/activate-free', adminSubscriptionController.activateFreePlan);
router.post('/recharge/create-order', adminSubscriptionController.createAddOnOrder);
router.post('/recharge/verify-payment', adminSubscriptionController.verifyAddOnPayment);
router.post('/toggle-autopay', adminSubscriptionController.toggleAutoPay);
router.post('/setup-autopay-order', adminSubscriptionController.setupAutoPayMandateOrder);
router.post('/verify-autopay-mandate', adminSubscriptionController.verifyAutoPayMandate);
router.post('/cancel-autopay', adminSubscriptionController.cancelAutoPay);
router.get('/sync-autopay-status', adminSubscriptionController.syncAutoPayStatus);
router.post('/reconcile', adminSubscriptionController.reconcileOwnPayments);
router.post('/check-pending', adminSubscriptionController.checkPendingPayment);
router.post('/record-failed-attempt', adminSubscriptionController.recordFailedAttempt);
router.get('/invoice/:paymentId/pdf', adminSubscriptionController.downloadSaasGstInvoicePdf);

module.exports = router;

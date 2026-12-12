const express = require('express');
const router = express.Router();
const publicPurchaseController = require('../controllers/publicPurchaseController');

router.get('/plans', publicPurchaseController.getPublicPlans);
router.post('/book-demo', publicPurchaseController.bookDemo);
router.post('/purchase/create-order', publicPurchaseController.createPurchaseOrder);
router.post('/purchase/verify-and-activate', publicPurchaseController.verifyAndActivatePurchase);
router.post('/purchase/activate-free', publicPurchaseController.activateFreePurchase);

module.exports = router;

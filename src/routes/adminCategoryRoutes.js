const express = require('express');
const router = express.Router();
const categoryController = require('../controllers/categoryController');
const { verifyToken, requireAdmin, attachTenant, requireActiveSubscription } = require('../middleware/auth');

router.use(verifyToken, requireAdmin, attachTenant);

router.get('/', categoryController.getCategories);
router.get('/:id', categoryController.getCategoryById);
router.post('/', requireActiveSubscription, categoryController.createCategory);
router.put('/:id', requireActiveSubscription, categoryController.updateCategory);
router.delete('/:id', requireActiveSubscription, categoryController.deleteCategory);

module.exports = router;

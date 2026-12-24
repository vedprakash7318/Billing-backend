const express = require('express');
const router = express.Router();
const employeeController = require('../controllers/employeeController');
const { verifyToken, requireStoreOwner, attachTenant, requireActiveSubscription } = require('../middleware/auth');

router.use(verifyToken, requireStoreOwner, attachTenant);

router.get('/', employeeController.getEmployees);
router.get('/:id', employeeController.getEmployeeById);
router.post('/', requireActiveSubscription, employeeController.createEmployee);
router.put('/:id', requireActiveSubscription, employeeController.updateEmployee);
router.delete('/:id', requireActiveSubscription, employeeController.deleteEmployee);

module.exports = router;

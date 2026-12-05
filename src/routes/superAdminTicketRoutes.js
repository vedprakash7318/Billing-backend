const express = require('express');
const router = express.Router();
const supportTicketController = require('../controllers/supportTicketController');
const { verifyToken, requireSuperAdmin } = require('../middleware/auth');

router.use(verifyToken, requireSuperAdmin);

router.get('/categories', supportTicketController.getSuperAdminCategories);
router.post('/categories', supportTicketController.addSupportCategory);
router.put('/categories/:catId', supportTicketController.updateSupportCategory);
router.delete('/categories/:catId', supportTicketController.deleteSupportCategory);

router.get('/', supportTicketController.getAllTickets);
router.put('/:id', supportTicketController.updateTicketResolution);

module.exports = router;

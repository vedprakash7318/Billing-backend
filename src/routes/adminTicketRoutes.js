const express = require('express');
const router = express.Router();
const supportTicketController = require('../controllers/supportTicketController');
const { verifyToken, requireAdmin, attachTenant } = require('../middleware/auth');

router.use(verifyToken, requireAdmin, attachTenant);

router.get('/categories', supportTicketController.getClientCategories);
router.get('/', supportTicketController.getMyTickets);
router.post('/', supportTicketController.createTicket);

module.exports = router;

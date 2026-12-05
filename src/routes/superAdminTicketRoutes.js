const express = require('express');
const router = express.Router();
const supportTicketController = require('../controllers/supportTicketController');
const { verifyToken, requireSuperAdmin } = require('../middleware/auth');

router.use(verifyToken, requireSuperAdmin);

router.get('/', supportTicketController.getAllTickets);
router.put('/:id', supportTicketController.updateTicketResolution);

module.exports = router;

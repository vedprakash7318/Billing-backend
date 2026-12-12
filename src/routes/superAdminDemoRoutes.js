const express = require('express');
const router = express.Router();
const demoRequestController = require('../controllers/demoRequestController');
const { verifyToken, requireSuperAdmin } = require('../middleware/auth');

router.use(verifyToken, requireSuperAdmin);

router.get('/', demoRequestController.listDemoRequests);
router.put('/:id', demoRequestController.updateDemoRequest);
router.delete('/:id', demoRequestController.deleteDemoRequest);

module.exports = router;

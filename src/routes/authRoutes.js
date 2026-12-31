const express = require('express');
const path = require('path');
const fs = require('fs');
const multer = require('multer');
const router = express.Router();
const authController = require('../controllers/authController');
const { verifyToken, requireStoreOwner, attachTenant, requireActiveSubscription } = require('../middleware/auth');

const logosDir = path.join(__dirname, '../../uploads/logos');
fs.mkdirSync(logosDir, { recursive: true });

const ALLOWED_LOGO_MIME = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/jpg': '.jpg',
  'image/webp': '.webp',
};

const logoStorage = multer.diskStorage({
  destination: (req, file, cb) => {
    fs.mkdirSync(logosDir, { recursive: true });
    cb(null, logosDir);
  },
  filename: (req, file, cb) => {
    const ext = ALLOWED_LOGO_MIME[file.mimetype] || '.png';
    const tenantPart = req.tenant?._id?.toString() || 'store';
    cb(null, `logo_${tenantPart}_${Date.now()}${ext}`);
  },
});

const uploadLogoMiddleware = multer({
  storage: logoStorage,
  limits: { fileSize: 3 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    if (!ALLOWED_LOGO_MIME[file.mimetype]) {
      return cb(new Error('Only PNG, JPG, or WebP logo images are allowed.'));
    }
    cb(null, true);
  },
});

const handleLogoUpload = (req, res, next) => {
  uploadLogoMiddleware.single('logo')(req, res, (err) => {
    if (err) {
      return res.status(400).json({
        success: false,
        error: err.message || 'Invalid store logo image (max 3MB).',
      });
    }
    next();
  });
};

router.post('/super-admin/login', authController.superAdminLogin);
router.post('/login', authController.superAdminLogin);
router.post('/admin/login', authController.clientAdminLogin);
router.get('/me', verifyToken, authController.getMe);
router.get('/profile', verifyToken, authController.getProfile);
router.put('/profile', verifyToken, authController.updateProfile);
router.post('/profile/logo', verifyToken, requireStoreOwner, attachTenant, requireActiveSubscription, handleLogoUpload, authController.uploadStoreLogo);
router.delete('/profile/logo', verifyToken, requireStoreOwner, attachTenant, requireActiveSubscription, authController.deleteStoreLogo);

module.exports = router;

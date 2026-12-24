const express = require('express');
const path = require('path');
const fs = require('fs');
const multer = require('multer');
const router = express.Router();
const billSettingController = require('../controllers/billSettingController');
const { verifyToken, requireStoreOwner, attachTenant, requireActiveSubscription } = require('../middleware/auth');

const signaturesDir = path.join(__dirname, '../../uploads/signatures');
fs.mkdirSync(signaturesDir, { recursive: true });

const ALLOWED_MIME_MAP = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/jpg': '.jpg',
  'image/webp': '.webp',
};

const storage = multer.diskStorage({
  destination: (req, file, cb) => {
    fs.mkdirSync(signaturesDir, { recursive: true });
    cb(null, signaturesDir);
  },
  filename: (req, file, cb) => {
    const ext = ALLOWED_MIME_MAP[file.mimetype] || '.png';
    const tenantPart = req.tenant?._id?.toString() || 'store';
    cb(null, `sig_${tenantPart}_${Date.now()}${ext}`);
  },
});

const upload = multer({
  storage,
  limits: { fileSize: 3 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    if (!ALLOWED_MIME_MAP[file.mimetype]) {
      return cb(new Error('Only PNG, JPG, or WebP signature images are allowed.'));
    }
    cb(null, true);
  },
});

const handleSignatureUpload = (req, res, next) => {
  upload.single('signature')(req, res, (err) => {
    if (err) {
      return res.status(400).json({
        success: false,
        error: err.message || 'Invalid signature image file (max 3MB).',
      });
    }
    next();
  });
};

router.use(verifyToken, requireStoreOwner, attachTenant);

router.get('/', billSettingController.getBillSettings);
router.put('/', requireActiveSubscription, billSettingController.updateBillSettings);
router.post('/signature', requireActiveSubscription, handleSignatureUpload, billSettingController.uploadSignature);
router.delete('/signature', requireActiveSubscription, billSettingController.deleteSignature);

module.exports = router;

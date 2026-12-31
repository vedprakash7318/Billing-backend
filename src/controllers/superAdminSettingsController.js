const GlobalSetting = require('../models/GlobalSetting');
const cache = require('../utils/cache');

function serializeSettingsForSuperAdmin(settings) {
  const obj = settings.toObject ? settings.toObject() : { ...settings };
  const hasWebhookSecretConfigured = Boolean(
    (process.env.RAZORPAY_WEBHOOK_SECRET || '').trim() || (obj.razorpayWebhookSecret || '').trim()
  );
  delete obj.razorpayKeyId;
  delete obj.razorpayKeySecret;
  delete obj.razorpayWebhookSecret;
  obj.hasWebhookSecretConfigured = hasWebhookSecretConfigured;
  return obj;
}

// GET Global Settings (fetch or init)
exports.getGlobalSettings = async (req, res) => {
  try {
    let settings = await GlobalSetting.findOne();
    if (!settings) {
      settings = await GlobalSetting.create({
        isSmsGloballyEnabled: true,
        isWhatsAppGloballyEnabled: true,
        smsDisabledNotice: 'SMS service is temporarily paused by Super Admin for maintenance.',
        whatsAppDisabledNotice: 'WhatsApp messaging is temporarily paused by Super Admin for maintenance.',
        maintenanceMode: false,
        appDownloadUrl: process.env.APP_DOWNLOAD_URL || '',
        adminWebUrl: process.env.ADMIN_WEB_URL || '',
      });
    }
    return res.json({
      success: true,
      data: serializeSettingsForSuperAdmin(settings),
    });
  } catch (error) {
    console.error('getGlobalSettings error:', error);
    return res.status(500).json({ success: false, error: error.message || 'Error fetching global settings' });
  }
};

// UPDATE Global Settings
exports.updateGlobalSettings = async (req, res) => {
  try {
    const {
      isSmsGloballyEnabled,
      isWhatsAppGloballyEnabled,
      smsDisabledNotice,
      whatsAppDisabledNotice,
      maintenanceMode,
      appDownloadUrl,
      adminWebUrl,
      salesWhatsAppNumber,
      supportWhatsAppNumber,
      supportCallNumber,
      supportEmail,
      razorpayWebhookSecret,
    } = req.body;

    let settings = await GlobalSetting.findOne();
    if (!settings) {
      settings = new GlobalSetting();
    }

    if (isSmsGloballyEnabled !== undefined) settings.isSmsGloballyEnabled = Boolean(isSmsGloballyEnabled);
    if (isWhatsAppGloballyEnabled !== undefined) settings.isWhatsAppGloballyEnabled = Boolean(isWhatsAppGloballyEnabled);
    if (smsDisabledNotice !== undefined) settings.smsDisabledNotice = smsDisabledNotice;
    if (whatsAppDisabledNotice !== undefined) settings.whatsAppDisabledNotice = whatsAppDisabledNotice;
    if (maintenanceMode !== undefined) settings.maintenanceMode = Boolean(maintenanceMode);
    if (appDownloadUrl !== undefined) settings.appDownloadUrl = String(appDownloadUrl).trim();
    if (adminWebUrl !== undefined) settings.adminWebUrl = String(adminWebUrl).trim();
    if (salesWhatsAppNumber !== undefined) settings.salesWhatsAppNumber = String(salesWhatsAppNumber).trim();
    if (supportWhatsAppNumber !== undefined) settings.supportWhatsAppNumber = String(supportWhatsAppNumber).trim();
    if (supportCallNumber !== undefined) settings.supportCallNumber = String(supportCallNumber).trim();
    if (supportEmail !== undefined) settings.supportEmail = String(supportEmail).trim();
    if (razorpayWebhookSecret !== undefined && String(razorpayWebhookSecret).trim()) {
      settings.razorpayWebhookSecret = String(razorpayWebhookSecret).trim();
    }

    await settings.save();
    await cache.flush();

    return res.json({
      success: true,
      message: 'Global settings updated successfully',
      data: serializeSettingsForSuperAdmin(settings),
    });
  } catch (error) {
    console.error('updateGlobalSettings error:', error);
    return res.status(500).json({ success: false, error: error.message || 'Error updating global settings' });
  }
};

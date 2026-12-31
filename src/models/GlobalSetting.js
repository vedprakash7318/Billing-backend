const mongoose = require('mongoose');

const globalSettingSchema = new mongoose.Schema(
  {
    isSmsGloballyEnabled: { type: Boolean, default: true },
    isWhatsAppGloballyEnabled: { type: Boolean, default: true },
    smsDisabledNotice: {
      type: String,
      default: 'SMS service is temporarily paused by Super Admin for maintenance.',
    },
    whatsAppDisabledNotice: {
      type: String,
      default: 'WhatsApp messaging is temporarily paused by Super Admin for maintenance.',
    },
    maintenanceMode: { type: Boolean, default: false },
    appDownloadUrl: {
      type: String,
      default: '',
      trim: true,
    },
    adminWebUrl: {
      type: String,
      default: '',
      trim: true,
    },
    salesWhatsAppNumber: {
      type: String,
      default: '',
      trim: true,
    },
    supportWhatsAppNumber: {
      type: String,
      default: '',
      trim: true,
    },
    supportCallNumber: {
      type: String,
      default: '',
      trim: true,
    },
    supportEmail: {
      type: String,
      default: 'support@billingpos.com',
      trim: true,
    },
    razorpayKeyId: {
      type: String,
      default: '',
      trim: true,
    },
    razorpayKeySecret: {
      type: String,
      default: '',
      trim: true,
    },
    razorpayWebhookSecret: {
      type: String,
      default: '',
      trim: true,
    },
    supportCategories: {
      type: [
        {
          label: { type: String, required: true, trim: true },
          isActive: { type: Boolean, default: true },
        },
      ],
      default: [
        { label: 'Billing & POS', isActive: true },
        { label: 'Thermal Printer / Bluetooth', isActive: true },
        { label: 'Subscription & Payment', isActive: true },
        { label: 'SMS & WhatsApp Receipts', isActive: true },
        { label: 'Login & Account Access', isActive: true },
        { label: 'App Bug / Error', isActive: true },
        { label: 'Other Issue', isActive: true },
      ],
    },
  },
  { timestamps: true }
);

module.exports = mongoose.model('GlobalSetting', globalSettingSchema);

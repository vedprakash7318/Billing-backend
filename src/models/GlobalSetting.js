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
    supportCategories: {
      type: [
        {
          label: { type: String, required: true, trim: true },
          adminOnly: { type: Boolean, default: false },
          isActive: { type: Boolean, default: true },
        },
      ],
      default: [
        { label: 'Billing & POS', adminOnly: false, isActive: true },
        { label: 'Thermal Printer / Bluetooth', adminOnly: false, isActive: true },
        { label: 'Subscription & Payment', adminOnly: true, isActive: true },
        { label: 'SMS & WhatsApp Receipts', adminOnly: true, isActive: true },
        { label: 'Login & Account Access', adminOnly: false, isActive: true },
        { label: 'App Bug / Error', adminOnly: false, isActive: true },
        { label: 'Other Issue', adminOnly: false, isActive: true },
      ],
    },
  },
  { timestamps: true }
);

module.exports = mongoose.model('GlobalSetting', globalSettingSchema);

const mongoose = require('mongoose');

const tenantSchema = new mongoose.Schema(
  {
    businessName: { type: String, required: true, trim: true },
    slug: { type: String, required: true, unique: true, lowercase: true, trim: true },
    owner: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    phone: { type: String, trim: true },
    email: { type: String, trim: true, lowercase: true },
    address: { type: String, trim: true },
    city: { type: String, trim: true },
    state: { type: String, trim: true },
    pincode: { type: String, trim: true },
    gstin: { type: String, trim: true, uppercase: true },
    logo: { type: String },
    currency: { type: String, default: 'INR' },
    status: {
      type: String,
      enum: ['ACTIVE', 'TRIAL', 'GRACE', 'EXPIRED', 'SUSPENDED'],
      default: 'ACTIVE',
    },
    currentSubscription: { type: mongoose.Schema.Types.ObjectId, ref: 'Subscription' },
    hasUsedTrial: { type: Boolean, default: false },
    isAutoPayEnabled: { type: Boolean, default: false },
    autoPayStatus: {
      type: String,
      enum: ['INACTIVE', 'ACTIVE', 'CANCELLED', 'REVOKED', 'PAUSED', 'PAYMENT_FAILED'],
      default: 'INACTIVE',
    },
    autoPayMandateId: { type: String, trim: true },
    razorpaySubscriptionId: { type: String, trim: true, default: null },
    autoPayPlan: { type: mongoose.Schema.Types.ObjectId, ref: 'Plan', default: null },
    autoPayPlanName: { type: String, trim: true, default: '' },
    autoPayAmount: { type: Number, default: 0 },
    autoPayCycle: { type: String, trim: true, default: '' },
    autoPayMethod: { type: String, default: 'UPI' },
    autoPayAuthorizedAt: { type: Date },
    autoPayNextDebitAt: { type: Date, default: null },
    autoPayRazorpayStatus: { type: String, trim: true, default: '' },
    autoPayFailureReason: { type: String, trim: true },
    autoPayPaymentUrl: { type: String, trim: true, default: '' },
    sentAlertKeys: { type: [String], default: [] },
    graceEndDate: { type: Date, default: null },
    dataRetentionUntil: { type: Date, default: null },
    // Live SMS & WhatsApp balance quotas (Split into Plan Quota & Non-Expiring Booster)
    smsPlanBalance: { type: Number, default: 0 },
    smsBoosterBalance: { type: Number, default: 0 },
    smsBalance: { type: Number, default: 0 },
    smsTotalCredited: { type: Number, default: 0 },
    whatsAppPlanBalance: { type: Number, default: 0 },
    whatsAppBoosterBalance: { type: Number, default: 0 },
    whatsAppBalance: { type: Number, default: 0 },
    whatsAppTotalCredited: { type: Number, default: 0 },
  },
  { timestamps: true }
);

// Indexes for tenant lookups and subscription resolution
tenantSchema.index({ status: 1 });
tenantSchema.index({ currentSubscription: 1 });
tenantSchema.index({ owner: 1 });

module.exports = mongoose.model('Tenant', tenantSchema);

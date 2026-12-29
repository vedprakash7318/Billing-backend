const mongoose = require('mongoose');

const reminderLogSchema = new mongoose.Schema(
  {
    stage: {
      type: String,
      enum: ['AUTOPAY_24H', 'T_MINUS_7', 'T_MINUS_3', 'T_MINUS_1', 'EXPIRY_DAY', 'GRACE_ACTIVE', 'GRACE_END'],
      required: true,
    },
    status: {
      type: String,
      enum: ['PENDING', 'SENDING', 'SENT', 'FAILED'],
      default: 'PENDING',
    },
    sentAt: { type: Date, default: null },
    lastAttemptAt: { type: Date, default: null },
    attempts: { type: Number, default: 0 },
    lastError: { type: String, trim: true, default: '' },
    timezone: { type: String, default: 'Asia/Kolkata' },
  },
  { _id: false }
);

const subscriptionSchema = new mongoose.Schema(
  {
    tenant: { type: mongoose.Schema.Types.ObjectId, ref: 'Tenant', required: true },
    user: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    productType: { type: String, enum: ['BILLING'], default: 'BILLING' },
    plan: { type: mongoose.Schema.Types.ObjectId, ref: 'Plan', required: true },
    startDate: { type: Date, required: true },
    endDate: { type: Date, required: true },
    graceDays: { type: Number, default: 0, min: 0 },
    graceEndDate: { type: Date, default: null },
    dataRetentionUntil: { type: Date, default: null },
    status: {
      type: String,
      enum: ['ACTIVE', 'TRIAL', 'GRACE', 'CANCELLED_AT_CYCLE_END', 'CANCELLED', 'HALTED', 'PAUSED', 'EXPIRED'],
      default: 'ACTIVE',
    },
    paymentStatus: {
      type: String,
      enum: ['PAID', 'PENDING', 'FREE', 'WAIVED'],
      default: 'PAID',
    },
    paymentMode: {
      type: String,
      enum: ['AUTOPAY', 'ONE_TIME', 'FREE', 'MANUAL'],
      default: 'ONE_TIME',
    },
    amountPaid: { type: Number, default: 0 },
    stackedPreviousDays: { type: Number, default: 0 },
    planDays: { type: Number, default: 0 },
    paymentMethod: {
      type: String,
      enum: ['UPI', 'CASH', 'CARD', 'BANK_TRANSFER', 'ONLINE', 'RAZORPAY', 'FREE', 'MANUAL'],
      default: 'MANUAL',
    },
    razorpaySubscriptionId: { type: String, trim: true, default: '' },
    razorpayOrderId: { type: String, trim: true, default: '' },
    autoRenew: { type: Boolean, default: false },
    isAutoPayEnabled: { type: Boolean, default: false },
    autopayStatus: {
      type: String,
      enum: ['INACTIVE', 'ACTIVE', 'CANCELLED', 'REVOKED', 'PAUSED', 'PAYMENT_FAILED'],
      default: 'INACTIVE',
    },
    cancelAtCycleEnd: { type: Boolean, default: false },
    autoPayMandateId: { type: String, trim: true },
    transactionRef: { type: String, trim: true },
    notes: { type: String, trim: true },
    gstInvoiceNumber: { type: String, trim: true, default: '' },
    lastReminderSentAt: { type: Date, default: null },
    reminderLogs: [reminderLogSchema],
    autoPayReminderSentAt: { type: Date, default: null },
    expiryReminderSentAt: { type: Date, default: null },
    expiredEmailSentAt: { type: Date, default: null },
  },
  { timestamps: true }
);

// Indexes for fast subscription lookups, cron reminders, and expiry/grace checks
subscriptionSchema.index({ tenant: 1, status: 1, endDate: -1 });
subscriptionSchema.index({ tenant: 1, createdAt: -1 });
subscriptionSchema.index({ razorpaySubscriptionId: 1 });

module.exports = mongoose.model('Subscription', subscriptionSchema);

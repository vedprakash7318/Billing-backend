const mongoose = require('mongoose');

const subscriptionSchema = new mongoose.Schema(
  {
    tenant: { type: mongoose.Schema.Types.ObjectId, ref: 'Tenant', required: true },
    plan: { type: mongoose.Schema.Types.ObjectId, ref: 'Plan', required: true },
    startDate: { type: Date, required: true },
    endDate: { type: Date, required: true },
    status: {
      type: String,
      enum: ['ACTIVE', 'TRIAL', 'EXPIRED', 'CANCELLED'],
      default: 'ACTIVE',
    },
    paymentStatus: {
      type: String,
      enum: ['PAID', 'PENDING', 'FREE', 'WAIVED'],
      default: 'PAID',
    },
    amountPaid: { type: Number, default: 0 },
    stackedPreviousDays: { type: Number, default: 0 },
    planDays: { type: Number, default: 0 },
    paymentMethod: {
      type: String,
      enum: ['UPI', 'CASH', 'CARD', 'BANK_TRANSFER', 'ONLINE', 'RAZORPAY', 'FREE', 'MANUAL'],
      default: 'MANUAL',
    },
    isAutoPayEnabled: { type: Boolean, default: false },
    autoPayMandateId: { type: String, trim: true },
    transactionRef: { type: String, trim: true },
    notes: { type: String, trim: true },
    autoPayReminderSentAt: { type: Date, default: null },
    expiryReminderSentAt: { type: Date, default: null },
    expiredEmailSentAt: { type: Date, default: null },
  },
  { timestamps: true }
);

// Indexes for fast subscription lookups and expiry checks
subscriptionSchema.index({ tenant: 1, status: 1, endDate: -1 });
subscriptionSchema.index({ tenant: 1, createdAt: -1 });

module.exports = mongoose.model('Subscription', subscriptionSchema);

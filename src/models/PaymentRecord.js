const mongoose = require('mongoose');

const paymentRecordSchema = new mongoose.Schema(
  {
    tenant: { type: mongoose.Schema.Types.ObjectId, ref: 'Tenant', default: null },
    plan: { type: mongoose.Schema.Types.ObjectId, ref: 'Plan', default: null },
    subscription: { type: mongoose.Schema.Types.ObjectId, ref: 'Subscription', default: null },
    addOnOrder: { type: mongoose.Schema.Types.ObjectId, ref: 'AddOnOrder', default: null },
    businessName: { type: String, trim: true, default: '' },
    ownerName: { type: String, trim: true, default: '' },
    email: { type: String, trim: true, lowercase: true, default: '' },
    phone: { type: String, trim: true, default: '' },
    type: {
      type: String,
      enum: ['PLAN_PURCHASE', 'BOOSTER_RECHARGE', 'AUTOPAY_VERIFICATION', 'AUTOPAY_RENEWAL'],
      default: 'PLAN_PURCHASE',
    },
    status: {
      type: String,
      enum: ['SUCCESS', 'FAILED', 'PENDING'],
      default: 'SUCCESS',
    },
    amount: { type: Number, default: 0 },
    currency: { type: String, default: 'INR' },
    paymentMethod: { type: String, trim: true, default: 'RAZORPAY' },
    planName: { type: String, trim: true, default: '' },
    cycleLabel: { type: String, trim: true, default: '' },
    razorpayPaymentId: { type: String, trim: true, default: '' },
    razorpayOrderId: { type: String, trim: true, default: '' },
    razorpaySubscriptionId: { type: String, trim: true, default: '' },
    verifiedVia: { type: String, trim: true, default: 'SIGNATURE' },
    notes: { type: String, trim: true, default: '' },
  },
  { timestamps: true }
);

paymentRecordSchema.index({ createdAt: -1 });
paymentRecordSchema.index({ tenant: 1, createdAt: -1 });
paymentRecordSchema.index({ type: 1, status: 1, createdAt: -1 });
paymentRecordSchema.index({ razorpayPaymentId: 1 });

module.exports = mongoose.model('PaymentRecord', paymentRecordSchema);

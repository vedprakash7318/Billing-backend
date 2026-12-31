const mongoose = require('mongoose');

const pendingPurchaseSchema = new mongoose.Schema(
  {
    razorpayOrderId: { type: String, required: true, unique: true, trim: true, index: true },
    razorpaySubscriptionId: { type: String, trim: true, default: '', index: true },
    enableAutoPay: { type: Boolean, default: false },
    plan: { type: mongoose.Schema.Types.ObjectId, ref: 'Plan', required: true },
    businessName: { type: String, required: true, trim: true },
    ownerName: { type: String, required: true, trim: true },
    email: { type: String, required: true, trim: true, lowercase: true },
    phone: { type: String, trim: true, default: '' },
    passwordHash: { type: String, required: true },
    address: { type: String, trim: true, default: '' },
    city: { type: String, trim: true, default: '' },
    state: { type: String, trim: true, default: '' },
    pincode: { type: String, trim: true, default: '' },
    gstin: { type: String, trim: true, default: '' },
    status: {
      type: String,
      enum: ['PENDING', 'COMPLETED', 'FAILED'],
      default: 'PENDING',
    },
    completedTenant: { type: mongoose.Schema.Types.ObjectId, ref: 'Tenant', default: null },
    completedAt: { type: Date, default: null },
  },
  { timestamps: true }
);

pendingPurchaseSchema.index({ createdAt: 1 }, { expireAfterSeconds: 7 * 24 * 60 * 60 });

module.exports = mongoose.model('PendingPurchase', pendingPurchaseSchema);

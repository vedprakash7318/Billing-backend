const mongoose = require('mongoose');

const processedWebhookSchema = new mongoose.Schema(
  {
    eventId: { type: String, required: true, unique: true, trim: true, index: true },
    event: { type: String, required: true, trim: true, index: true },
    razorpaySubscriptionId: { type: String, trim: true, default: '', index: true },
    razorpayPaymentId: { type: String, trim: true, default: '', index: true },
    razorpayOrderId: { type: String, trim: true, default: '' },
    tenant: { type: mongoose.Schema.Types.ObjectId, ref: 'Tenant', default: null, index: true },
    status: {
      type: String,
      enum: ['PROCESSING', 'PROCESSED', 'DUPLICATE_IGNORED', 'FAILED'],
      default: 'PROCESSING',
    },
    resultSummary: { type: String, trim: true, default: '' },
    error: { type: String, trim: true, default: '' },
    processedAt: { type: Date, default: Date.now },
  },
  { timestamps: true }
);

module.exports = mongoose.model('ProcessedWebhook', processedWebhookSchema);

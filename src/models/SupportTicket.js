const mongoose = require('mongoose');

const supportTicketSchema = new mongoose.Schema(
  {
    ticketNumber: { type: String, required: true, unique: true, trim: true, index: true },
    tenant: { type: mongoose.Schema.Types.ObjectId, ref: 'Tenant', required: true, index: true },
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    creatorName: { type: String, required: true, trim: true },
    creatorEmail: { type: String, trim: true, default: '' },
    creatorPhone: { type: String, trim: true, default: '' },
    creatorRole: {
      type: String,
      enum: ['ADMIN', 'STAFF'],
      required: true,
      index: true,
    },
    creatorDesignation: { type: String, trim: true, default: '' },
    category: {
      type: String,
      enum: [
        'BILLING_POS',
        'PRINTER_HARDWARE',
        'SUBSCRIPTION_PAYMENT',
        'SMS_WHATSAPP',
        'ACCOUNT_ACCESS',
        'BUG_ISSUE',
        'OTHER',
      ],
      default: 'OTHER',
    },
    priority: {
      type: String,
      enum: ['LOW', 'MEDIUM', 'HIGH', 'URGENT'],
      default: 'MEDIUM',
    },
    subject: { type: String, required: true, trim: true, maxlength: 180 },
    description: { type: String, required: true, trim: true, maxlength: 2000 },
    status: {
      type: String,
      enum: ['OPEN', 'IN_PROGRESS', 'RESOLVED', 'CLOSED'],
      default: 'OPEN',
      index: true,
    },
    resolutionNote: { type: String, trim: true, default: '', maxlength: 2000 },
    resolvedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    resolvedByName: { type: String, trim: true, default: '' },
    resolvedAt: { type: Date, default: null },
  },
  { timestamps: true }
);

supportTicketSchema.index({ tenant: 1, createdAt: -1 });
supportTicketSchema.index({ status: 1, createdAt: -1 });

module.exports = mongoose.model('SupportTicket', supportTicketSchema);

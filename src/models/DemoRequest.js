const mongoose = require('mongoose');

const demoRequestSchema = new mongoose.Schema(
  {
    name: { type: String, required: true, trim: true },
    phone: { type: String, required: true, trim: true },
    businessName: { type: String, trim: true, default: '' },
    note: { type: String, trim: true, default: '' },
    status: {
      type: String,
      enum: ['NEW', 'CONTACTED', 'CONVERTED', 'CLOSED'],
      default: 'NEW',
      index: true,
    },
    superAdminNote: { type: String, trim: true, default: '' },
    source: { type: String, trim: true, default: 'WEBSITE' },
  },
  { timestamps: true }
);

demoRequestSchema.index({ createdAt: -1 });
demoRequestSchema.index({ status: 1, createdAt: -1 });

module.exports = mongoose.model('DemoRequest', demoRequestSchema);

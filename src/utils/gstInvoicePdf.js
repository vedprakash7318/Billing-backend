const mongoose = require('mongoose');
const PaymentRecord = require('../models/PaymentRecord');
const { formatISTDate, formatISTDateTime, getISTParts } = require('./istTime');

const SUPPLIER_NAME = process.env.SAAS_SUPPLIER_NAME || 'DigiCoders Technologies Private Limited';
const SUPPLIER_GSTIN = (process.env.SAAS_SUPPLIER_GSTIN || '').trim();
const SUPPLIER_STATE = (process.env.SAAS_SUPPLIER_STATE || 'Uttar Pradesh').trim().toLowerCase();
const SUPPLIER_ADDRESS = process.env.SAAS_SUPPLIER_ADDRESS || 'Lucknow, Uttar Pradesh, India';

// Lightweight atomic counter collection so unique SaaS GST Invoice numbers never collide
const counterSchema = new mongoose.Schema({
  _id: { type: String, required: true },
  seq: { type: Number, default: 0 },
});
const InvoiceCounter =
  mongoose.models.SaasInvoiceCounter || mongoose.model('SaasInvoiceCounter', counterSchema);

async function generateUniqueSaasInvoiceNumber(dateInput = new Date()) {
  const ist = getISTParts(dateInput);
  const ym = `${ist.year}${String(ist.month).padStart(2, '0')}`;
  const doc = await InvoiceCounter.findOneAndUpdate(
    { _id: `saas_gst_inv_${ym}` },
    { $inc: { seq: 1 } },
    { upsert: true, new: true, setDefaultsOnInsert: true }
  );
  return `BILL-${ym}-${String(doc.seq).padStart(5, '0')}`;
}

/**
 * Dynamically extracts 18% GST breakup (CGST 9% + SGST 9% for intra-state, IGST 18% for inter-state)
 * from the collected inclusive plan amount without changing existing plan prices.
 */
function computeGstBreakdown(totalAmount, customerState = '', customerGstin = '') {
  const gross = Math.max(0, Number(totalAmount) || 0);
  const hasGst = Boolean(SUPPLIER_GSTIN);
  if (!hasGst || gross <= 0) {
    return {
      hasGst: false,
      totalAmount: gross,
      subtotalAmount: gross,
      gstRate: 0,
      gstAmount: 0,
      cgstAmount: 0,
      sgstAmount: 0,
      igstAmount: 0,
      isInterState: false,
    };
  }

  const gstRate = 18;
  const subtotalAmount = Math.round((gross / (1 + gstRate / 100)) * 100) / 100;
  const gstAmount = Math.round((gross - subtotalAmount) * 100) / 100;
  const cleanCustState = (customerState || '').trim().toLowerCase();
  const isInterState = Boolean(cleanCustState && cleanCustState !== SUPPLIER_STATE);

  if (isInterState) {
    return {
      hasGst: true,
      totalAmount: gross,
      subtotalAmount,
      gstRate,
      gstAmount,
      cgstAmount: 0,
      sgstAmount: 0,
      igstAmount: gstAmount,
      isInterState: true,
    };
  }

  const cgstAmount = Math.round((gstAmount / 2) * 100) / 100;
  const sgstAmount = Math.round((gstAmount - cgstAmount) * 100) / 100;
  return {
    hasGst: true,
    totalAmount: gross,
    subtotalAmount,
    gstRate,
    gstAmount,
    cgstAmount,
    sgstAmount,
    igstAmount: 0,
    isInterState: false,
  };
}

function pdfEscape(str) {
  return String(str || '')
    .replace(/[^\x20-\x7E]/g, ' ')
    .replace(/\\/g, '\\\\')
    .replace(/\(/g, '\\(')
    .replace(/\)/g, '\\)');
}

/**
 * Generates a valid, dependency-free PDF 1.4 buffer for the SaaS Tax Invoice.
 */
function buildSaasGstInvoicePdfBuffer(details) {
  const {
    invoiceNumber = 'BILL-0000',
    invoiceDate,
    businessName = 'Customer Store',
    ownerName = '',
    customerEmail = '',
    customerPhone = '',
    customerAddress = '',
    customerGstin = '',
    planName = 'Billing App Subscription',
    billingCycle = 'Monthly',
    paymentMode = 'Razorpay',
    razorpayPaymentId = '',
    razorpayOrderId = '',
    razorpaySubscriptionId = '',
    startDate = null,
    endDate = null,
    subtotalAmount = 0,
    cgstAmount = 0,
    sgstAmount = 0,
    igstAmount = 0,
    gstAmount = 0,
    gstRate = 18,
    totalAmount = 0,
  } = details;

  const lines = [];
  const addText = (x, y, size, text, bold = false) => {
    lines.push(`BT /${bold ? 'F2' : 'F1'} ${size} Tf ${x} ${y} Td (${pdfEscape(text)}) Tj ET`);
  };
  const addLine = (x1, y1, x2, y2) => {
    lines.push(`0.75 w 0.8 0.83 0.88 RG ${x1} ${y1} m ${x2} ${y2} l S`);
  };

  const hasGst = Boolean(SUPPLIER_GSTIN);

  // Header Banner
  lines.push('0.05 0.18 0.45 rg 40 735 515 70 re f');
  lines.push('1 1 1 rg');
  addText(55, 780, 18, hasGst ? 'TAX INVOICE (GST)' : 'PAYMENT RECEIPT', true);
  addText(55, 760, 10, `${SUPPLIER_NAME} - Billing App`, false);
  addText(370, 780, 11, `Receipt #: ${invoiceNumber}`, true);
  addText(370, 760, 9, `Date: ${formatISTDateTime(invoiceDate || new Date())}`, false);

  // Reset text fill to dark slate
  lines.push('0.06 0.09 0.16 rg');

  // Supplier & Customer Blocks
  addText(45, 710, 10, 'SUPPLIER DETAILS', true);
  addText(45, 695, 9, SUPPLIER_NAME, false);
  addText(45, 682, 9, SUPPLIER_GSTIN ? `GSTIN: ${SUPPLIER_GSTIN} | ${SUPPLIER_ADDRESS}` : SUPPLIER_ADDRESS, false);

  addText(320, 710, 10, 'BILLED TO (CUSTOMER)', true);
  addText(320, 695, 9, `${businessName}${ownerName ? ` (${ownerName})` : ''}`, false);
  addText(320, 682, 9, `Email: ${customerEmail || 'N/A'} | Ph: ${customerPhone || 'N/A'}`, false);
  if (customerGstin) {
    addText(320, 669, 9, `GSTIN: ${customerGstin}${customerAddress ? ` | ${customerAddress.slice(0, 42)}` : ''}`, false);
  } else if (customerAddress) {
    addText(320, 669, 9, `Address: ${customerAddress.slice(0, 52)}`, false);
  }

  addLine(40, 654, 555, 654);

  // Payment & Cycle Meta
  addText(45, 635, 10, 'SUBSCRIPTION & PAYMENT SUMMARY', true);
  addText(45, 618, 9, `Product: Billing App SaaS`, false);
  addText(240, 618, 9, `Cycle: ${billingCycle || 'Standard'}`, false);
  addText(400, 618, 9, `Mode: ${paymentMode}`, false);

  if (startDate || endDate) {
    addText(45, 603, 9, `Validity: ${formatISTDate(startDate)} to ${formatISTDate(endDate)}`, false);
  }
  if (razorpayPaymentId && razorpayOrderId) {
    addText(45, 588, 9, `Payment ID: ${razorpayPaymentId}`, false);
    addText(260, 588, 9, razorpaySubscriptionId ? `Sub ID: ${razorpaySubscriptionId} | Ord: ${razorpayOrderId}` : `Order ID: ${razorpayOrderId}`, false);
  } else {
    if (razorpayPaymentId) {
      addText(45, 588, 9, `Payment ID: ${razorpayPaymentId}`, false);
    }
    if (razorpaySubscriptionId) {
      addText(260, 588, 9, `Razorpay Sub ID: ${razorpaySubscriptionId}`, false);
    } else if (razorpayOrderId) {
      addText(260, 588, 9, `Razorpay Order ID: ${razorpayOrderId}`, false);
    }
  }

  addLine(40, 572, 555, 572);

  // Table Header
  lines.push('0.94 0.96 0.98 rg 40 544 515 22 re f');
  lines.push('0.06 0.09 0.16 rg');
  addText(48, 552, 9, 'DESCRIPTION / PLAN', true);
  if (hasGst) {
    addText(280, 552, 9, 'HSN/SAC', true);
    addText(355, 552, 9, 'TAXABLE', true);
    addText(430, 552, 9, `GST (${gstRate}%)`, true);
  }
  addText(500, 552, 9, 'TOTAL (INR)', true);

  // Line item row
  addText(48, 524, 9, `${planName} (${billingCycle})`, false);
  if (hasGst) {
    addText(280, 524, 9, '998314', false);
    addText(355, 524, 9, `Rs. ${Number(subtotalAmount).toFixed(2)}`, false);
    addText(430, 524, 9, `Rs. ${Number(gstAmount).toFixed(2)}`, false);
  }
  addText(500, 524, 9, `Rs. ${Number(totalAmount).toFixed(2)}`, true);

  addLine(40, 505, 555, 505);

  // Tax Breakdown (ONLY when GSTIN is configured)
  let y = 485;
  if (hasGst && gstAmount > 0) {
    addText(360, y, 9, 'Taxable Value:', false);
    addText(490, y, 9, `Rs. ${Number(subtotalAmount).toFixed(2)}`, false);
    y -= 16;

    if (igstAmount > 0) {
      addText(360, y, 9, `IGST (${gstRate}%):`, false);
      addText(490, y, 9, `Rs. ${Number(igstAmount).toFixed(2)}`, false);
      y -= 16;
    } else {
      addText(360, y, 9, `CGST (${gstRate / 2}%):`, false);
      addText(490, y, 9, `Rs. ${Number(cgstAmount).toFixed(2)}`, false);
      y -= 16;
      addText(360, y, 9, `SGST (${gstRate / 2}%):`, false);
      addText(490, y, 9, `Rs. ${Number(sgstAmount).toFixed(2)}`, false);
      y -= 16;
    }
    addLine(355, y + 6, 555, y + 6);
    y -= 10;
  }
  addText(360, y, 11, 'Grand Total Paid:', true);
  addText(485, y, 11, `Rs. ${Number(totalAmount).toFixed(2)}`, true);

  addLine(40, 120, 555, 120);
  addText(45, 100, 8, `This is a computer-generated ${hasGst ? 'GST Tax Invoice' : 'Payment Receipt'} from Billing App (DigiCoders) and requires no signature.`, false);
  addText(45, 86, 8, 'Manage or cancel your subscription anytime from Billing App -> Subscription Plans.', false);

  const streamContent = lines.join('\n');

  const objects = [];
  objects.push('1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n');
  objects.push('2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj\n');
  objects.push('3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 4 0 R /Resources << /Font << /F1 5 0 R /F2 6 0 R >> >> >> endobj\n');
  objects.push(`4 0 obj << /Length ${Buffer.byteLength(streamContent, 'utf8')} >> stream\n${streamContent}\nendstream\nendobj\n`);
  objects.push('5 0 obj << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> endobj\n');
  objects.push('6 0 obj << /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >> endobj\n');

  let pdf = '%PDF-1.4\n';
  const offsets = [0];
  for (const obj of objects) {
    offsets.push(Buffer.byteLength(pdf, 'utf8'));
    pdf += obj;
  }
  const xrefPos = Buffer.byteLength(pdf, 'utf8');
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= objects.length; i++) {
    pdf += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  pdf += `trailer << /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF`;

  return Buffer.from(pdf, 'utf8');
}

/**
 * Ensures one unique SaaS GST invoice exists on PaymentRecord & returns PDF attachment payload.
 * Never creates a duplicate invoice number if already generated for the payment.
 */
async function ensureGstInvoiceForPayment(paymentRecord, { tenant = null, subscription = null, plan = null } = {}) {
  if (!paymentRecord) return null;

  const totalAmount = Number(paymentRecord.amount || 0);
  const customerGstin = (paymentRecord.customerGstin || tenant?.gstin || '').trim();
  const gst = computeGstBreakdown(totalAmount, tenant?.state || '', customerGstin);
  let invoiceNumber = paymentRecord.invoiceNumber;
  const invoiceDate = paymentRecord.invoiceDate || paymentRecord.createdAt || new Date();

  if (!invoiceNumber) {
    const existingDoc = await PaymentRecord.findById(paymentRecord._id).select('invoiceNumber').lean();
    if (existingDoc?.invoiceNumber) {
      invoiceNumber = existingDoc.invoiceNumber;
    } else {
      invoiceNumber = await generateUniqueSaasInvoiceNumber(invoiceDate);
      await PaymentRecord.updateOne(
        { _id: paymentRecord._id, invoiceNumber: { $in: ['', null] } },
        {
          $set: {
            invoiceNumber,
            subtotalAmount: gst.subtotalAmount,
            gstRate: gst.gstRate,
            gstAmount: gst.gstAmount,
            cgstAmount: gst.cgstAmount,
            sgstAmount: gst.sgstAmount,
            igstAmount: gst.igstAmount,
            customerGstin: tenant?.gstin || '',
            billingCycleLabel: paymentRecord.cycleLabel || plan?.durationType || '',
            invoiceDate,
            invoiceGeneratedAt: new Date(),
          },
        }
      );
      const reloaded = await PaymentRecord.findById(paymentRecord._id).lean();
      if (reloaded?.invoiceNumber) {
        invoiceNumber = reloaded.invoiceNumber;
      }
    }
  }

  const customerAddress = [tenant?.address, tenant?.city, tenant?.state, tenant?.pincode]
    .filter(Boolean)
    .join(', ');

  const pdfBuffer = buildSaasGstInvoicePdfBuffer({
    invoiceNumber,
    invoiceDate,
    businessName: paymentRecord.businessName || tenant?.businessName || 'Store',
    ownerName: paymentRecord.ownerName || '',
    customerEmail: paymentRecord.email || tenant?.email || '',
    customerPhone: paymentRecord.phone || tenant?.phone || '',
    customerAddress,
    customerGstin: paymentRecord.customerGstin || tenant?.gstin || '',
    planName: paymentRecord.planName || plan?.name || 'Billing App Plan',
    billingCycle: paymentRecord.billingCycleLabel || paymentRecord.cycleLabel || plan?.durationType || 'Standard',
    paymentMode: paymentRecord.paymentMethod || 'RAZORPAY',
    razorpayPaymentId: paymentRecord.razorpayPaymentId || '',
    razorpayOrderId: paymentRecord.razorpayOrderId || '',
    razorpaySubscriptionId: paymentRecord.razorpaySubscriptionId || '',
    startDate: subscription?.startDate || null,
    endDate: subscription?.endDate || null,
    subtotalAmount: paymentRecord.subtotalAmount || gst.subtotalAmount,
    cgstAmount: paymentRecord.cgstAmount ?? gst.cgstAmount,
    sgstAmount: paymentRecord.sgstAmount ?? gst.sgstAmount,
    igstAmount: paymentRecord.igstAmount ?? gst.igstAmount,
    gstAmount: paymentRecord.gstAmount ?? gst.gstAmount,
    gstRate: paymentRecord.gstRate || gst.gstRate,
    totalAmount,
  });

  return {
    invoiceNumber,
    gst,
    attachmentName: `${invoiceNumber}.pdf`,
    attachmentBase64: `data:application/pdf;base64,${pdfBuffer.toString('base64')}`,
    pdfBuffer,
  };
}

module.exports = {
  generateUniqueSaasInvoiceNumber,
  computeGstBreakdown,
  buildSaasGstInvoicePdfBuffer,
  ensureGstInvoiceForPayment,
};

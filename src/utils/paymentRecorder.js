const PaymentRecord = require('../models/PaymentRecord');

/**
 * Safely persists a unified payment record for Super Admin visibility without interrupting user flows.
 * Deduplicates on razorpayPaymentId when status is SUCCESS so retries don't double-count.
 */
async function recordPaymentEvent({
  tenantId = null,
  planId = null,
  subscriptionId = null,
  addOnOrderId = null,
  businessName = '',
  ownerName = '',
  email = '',
  phone = '',
  type = 'PLAN_PURCHASE',
  status = 'SUCCESS',
  amount = 0,
  currency = 'INR',
  paymentMethod = 'RAZORPAY',
  planName = '',
  cycleLabel = '',
  razorpayPaymentId = '',
  razorpayOrderId = '',
  razorpaySubscriptionId = '',
  verifiedVia = 'SIGNATURE',
  notes = '',
}) {
  try {
    const cleanPayId = razorpayPaymentId ? String(razorpayPaymentId).trim() : '';
    const doc = {
      tenant: tenantId || null,
      plan: planId || null,
      subscription: subscriptionId || null,
      addOnOrder: addOnOrderId || null,
      businessName: businessName || '',
      ownerName: ownerName || '',
      email: email || '',
      phone: phone || '',
      type,
      status,
      amount: Number(amount) || 0,
      currency: currency || 'INR',
      paymentMethod: paymentMethod || 'RAZORPAY',
      planName: planName || '',
      cycleLabel: cycleLabel || '',
      razorpayPaymentId: cleanPayId,
      razorpayOrderId: razorpayOrderId ? String(razorpayOrderId).trim() : '',
      razorpaySubscriptionId: razorpaySubscriptionId ? String(razorpaySubscriptionId).trim() : '',
      verifiedVia: verifiedVia || 'SIGNATURE',
      notes: notes || '',
    };

    if (cleanPayId) {
      return await PaymentRecord.findOneAndUpdate(
        { razorpayPaymentId: cleanPayId, type },
        { $set: doc },
        { upsert: true, new: true, setDefaultsOnInsert: true }
      );
    }

    return await PaymentRecord.create(doc);
  } catch (err) {
    console.warn('recordPaymentEvent warning:', err.message);
    return null;
  }
}

module.exports = { recordPaymentEvent };

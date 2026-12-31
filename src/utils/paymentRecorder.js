const PaymentRecord = require('../models/PaymentRecord');

/**
 * Safely persists a unified payment record for Admin & Super Admin visibility without interrupting user flows.
 * - Deduplicates on (razorpayPaymentId, type) so retries don't double-count.
 * - Never downgrades an already SUCCESS record to PENDING/FAILED.
 * - Promotes matching unlinked PENDING checkout draft records in-place when resolved.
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
  eventCreatedAt = null,
}) {
  try {
    const cleanPayId = razorpayPaymentId ? String(razorpayPaymentId).trim() : '';
    const cleanOrderId = razorpayOrderId ? String(razorpayOrderId).trim() : '';
    const cleanSubId = razorpaySubscriptionId ? String(razorpaySubscriptionId).trim() : '';
    const parsedEventDate = eventCreatedAt ? new Date(eventCreatedAt) : null;
    const validEventDate = parsedEventDate && !Number.isNaN(parsedEventDate.getTime()) ? parsedEventDate : null;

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
      razorpayOrderId: cleanOrderId,
      razorpaySubscriptionId: cleanSubId,
      verifiedVia: verifiedVia || 'SIGNATURE',
      notes: notes || '',
    };

    if (cleanPayId) {
      const existingByPayId = await PaymentRecord.findOne({ razorpayPaymentId: cleanPayId, type });
      if (existingByPayId) {
        if (existingByPayId.status === 'SUCCESS' && status !== 'SUCCESS') {
          return existingByPayId;
        }
        const updateSet = { ...doc };
        if (existingByPayId.invoiceNumber) {
          delete updateSet.invoiceNumber;
        }
        if (!updateSet.subscription && existingByPayId.subscription) {
          updateSet.subscription = existingByPayId.subscription;
        }
        if (!updateSet.addOnOrder && existingByPayId.addOnOrder) {
          updateSet.addOnOrder = existingByPayId.addOnOrder;
        }
        if (validEventDate && (existingByPayId.status !== 'SUCCESS' || !existingByPayId.invoiceNumber)) {
          updateSet.createdAt = validEventDate;
        }
        const updated = await PaymentRecord.findByIdAndUpdate(
          existingByPayId._id,
          { $set: { ...updateSet, updatedAt: new Date() } },
          { new: true, ...(updateSet.createdAt ? { timestamps: false, overwriteImmutable: true } : {}) }
        );
        if (status === 'SUCCESS' && tenantId && (cleanOrderId || ((type === 'AUTOPAY_VERIFICATION' || type === 'PLAN_PURCHASE') && cleanSubId))) {
          await cleanupStalePendingDrafts({ tenantId, type, orderId: cleanOrderId, subId: cleanSubId });
        }
        return updated;
      }

      if (tenantId && status !== 'PENDING') {
        const draftOrs = [];
        if (cleanOrderId) draftOrs.push({ razorpayOrderId: cleanOrderId });
        if ((type === 'AUTOPAY_VERIFICATION' || type === 'PLAN_PURCHASE') && cleanSubId) draftOrs.push({ razorpaySubscriptionId: cleanSubId });

        if (draftOrs.length > 0) {
          const promoted = await PaymentRecord.findOneAndUpdate(
            {
              tenant: tenantId,
              type,
              status: 'PENDING',
              razorpayPaymentId: { $in: ['', null] },
              $or: draftOrs,
            },
            { $set: { ...doc, ...(validEventDate ? { createdAt: validEventDate, updatedAt: new Date() } : {}) } },
            { new: true, ...(validEventDate ? { timestamps: false, overwriteImmutable: true } : {}) }
          );
          if (promoted) {
            if (status === 'SUCCESS') {
              await cleanupStalePendingDrafts({ tenantId, type, orderId: cleanOrderId, subId: cleanSubId });
            }
            return promoted;
          }
        }
      }

      const upserted = await PaymentRecord.findOneAndUpdate(
        { razorpayPaymentId: cleanPayId, type },
        {
          $set: { ...doc, ...(validEventDate ? { updatedAt: new Date() } : {}) },
          ...(validEventDate ? { $setOnInsert: { createdAt: validEventDate } } : {}),
        },
        { upsert: true, new: true, setDefaultsOnInsert: true, ...(validEventDate ? { timestamps: false } : {}) }
      );
      if (status === 'SUCCESS' && tenantId && (cleanOrderId || ((type === 'AUTOPAY_VERIFICATION' || type === 'PLAN_PURCHASE') && cleanSubId))) {
        await cleanupStalePendingDrafts({ tenantId, type, orderId: cleanOrderId, subId: cleanSubId });
      }
      return upserted;
    }

    if (status === 'PENDING' && tenantId && (cleanOrderId || cleanSubId)) {
      const matchQuery = {
        tenant: tenantId,
        type,
        status: 'PENDING',
        razorpayPaymentId: { $in: ['', null] },
        ...(cleanOrderId ? { razorpayOrderId: cleanOrderId } : { razorpaySubscriptionId: cleanSubId }),
      };
      return await PaymentRecord.findOneAndUpdate(
        matchQuery,
        { $set: doc },
        { upsert: true, new: true, setDefaultsOnInsert: true }
      );
    }

    return await PaymentRecord.create({
      ...doc,
      ...(validEventDate ? { createdAt: validEventDate } : {}),
    });
  } catch (err) {
    console.warn('recordPaymentEvent warning:', err.message);
    return null;
  }
}

async function cleanupStalePendingDrafts({ tenantId, type, orderId = '', subId = '' }) {
  if (!tenantId) return;
  const ors = [];
  if (orderId) ors.push({ razorpayOrderId: orderId });
  if ((type === 'AUTOPAY_VERIFICATION' || type === 'PLAN_PURCHASE') && subId) ors.push({ razorpaySubscriptionId: subId });
  if (ors.length === 0) return;

  await PaymentRecord.deleteMany({
    tenant: tenantId,
    type,
    status: 'PENDING',
    razorpayPaymentId: { $in: ['', null] },
    $or: ors,
  }).catch(() => {});
}

module.exports = { recordPaymentEvent, cleanupStalePendingDrafts };

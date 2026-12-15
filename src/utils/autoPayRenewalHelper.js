const Tenant = require('../models/Tenant');
const Subscription = require('../models/Subscription');
const Plan = require('../models/Plan');
const PaymentRecord = require('../models/PaymentRecord');
const cache = require('./cache');
const { calculateSubscriptionDates } = require('./duration');
const { applyPlanQuota } = require('./quotaHelper');
const { invalidateTenantAuthCache } = require('../middleware/auth');
const { sendSubscriptionEventEmail } = require('./emailService');
const { recordPaymentEvent } = require('./paymentRecorder');
const { getRazorpayClientAndCreds } = require('./razorpayHelper');

/**
 * Renews a store's subscription immediately when an AutoPay recurring debit succeeds
 * (called by Razorpay Webhook OR live Razorpay Invoice reconciliation).
 */
async function processAutoPayRenewal({
  tenantId = null,
  subId = null,
  paymentId,
  orderId = '',
  amountInPaise = null,
  planId = null,
  source = 'WEBHOOK',
}) {
  if (!paymentId) return { renewed: false, reason: 'missing_payment_id' };

  // Never double-renew for the same paymentId, and never treat the initial ₹1 verification payment as a full cycle renewal
  const [alreadySub, alreadyAuthPay] = await Promise.all([
    Subscription.findOne({ transactionRef: paymentId }).select('_id').lean(),
    PaymentRecord.findOne({ razorpayPaymentId: paymentId, type: 'AUTOPAY_VERIFICATION' }).select('_id').lean(),
  ]);

  if (alreadySub) return { renewed: false, reason: 'already_processed' };
  if (alreadyAuthPay) return { renewed: false, reason: 'verification_charge_ignored' };

  const tenant = tenantId
    ? await Tenant.findById(tenantId).populate('owner', 'name email phone').populate('currentSubscription')
    : subId
      ? await Tenant.findOne({ razorpaySubscriptionId: subId }).populate('owner', 'name email phone').populate('currentSubscription')
      : null;

  if (!tenant) return { renewed: false, reason: 'tenant_not_found' };

  // Strict cancellation rule: do not auto-extend if admin cancelled AutoPay
  if (!tenant.isAutoPayEnabled && tenant.autoPayStatus === 'CANCELLED') {
    return { renewed: false, reason: 'ignored_mandate_cancelled' };
  }

  const resolvedPlanId = planId || tenant.autoPayPlan || tenant.currentSubscription?.plan;
  const plan = resolvedPlanId ? await Plan.findById(resolvedPlanId) : null;
  if (!plan) return { renewed: false, reason: 'plan_not_found' };

  const now = new Date();
  let baseDate = now;
  if (tenant.currentSubscription && tenant.currentSubscription.endDate) {
    const curEnd = new Date(tenant.currentSubscription.endDate);
    if (curEnd > now) baseDate = curEnd;
  }

  const { endDate, durationDays } = calculateSubscriptionDates(
    plan.durationType,
    plan.durationValue,
    baseDate
  );

  const paidAmount =
    amountInPaise !== null && Number(amountInPaise) > 0
      ? Math.round(Number(amountInPaise) / 100)
      : plan.price;

  const newSub = await Subscription.create({
    tenant: tenant._id,
    plan: plan._id,
    startDate: now,
    endDate,
    status: 'ACTIVE',
    paymentStatus: 'PAID',
    amountPaid: paidAmount,
    planDays: durationDays,
    paymentMethod: 'UPI',
    isAutoPayEnabled: true,
    autoPayMandateId: tenant.autoPayMandateId || subId || paymentId,
    transactionRef: paymentId,
    notes: `AutoPay Recurring Debit (${source}): ${paymentId} on ${now.toLocaleDateString('en-IN')}`,
  });

  tenant.currentSubscription = newSub._id;
  tenant.status = 'ACTIVE';
  tenant.isAutoPayEnabled = true;
  tenant.autoPayStatus = 'ACTIVE';
  tenant.autoPayFailureReason = null;
  if (subId) tenant.razorpaySubscriptionId = subId;
  tenant.autoPayPlan = plan._id;
  tenant.autoPayPlanName = plan.name;
  tenant.autoPayAmount = plan.price;

  await tenant.save();

  await recordPaymentEvent({
    tenantId: tenant._id,
    planId: plan._id,
    subscriptionId: newSub._id,
    businessName: tenant.businessName,
    ownerName: tenant.owner?.name || tenant.businessName,
    email: tenant.email || tenant.owner?.email || '',
    phone: tenant.phone || tenant.owner?.phone || '',
    type: 'AUTOPAY_RENEWAL',
    status: 'SUCCESS',
    amount: paidAmount,
    paymentMethod: tenant.autoPayMethod || 'UPI AutoPay',
    planName: plan.name,
    cycleLabel: tenant.autoPayCycle || '',
    razorpayPaymentId: paymentId,
    razorpayOrderId: orderId,
    razorpaySubscriptionId: subId || tenant.razorpaySubscriptionId || '',
    verifiedVia: source,
    notes: `AutoPay Recurring Debit (${plan.name} • ₹${paidAmount})`,
  });

  await applyPlanQuota(tenant._id, plan);
  await cache.del(`sub_overview_${tenant._id}`);
  await cache.del(`stats_${tenant._id}`);
  await invalidateTenantAuthCache(tenant._id, tenant.owner?._id || tenant.owner);

  if (tenant.email) {
    sendSubscriptionEventEmail({
      toEmail: tenant.email,
      ownerName: tenant.owner?.name || tenant.businessName,
      businessName: tenant.businessName,
      eventTitle: 'AutoPay Subscription Renewed',
      summaryText: `Aapke UPI AutoPay mandate ke zariye ${plan.name} ka auto-renewal (₹${paidAmount}) successfully complete ho gaya hai.`,
      planName: plan.name,
      amountPaid: paidAmount,
      endDate,
      paymentMethod: 'UPI AutoPay',
      paymentRef: paymentId,
      notifySuperAdmin: true,
    }).catch(() => {});
  }

  return { renewed: true, subscriptionId: newSub._id, endDate, amountPaid: paidAmount };
}

/**
 * Fallback live reconciliation: if a store with active AutoPay passed its expiry time
 * and a Razorpay webhook was delayed or missed, fetches the latest paid plan invoice
 * directly from Razorpay and renews immediately.
 */
async function reconcileTenantAutoPayFromRazorpay(tenant) {
  if (
    !tenant ||
    !tenant.isAutoPayEnabled ||
    tenant.autoPayStatus !== 'ACTIVE' ||
    !tenant.razorpaySubscriptionId
  ) {
    return { synced: false };
  }

  const throttleKey = `autopay_sync_${tenant._id}`;
  const recentlyChecked = await cache.get(throttleKey);
  if (recentlyChecked) return { synced: false, throttled: true };
  await cache.set(throttleKey, true, 15);

  try {
    const { client: razorpay } = await getRazorpayClientAndCreds();
    const [rzpSub, invList] = await Promise.all([
      razorpay.subscriptions.fetch(tenant.razorpaySubscriptionId),
      razorpay.invoices.all({ subscription_id: tenant.razorpaySubscriptionId, count: 10 }),
    ]);

    let renewedAny = false;
    const items = (invList?.items || []).slice().sort((a, b) => (a.issued_at || 0) - (b.issued_at || 0));

    for (const inv of items) {
      if (inv.status !== 'paid' || !inv.payment_id) continue;
      // Skip addon-only verification invoices (recurring cycle invoices always carry plan line items or billing_start)
      const isPlanCycleInvoice =
        Boolean(inv.billing_start) ||
        (Array.isArray(inv.line_items) && inv.line_items.some((li) => li.type === 'plan'));
      if (!isPlanCycleInvoice) continue;

      const res = await processAutoPayRenewal({
        tenantId: tenant._id,
        subId: tenant.razorpaySubscriptionId,
        paymentId: inv.payment_id,
        orderId: inv.order_id || '',
        amountInPaise: inv.amount_paid || inv.amount,
        planId: tenant.autoPayPlan || tenant.currentSubscription?.plan?._id || tenant.currentSubscription?.plan,
        source: 'RAZORPAY_SYNC',
      });
      if (res.renewed) renewedAny = true;
    }

    if (!renewedAny && rzpSub && ['cancelled', 'halted'].includes(rzpSub.status)) {
      const nextStatus = rzpSub.status === 'halted' ? 'PAYMENT_FAILED' : 'CANCELLED';
      await Tenant.updateOne(
        { _id: tenant._id },
        {
          $set: {
            isAutoPayEnabled: false,
            autoPayStatus: nextStatus,
            autoPayFailureReason: `Razorpay subscription status is ${rzpSub.status}`,
          },
        }
      );
      await cache.del(`sub_overview_${tenant._id}`);
      await cache.del(`stats_${tenant._id}`);
      await invalidateTenantAuthCache(tenant._id, tenant.owner?._id || tenant.owner);
    }

    return { synced: true, renewedAny };
  } catch (err) {
    console.warn('reconcileTenantAutoPayFromRazorpay warning:', err?.error?.description || err.message);
    return { synced: false, error: err.message };
  }
}

module.exports = { processAutoPayRenewal, reconcileTenantAutoPayFromRazorpay };

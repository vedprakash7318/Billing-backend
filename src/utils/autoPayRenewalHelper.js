const Tenant = require('../models/Tenant');
const Subscription = require('../models/Subscription');
const Plan = require('../models/Plan');
const PaymentRecord = require('../models/PaymentRecord');
const AuditLog = require('../models/AuditLog');
const cache = require('./cache');
const { calculateSubscriptionDates, formatDurationLabel } = require('./duration');
const { applyPlanQuota } = require('./quotaHelper');
const { invalidateTenantAuthCache } = require('../middleware/auth');
const { sendSubscriptionEventEmail, sendSubscriptionLifecycleEmail } = require('./emailService');
const { recordPaymentEvent } = require('./paymentRecorder');
const { getRazorpayClientAndCreds } = require('./razorpayHelper');
const { ensureGstInvoiceForPayment } = require('./gstInvoicePdf');
const {
  computeGraceEndDate,
  computeRetentionDate,
  formatISTDate,
  hasValidAutoPayProtection,
} = require('./istTime');

function calculateStackedDatesForTenant(existingSub, plan) {
  const now = new Date();
  let baseDate = now;
  let stackedPreviousDays = 0;

  if (existingSub && existingSub.endDate) {
    const existingEnd = new Date(existingSub.endDate);
    if (existingEnd > now && existingSub.status !== 'EXPIRED' && existingSub.status !== 'GRACE') {
      baseDate = existingEnd;
      stackedPreviousDays = Math.max(
        0,
        Math.ceil((existingEnd.getTime() - now.getTime()) / (1000 * 60 * 60 * 24))
      );
    }
  }

  const { endDate, durationDays } = calculateSubscriptionDates(
    plan.durationType,
    plan.durationValue,
    baseDate
  );

  return {
    startDate: now,
    endDate,
    stackedPreviousDays,
    planDays: durationDays,
  };
}

/**
 * Safely cancels a Razorpay subscription, preferring `cancel_at_cycle_end: 1` where supported
 * (falls back to immediate cancel if Razorpay rejects cycle-end on a pre-active mandate).
 */
async function cancelRazorpaySubscriptionSafely(razorpay, subId, preferCycleEnd = true) {
  if (!razorpay || !subId) return null;
  if (preferCycleEnd) {
    try {
      return await razorpay.subscriptions.cancel(subId, true);
    } catch (err) {
      const desc = err?.error?.description || err.message || '';
      console.warn(`Razorpay cancel(cycle_end=1) fallback for ${subId}:`, desc);
    }
  }
  return await razorpay.subscriptions.cancel(subId, false);
}

/**
 * Reuses stored Razorpay Plan ID for Monthly/Yearly/Recurring plans whenever mode & pricing signature match,
 * or creates & saves it on the Plan document without touching plan pricing.
 */
async function getOrCreateRazorpayPlan({
  razorpay,
  keyId,
  plan,
  razorpayPeriod,
  amountInPaise,
  cycleLabel,
  businessName,
  tenantId,
}) {
  const keyMode = String(keyId || '').startsWith('rzp_live_') ? 'LIVE' : 'TEST';
  const currency = plan.currency || 'INR';
  const metaSig = `${amountInPaise}:${razorpayPeriod.period}:${razorpayPeriod.interval}:${currency}`;

  if (plan.razorpayPlanId && plan.razorpayPlanKeyMode === keyMode && plan.razorpayPlanMeta === metaSig) {
    try {
      const existing = await razorpay.plans.fetch(plan.razorpayPlanId);
      if (existing && existing.id && Number(existing.item?.amount) === amountInPaise) {
        return existing;
      }
    } catch {
      // Plan deleted or inaccessible on Razorpay; create cleanly below
    }
  }

  const created = await razorpay.plans.create({
    period: razorpayPeriod.period,
    interval: razorpayPeriod.interval,
    item: {
      name: `${plan.name} (${cycleLabel})`,
      amount: amountInPaise,
      currency,
      description: `Auto-renewal for ${plan.name} (${businessName || 'Billing App'})`,
    },
    notes: {
      appPlanId: plan._id.toString(),
      tenantId: tenantId ? tenantId.toString() : '',
    },
  });

  await Plan.updateOne(
    { _id: plan._id },
    {
      $set: {
        razorpayPlanId: created.id,
        razorpayPlanKeyMode: keyMode,
        razorpayPlanMeta: metaSig,
      },
    }
  ).catch(() => {});

  return created;
}

/**
 * Attaches GST invoice PDF (generated once per payment) & emails confirmation.
 * Logs email delivery timestamp/status onto PaymentRecord.
 */
async function finalizeInvoiceAndConfirmationEmail({
  paymentRecord,
  tenant,
  subscription,
  plan,
  ownerName,
  toEmail,
  eventTitle,
  summaryText,
  paymentMethodLabel,
}) {
  if (!paymentRecord) return null;

  let invoiceBundle = null;
  try {
    invoiceBundle = await ensureGstInvoiceForPayment(paymentRecord, { tenant, subscription, plan });
    if (invoiceBundle?.invoiceNumber && subscription?._id && !subscription.gstInvoiceNumber) {
      await Subscription.updateOne(
        { _id: subscription._id },
        { $set: { gstInvoiceNumber: invoiceBundle.invoiceNumber } }
      ).catch(() => {});
    }
  } catch (invErr) {
    console.warn('GST Invoice PDF generation warning:', invErr.message);
  }

  if (toEmail && !paymentRecord.invoiceEmailSentAt) {
    const emailRes = await sendSubscriptionEventEmail({
      toEmail,
      ownerName: ownerName || tenant?.businessName,
      businessName: tenant?.businessName,
      eventTitle,
      summaryText,
      planName: plan?.name || paymentRecord.planName || 'Subscription Plan',
      billingCycle:
        paymentRecord.type === 'AUTOPAY_RENEWAL'
          ? formatDurationLabel(
              plan?.autoPayRenewalDurationType || plan?.durationType,
              plan?.autoPayRenewalDurationValue || plan?.durationValue
            )
          : formatDurationLabel(plan?.durationType, plan?.durationValue),
      amountPaid: paymentRecord.amount,
      startDate: subscription?.startDate,
      endDate: subscription?.endDate,
      paymentMethod: paymentMethodLabel || paymentRecord.paymentMethod,
      paymentRef: paymentRecord.razorpayPaymentId,
      invoiceNumber: invoiceBundle?.invoiceNumber || '',
      attachmentBase64: invoiceBundle?.attachmentBase64 || '',
      attachmentName: invoiceBundle?.attachmentName || '',
      notifySuperAdmin: true,
    }).catch((err) => ({ sent: false, reason: err.message }));

    await PaymentRecord.updateOne(
      { _id: paymentRecord._id },
      {
        $set: {
          invoiceEmailSentAt: emailRes?.sent ? new Date() : null,
          invoiceEmailStatus: emailRes?.sent ? 'SENT' : 'FAILED',
          invoiceEmailError: emailRes?.sent ? '' : (emailRes?.reason || 'Email failed'),
        },
      }
    ).catch(() => {});
  }

  return invoiceBundle;
}

/**
 * Shared idempotent one-time Razorpay order activation (used by verify-payment, webhooks & reconciliation).
 */
async function activateOneTimeOrderSubscription({
  tenantId,
  planId,
  razorpayOrderId = '',
  razorpayPaymentId,
  verifiedVia = 'SIGNATURE',
  performedByName = '',
  amountInPaise = null,
}) {
  if (!tenantId || !planId || !razorpayPaymentId) {
    return { activated: false, reason: 'missing_parameters' };
  }

  const existingPaidSub = await Subscription.findOne({
    tenant: tenantId,
    transactionRef: razorpayPaymentId,
  })
    .populate('plan')
    .lean();

  if (existingPaidSub) {
    return { activated: false, alreadyProcessed: true, subscription: existingPaidSub };
  }

  const [tenant, plan] = await Promise.all([
    Tenant.findById(tenantId).populate('owner', 'name email phone').populate('currentSubscription'),
    Plan.findById(planId),
  ]);

  if (!tenant || !plan) {
    return { activated: false, reason: 'tenant_or_plan_not_found' };
  }

  const { startDate, endDate, stackedPreviousDays, planDays } = calculateStackedDatesForTenant(
    tenant.currentSubscription,
    plan
  );

  const isPaidNewPlan = plan.planType !== 'FREE_TRIAL' && plan.planType !== 'FREE' && Number(plan.price) > 0;
  const hadActiveSamePlanMandate =
    Boolean(tenant.isAutoPayEnabled) &&
    tenant.autoPayStatus === 'ACTIVE' &&
    tenant.autoPayPlan &&
    String(tenant.autoPayPlan) === String(plan._id);

  // If switching plans while another Razorpay Subscription mandate exists, cancel old mandate first
  if (tenant.isAutoPayEnabled && !hadActiveSamePlanMandate && tenant.razorpaySubscriptionId) {
    try {
      const { client: rzp } = await getRazorpayClientAndCreds();
      await cancelRazorpaySubscriptionSafely(rzp, tenant.razorpaySubscriptionId, true);
    } catch (cancelErr) {
      console.warn('Previous Razorpay subscription cancel warning:', cancelErr.message);
    }
  }

  const keepAutoPay = isPaidNewPlan && hadActiveSamePlanMandate;
  const paidAmount =
    amountInPaise !== null && Number(amountInPaise) > 0
      ? Math.round(Number(amountInPaise) / 100)
      : Number(plan.price || 0);

  const planGraceDays = Math.max(0, Number(plan.graceDays) || 0);
  const graceEndDate = computeGraceEndDate(endDate, null, planGraceDays);
  const dataRetentionUntil = computeRetentionDate(endDate);

  const newSub = await Subscription.create({
    tenant: tenantId,
    user: tenant.owner?._id || tenant.owner || null,
    productType: 'BILLING',
    plan: plan._id,
    startDate,
    endDate,
    graceDays: planGraceDays,
    graceEndDate,
    dataRetentionUntil,
    status: 'ACTIVE',
    paymentStatus: 'PAID',
    paymentMode: keepAutoPay ? 'AUTOPAY' : 'ONE_TIME',
    amountPaid: paidAmount,
    stackedPreviousDays,
    planDays,
    paymentMethod: 'RAZORPAY',
    razorpayOrderId: razorpayOrderId || '',
    razorpaySubscriptionId: keepAutoPay ? (tenant.razorpaySubscriptionId || '') : '',
    autoRenew: keepAutoPay,
    isAutoPayEnabled: keepAutoPay,
    autopayStatus: keepAutoPay ? 'ACTIVE' : (tenant.autoPayStatus === 'CANCELLED' || tenant.autoPayStatus === 'REVOKED' ? tenant.autoPayStatus : 'INACTIVE'),
    autoPayMandateId: keepAutoPay ? tenant.autoPayMandateId : undefined,
    transactionRef: razorpayPaymentId,
    notes: `Razorpay Order: ${razorpayOrderId || 'N/A'} | Payment: ${razorpayPaymentId} | Paid on ${formatISTDate(new Date())}`,
  });

  tenant.currentSubscription = newSub._id;
  tenant.status = 'ACTIVE';
  tenant.graceEndDate = null;
  tenant.dataRetentionUntil = dataRetentionUntil;

  if (!keepAutoPay) {
    const staleSubId = tenant.razorpaySubscriptionId;
    if (staleSubId && (tenant.autoPayStatus === 'PAYMENT_FAILED' || !hadActiveSamePlanMandate)) {
      getRazorpayClientAndCreds()
        .then(({ client }) => cancelRazorpaySubscriptionSafely(client, staleSubId))
        .catch(() => {});
    }
    tenant.isAutoPayEnabled = false;
    tenant.razorpaySubscriptionId = null;
    tenant.autoPayPaymentUrl = '';
    if (tenant.autoPayStatus === 'ACTIVE' || tenant.autoPayStatus === 'PAYMENT_FAILED') {
      const wasFailed = tenant.autoPayStatus === 'PAYMENT_FAILED';
      tenant.autoPayStatus = 'INACTIVE';
      tenant.autoPayFailureReason =
        hadActiveSamePlanMandate || wasFailed
          ? null
          : `Plan changed to ${plan.name} (₹${plan.price}). Please authorize AutoPay for the new plan amount.`;
    }
  }
  if (plan.planType === 'FREE_TRIAL' || plan.price === 0) {
    tenant.hasUsedTrial = true;
  }

  await tenant.save();
  await applyPlanQuota(tenantId, plan);

  const paymentRecord = await recordPaymentEvent({
    tenantId,
    planId: plan._id,
    subscriptionId: newSub._id,
    businessName: tenant.businessName,
    ownerName: performedByName || tenant.owner?.name || tenant.businessName,
    email: tenant.email || tenant.owner?.email || '',
    phone: tenant.phone || tenant.owner?.phone || '',
    type: 'PLAN_PURCHASE',
    status: 'SUCCESS',
    amount: paidAmount,
    currency: plan.currency || 'INR',
    paymentMethod: 'RAZORPAY',
    planName: plan.name,
    cycleLabel: formatDurationLabel(plan.durationType, plan.durationValue),
    razorpayPaymentId,
    razorpayOrderId: razorpayOrderId || '',
    verifiedVia,
    notes: `Plan "${plan.name}" activated (${newSub._id})`,
  });

  await cache.del(`sub_overview_${tenantId}`);
  await cache.del(`stats_${tenantId}`);
  await invalidateTenantAuthCache(tenantId, tenant.owner?._id || tenant.owner);

  const invoiceBundle = await finalizeInvoiceAndConfirmationEmail({
    paymentRecord,
    tenant,
    subscription: newSub,
    plan,
    ownerName: performedByName || tenant.owner?.name || tenant.businessName,
    toEmail: tenant.email || tenant.owner?.email,
    eventTitle: 'Subscription Plan Activated',
    summaryText: `Aapka "${plan.name}" plan successfully activate ho gaya hai. Remaining trial/plan days bhi naye plan me stack kar diye gaye hain.`,
    paymentMethodLabel: keepAutoPay ? 'UPI AutoPay' : 'One-Time Payment (Razorpay)',
  });

  return {
    activated: true,
    subscription: newSub,
    tenant,
    plan,
    paymentRecord,
    invoiceNumber: invoiceBundle?.invoiceNumber || '',
  };
}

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
  razorpayInvoiceId = '',
  source = 'WEBHOOK',
}) {
  if (!paymentId) return { renewed: false, reason: 'missing_payment_id' };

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

  const preserveCancelledState =
    !tenant.isAutoPayEnabled && ['CANCELLED', 'REVOKED'].includes(tenant.autoPayStatus);

  const resolvedPlanId = planId || tenant.autoPayPlan || tenant.currentSubscription?.plan;
  const plan = resolvedPlanId ? await Plan.findById(resolvedPlanId) : null;
  if (!plan) return { renewed: false, reason: 'plan_not_found' };

  const now = new Date();
  let baseDate = now;
  if (tenant.currentSubscription && tenant.currentSubscription.endDate) {
    const curEnd = new Date(tenant.currentSubscription.endDate);
    if (curEnd > now) baseDate = curEnd;
  }

  const effectiveDurationType = plan.autoPayRenewalDurationType || plan.durationType;
  const effectiveDurationValue = plan.autoPayRenewalDurationValue || plan.durationValue || 1;
  const { endDate, durationDays } = calculateSubscriptionDates(
    effectiveDurationType,
    effectiveDurationValue,
    baseDate
  );

  const paidAmount =
    amountInPaise !== null && Number(amountInPaise) > 0
      ? Math.round(Number(amountInPaise) / 100)
      : plan.price;

  const planGraceDays = Math.max(0, Number(plan.graceDays) || 0);
  const graceEndDate = computeGraceEndDate(endDate, null, planGraceDays);
  const dataRetentionUntil = computeRetentionDate(endDate);

  const newSub = await Subscription.create({
    tenant: tenant._id,
    user: tenant.owner?._id || tenant.owner || null,
    productType: 'BILLING',
    plan: plan._id,
    startDate: now,
    endDate,
    graceDays: planGraceDays,
    graceEndDate,
    dataRetentionUntil,
    status: preserveCancelledState ? 'CANCELLED_AT_CYCLE_END' : 'ACTIVE',
    paymentStatus: 'PAID',
    paymentMode: 'AUTOPAY',
    amountPaid: paidAmount,
    planDays: durationDays,
    paymentMethod: 'UPI',
    razorpaySubscriptionId: subId || tenant.razorpaySubscriptionId || '',
    razorpayOrderId: orderId || '',
    autoRenew: !preserveCancelledState,
    isAutoPayEnabled: !preserveCancelledState,
    autopayStatus: preserveCancelledState ? tenant.autoPayStatus : 'ACTIVE',
    cancelAtCycleEnd: preserveCancelledState,
    autoPayMandateId: tenant.autoPayMandateId || subId || paymentId,
    transactionRef: paymentId,
    notes: `AutoPay Recurring Debit (${source}): ${paymentId} on ${formatISTDate(now)}`,
  });

  tenant.currentSubscription = newSub._id;
  tenant.status = 'ACTIVE';
  tenant.graceEndDate = null;
  tenant.dataRetentionUntil = dataRetentionUntil;
  if (preserveCancelledState) {
    tenant.isAutoPayEnabled = false;
    tenant.autoPayFailureReason = `Last payment (${paymentId}) credited; mandate remains ${tenant.autoPayStatus}`;
  } else {
    tenant.isAutoPayEnabled = true;
    tenant.autoPayStatus = 'ACTIVE';
    tenant.autoPayFailureReason = null;
  }
  tenant.autoPayPaymentUrl = '';
  if (subId) tenant.razorpaySubscriptionId = subId;
  tenant.autoPayPlan = plan._id;
  tenant.autoPayPlanName = plan.name;
  tenant.autoPayAmount = plan.price;
  tenant.autoPayCycle = formatDurationLabel(effectiveDurationType, effectiveDurationValue);

  await tenant.save();

  if (razorpayInvoiceId) {
    await PaymentRecord.deleteOne({
      tenant: tenant._id,
      razorpayPaymentId: `inv_fail_${razorpayInvoiceId}`,
      status: 'FAILED',
    }).catch(() => {});
  }

  const paymentRecord = await recordPaymentEvent({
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
    cycleLabel: tenant.autoPayCycle || formatDurationLabel(effectiveDurationType, effectiveDurationValue),
    razorpayPaymentId: paymentId,
    razorpayOrderId: orderId,
    razorpaySubscriptionId: subId || tenant.razorpaySubscriptionId || '',
    verifiedVia: source,
    notes: `AutoPay Recurring Debit (${plan.name} • ₹${paidAmount} / ${formatDurationLabel(effectiveDurationType, effectiveDurationValue)})`,
  });

  await applyPlanQuota(tenant._id, plan);
  await cache.del(`sub_overview_${tenant._id}`);
  await cache.del(`stats_${tenant._id}`);
  await invalidateTenantAuthCache(tenant._id, tenant.owner?._id || tenant.owner);

  await finalizeInvoiceAndConfirmationEmail({
    paymentRecord,
    tenant,
    subscription: newSub,
    plan,
    ownerName: tenant.owner?.name || tenant.businessName,
    toEmail: tenant.email || tenant.owner?.email,
    eventTitle: 'AutoPay Subscription Renewed',
    summaryText: `Aapke UPI AutoPay mandate ke zariye ${plan.name} ka auto-renewal (₹${paidAmount}) successfully complete ho gaya hai.`,
    paymentMethodLabel: tenant.autoPayMethod || 'UPI AutoPay',
  });

  return { renewed: true, subscriptionId: newSub._id, endDate, amountPaid: paidAmount };
}

/**
 * Fallback live reconciliation for AutoPay active/pending stores near/after expiry.
 */
async function reconcileTenantAutoPayFromRazorpay(tenant, { bypassThrottle = false } = {}) {
  if (!tenant) return { synced: false };

  // Heal invalid legacy Free Trial AutoPay flags that lack any Razorpay subscription
  const subPlanPrice = Number(tenant.currentSubscription?.plan?.price ?? tenant.autoPayAmount ?? 0);
  if (
    tenant.isAutoPayEnabled &&
    !tenant.razorpaySubscriptionId &&
    (tenant.currentSubscription?.status === 'TRIAL' || subPlanPrice <= 0)
  ) {
    await Tenant.updateOne(
      { _id: tenant._id },
      {
        $set: {
          isAutoPayEnabled: false,
          autoPayStatus: 'INACTIVE',
          autoPayPaymentUrl: '',
          autoPayFailureReason: 'Free trial does not support recurring AutoPay',
        },
      }
    );
    if (tenant.currentSubscription?._id || tenant.currentSubscription) {
      await Subscription.updateOne(
        { _id: tenant.currentSubscription._id || tenant.currentSubscription },
        { $set: { autoRenew: false, isAutoPayEnabled: false, autopayStatus: 'INACTIVE' } }
      ).catch(() => {});
    }
    await cache.del(`sub_overview_${tenant._id}`);
    await cache.del(`stats_${tenant._id}`);
    await invalidateTenantAuthCache(tenant._id, tenant.owner?._id || tenant.owner);
    return { synced: true, healedInvalidTrialAutoPay: true };
  }

  if (!tenant.razorpaySubscriptionId) {
    return { synced: false };
  }

  const throttleKey = `autopay_sync_${tenant._id}`;
  if (!bypassThrottle) {
    const recentlyChecked = await cache.get(throttleKey);
    if (recentlyChecked) return { synced: false, throttled: true };
    await cache.set(throttleKey, true, 15);
  }

  try {
    const { client: razorpay } = await getRazorpayClientAndCreds();
    const [rzpSub, invList] = await Promise.all([
      razorpay.subscriptions.fetch(tenant.razorpaySubscriptionId),
      razorpay.invoices.all({ subscription_id: tenant.razorpaySubscriptionId, count: 25 }),
    ]);

    const nextDebitUnix = rzpSub?.charge_at || rzpSub?.current_end || rzpSub?.start_at || null;
    const nextDebitAt = nextDebitUnix ? new Date(Number(nextDebitUnix) * 1000) : null;
    const rzpSubStatus = rzpSub?.status || '';

    let renewedAny = false;
    const items = (invList?.items || []).slice().sort((a, b) => (a.issued_at || 0) - (b.issued_at || 0));

    const isAddonOnlyInvoice = (inv) =>
      !inv.billing_start &&
      Array.isArray(inv.line_items) &&
      inv.line_items.length > 0 &&
      inv.line_items.every(
        (li) => li.type === 'addon' || /mandate\s*verification/i.test(String(li.name || ''))
      );

    for (const inv of items) {
      if (isAddonOnlyInvoice(inv)) continue;

      let payId = inv.payment_id || '';
      let paidAmount = inv.amount_paid || inv.amount;
      let capturedFound = false;

      if ((!payId || inv.status !== 'paid') && inv.order_id) {
        const ordPays = await razorpay.orders.fetchPayments(inv.order_id).catch(() => null);
        const capturedPay = (ordPays?.items || []).find((p) => p.status === 'captured');
        if (capturedPay?.id) {
          payId = capturedPay.id;
          paidAmount = capturedPay.amount || paidAmount;
          capturedFound = true;
        }
      }

      if (!payId && inv.status === 'paid' && inv.id) {
        const fullInv = await razorpay.invoices.fetch(inv.id).catch(() => null);
        if (fullInv?.payment_id) {
          payId = fullInv.payment_id;
          paidAmount = fullInv.amount_paid || paidAmount;
        }
      }

      if (!payId || (inv.status !== 'paid' && !capturedFound)) continue;

      const res = await processAutoPayRenewal({
        tenantId: tenant._id,
        subId: tenant.razorpaySubscriptionId,
        paymentId: payId,
        orderId: inv.order_id || '',
        amountInPaise: paidAmount,
        planId: tenant.autoPayPlan || tenant.currentSubscription?.plan?._id || tenant.currentSubscription?.plan,
        razorpayInvoiceId: inv.id || '',
        source: 'RAZORPAY_SYNC',
      });
      if (res.renewed) renewedAny = true;
    }

    if (renewedAny && rzpSub) {
      await Tenant.updateOne(
        { _id: tenant._id },
        {
          $set: {
            autoPayRazorpayStatus: rzpSubStatus,
            ...(nextDebitAt ? { autoPayNextDebitAt: nextDebitAt } : {}),
          },
        }
      ).catch(() => {});
    }

    // Handle Razorpay Subscription failure states: pending (retry scheduled), halted, cancelled, paused
    if (!renewedAny && rzpSub && ['pending', 'cancelled', 'halted', 'paused'].includes(rzpSub.status)) {
      const nextStatus =
        rzpSub.status === 'pending' || rzpSub.status === 'halted'
          ? 'PAYMENT_FAILED'
          : rzpSub.status === 'paused'
            ? 'PAUSED'
            : 'CANCELLED';

      // Extract detailed failure reason from latest failed recurring invoice/payment if available
      let failureDetail = `Razorpay subscription status is ${rzpSub.status}`;
      let failedPaymentId = '';
      let failedOrderId = '';
      const latestPlanInv = items
        .slice()
        .reverse()
        .find((inv) => inv.status !== 'paid' && !isAddonOnlyInvoice(inv));

      if (latestPlanInv?.payment_id) {
        failedPaymentId = latestPlanInv.payment_id;
        failedOrderId = latestPlanInv.order_id || '';
        const failedPay = await razorpay.payments.fetch(latestPlanInv.payment_id).catch(() => null);
        if (failedPay && (failedPay.error_description || failedPay.error_reason)) {
          failureDetail = `${failedPay.error_description || failedPay.error_reason}${failedPay.error_code ? ` (${failedPay.error_code})` : ''}`;
        }
      } else if (rzpSub.status === 'pending') {
        failureDetail = 'Razorpay auto-debit charge attempt failed; awaiting retry or manual payment method update.';
      }

      const subEnd = tenant.currentSubscription?.endDate ? new Date(tenant.currentSubscription.endDate) : null;
      const stillHasPaidPeriod = Boolean(subEnd && subEnd > new Date());
      const explicitGraceDays = Math.max(0, Number(tenant.currentSubscription?.graceDays ?? tenant.currentSubscription?.plan?.graceDays ?? 0));
      const graceEnd = explicitGraceDays > 0
        ? (tenant.graceEndDate || tenant.currentSubscription?.graceEndDate || computeGraceEndDate(subEnd || new Date(), null, explicitGraceDays))
        : null;

      await Tenant.updateOne(
        { _id: tenant._id },
        {
          $set: {
            isAutoPayEnabled: rzpSub.status === 'pending' ? true : false,
            autoPayStatus: nextStatus,
            autoPayRazorpayStatus: rzpSubStatus,
            ...(nextDebitAt ? { autoPayNextDebitAt: nextDebitAt } : {}),
            autoPayFailureReason: failureDetail,
            autoPayPaymentUrl: rzpSub.short_url || '',
            ...(rzpSub.status === 'halted'
              ? { status: graceEnd ? 'GRACE' : 'EXPIRED', graceEndDate: graceEnd }
              : rzpSub.status === 'cancelled'
                ? { status: stillHasPaidPeriod ? 'ACTIVE' : 'EXPIRED' }
                : rzpSub.status === 'pending' && tenant.status === 'GRACE'
                  ? { status: 'ACTIVE', graceEndDate: graceEnd }
                  : {}),
          },
        }
      );

      if (tenant.currentSubscription?._id || tenant.currentSubscription) {
        const subDocStatus =
          rzpSub.status === 'halted'
            ? 'HALTED'
            : rzpSub.status === 'paused'
              ? 'PAUSED'
              : rzpSub.status === 'cancelled'
                ? (stillHasPaidPeriod ? 'CANCELLED_AT_CYCLE_END' : 'EXPIRED')
                : rzpSub.status === 'pending'
                  ? 'ACTIVE'
                  : tenant.currentSubscription.status || 'ACTIVE';
        await Subscription.updateOne(
          { _id: tenant.currentSubscription._id || tenant.currentSubscription },
          {
            $set: {
              autoRenew: rzpSub.status === 'pending',
              isAutoPayEnabled: rzpSub.status === 'pending',
              autopayStatus: nextStatus,
              status: subDocStatus,
              graceEndDate: graceEnd,
            },
          }
        ).catch(() => {});
      }

      // Record failed attempt once so Super Admin sees the failure clearly
      if (rzpSub.status === 'pending' || rzpSub.status === 'halted') {
        const dedupKey = failedPaymentId || (latestPlanInv?.id ? `inv_fail_${latestPlanInv.id}` : `sub_fail_${tenant.razorpaySubscriptionId}_${new Date().toISOString().slice(0, 10)}`);
        const existingFail = await PaymentRecord.findOne({ razorpayPaymentId: dedupKey }).select('_id').lean();
        if (!existingFail) {
          await recordPaymentEvent({
            tenantId: tenant._id,
            planId: tenant.autoPayPlan || tenant.currentSubscription?.plan?._id || null,
            subscriptionId: tenant.currentSubscription?._id || tenant.currentSubscription || null,
            businessName: tenant.businessName,
            ownerName: tenant.owner?.name || tenant.businessName,
            email: tenant.email || tenant.owner?.email || '',
            phone: tenant.phone || tenant.owner?.phone || '',
            type: 'AUTOPAY_RENEWAL',
            status: 'FAILED',
            amount: Number(tenant.autoPayAmount || subPlanPrice || 0),
            paymentMethod: tenant.autoPayMethod || 'UPI AutoPay',
            planName: tenant.autoPayPlanName || tenant.currentSubscription?.plan?.name || '',
            cycleLabel: tenant.autoPayCycle || '',
            razorpayPaymentId: dedupKey,
            razorpayOrderId: failedOrderId,
            razorpaySubscriptionId: tenant.razorpaySubscriptionId,
            verifiedVia: 'RAZORPAY_SYNC',
            notes: failureDetail,
          });

          const toEmail = tenant.email || tenant.owner?.email;
          if (toEmail) {
            sendSubscriptionLifecycleEmail({
              toEmail,
              ownerName: tenant.owner?.name || tenant.businessName,
              businessName: tenant.businessName,
              type: rzpSub.status === 'halted' ? 'HALTED' : 'PENDING_RETRY',
              planName: tenant.autoPayPlanName || tenant.currentSubscription?.plan?.name || '',
              endDate: subEnd,
              graceEndDate: graceEnd,
              mandateId: tenant.razorpaySubscriptionId,
              reason: failureDetail,
              paymentUrl: rzpSub.short_url || '',
            }).catch(() => {});
          }
        }
      }

      await cache.del(`sub_overview_${tenant._id}`);
      await cache.del(`stats_${tenant._id}`);
      await invalidateTenantAuthCache(tenant._id, tenant.owner?._id || tenant.owner);
    } else if (!renewedAny && rzpSub && ['active', 'authenticated', 'created'].includes(rzpSub.status)) {
      const subObj = tenant.currentSubscription;
      const withinProtection = hasValidAutoPayProtection(tenant, subObj, new Date());
      const subEnded = Boolean(subObj?.endDate && new Date(subObj.endDate) <= new Date());
      const scheduleUpdate = {
        autoPayRazorpayStatus: rzpSubStatus,
        ...(nextDebitAt ? { autoPayNextDebitAt: nextDebitAt } : {}),
        ...(rzpSub.status === 'active' ? { autoPayFailureReason: null, autoPayPaymentUrl: '' } : {}),
      };
      if (rzpSub.status === 'active' && tenant.autoPayStatus === 'PAYMENT_FAILED') {
        scheduleUpdate.autoPayStatus = 'ACTIVE';
      }
      if (subEnded && !withinProtection && tenant.status === 'ACTIVE') {
        scheduleUpdate.status = 'EXPIRED';
        if (subObj?._id) {
          await Subscription.updateOne({ _id: subObj._id }, { $set: { status: 'EXPIRED' } }).catch(() => {});
        }
      }
      await Tenant.updateOne({ _id: tenant._id }, { $set: scheduleUpdate });
      await cache.del(`sub_overview_${tenant._id}`);
      await cache.del(`stats_${tenant._id}`);
      await invalidateTenantAuthCache(tenant._id, tenant.owner?._id || tenant.owner);
    }

    return {
      synced: true,
      renewedAny,
      rzpSubStatus: rzpSub?.status || null,
      nextDebitAt,
      shortUrl: rzpSub?.short_url || '',
    };
  } catch (err) {
    console.warn('reconcileTenantAutoPayFromRazorpay warning:', err?.error?.description || err.message);
    return { synced: false, error: err.message };
  }
}

/**
 * Full Admin / Super Admin Razorpay Payment & Subscription Reconciliation.
 * Safely syncs Subscription invoices + optional specific paymentId/orderId + missing GST invoices,
 * prevents duplicates, and writes an AuditLog entry.
 */
async function reconcileTenantAllRazorpayPayments(tenantId, { orderId = '', paymentId = '', performedBy = 'super-admin' } = {}) {
  const tenant = await Tenant.findById(tenantId)
    .populate('owner', 'name email phone')
    .populate({ path: 'currentSubscription', populate: { path: 'plan' } });
  if (!tenant) {
    throw new Error('Store / Tenant not found');
  }

  const { client: razorpay } = await getRazorpayClientAndCreds();
  const actions = [];

  // 1. Reconcile active/linked Razorpay Subscription & Invoices
  if (tenant.razorpaySubscriptionId) {
    const subSync = await reconcileTenantAutoPayFromRazorpay(tenant, { bypassThrottle: true });
    actions.push({ step: 'subscription_sync', ...subSync });
  }

  // 2. If specific Razorpay Payment ID or Order ID supplied (or pending orders exist), reconcile from Razorpay Orders/Payments API
  let resolvedPayments = [];
  if (paymentId) {
    try {
      const p = await razorpay.payments.fetch(paymentId.trim());
      if (p) resolvedPayments.push(p);
    } catch (err) {
      actions.push({ step: 'payment_fetch_warning', paymentId, error: err?.error?.description || err.message });
    }
  } else if (orderId) {
    try {
      const list = await razorpay.orders.fetchPayments(orderId.trim());
      if (Array.isArray(list?.items)) resolvedPayments.push(...list.items);
    } catch (err) {
      actions.push({ step: 'order_payments_fetch_warning', orderId, error: err?.error?.description || err.message });
    }
  }

  for (const p of resolvedPayments) {
    if (p.status !== 'captured') continue;
    const notes = p.notes || {};
    const targetPlanId = notes.planId || tenant.currentSubscription?.plan?._id || tenant.autoPayPlan;
    if (notes.type === 'AUTOPAY_RENEWAL' || tenant.razorpaySubscriptionId) {
      const res = await processAutoPayRenewal({
        tenantId: tenant._id,
        subId: tenant.razorpaySubscriptionId || null,
        paymentId: p.id,
        orderId: p.order_id || orderId || '',
        amountInPaise: p.amount,
        planId: targetPlanId,
        source: 'ADMIN_RECONCILE',
      });
      actions.push({ step: 'reconcile_renewal_payment', paymentId: p.id, ...res });
    } else if (targetPlanId) {
      const res = await activateOneTimeOrderSubscription({
        tenantId: tenant._id,
        planId: targetPlanId,
        razorpayOrderId: p.order_id || orderId || '',
        razorpayPaymentId: p.id,
        verifiedVia: 'ADMIN_RECONCILE',
        performedByName: performedBy,
        amountInPaise: p.amount,
      });
      actions.push({ step: 'reconcile_order_payment', paymentId: p.id, ...res });
    }
  }

  // 3. Backfill any missing GST Invoice number on existing successful PaymentRecords for this store
  const missingInvRecords = await PaymentRecord.find({
    tenant: tenant._id,
    status: 'SUCCESS',
    amount: { $gt: 0 },
    $or: [{ invoiceNumber: '' }, { invoiceNumber: null }, { invoiceNumber: { $exists: false } }],
  });

  let generatedInvoices = 0;
  for (const rec of missingInvRecords) {
    const subDoc = rec.subscription ? await Subscription.findById(rec.subscription).populate('plan').lean() : null;
    const inv = await ensureGstInvoiceForPayment(rec, {
      tenant,
      subscription: subDoc,
      plan: subDoc?.plan || null,
    });
    if (inv?.invoiceNumber) generatedInvoices += 1;
  }

  await AuditLog.create({
    action: 'RECONCILE_RAZORPAY',
    entity: 'Tenant',
    entityId: tenant._id.toString(),
    performedBy,
    details: {
      businessName: tenant.businessName,
      razorpaySubscriptionId: tenant.razorpaySubscriptionId || null,
      orderId: orderId || null,
      paymentId: paymentId || null,
      generatedInvoices,
      actions,
    },
  }).catch(() => {});

  const refreshed = await Tenant.findById(tenant._id)
    .populate('owner', 'name email phone')
    .populate({ path: 'currentSubscription', populate: { path: 'plan' } })
    .lean();

  return {
    tenant: refreshed,
    generatedInvoices,
    actions,
  };
}

module.exports = {
  calculateStackedDatesForTenant,
  cancelRazorpaySubscriptionSafely,
  getOrCreateRazorpayPlan,
  finalizeInvoiceAndConfirmationEmail,
  activateOneTimeOrderSubscription,
  processAutoPayRenewal,
  reconcileTenantAutoPayFromRazorpay,
  reconcileTenantAllRazorpayPayments,
};

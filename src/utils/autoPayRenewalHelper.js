const crypto = require('crypto');
const mongoose = require('mongoose');
const Tenant = require('../models/Tenant');
const User = require('../models/User');
const Subscription = require('../models/Subscription');
const Plan = require('../models/Plan');
const AddOnPack = require('../models/AddOnPack');
const AddOnOrder = require('../models/AddOnOrder');
const PaymentRecord = require('../models/PaymentRecord');
const PendingPurchase = require('../models/PendingPurchase');
const AuditLog = require('../models/AuditLog');
const cache = require('./cache');
const { calculateSubscriptionDates, formatDurationLabel } = require('./duration');
const { applyPlanQuota, creditBoosterQuota } = require('./quotaHelper');
const { invalidateTenantAuthCache } = require('../middleware/auth');
const {
  sendSubscriptionEventEmail,
  sendSubscriptionLifecycleEmail,
  sendAutoPayStatusEmail,
  sendStoreActivationEmail,
  notifySuperAdminNewStore,
} = require('./emailService');
const { recordPaymentEvent, cleanupStalePendingDrafts } = require('./paymentRecorder');
const { getRazorpayClientAndCreds } = require('./razorpayHelper');
const { ensureGstInvoiceForPayment } = require('./gstInvoicePdf');
const { provisionStoreAndSubscription } = require('./onboardingHelper');
const {
  computeGraceEndDate,
  computeRetentionDate,
  formatISTDate,
  getISTParts,
  hasValidAutoPayProtection,
} = require('./istTime');

async function ensureRazorpayPaymentCaptured(razorpay, paymentObj, captureMeta = null) {
  if (!paymentObj) return null;
  if (paymentObj.status === 'captured') return paymentObj;
  if (paymentObj.status !== 'authorized' || !paymentObj.id || !razorpay?.payments) return paymentObj;
  try {
    const cap = await razorpay.payments.capture(
      paymentObj.id,
      paymentObj.amount,
      paymentObj.currency || 'INR'
    );
    if (cap?.id) return cap;
  } catch (err) {
    const errMsg = err?.error?.description || err?.message || 'Razorpay capture rejected';
    console.warn(`[Razorpay Capture] Failed for ${paymentObj.id}: ${errMsg}`);
    if (captureMeta && typeof captureMeta === 'object') {
      captureMeta.error = errMsg;
    }
  }
  const refetched = await razorpay.payments.fetch(paymentObj.id).catch(() => null);
  return refetched || paymentObj;
}

const paymentLockSchema = new mongoose.Schema({
  _id: { type: String, required: true },
  createdAt: { type: Date, default: Date.now, expires: 3600 },
});
const PaymentExecutionLock =
  mongoose.models.PaymentExecutionLock || mongoose.model('PaymentExecutionLock', paymentLockSchema);

async function acquirePaymentExecutionLock(scope, paymentId) {
  const cleanId = paymentId ? String(paymentId).trim() : '';
  if (!cleanId) return true;
  try {
    await PaymentExecutionLock.create({ _id: `${scope}:${cleanId}` });
    return true;
  } catch (err) {
    if (err?.code === 11000) return false;
    return true;
  }
}

async function releasePaymentExecutionLock(scope, paymentId) {
  const cleanId = paymentId ? String(paymentId).trim() : '';
  if (!cleanId) return;
  await PaymentExecutionLock.deleteOne({ _id: `${scope}:${cleanId}` }).catch(() => {});
}

const activeReconcilePromises = new Map();

/**
 * Sends a lifecycle email at most once per (tenantId, alertKey) using atomic MongoDB Tenant.sentAlertKeys claim.
 * Prevents duplicate alert emails across schedulers, webhooks, auth checks, and multi-worker instances.
 */
async function sendLifecycleEmailOnce({ tenantId = null, alertKey = '', asyncSend = true, ...emailParams }) {
  if (!emailParams?.toEmail) return { skipped: true, reason: 'no_email' };
  const cleanKey = alertKey ? String(alertKey).trim() : '';
  if (tenantId && cleanKey) {
    const claim = await Tenant.updateOne(
      { _id: tenantId, sentAlertKeys: { $nin: [cleanKey] } },
      { $addToSet: { sentAlertKeys: cleanKey } }
    ).catch(() => null);
    if (!claim || claim.modifiedCount === 0) {
      return { skipped: true, reason: 'already_alerted', alertKey: cleanKey };
    }
  }
  const sendPromise = sendSubscriptionLifecycleEmail(emailParams);
  if (asyncSend) {
    sendPromise.catch(() => {});
    return { sent: true, queued: true, alertKey: cleanKey };
  }
  return await sendPromise;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function pollRazorpayPaymentStatus(razorpay, paymentId, maxAttempts = 3, delayMs = 1200) {
  let latest = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    latest = await razorpay.payments.fetch(paymentId);
    if (!latest || latest.status !== 'created') {
      return latest;
    }
    if (attempt < maxAttempts) {
      await sleep(delayMs);
    }
  }
  return latest;
}

function isAddonOnlyRazorpayInvoice(inv, planPrice = 0) {
  if (!inv) return false;
  if (inv.billing_start || inv.billing_end) return false;
  if (Array.isArray(inv.line_items) && inv.line_items.length > 0) {
    return inv.line_items.every(
      (li) => li.type === 'addon' || /mandate\s*verification|initial\s*activation|autopay\s*setup/i.test(String(li.name || ''))
    );
  }
  if (/mandate\s*verification|initial\s*activation|autopay\s*setup/i.test(String(inv.description || ''))) return true;
  return Number(inv.amount) === 100 && Number(planPrice) > 1;
}

function mapRazorpayPeriodForPlan(durationType, durationValue = 1) {
  const val = Math.max(1, Number(durationValue) || 1);
  switch (durationType) {
    case 'MINUTES':
      return { period: 'weekly', interval: 1 };
    case 'DAILY':
      return val >= 7 ? { period: 'daily', interval: val } : val >= 2 ? { period: 'weekly', interval: 1 } : null;
    case 'WEEKLY':
      return { period: 'weekly', interval: val };
    case 'MONTHLY':
      return { period: 'monthly', interval: val };
    case 'YEARLY':
      return { period: 'yearly', interval: val };
    case 'CUSTOM_DAYS':
      if (val % 30 === 0) return { period: 'monthly', interval: val / 30 };
      if (val % 7 === 0) return { period: 'weekly', interval: val / 7 };
      return val >= 7 ? { period: 'daily', interval: val } : val >= 2 ? { period: 'weekly', interval: 1 } : null;
    default:
      return { period: 'monthly', interval: 1 };
  }
}

/**
 * Computes Razorpay `start_at` so UPI AutoPay recurring debits attempt BEFORE the plan expires
 * (respecting RBI/NPCI mandatory >= 24h Pre-Debit Notification window on multi-day plans).
 */
function computePreExpirySubscriptionStartAt({ endDate, billingDurationType = 'MONTHLY' }) {
  const nowSec = Math.floor(Date.now() / 1000);
  const endSec = endDate ? Math.floor(new Date(endDate).getTime() / 1000) : nowSec;
  const totalWindowSec = Math.max(0, endSec - nowSec);
  const minLeadSec = billingDurationType === 'MINUTES' ? 180 : 25 * 3600;
  const preExpiryLeadSec =
    billingDurationType === 'MINUTES'
      ? 120
      : totalWindowSec >= 48 * 3600
        ? Math.min(36 * 3600, Math.floor(totalWindowSec * 0.45))
        : 0;
  const startAt = Math.max(nowSec + minLeadSec, endSec - preExpiryLeadSec);
  return { startAt, nextDebitDate: new Date(startAt * 1000) };
}

/**
 * Creates a single Razorpay Subscription that charges exact initial plan price upfront via addon
 * and activates recurring AutoPay before cycle expiry (no second checkout required).
 */
async function createCombinedPlanAutoPaySubscription({
  razorpay,
  keyId,
  plan,
  projectedEndDate,
  billingDurationType,
  billingDurationValue,
  amountInPaise,
  cycleLabel,
  businessName = '',
  tenantId = null,
  notes = {},
}) {
  const razorpayPeriod = mapRazorpayPeriodForPlan(billingDurationType, billingDurationValue);
  if (!razorpayPeriod) return null;

  const rzpPlan = await getOrCreateRazorpayPlan({
    razorpay,
    keyId,
    plan,
    razorpayPeriod,
    amountInPaise,
    cycleLabel,
    businessName,
    tenantId,
  });

  const { startAt, nextDebitDate } = computePreExpirySubscriptionStartAt({
    endDate: projectedEndDate,
    billingDurationType,
  });

  const totalCount =
    billingDurationType === 'MINUTES'
      ? 3
      : razorpayPeriod.period === 'yearly'
        ? 5
        : razorpayPeriod.period === 'monthly'
          ? 24
          : 52;

  const rzpSub = await razorpay.subscriptions.create({
    plan_id: rzpPlan.id,
    total_count: totalCount,
    quantity: 1,
    customer_notify: 1,
    start_at: startAt,
    addons: [
      {
        item: {
          name: `${plan.name} — Initial Activation & AutoPay Setup`,
          amount: amountInPaise,
          currency: plan.currency || 'INR',
        },
      },
    ],
    notes: {
      tenantId: tenantId ? tenantId.toString() : '',
      storeName: businessName,
      planId: plan._id.toString(),
      planName: plan.name,
      authAmount: String(Math.max(1, Math.round(amountInPaise / 100))),
      isAddonActivation: '1',
      amount: String(plan.price),
      cycle: cycleLabel,
      ...notes,
    },
  });

  return { rzpPlan, rzpSub, startAt, nextDebitDate };
}

function formatPaymentMethodFromRazorpay(rzpPayment, fallback = 'RAZORPAY') {
  if (!rzpPayment?.method) return fallback;
  const m = String(rzpPayment.method).toUpperCase();
  return rzpPayment.vpa ? `${m} (${rzpPayment.vpa})` : m;
}

function calculateStackedDatesForTenant(existingSub, plan) {
  const now = new Date();
  let baseDate = now;
  let stackedPreviousDays = 0;

  if (plan.durationType !== 'MINUTES' && existingSub && existingSub.endDate) {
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
      const res = await razorpay.subscriptions.cancel(subId, true);
      return { ...(res || {}), cancelMode: 'CANCEL_AT_CYCLE_END' };
    } catch (err) {
      const desc = err?.error?.description || err.message || '';
      console.warn(`Razorpay cancel(cycle_end=1) fallback for ${subId}:`, desc);
    }
  }
  const res = await razorpay.subscriptions.cancel(subId, false);
  return { ...(res || {}), cancelMode: 'IMMEDIATE' };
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
      description: `Auto-renewal for ${plan.name}`,
    },
    notes: {
      appPlanId: plan._id.toString(),
      mode: keyMode,
    },
  });

  // Never overwrite a saved LIVE Razorpay Plan ID with a local TEST-mode plan ID
  if (!(keyMode === 'TEST' && plan.razorpayPlanKeyMode === 'LIVE' && plan.razorpayPlanId)) {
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
  }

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
  asyncEmail = false,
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
    const dispatchEmail = async () => {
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
    };

    if (asyncEmail) {
      dispatchEmail().catch(() => {});
    } else {
      await dispatchEmail();
    }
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
  paymentMethodLabel = 'RAZORPAY',
  enableAutoPaySubId = '',
  enableAutoPayNextDebitAt = null,
  asyncEmail = false,
}) {
  if (!tenantId || !planId || !razorpayPaymentId) {
    return { activated: false, reason: 'missing_parameters' };
  }

  const lockAcquired = await acquirePaymentExecutionLock('PLAN_PURCHASE', razorpayPaymentId);
  if (!lockAcquired) {
    for (let i = 0; i < 4; i++) {
      await sleep(400);
      const inFlightSub = await Subscription.findOne({
        tenant: tenantId,
        transactionRef: razorpayPaymentId,
      })
        .populate('plan')
        .lean();
      if (inFlightSub) {
        return { activated: false, alreadyProcessed: true, subscription: inFlightSub };
      }
    }
    return { activated: false, alreadyProcessed: true, stillProcessing: true, reason: 'concurrent_processing' };
  }

  let subCreated = false;
  try {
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
      await releasePaymentExecutionLock('PLAN_PURCHASE', razorpayPaymentId);
      return { activated: false, reason: 'tenant_or_plan_not_found' };
    }

    const { startDate, endDate, stackedPreviousDays, planDays } = calculateStackedDatesForTenant(
      tenant.currentSubscription,
      plan
    );

    const isPaidNewPlan = plan.planType !== 'FREE_TRIAL' && plan.planType !== 'FREE' && Number(plan.price) > 0;
    const cleanEnableSubId = enableAutoPaySubId ? String(enableAutoPaySubId).trim() : '';
    const hadActiveSamePlanMandate =
      Boolean(tenant.isAutoPayEnabled) &&
      tenant.autoPayStatus === 'ACTIVE' &&
      tenant.autoPayPlan &&
      String(tenant.autoPayPlan) === String(plan._id);

    let cancelledPreviousSub = true;
    // If switching plans or setting up a fresh combined AutoPay subscription while another exists, cancel old mandate synchronously
    if (
      tenant.razorpaySubscriptionId &&
      cleanEnableSubId !== String(tenant.razorpaySubscriptionId) &&
      tenant.isAutoPayEnabled &&
      !hadActiveSamePlanMandate
    ) {
      try {
        const { client: rzp } = await getRazorpayClientAndCreds();
        await cancelRazorpaySubscriptionSafely(rzp, tenant.razorpaySubscriptionId, false);
      } catch (cancelErr) {
        cancelledPreviousSub = false;
        console.warn('Previous Razorpay subscription cancel warning:', cancelErr.message);
      }
    }

    const keepAutoPay = isPaidNewPlan && (Boolean(cleanEnableSubId) || hadActiveSamePlanMandate);
    const activeAutoPaySubId = cleanEnableSubId || (hadActiveSamePlanMandate ? tenant.razorpaySubscriptionId || '' : '');
    let resolvedNextDebit = enableAutoPayNextDebitAt ? new Date(enableAutoPayNextDebitAt) : null;
    let resolvedRzpStatus = tenant.autoPayRazorpayStatus || '';
    if (isPaidNewPlan && cleanEnableSubId) {
      resolvedRzpStatus = 'active';
      try {
        const { client: rzp } = await getRazorpayClientAndCreds();
        const rzpSubInfo = await rzp.subscriptions.fetch(cleanEnableSubId);
        if (rzpSubInfo) {
          if (rzpSubInfo.status) resolvedRzpStatus = rzpSubInfo.status;
          const unixTs = rzpSubInfo.charge_at || rzpSubInfo.current_end || rzpSubInfo.start_at;
          if (unixTs) resolvedNextDebit = new Date(Number(unixTs) * 1000);
        }
      } catch {}
    }

    const billingDurationType = plan.autoPayRenewalDurationType || plan.durationType;
    const billingDurationValue = plan.autoPayRenewalDurationValue || plan.durationValue || 1;
    const autoPayCycleLabel = formatDurationLabel(billingDurationType, billingDurationValue);
    if (isPaidNewPlan && cleanEnableSubId && !resolvedNextDebit) {
      resolvedNextDebit = computePreExpirySubscriptionStartAt({ endDate, billingDurationType }).nextDebitDate;
    }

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
      paymentMethod: keepAutoPay ? 'UPI' : 'RAZORPAY',
      razorpayOrderId: razorpayOrderId || '',
      razorpaySubscriptionId: keepAutoPay ? activeAutoPaySubId : '',
      autoRenew: keepAutoPay,
      isAutoPayEnabled: keepAutoPay,
      autopayStatus: keepAutoPay ? 'ACTIVE' : (tenant.autoPayStatus === 'CANCELLED' || tenant.autoPayStatus === 'REVOKED' ? tenant.autoPayStatus : 'INACTIVE'),
      autoPayMandateId: keepAutoPay ? (activeAutoPaySubId || tenant.autoPayMandateId || razorpayPaymentId) : undefined,
      transactionRef: razorpayPaymentId,
      notes: cleanEnableSubId
        ? `Plan "${plan.name}" activated with AutoPay (${cleanEnableSubId}) | Payment: ${razorpayPaymentId}`
        : `Razorpay Order: ${razorpayOrderId || 'N/A'} | Payment: ${razorpayPaymentId} | Paid on ${formatISTDate(new Date())}`,
    });
    subCreated = true;

    tenant.currentSubscription = newSub._id;
    tenant.status = 'ACTIVE';
    tenant.graceEndDate = null;
    tenant.dataRetentionUntil = dataRetentionUntil;

    if (keepAutoPay && cleanEnableSubId) {
      tenant.isAutoPayEnabled = true;
      tenant.autoPayStatus = 'ACTIVE';
      tenant.autoPayMandateId = cleanEnableSubId;
      tenant.razorpaySubscriptionId = cleanEnableSubId;
      tenant.autoPayPlan = plan._id;
      tenant.autoPayPlanName = plan.name;
      tenant.autoPayAmount = Number(plan.price || paidAmount || 0);
      tenant.autoPayCycle = autoPayCycleLabel;
      tenant.autoPayMethod = paymentMethodLabel || 'UPI AutoPay';
      tenant.autoPayAuthorizedAt = new Date();
      tenant.autoPayNextDebitAt = resolvedNextDebit || endDate;
      tenant.autoPayRazorpayStatus = resolvedRzpStatus || 'active';
      tenant.autoPayFailureReason = null;
      tenant.autoPayPaymentUrl = '';
    } else if (!keepAutoPay) {
      const staleSubId = tenant.razorpaySubscriptionId;
      let staleCancelled = cancelledPreviousSub;
      if (staleSubId && !tenant.isAutoPayEnabled && (tenant.autoPayStatus === 'PAYMENT_FAILED' || !hadActiveSamePlanMandate)) {
        try {
          const { client } = await getRazorpayClientAndCreds();
          await cancelRazorpaySubscriptionSafely(client, staleSubId, false);
          staleCancelled = true;
        } catch (cancelErr) {
          staleCancelled = false;
          console.warn('Stale Razorpay subscription cancel warning:', cancelErr.message);
        }
      }
      tenant.isAutoPayEnabled = false;
      if (staleCancelled) {
        tenant.razorpaySubscriptionId = null;
      }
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
      paymentMethod: paymentMethodLabel || 'RAZORPAY',
      planName: plan.name,
      cycleLabel: formatDurationLabel(plan.durationType, plan.durationValue),
      razorpayPaymentId,
      razorpayOrderId: razorpayOrderId || '',
      razorpaySubscriptionId: keepAutoPay ? activeAutoPaySubId : '',
      verifiedVia,
      notes: cleanEnableSubId
        ? `Plan "${plan.name}" activated + UPI AutoPay ON (${cleanEnableSubId})`
        : `Plan "${plan.name}" activated (${newSub._id})`,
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
      paymentMethodLabel: keepAutoPay ? 'UPI AutoPay' : (paymentMethodLabel || 'One-Time Payment (Razorpay)'),
      asyncEmail,
    });

    return {
      activated: true,
      subscription: newSub,
      tenant,
      plan,
      paymentRecord,
      invoiceNumber: invoiceBundle?.invoiceNumber || '',
    };
  } catch (err) {
    if (!subCreated) {
      await releasePaymentExecutionLock('PLAN_PURCHASE', razorpayPaymentId);
    }
    throw err;
  }
}

/**
 * Shared idempotent Booster Pack fulfillment (used by verify-payment, webhooks & reconciliation).
 */
async function fulfillAddOnOrder({
  tenantId,
  packId,
  razorpayOrderId = '',
  razorpayPaymentId,
  verifiedVia = 'SIGNATURE',
  performedByName = '',
  amountInPaise = null,
  paymentMethodLabel = 'UPI',
  asyncEmail = false,
}) {
  if (!tenantId || !packId || !razorpayPaymentId) {
    return { fulfilled: false, reason: 'missing_parameters' };
  }

  const lockAcquired = await acquirePaymentExecutionLock('BOOSTER_RECHARGE', razorpayPaymentId);
  if (!lockAcquired) {
    for (let i = 0; i < 4; i++) {
      await sleep(400);
      const existingOrder = await AddOnOrder.findOne({ transactionRef: razorpayPaymentId }).lean();
      if (existingOrder) {
        const t = await Tenant.findById(tenantId).lean();
        return { fulfilled: false, alreadyProcessed: true, addOnOrder: existingOrder, tenant: t };
      }
    }
    return { fulfilled: false, alreadyProcessed: true, stillProcessing: true, reason: 'concurrent_processing' };
  }

  let orderCreated = false;
  try {
    const existingOrder = await AddOnOrder.findOne({ transactionRef: razorpayPaymentId }).lean();
    if (existingOrder) {
      const t = await Tenant.findById(tenantId).lean();
      return { fulfilled: false, alreadyProcessed: true, addOnOrder: existingOrder, tenant: t };
    }

    const [tenant, pack] = await Promise.all([
      Tenant.findById(tenantId).populate('owner', 'name email phone'),
      AddOnPack.findById(packId),
    ]);

    if (!tenant || !pack) {
      await releasePaymentExecutionLock('BOOSTER_RECHARGE', razorpayPaymentId);
      return { fulfilled: false, reason: 'tenant_or_pack_not_found' };
    }

    const paidAmount =
      amountInPaise !== null && Number(amountInPaise) > 0
        ? Math.round(Number(amountInPaise) / 100)
        : Number(pack.price || 0);

    const addOnOrder = await AddOnOrder.create({
      tenant: tenantId,
      pack: pack._id,
      type: pack.type,
      creditsAdded: pack.credits,
      amountPaid: paidAmount,
      paymentMethod: 'UPI',
      paymentStatus: 'PAID',
      transactionRef: razorpayPaymentId,
      notes: `Razorpay Order: ${razorpayOrderId || 'N/A'} | Payment: ${razorpayPaymentId} on ${formatISTDate(new Date())}`,
    });
    orderCreated = true;

    const updatedTenant = await creditBoosterQuota(tenantId, pack.type, pack.credits);

    const paymentRecord = await recordPaymentEvent({
      tenantId,
      addOnOrderId: addOnOrder._id,
      businessName: tenant.businessName,
      ownerName: performedByName || tenant.owner?.name || tenant.businessName,
      email: tenant.email || tenant.owner?.email || '',
      phone: tenant.phone || tenant.owner?.phone || '',
      type: 'BOOSTER_RECHARGE',
      status: 'SUCCESS',
      amount: paidAmount,
      currency: 'INR',
      paymentMethod: paymentMethodLabel || 'UPI',
      planName: `${pack.title} (+${pack.credits} ${pack.type})`,
      razorpayPaymentId,
      razorpayOrderId: razorpayOrderId || '',
      verifiedVia,
      notes: `Booster Pack Recharged: ${pack.credits} ${pack.type} credits`,
    });

    await cache.del(`sub_overview_${tenantId}`);
    await cache.del(`stats_${tenantId}`);
    await invalidateTenantAuthCache(tenantId, tenant.owner?._id || tenant.owner);

    const invoiceBundle = await finalizeInvoiceAndConfirmationEmail({
      paymentRecord,
      tenant,
      subscription: null,
      plan: null,
      ownerName: performedByName || tenant.owner?.name || tenant.businessName,
      toEmail: tenant.email || tenant.owner?.email,
      eventTitle: 'Booster Pack Recharged',
      summaryText: `+${pack.credits} ${pack.type} credits (Lifetime Validity) aapke store account me add kar diye gaye hain.`,
      paymentMethodLabel: paymentMethodLabel || 'RAZORPAY',
      asyncEmail,
    });

    return {
      fulfilled: true,
      addOnOrder,
      pack,
      updatedTenant,
      paymentRecord,
      invoiceNumber: invoiceBundle?.invoiceNumber || '',
    };
  } catch (err) {
    if (!orderCreated) {
      await releasePaymentExecutionLock('BOOSTER_RECHARGE', razorpayPaymentId);
    }
    throw err;
  }
}

/**
 * Shared idempotent UPI AutoPay mandate activation (used by verify-autopay-mandate & pending reconciliation).
 */
async function activateAutoPayMandateRecord({
  tenant,
  plan,
  cleanPayId,
  resolvedOrderId = '',
  resolvedSubId = '',
  paidAmountRupees = 1,
  resolvedMethod = 'UPI (Google Pay / PhonePe)',
  verifiedVia = 'SIGNATURE',
  performedByName = '',
  asyncEmail = false,
}) {
  if (!tenant || !plan || !cleanPayId) {
    return { activated: false, reason: 'missing_parameters' };
  }

  const lockAcquired = await acquirePaymentExecutionLock('AUTOPAY_VERIFICATION', cleanPayId);
  if (!lockAcquired) {
    for (let i = 0; i < 4; i++) {
      await sleep(400);
      const latestT = await Tenant.findById(tenant._id)
        .select('autoPayMandateId autoPayNextDebitAt autoPayCycle autoPayStatus razorpaySubscriptionId')
        .lean();
      if (latestT?.autoPayStatus === 'ACTIVE' && latestT?.autoPayMandateId) {
        return {
          activated: true,
          alreadyProcessed: true,
          mandateRef: latestT.autoPayMandateId,
          nextDebitDate: latestT.autoPayNextDebitAt || new Date(),
          cycleLabel: latestT.autoPayCycle || formatDurationLabel(plan.autoPayRenewalDurationType || plan.durationType, plan.autoPayRenewalDurationValue || plan.durationValue || 1),
        };
      }
    }
    return { activated: true, alreadyProcessed: true, mandateRef: resolvedSubId || cleanPayId, nextDebitDate: new Date() };
  }

  try {
    const billingDurationType = plan.autoPayRenewalDurationType || plan.durationType;
    const billingDurationValue = plan.autoPayRenewalDurationValue || plan.durationValue || 1;
    const cycleLabel = formatDurationLabel(billingDurationType, billingDurationValue);
    const mandateRef = resolvedSubId || cleanPayId;

    let rzpNextDebitAt = null;
    let rzpSubStatus = 'active';
    if (resolvedSubId) {
      try {
        const { client: razorpay } = await getRazorpayClientAndCreds();
        const rzpSubInfo = await razorpay.subscriptions.fetch(resolvedSubId);
        if (rzpSubInfo) {
          const unixTs = rzpSubInfo.charge_at || rzpSubInfo.current_end || rzpSubInfo.start_at;
          if (unixTs) rzpNextDebitAt = new Date(Number(unixTs) * 1000);
          if (rzpSubInfo.status) rzpSubStatus = rzpSubInfo.status;
        }
      } catch {
        // Non-fatal: webhook & sync will populate charge_at
      }
    }

    const currentSub = tenant.currentSubscription;
    const now = new Date();
    const nowSec = Math.floor(now.getTime() / 1000);
    const expiryUnix = currentSub?.endDate ? Math.floor(new Date(currentSub.endDate).getTime() / 1000) : nowSec;
    const minPdnLeadSec = billingDurationType !== 'MINUTES' ? 25 * 3600 : 180;
    const desiredLeadSec = billingDurationType !== 'MINUTES' ? 86400 : 120;
    const fallbackNextDebit = new Date(Math.max(nowSec + minPdnLeadSec, expiryUnix - desiredLeadSec) * 1000);
    const effectiveNextDebit = rzpNextDebitAt || fallbackNextDebit;

    tenant.isAutoPayEnabled = true;
    tenant.autoPayStatus = 'ACTIVE';
    tenant.autoPayMandateId = mandateRef;
    tenant.razorpaySubscriptionId = resolvedSubId || null;
    tenant.autoPayPlan = plan._id;
    tenant.autoPayPlanName = plan.name;
    tenant.autoPayAmount = Number(plan.price || 0);
    tenant.autoPayCycle = cycleLabel;
    tenant.autoPayMethod = resolvedMethod;
    tenant.autoPayAuthorizedAt = now;
    tenant.autoPayNextDebitAt = effectiveNextDebit;
    tenant.autoPayRazorpayStatus = rzpSubStatus;
    tenant.autoPayFailureReason = null;
    tenant.autoPayPaymentUrl = '';
    if (tenant.status === 'EXPIRED' || tenant.status === 'GRACE') {
      tenant.status = 'ACTIVE';
      tenant.graceEndDate = null;
    }

    if (currentSub) {
      await Subscription.findByIdAndUpdate(currentSub._id || currentSub, {
        isAutoPayEnabled: true,
        autoRenew: true,
        autopayStatus: 'ACTIVE',
        autoPayMandateId: mandateRef,
        ...(resolvedSubId ? { razorpaySubscriptionId: resolvedSubId } : {}),
        cancelAtCycleEnd: false,
        status: 'ACTIVE',
      });
    }

    await tenant.save();

    const mandatePayRec = await recordPaymentEvent({
      tenantId: tenant._id,
      planId: plan._id,
      subscriptionId: currentSub?._id || currentSub || null,
      businessName: tenant.businessName,
      ownerName: performedByName || tenant.owner?.name || tenant.businessName,
      email: tenant.email || tenant.owner?.email || '',
      phone: tenant.phone || tenant.owner?.phone || '',
      type: 'AUTOPAY_VERIFICATION',
      status: 'SUCCESS',
      amount: paidAmountRupees,
      paymentMethod: resolvedMethod,
      planName: plan.name,
      cycleLabel,
      razorpayPaymentId: cleanPayId,
      razorpayOrderId: resolvedOrderId,
      razorpaySubscriptionId: resolvedSubId,
      verifiedVia,
      notes: `AutoPay Mandate Activated (${plan.name} • ₹${Number(plan.price || 0)} / ${cycleLabel})`,
    });

    await ensureGstInvoiceForPayment(mandatePayRec, {
      tenant,
      subscription: null,
      plan,
    }).catch(() => null);

    await cache.del(`sub_overview_${tenant._id}`);
    await cache.del(`stats_${tenant._id}`);
    await invalidateTenantAuthCache(tenant._id, tenant.owner?._id || tenant.owner);

    const adminEmail = tenant.email || tenant.owner?.email;
    if (adminEmail) {
      const emailPromise = sendAutoPayStatusEmail({
        toEmail: adminEmail,
        ownerName: performedByName || tenant.owner?.name || tenant.businessName,
        businessName: tenant.businessName,
        status: 'ACTIVE',
        mandateId: mandateRef,
        method: tenant.autoPayMethod,
        reason: `Locked on ${plan.name}: ₹${Number(plan.price || 0)} (${cycleLabel}). Next auto-debit: ${formatISTDate(effectiveNextDebit)}`,
      }).catch(() => {});
      if (!asyncEmail) await emailPromise;
    }

    return {
      activated: true,
      mandateRef,
      nextDebitDate: effectiveNextDebit,
      cycleLabel,
      paymentRecord: mandatePayRec,
    };
  } catch (err) {
    await releasePaymentExecutionLock('AUTOPAY_VERIFICATION', cleanPayId);
    throw err;
  }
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
  rzpSubChargeAt = null,
  paymentCreatedAt = null,
  source = 'WEBHOOK',
}) {
  if (!paymentId) return { renewed: false, reason: 'missing_payment_id' };

  const lockAcquired = await acquirePaymentExecutionLock('AUTOPAY_RENEWAL', paymentId);
  if (!lockAcquired) {
    for (let i = 0; i < 4; i++) {
      await sleep(400);
      const doneSub = await Subscription.findOne({ transactionRef: paymentId }).select('_id').lean();
      if (doneSub) {
        return { renewed: false, alreadyProcessed: true, subscriptionId: doneSub._id, reason: 'already_processed' };
      }
    }
    return { renewed: false, reason: 'already_processing' };
  }

  let subCreated = false;
  try {
    const [alreadySub, alreadyAuthPay] = await Promise.all([
      Subscription.findOne({ transactionRef: paymentId }).populate('plan').lean(),
      PaymentRecord.findOne({ razorpayPaymentId: paymentId, type: 'AUTOPAY_VERIFICATION' }).select('_id').lean(),
    ]);

    if (alreadySub) {
      const hasSuccessPayRec = await PaymentRecord.exists({
        razorpayPaymentId: paymentId,
        status: 'SUCCESS',
      });
      if (!hasSuccessPayRec) {
        const subTenant = await Tenant.findById(alreadySub.tenant).populate('owner', 'name email phone');
        if (subTenant) {
          const rec = await recordPaymentEvent({
            tenantId: subTenant._id,
            planId: alreadySub.plan?._id || alreadySub.plan || null,
            subscriptionId: alreadySub._id,
            businessName: subTenant.businessName,
            ownerName: subTenant.owner?.name || subTenant.businessName,
            email: subTenant.email || subTenant.owner?.email || '',
            phone: subTenant.phone || subTenant.owner?.phone || '',
            type: 'AUTOPAY_RENEWAL',
            status: 'SUCCESS',
            amount: alreadySub.amountPaid || alreadySub.plan?.price || 0,
            paymentMethod: subTenant.autoPayMethod || 'UPI AutoPay',
            planName: alreadySub.plan?.name || subTenant.autoPayPlanName || '',
            cycleLabel: subTenant.autoPayCycle || '',
            razorpayPaymentId: paymentId,
            razorpayOrderId: orderId || alreadySub.razorpayOrderId || '',
            razorpaySubscriptionId: subId || alreadySub.razorpaySubscriptionId || '',
            verifiedVia: source,
            notes: `AutoPay Recurring Debit Backfilled (${source}): ${paymentId}`,
            eventCreatedAt: paymentCreatedAt || alreadySub.createdAt || null,
          });
          await ensureGstInvoiceForPayment(rec, {
            tenant: subTenant,
            subscription: alreadySub,
            plan: alreadySub.plan || null,
          }).catch(() => null);
        }
      }
      return { renewed: false, reason: 'already_processed' };
    }
    if (alreadyAuthPay) {
      let isGenuineBillingInvoice = false;
      if (razorpayInvoiceId) {
        try {
          const { client: razorpay } = await getRazorpayClientAndCreds();
          const fetchedInv = await razorpay.invoices.fetch(razorpayInvoiceId).catch(() => null);
          if (fetchedInv && (fetchedInv.billing_start || fetchedInv.billing_end)) {
            isGenuineBillingInvoice = true;
          }
        } catch {}
      }
      if (!isGenuineBillingInvoice) {
        return { renewed: false, reason: 'verification_charge_ignored' };
      }
    }

    const tenant = tenantId
      ? await Tenant.findById(tenantId).populate('owner', 'name email phone').populate('currentSubscription')
      : subId
        ? await Tenant.findOne({ razorpaySubscriptionId: subId }).populate('owner', 'name email phone').populate('currentSubscription')
        : null;

    if (!tenant) {
      await releasePaymentExecutionLock('AUTOPAY_RENEWAL', paymentId);
      return { renewed: false, reason: 'tenant_not_found' };
    }

    const preserveCancelledState =
      !tenant.isAutoPayEnabled && ['CANCELLED', 'REVOKED'].includes(tenant.autoPayStatus);

    const resolvedPlanId = planId || tenant.autoPayPlan || tenant.currentSubscription?.plan;
    const plan = resolvedPlanId ? await Plan.findById(resolvedPlanId) : null;
    if (!plan) {
      await releasePaymentExecutionLock('AUTOPAY_RENEWAL', paymentId);
      return { renewed: false, reason: 'plan_not_found' };
    }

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
    subCreated = true;

    const isDifferentOlderSub =
      Boolean(subId && tenant.razorpaySubscriptionId && subId !== tenant.razorpaySubscriptionId && tenant.isAutoPayEnabled && tenant.autoPayStatus === 'ACTIVE');

    tenant.currentSubscription = newSub._id;
    tenant.status = 'ACTIVE';
    tenant.graceEndDate = null;
    tenant.dataRetentionUntil = dataRetentionUntil;
    if (!isDifferentOlderSub) {
      if (preserveCancelledState) {
        tenant.isAutoPayEnabled = false;
        tenant.autoPayFailureReason = `Last payment (${paymentId}) credited; mandate remains ${tenant.autoPayStatus}`;
      } else {
        tenant.isAutoPayEnabled = true;
        tenant.autoPayStatus = 'ACTIVE';
        tenant.autoPayRazorpayStatus = 'active';
        tenant.autoPayNextDebitAt = rzpSubChargeAt || endDate;
        tenant.autoPayFailureReason = null;
      }
      tenant.autoPayPaymentUrl = '';
      if (subId && !tenant.razorpaySubscriptionId) tenant.razorpaySubscriptionId = subId;
      tenant.autoPayPlan = plan._id;
      tenant.autoPayPlanName = plan.name;
      tenant.autoPayAmount = plan.price;
      tenant.autoPayCycle = formatDurationLabel(effectiveDurationType, effectiveDurationValue);
    }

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
      eventCreatedAt: paymentCreatedAt,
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
      asyncEmail: source === 'WEBHOOK',
    });

    return { renewed: true, subscriptionId: newSub._id, endDate, amountPaid: paidAmount };
  } catch (err) {
    if (!subCreated) {
      await releasePaymentExecutionLock('AUTOPAY_RENEWAL', paymentId);
    }
    throw err;
  }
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

  const tKey = String(tenant._id);
  if (!bypassThrottle && activeReconcilePromises.has(tKey)) {
    return await activeReconcilePromises.get(tKey);
  }

  const throttleKey = `autopay_sync_${tKey}`;
  if (!bypassThrottle) {
    const recentlyChecked = await cache.get(throttleKey);
    if (recentlyChecked) return { synced: false, throttled: true };
    await cache.set(throttleKey, true, 30);
  }

  const runWork = async () => {
    const syncLockAcquired = await acquirePaymentExecutionLock('RECONCILE_AUTOPAY', tKey);
    if (!syncLockAcquired) {
      return { synced: false, throttled: true };
    }
    try {
    const { client: razorpay } = await getRazorpayClientAndCreds();
    const [rzpSub, invList] = await Promise.all([
      razorpay.subscriptions.fetch(tenant.razorpaySubscriptionId),
      razorpay.invoices.all({ subscription_id: tenant.razorpaySubscriptionId, count: 100 }),
    ]);

    const nextDebitUnix = rzpSub?.charge_at || rzpSub?.current_end || rzpSub?.start_at || null;
    const nextDebitAt = nextDebitUnix ? new Date(Number(nextDebitUnix) * 1000) : null;
    const rzpSubStatus = rzpSub?.status || '';

    let renewedAny = false;
    let latestPlanInvoiceFailed = false;
    const captureErrorsByPaymentId = new Map();
    const captureWithTracking = async (payObj) => {
      if (!payObj?.id) return payObj;
      const meta = { error: '' };
      const res = await ensureRazorpayPaymentCaptured(razorpay, payObj, meta);
      if (meta.error && res?.status !== 'captured') {
        captureErrorsByPaymentId.set(payObj.id, meta.error);
      }
      return res;
    };
    const authMs = tenant.autoPayAuthorizedAt ? new Date(tenant.autoPayAuthorizedAt).getTime() : 0;
    const items = (invList?.items || []).slice().sort((a, b) => (a.issued_at || 0) - (b.issued_at || 0));
    const knownInvIds = new Set();
    const knownSubOrderIds = new Set();

    const isAddonOnlyInvoice = (inv) => isAddonOnlyRazorpayInvoice(inv, subPlanPrice);

    for (let inv of items) {
      if (inv?.id) knownInvIds.add(String(inv.id));
      if (inv?.order_id) knownSubOrderIds.add(String(inv.order_id));

      // Fetch full invoice if payment/order metadata missing OR if line_items need inspecting on unbilled addon invoices
      const needsLineItemFetch =
        inv.id &&
        (!inv.payment_id ||
          !inv.order_id ||
          (!inv.billing_start && !inv.billing_end && (!Array.isArray(inv.line_items) || inv.line_items.length === 0)));
      if (needsLineItemFetch) {
        const fullInv = await razorpay.invoices.fetch(inv.id).catch(() => null);
        if (fullInv) inv = fullInv;
        if (inv?.id) knownInvIds.add(String(inv.id));
        if (inv?.order_id) knownSubOrderIds.add(String(inv.order_id));
      }

      if (isAddonOnlyInvoice(inv)) {
        // Capture any sitting authorized verification charge so ₹1 mandates never auto-refund uncaptured after 4 days!
        if (inv.payment_id && inv.status !== 'paid') {
          const authInvPay = await razorpay.payments.fetch(inv.payment_id).catch(() => null);
          if (authInvPay?.status === 'authorized') {
            await ensureRazorpayPaymentCaptured(razorpay, authInvPay);
          }
        } else if (inv.order_id && inv.status !== 'paid') {
          const ordPays = await razorpay.orders.fetchPayments(inv.order_id).catch(() => null);
          for (const ap of ordPays?.items || []) {
            if (ap.status === 'authorized') {
              await ensureRazorpayPaymentCaptured(razorpay, ap);
            }
          }
        }
        continue;
      }

      let payId = inv.payment_id || '';
      let paidAmount = inv.amount_paid || inv.amount;
      let capturedFound = false;
      let invHasFailedAttempt = false;
      let payCreatedAt = inv.paid_at
        ? new Date(Number(inv.paid_at) * 1000)
        : inv.issued_at
          ? new Date(Number(inv.issued_at) * 1000)
          : null;

      if ((!payId || inv.status !== 'paid') && inv.order_id) {
        const ordPays = await razorpay.orders.fetchPayments(inv.order_id).catch(() => null);
        let capturedPay = (ordPays?.items || []).find((p) => p.status === 'captured');
        if (!capturedPay) {
          const authPay = (ordPays?.items || []).find((p) => p.status === 'authorized');
          if (authPay?.id) {
            const capRes = await captureWithTracking(authPay);
            if (capRes?.status === 'captured') capturedPay = capRes;
          }
        }
        if (capturedPay?.id) {
          payId = capturedPay.id;
          paidAmount = capturedPay.amount || paidAmount;
          capturedFound = true;
          if (capturedPay.created_at) payCreatedAt = new Date(Number(capturedPay.created_at) * 1000);
        } else {
          invHasFailedAttempt = (ordPays?.items || []).some(
            (p) => p.status === 'failed' && (!authMs || (p.created_at ? p.created_at * 1000 : Date.now()) >= authMs - 60000)
          );
        }
      } else if (inv.payment_id && inv.status !== 'paid') {
        let pObj = await razorpay.payments.fetch(inv.payment_id).catch(() => null);
        pObj = await captureWithTracking(pObj);
        if (pObj?.status === 'captured') {
          payId = pObj.id;
          paidAmount = pObj.amount || paidAmount;
          capturedFound = true;
          if (pObj.created_at) payCreatedAt = new Date(Number(pObj.created_at) * 1000);
        } else if (pObj?.status === 'failed') {
          invHasFailedAttempt = true;
        }
      }

      if (!payId || (inv.status !== 'paid' && !capturedFound)) {
        latestPlanInvoiceFailed = invHasFailedAttempt;
        continue;
      }

      const res = await processAutoPayRenewal({
        tenantId: tenant._id,
        subId: tenant.razorpaySubscriptionId,
        paymentId: payId,
        orderId: inv.order_id || '',
        amountInPaise: paidAmount,
        planId: tenant.autoPayPlan || tenant.currentSubscription?.plan?._id || tenant.currentSubscription?.plan,
        razorpayInvoiceId: inv.id || '',
        rzpSubChargeAt: nextDebitAt,
        paymentCreatedAt: payCreatedAt,
        source: 'RAZORPAY_SYNC',
      });
      if (res.renewed) {
        renewedAny = true;
        latestPlanInvoiceFailed = false;
      } else if (res.alreadyProcessed) {
        latestPlanInvoiceFailed = false;
      }
    }

    // Fallback: inspect recent Razorpay payments directly by subId, known invoice IDs, or known order IDs
    let cachedRecentPayments = null;
    if (!renewedAny && typeof razorpay.payments?.all === 'function') {
      try {
        const recentPays = await razorpay.payments.all({ count: 100 }).catch(() => null);
        cachedRecentPayments = recentPays?.items || [];
        for (let p of cachedRecentPayments) {
          const matchesSub =
            (p.subscription_id && String(p.subscription_id) === String(tenant.razorpaySubscriptionId)) ||
            (p.order_id && knownSubOrderIds.has(String(p.order_id))) ||
            (p.invoice_id && knownInvIds.has(String(p.invoice_id))) ||
            (String(p.notes?.tenantId || '') === String(tenant._id) && (p.invoice_id || p.subscription_id));
          if (!matchesSub) continue;
          if (p.status === 'authorized') {
            p = await captureWithTracking(p);
          }
          if (p.status !== 'captured') continue;
          if (p.invoice_id) {
            const pInv = await razorpay.invoices.fetch(p.invoice_id).catch(() => null);
            if (pInv && isAddonOnlyInvoice(pInv)) continue;
          } else if (
            Number(p.notes?.authAmount || 0) > 0 &&
            Number(p.amount) === Math.round(Number(p.notes.authAmount) * 100)
          ) {
            continue;
          }
          const res = await processAutoPayRenewal({
            tenantId: tenant._id,
            subId: tenant.razorpaySubscriptionId,
            paymentId: p.id,
            orderId: p.order_id || '',
            amountInPaise: p.amount,
            planId: p.notes?.planId || tenant.autoPayPlan || tenant.currentSubscription?.plan?._id || tenant.currentSubscription?.plan,
            razorpayInvoiceId: p.invoice_id || '',
            rzpSubChargeAt: nextDebitAt,
            paymentCreatedAt: p.created_at ? new Date(Number(p.created_at) * 1000) : null,
            source: 'RAZORPAY_SYNC',
          });
          if (res.renewed) renewedAny = true;
        }
      } catch {}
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

    // Handle Razorpay Subscription non-active lifecycle states: pending (retry scheduled), halted, cancelled, paused, completed
    if (!renewedAny && rzpSub && ['pending', 'cancelled', 'halted', 'paused', 'completed'].includes(rzpSub.status)) {
      const externallyRevokedInUpiApp =
        rzpSub.status === 'cancelled' &&
        Boolean(tenant.isAutoPayEnabled) &&
        !['CANCELLED', 'REVOKED'].includes(tenant.autoPayStatus);
      const newlyPausedExternally = rzpSub.status === 'paused' && tenant.autoPayStatus !== 'PAUSED';

      const nextStatus =
        rzpSub.status === 'pending' || rzpSub.status === 'halted'
          ? 'PAYMENT_FAILED'
          : rzpSub.status === 'paused'
            ? 'PAUSED'
            : externallyRevokedInUpiApp
              ? 'REVOKED'
              : 'CANCELLED';

      const alreadySettledTerminal =
        ['cancelled', 'completed'].includes(rzpSub.status) &&
        !tenant.isAutoPayEnabled &&
        ['CANCELLED', 'REVOKED'].includes(tenant.autoPayStatus) &&
        tenant.autoPayRazorpayStatus === rzpSubStatus &&
        ['EXPIRED', 'GRACE'].includes(tenant.status) &&
        tenant.currentSubscription?.endDate &&
        new Date(tenant.currentSubscription.endDate) <= new Date();

      if (!alreadySettledTerminal) {
      // Extract detailed failure reason & exact Razorpay timestamp from latest failed recurring invoice/payment
      let failureDetail = `Razorpay subscription status is ${rzpSub.status}`;
      let failedPaymentId = '';
      let failedOrderId = '';
      let failedEventAt = null;
      const latestPlanInv = items
        .slice()
        .reverse()
        .find((inv) => inv.status !== 'paid' && !isAddonOnlyInvoice(inv));

      if (latestPlanInv?.issued_at) {
        failedEventAt = new Date(Number(latestPlanInv.issued_at) * 1000);
      }

      if (latestPlanInv?.payment_id) {
        failedPaymentId = latestPlanInv.payment_id;
        failedOrderId = latestPlanInv.order_id || '';
        const failedPay = await razorpay.payments.fetch(latestPlanInv.payment_id).catch(() => null);
        if (failedPay?.created_at) {
          failedEventAt = new Date(Number(failedPay.created_at) * 1000);
        }
        if (failedPay?.status === 'authorized') {
          const capErr = captureErrorsByPaymentId.get(failedPay.id);
          failureDetail = capErr
            ? `Payment authorized (${failedPay.id}) but Razorpay capture blocked: ${capErr}`
            : `Payment authorized (${failedPay.id}); awaiting Razorpay capture/settlement`;
        } else if (failedPay && (failedPay.error_description || failedPay.error_reason)) {
          failureDetail = `${failedPay.error_description || failedPay.error_reason}${failedPay.error_code ? ` (${failedPay.error_code})` : ''}`;
        }
      } else if (latestPlanInv?.order_id) {
        failedOrderId = latestPlanInv.order_id;
        const ordPays = await razorpay.orders.fetchPayments(latestPlanInv.order_id).catch(() => null);
        let latestFailed = (ordPays?.items || [])
          .filter((p) => p.status === 'failed')
          .sort((a, b) => (b.created_at || 0) - (a.created_at || 0))[0];
        if (!latestFailed && Array.isArray(cachedRecentPayments)) {
          latestFailed = cachedRecentPayments
            .filter((p) => p.status === 'failed' && (p.order_id === failedOrderId || p.invoice_id === latestPlanInv.id))
            .sort((a, b) => (b.created_at || 0) - (a.created_at || 0))[0];
        }
        if (latestFailed) {
          failedPaymentId = latestFailed.id;
          if (latestFailed.created_at) {
            failedEventAt = new Date(Number(latestFailed.created_at) * 1000);
          }
          if (latestFailed.error_description || latestFailed.error_reason) {
            failureDetail = `${latestFailed.error_description || latestFailed.error_reason}${latestFailed.error_code ? ` (${latestFailed.error_code})` : ''}`;
          }
        } else {
          let latestAuth = (ordPays?.items || [])
            .filter((p) => p.status === 'authorized')
            .sort((a, b) => (b.created_at || 0) - (a.created_at || 0))[0];
          if (!latestAuth && Array.isArray(cachedRecentPayments)) {
            latestAuth = cachedRecentPayments
              .filter((p) => p.status === 'authorized' && (p.order_id === failedOrderId || p.invoice_id === latestPlanInv.id))
              .sort((a, b) => (b.created_at || 0) - (a.created_at || 0))[0];
          }
          if (latestAuth) {
            failedPaymentId = latestAuth.id;
            if (latestAuth.created_at) {
              failedEventAt = new Date(Number(latestAuth.created_at) * 1000);
            }
            const capErr = captureErrorsByPaymentId.get(latestAuth.id);
            failureDetail = capErr
              ? `Payment authorized (${latestAuth.id}) but Razorpay capture blocked: ${capErr}`
              : `Payment authorized (${latestAuth.id}); awaiting Razorpay capture/settlement`;
          }
        }
      } else if (rzpSub.status === 'pending') {
        failureDetail = 'Razorpay auto-debit charge attempt failed; awaiting retry or manual payment method update.';
      } else if (externallyRevokedInUpiApp) {
        failureDetail = 'UPI AutoPay mandate revoked/removed from UPI app or bank';
      } else if (newlyPausedExternally) {
        failureDetail = 'UPI AutoPay mandate paused from UPI app';
      }

      const subEnd = tenant.currentSubscription?.endDate ? new Date(tenant.currentSubscription.endDate) : null;
      const nowTime = new Date();
      const stillHasPaidPeriod = Boolean(subEnd && subEnd > nowTime);
      const explicitGraceDays = Math.max(0, Number(tenant.currentSubscription?.graceDays ?? tenant.currentSubscription?.plan?.graceDays ?? 0));
      const graceEnd = explicitGraceDays > 0
        ? (tenant.graceEndDate || tenant.currentSubscription?.graceEndDate || computeGraceEndDate(subEnd || nowTime, null, explicitGraceDays))
        : null;
      const inExplicitGrace = Boolean(!stillHasPaidPeriod && graceEnd && nowTime <= new Date(graceEnd));
      const expiredOrGraceStatus = inExplicitGrace ? 'GRACE' : 'EXPIRED';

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
            ...(stillHasPaidPeriod
              ? { status: 'ACTIVE', graceEndDate: null }
              : { status: expiredOrGraceStatus, graceEndDate: inExplicitGrace ? graceEnd : null }),
          },
        }
      );

      if (tenant.currentSubscription?._id || tenant.currentSubscription) {
        const subDocStatus =
          rzpSub.status === 'halted'
            ? (stillHasPaidPeriod ? 'HALTED' : inExplicitGrace ? 'HALTED' : 'EXPIRED')
            : rzpSub.status === 'paused'
              ? (stillHasPaidPeriod ? 'PAUSED' : expiredOrGraceStatus)
              : rzpSub.status === 'cancelled'
                ? (stillHasPaidPeriod ? 'CANCELLED_AT_CYCLE_END' : expiredOrGraceStatus)
                : stillHasPaidPeriod
                  ? 'ACTIVE'
                  : expiredOrGraceStatus;
        await Subscription.updateOne(
          { _id: tenant.currentSubscription._id || tenant.currentSubscription },
          {
            $set: {
              autoRenew: rzpSub.status === 'pending',
              isAutoPayEnabled: rzpSub.status === 'pending',
              autopayStatus: nextStatus,
              status: subDocStatus,
              graceEndDate: inExplicitGrace ? graceEnd : null,
            },
          }
        ).catch(() => {});
      }

      // Record failed attempt once so Super Admin sees the failure clearly (with exact Razorpay timestamp)
      if (rzpSub.status === 'pending' || rzpSub.status === 'halted') {
        const placeholderKey = latestPlanInv?.id ? `inv_fail_${latestPlanInv.id}` : '';
        const dedupKey = failedPaymentId || placeholderKey || `sub_fail_${tenant.razorpaySubscriptionId}_${getISTParts(new Date()).dateKey}`;
        let replacedPlaceholder = false;
        if (failedPaymentId && placeholderKey) {
          const delRes = await PaymentRecord.deleteOne({
            tenant: tenant._id,
            razorpayPaymentId: placeholderKey,
            status: 'FAILED',
          }).catch(() => null);
          replacedPlaceholder = Boolean(delRes?.deletedCount);
        }
        const existingFail = await PaymentRecord.findOne({ razorpayPaymentId: dedupKey }).select('_id createdAt notes').lean();
        if (!existingFail) {
          await recordPaymentEvent({
            tenantId: tenant._id,
            planId: tenant.autoPayPlan || tenant.currentSubscription?.plan?._id || null,
            subscriptionId: null,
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
            eventCreatedAt: failedEventAt,
          });

          const toEmail = tenant.email || tenant.owner?.email;
          if (toEmail && !replacedPlaceholder) {
            const alertStage = rzpSub.status === 'halted' ? 'HALTED' : 'PENDING_RETRY';
            const alertScopeId = latestPlanInv?.id || getISTParts(new Date()).dateKey;
            await sendLifecycleEmailOnce({
              tenantId: tenant._id,
              alertKey: `${alertStage}:${tenant.razorpaySubscriptionId}:${alertScopeId}`,
              toEmail,
              ownerName: tenant.owner?.name || tenant.businessName,
              businessName: tenant.businessName,
              type: alertStage,
              planName: tenant.autoPayPlanName || tenant.currentSubscription?.plan?.name || '',
              endDate: subEnd,
              graceEndDate: graceEnd,
              mandateId: tenant.razorpaySubscriptionId,
              reason: failureDetail,
              paymentUrl: rzpSub.short_url || '',
            });
          }
        } else if (
          (failedEventAt && Math.abs(new Date(existingFail.createdAt).getTime() - failedEventAt.getTime()) > 120000) ||
          (failureDetail && failureDetail !== existingFail.notes)
        ) {
          // Heal placeholder timestamp & error reason to match actual Razorpay payment attempt
          await PaymentRecord.updateOne(
            { _id: existingFail._id },
            {
              $set: {
                ...(failedEventAt ? { createdAt: failedEventAt } : {}),
                ...(failureDetail && failureDetail !== existingFail.notes ? { notes: failureDetail } : {}),
              },
            },
            { timestamps: false, overwriteImmutable: true }
          ).catch(() => {});
        }
      }

      await cache.del(`sub_overview_${tenant._id}`);
      await cache.del(`stats_${tenant._id}`);
      await invalidateTenantAuthCache(tenant._id, tenant.owner?._id || tenant.owner);

      // Zero-webhook resilience: alert customer when UPI AutoPay mandate was revoked or paused externally in UPI app
      if (externallyRevokedInUpiApp || newlyPausedExternally) {
        const toEmail = tenant.email || tenant.owner?.email;
        if (toEmail) {
          const alertStage = externallyRevokedInUpiApp ? 'MANDATE_REVOKED' : 'PAUSED';
          await sendLifecycleEmailOnce({
            tenantId: tenant._id,
            alertKey: `${alertStage}:${tenant.razorpaySubscriptionId}:${getISTParts(new Date()).dateKey}`,
            toEmail,
            ownerName: tenant.owner?.name || tenant.businessName,
            businessName: tenant.businessName,
            type: alertStage,
            planName: tenant.autoPayPlanName || tenant.currentSubscription?.plan?.name || '',
            endDate: subEnd,
            graceEndDate: graceEnd,
            mandateId: tenant.razorpaySubscriptionId,
            reason: failureDetail,
          });
        }
      }
      }
    } else if (!renewedAny && rzpSub && ['active', 'authenticated', 'created'].includes(rzpSub.status)) {
      const subObj = tenant.currentSubscription;
      const nowTime = new Date();
      const subEnded = Boolean(subObj?.endDate && new Date(subObj.endDate) <= nowTime);
      const explicitGraceDays = Math.max(0, Number(subObj?.graceDays ?? subObj?.plan?.graceDays ?? 0));
      const graceEnd = explicitGraceDays > 0 && subObj?.endDate
        ? (tenant.graceEndDate || subObj.graceEndDate || computeGraceEndDate(subObj.endDate, null, explicitGraceDays))
        : null;
      const inGrace = Boolean(subEnded && graceEnd && nowTime <= new Date(graceEnd));

      const effectiveTenantSnapshot = {
        ...tenant,
        autoPayRazorpayStatus: latestPlanInvoiceFailed ? 'pending' : rzpSubStatus,
        ...(nextDebitAt ? { autoPayNextDebitAt: nextDebitAt } : {}),
        ...(latestPlanInvoiceFailed
          ? { autoPayStatus: 'PAYMENT_FAILED' }
          : rzpSub.status === 'active' && tenant.autoPayStatus === 'PAYMENT_FAILED'
            ? { autoPayStatus: 'ACTIVE', isAutoPayEnabled: true }
            : {}),
      };
      const withinProtection = !latestPlanInvoiceFailed && hasValidAutoPayProtection(effectiveTenantSnapshot, subObj, nowTime);

      const scheduleUpdate = {
        autoPayRazorpayStatus: rzpSubStatus,
        ...(nextDebitAt ? { autoPayNextDebitAt: nextDebitAt } : {}),
        ...(rzpSub.status === 'active' && !latestPlanInvoiceFailed ? { autoPayFailureReason: null, autoPayPaymentUrl: '' } : {}),
      };

      if (latestPlanInvoiceFailed) {
        scheduleUpdate.autoPayStatus = 'PAYMENT_FAILED';
        scheduleUpdate.autoPayFailureReason = 'Razorpay auto-debit attempt failed for current renewal invoice.';
        if (rzpSub.short_url) scheduleUpdate.autoPayPaymentUrl = rzpSub.short_url;
      } else if (rzpSub.status === 'active' && tenant.autoPayStatus === 'PAYMENT_FAILED') {
        scheduleUpdate.autoPayStatus = 'ACTIVE';
        scheduleUpdate.isAutoPayEnabled = true;
        scheduleUpdate.graceEndDate = null;
      }

      if (withinProtection) {
        // AutoPay is active & awaiting Razorpay's scheduled debit (no failure occurred) -> heal any premature EXPIRED status!
        if (tenant.status === 'EXPIRED' || tenant.status === 'GRACE') {
          scheduleUpdate.status = 'ACTIVE';
          scheduleUpdate.graceEndDate = null;
        }
        if (subObj?._id && ['EXPIRED', 'GRACE'].includes(subObj.status)) {
          await Subscription.updateOne(
            { _id: subObj._id },
            { $set: { status: 'ACTIVE', isAutoPayEnabled: true, graceEndDate: null } }
          ).catch(() => {});
        }
      } else if (subEnded) {
        scheduleUpdate.status = inGrace ? 'GRACE' : 'EXPIRED';
        scheduleUpdate.graceEndDate = inGrace ? graceEnd : null;
        if (subObj?._id) {
          await Subscription.updateOne(
            { _id: subObj._id },
            { $set: { status: inGrace ? 'GRACE' : 'EXPIRED', graceEndDate: inGrace ? graceEnd : null } }
          ).catch(() => {});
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
  } finally {
    await releasePaymentExecutionLock('RECONCILE_AUTOPAY', tKey);
  }
  };

  const workPromise = runWork().finally(() => {
    if (activeReconcilePromises.get(tKey) === workPromise) {
      activeReconcilePromises.delete(tKey);
    }
  });
  if (!bypassThrottle) {
    activeReconcilePromises.set(tKey, workPromise);
  }
  return await workPromise;
}

/**
 * Resolves any PENDING PaymentRecord entries (or a specific dismissed/interrupted checkout order/subscription)
 * directly against Razorpay Orders / Payments / Subscriptions APIs.
 */
async function reconcileTenantPendingPayments(
  tenantId,
  {
    orderId = '',
    subscriptionId = '',
    paymentId = '',
    failedPaymentId = '',
    failureReason = '',
    dismissed = false,
    performedBy = 'store-admin',
  } = {}
) {
  const tenant = await Tenant.findById(tenantId)
    .populate('owner', 'name email phone')
    .populate({ path: 'currentSubscription', populate: { path: 'plan' } });
  if (!tenant) {
    return { status: 'NOT_FOUND', resolved: [] };
  }

  const { client: razorpay } = await getRazorpayClientAndCreds();
  const cleanOrderId = orderId ? String(orderId).trim() : '';
  const cleanSubId = subscriptionId ? String(subscriptionId).trim() : '';
  const cleanPayId = paymentId ? String(paymentId).trim() : '';
  const cleanFailedPayId = failedPaymentId ? String(failedPaymentId).trim() : '';

  const pendingQuery = { tenant: tenant._id, status: 'PENDING' };
  if (cleanOrderId || cleanSubId || cleanPayId) {
    const ors = [];
    if (cleanOrderId) ors.push({ razorpayOrderId: cleanOrderId });
    if (cleanSubId) ors.push({ razorpaySubscriptionId: cleanSubId });
    if (cleanPayId) ors.push({ razorpayPaymentId: cleanPayId });
    pendingQuery.$or = ors;
  }

  const pendingRecords = await PaymentRecord.find(pendingQuery).sort({ createdAt: -1 }).limit(20).lean();
  const targetDrafts = [...pendingRecords];

  if (targetDrafts.length === 0 && (cleanOrderId || cleanSubId || cleanPayId)) {
    targetDrafts.push({
      _id: null,
      type: cleanSubId ? 'AUTOPAY_VERIFICATION' : 'PLAN_PURCHASE',
      razorpayOrderId: cleanOrderId,
      razorpaySubscriptionId: cleanSubId,
      razorpayPaymentId: cleanPayId,
      plan: tenant.currentSubscription?.plan?._id || tenant.autoPayPlan || null,
      planName: tenant.currentSubscription?.plan?.name || tenant.autoPayPlanName || '',
      amount: 0,
      createdAt: new Date(),
    });
  }

  const resolved = [];
  let finalStatus = 'NO_PENDING';
  let finalMessage = '';

  const resolveOrderPayments = async (ordId, expectedType, draftRec) => {
    const [orderObj, list] = await Promise.all([
      razorpay.orders.fetch(ordId).catch(() => null),
      razorpay.orders.fetchPayments(ordId).catch(() => ({ items: [] })),
    ]);
    const notes = orderObj?.notes || {};
    const inferredType =
      notes.packId || ['SMS', 'WHATSAPP'].includes(notes.type)
        ? 'BOOSTER_RECHARGE'
        : notes.type === 'UPI_AUTOPAY_MANDATE'
          ? 'AUTOPAY_VERIFICATION'
          : expectedType || 'PLAN_PURCHASE';

    const items = Array.isArray(list?.items) ? list.items : [];
    const captured = items.find((p) => p.status === 'captured');
    const authorized = items.find((p) => p.status === 'authorized');
    const created = items.find((p) => p.status === 'created');
    const latestFailed = items
      .filter((p) => p.status === 'failed')
      .sort((a, b) => (b.created_at || 0) - (a.created_at || 0))[0];

    let settledPay = captured || null;
    if (!settledPay && authorized) {
      settledPay = await ensureRazorpayPaymentCaptured(razorpay, authorized);
      if (settledPay && settledPay.status !== 'captured' && inferredType !== 'AUTOPAY_VERIFICATION') {
        settledPay = null;
      }
    }

    if (settledPay) {
      const methodLabel = formatPaymentMethodFromRazorpay(settledPay, 'RAZORPAY');
      if (inferredType === 'BOOSTER_RECHARGE' && notes.packId) {
        const res = await fulfillAddOnOrder({
          tenantId: tenant._id,
          packId: notes.packId,
          razorpayOrderId: ordId,
          razorpayPaymentId: settledPay.id,
          verifiedVia: 'RAZORPAY_RECOVERY',
          performedByName: performedBy,
          amountInPaise: settledPay.amount,
          paymentMethodLabel: methodLabel,
          asyncEmail: true,
        });
        await cleanupStalePendingDrafts({ tenantId: tenant._id, type: 'BOOSTER_RECHARGE', orderId: ordId });
        resolved.push({ type: 'BOOSTER_RECHARGE', status: 'SUCCESS', paymentId: settledPay.id, ...res });
        finalStatus = 'SUCCESS';
        finalMessage = `Payment confirmed! Booster pack credits have been added to your store.`;
        return;
      }

      if (inferredType === 'AUTOPAY_VERIFICATION') {
        const planId = notes.planId || draftRec?.plan || tenant.currentSubscription?.plan?._id;
        const plan = planId ? await Plan.findById(planId) : null;
        if (plan) {
          await activateAutoPayMandateRecord({
            tenant,
            plan,
            cleanPayId: settledPay.id,
            resolvedOrderId: ordId,
            resolvedSubId: '',
            paidAmountRupees: Math.max(1, Math.round(Number(settledPay.amount || 100) / 100)),
            resolvedMethod: methodLabel,
            verifiedVia: 'RAZORPAY_RECOVERY',
            performedByName: performedBy,
            asyncEmail: true,
          });
          resolved.push({ type: 'AUTOPAY_VERIFICATION', status: 'SUCCESS', paymentId: settledPay.id });
          finalStatus = 'SUCCESS';
          finalMessage = 'UPI AutoPay mandate confirmed and activated!';
          return;
        }
      }

      const planId = notes.planId || draftRec?.plan || tenant.currentSubscription?.plan?._id;
      if (planId) {
        const res = await activateOneTimeOrderSubscription({
          tenantId: tenant._id,
          planId,
          razorpayOrderId: ordId,
          razorpayPaymentId: settledPay.id,
          verifiedVia: 'RAZORPAY_RECOVERY',
          performedByName: performedBy,
          amountInPaise: settledPay.amount,
          paymentMethodLabel: methodLabel,
          asyncEmail: true,
        });
        await cleanupStalePendingDrafts({ tenantId: tenant._id, type: 'PLAN_PURCHASE', orderId: ordId });
        resolved.push({ type: 'PLAN_PURCHASE', status: 'SUCCESS', paymentId: settledPay.id, ...res });
        finalStatus = 'SUCCESS';
        finalMessage = `Payment confirmed! Plan "${res.plan?.name || draftRec?.planName || 'Subscription'}" is now active.`;
        return;
      }
    }

    if (created || authorized) {
      const pendingPay = created || authorized;
      await recordPaymentEvent({
        tenantId: tenant._id,
        planId: draftRec?.plan || notes.planId || null,
        businessName: tenant.businessName,
        ownerName: tenant.owner?.name || tenant.businessName,
        email: tenant.email || tenant.owner?.email || '',
        phone: tenant.phone || tenant.owner?.phone || '',
        type: inferredType,
        status: 'PENDING',
        amount: pendingPay.amount ? Math.round(Number(pendingPay.amount) / 100) : (draftRec?.amount || 0),
        paymentMethod: formatPaymentMethodFromRazorpay(pendingPay, 'RAZORPAY'),
        planName: draftRec?.planName || notes.planName || '',
        razorpayPaymentId: pendingPay.id,
        razorpayOrderId: ordId,
        verifiedVia: 'RAZORPAY_SYNC',
        notes: 'Payment received by Razorpay; awaiting final bank confirmation.',
      });
      await cleanupStalePendingDrafts({ tenantId: tenant._id, type: inferredType, orderId: ordId });
      resolved.push({ type: inferredType, status: 'PENDING', paymentId: pendingPay.id });
      if (finalStatus !== 'SUCCESS') {
        finalStatus = 'PENDING';
        finalMessage = 'Payment confirmation bank se pending hai. Kuch seconds baad Sync Status check karein.';
      }
      return;
    }

    if (latestFailed || cleanFailedPayId) {
      let failedPay = latestFailed;
      if (!failedPay && cleanFailedPayId) {
        failedPay = await razorpay.payments.fetch(cleanFailedPayId).catch(() => null);
      }
      const errMsg =
        failedPay?.error_description ||
        failedPay?.error_reason ||
        failureReason ||
        'Payment was unsuccessful or cancelled.';
      const fPayId = failedPay?.id || cleanFailedPayId || '';
      if (fPayId) {
        await recordPaymentEvent({
          tenantId: tenant._id,
          planId: draftRec?.plan || notes.planId || null,
          businessName: tenant.businessName,
          ownerName: tenant.owner?.name || tenant.businessName,
          email: tenant.email || tenant.owner?.email || '',
          phone: tenant.phone || tenant.owner?.phone || '',
          type: inferredType,
          status: 'FAILED',
          amount: failedPay?.amount ? Math.round(Number(failedPay.amount) / 100) : (draftRec?.amount || 0),
          paymentMethod: formatPaymentMethodFromRazorpay(failedPay, 'RAZORPAY'),
          planName: draftRec?.planName || notes.planName || '',
          razorpayPaymentId: fPayId,
          razorpayOrderId: ordId,
          verifiedVia: 'RAZORPAY_SYNC',
          notes: errMsg,
        });
      }
      await cleanupStalePendingDrafts({ tenantId: tenant._id, type: inferredType, orderId: ordId });
      resolved.push({ type: inferredType, status: 'FAILED', paymentId: fPayId, message: errMsg });
      if (finalStatus !== 'SUCCESS' && finalStatus !== 'PENDING') {
        finalStatus = 'FAILED';
        finalMessage = errMsg;
      }
      return;
    }

    const draftAgeMs = draftRec?.createdAt ? Date.now() - new Date(draftRec.createdAt).getTime() : 0;
    if (dismissed || draftAgeMs > 30 * 60 * 1000) {
      if (draftRec?._id) {
        await PaymentRecord.deleteOne({ _id: draftRec._id, status: 'PENDING' }).catch(() => {});
      }
      if (finalStatus === 'NO_PENDING') {
        finalStatus = 'CANCELLED';
      }
    }
  };

  for (const draft of targetDrafts) {
    if ((draft.type === 'AUTOPAY_VERIFICATION' || draft.type === 'PLAN_PURCHASE') && draft.razorpaySubscriptionId) {
      const sId = draft.razorpaySubscriptionId;
      const isCombinedPlanPurchase = draft.type === 'PLAN_PURCHASE';
      const [rzpSub, invList] = await Promise.all([
        razorpay.subscriptions.fetch(sId).catch(() => null),
        razorpay.invoices.all({ subscription_id: sId, count: 10 }).catch(() => ({ items: [] })),
      ]);

      let authPay = null;
      let pendingPay = null;
      let failedPay = null;

      if (cleanPayId) {
        const directPay = await pollRazorpayPaymentStatus(razorpay, cleanPayId, 2, 1000).catch(() => null);
        if (directPay) {
          if (['captured', 'authorized'].includes(directPay.status)) authPay = directPay;
          else if (directPay.status === 'created') pendingPay = directPay;
          else if (directPay.status === 'failed') failedPay = directPay;
        }
      }

      const items = invList?.items || [];
      for (const inv of items) {
        if (inv.payment_id && !authPay) {
          const p = await razorpay.payments.fetch(inv.payment_id).catch(() => null);
          if (p) {
            if (['captured', 'authorized'].includes(p.status)) authPay = p;
            else if (p.status === 'created' && !pendingPay) pendingPay = p;
            else if (p.status === 'failed' && !failedPay) failedPay = p;
          }
        }
        if (inv.order_id && !authPay) {
          const ordPays = await razorpay.orders.fetchPayments(inv.order_id).catch(() => null);
          for (const p of ordPays?.items || []) {
            if (['captured', 'authorized'].includes(p.status) && !authPay) authPay = p;
            else if (p.status === 'created' && !pendingPay) pendingPay = p;
            else if (p.status === 'failed' && !failedPay) failedPay = p;
          }
        }
      }

      if (authPay?.status === 'authorized') {
        authPay = await ensureRazorpayPaymentCaptured(razorpay, authPay);
      }
      if ((authPay && authPay.status === 'captured') || (rzpSub && ['authenticated', 'active'].includes(rzpSub.status))) {
        const planId = rzpSub?.notes?.planId || draft.plan || tenant.currentSubscription?.plan?._id;
        const plan = planId ? await Plan.findById(planId) : null;
        if (isCombinedPlanPurchase) {
          if (plan) {
            const payId = authPay?.id || cleanPayId || sId;
            const res = await activateOneTimeOrderSubscription({
              tenantId: tenant._id,
              planId: plan._id,
              razorpayOrderId: authPay?.order_id || '',
              razorpayPaymentId: payId,
              verifiedVia: 'RAZORPAY_RECOVERY',
              performedByName: performedBy,
              amountInPaise: authPay?.amount || null,
              paymentMethodLabel: formatPaymentMethodFromRazorpay(authPay, 'UPI AutoPay'),
              enableAutoPaySubId: sId,
              asyncEmail: true,
            });
            await cleanupStalePendingDrafts({ tenantId: tenant._id, type: 'PLAN_PURCHASE', subId: sId });
            resolved.push({ type: 'PLAN_PURCHASE', status: 'SUCCESS', paymentId: payId, subscriptionId: sId, ...res });
            finalStatus = 'SUCCESS';
            finalMessage = `Plan "${plan.name}" activated with UPI AutoPay ON!`;
            continue;
          }
        } else {
        const alreadyNewerMandate =
          tenant.isAutoPayEnabled &&
          tenant.autoPayStatus === 'ACTIVE' &&
          tenant.razorpaySubscriptionId &&
          tenant.razorpaySubscriptionId !== sId &&
          tenant.autoPayAuthorizedAt &&
          draft.createdAt &&
          new Date(tenant.autoPayAuthorizedAt) > new Date(draft.createdAt);

        if (plan && !alreadyNewerMandate) {
          await activateAutoPayMandateRecord({
            tenant,
            plan,
            cleanPayId: authPay?.id || cleanPayId || sId,
            resolvedOrderId: authPay?.order_id || '',
            resolvedSubId: sId,
            paidAmountRupees: authPay?.amount
              ? Math.max(1, Math.round(Number(authPay.amount) / 100))
              : Math.max(1, Number(draft.amount || rzpSub?.notes?.authAmount || 1)),
            resolvedMethod: formatPaymentMethodFromRazorpay(authPay, 'UPI AutoPay'),
            verifiedVia: 'RAZORPAY_RECOVERY',
            performedByName: performedBy,
            asyncEmail: true,
          });
          await cleanupStalePendingDrafts({ tenantId: tenant._id, type: 'AUTOPAY_VERIFICATION', subId: sId });
          resolved.push({ type: 'AUTOPAY_VERIFICATION', status: 'SUCCESS', subscriptionId: sId });
          finalStatus = 'SUCCESS';
          finalMessage = `UPI AutoPay mandate activated for ${plan.name}!`;
          continue;
        }
        }
      }

      if (pendingPay) {
        await recordPaymentEvent({
          tenantId: tenant._id,
          planId: draft.plan || rzpSub?.notes?.planId || null,
          businessName: tenant.businessName,
          ownerName: tenant.owner?.name || tenant.businessName,
          email: tenant.email || tenant.owner?.email || '',
          phone: tenant.phone || tenant.owner?.phone || '',
          type: draft.type,
          status: 'PENDING',
          amount: pendingPay.amount ? Math.round(Number(pendingPay.amount) / 100) : (draft.amount || 1),
          paymentMethod: formatPaymentMethodFromRazorpay(pendingPay, 'UPI AutoPay'),
          planName: draft.planName || rzpSub?.notes?.planName || '',
          razorpayPaymentId: pendingPay.id,
          razorpayOrderId: pendingPay.order_id || '',
          razorpaySubscriptionId: sId,
          verifiedVia: 'RAZORPAY_SYNC',
          notes: 'UPI AutoPay authorization pending confirmation from your UPI app/bank.',
        });
        await cleanupStalePendingDrafts({ tenantId: tenant._id, type: draft.type, subId: sId });
        resolved.push({ type: draft.type, status: 'PENDING', paymentId: pendingPay.id });
        if (finalStatus !== 'SUCCESS') {
          finalStatus = 'PENDING';
          finalMessage = 'UPI AutoPay confirmation bank se pending hai. Thodi der baad Sync Status check karein.';
        }
        continue;
      }

      if (failedPay || cleanFailedPayId) {
        if (!failedPay && cleanFailedPayId) {
          failedPay = await razorpay.payments.fetch(cleanFailedPayId).catch(() => null);
        }
        const errMsg =
          failedPay?.error_description ||
          failedPay?.error_reason ||
          failureReason ||
          'UPI AutoPay authorization was cancelled or failed.';
        const fPayId = failedPay?.id || cleanFailedPayId || '';
        if (fPayId) {
          await recordPaymentEvent({
            tenantId: tenant._id,
            planId: draft.plan || rzpSub?.notes?.planId || null,
            businessName: tenant.businessName,
            ownerName: tenant.owner?.name || tenant.businessName,
            email: tenant.email || tenant.owner?.email || '',
            phone: tenant.phone || tenant.owner?.phone || '',
            type: draft.type,
            status: 'FAILED',
            amount: failedPay?.amount ? Math.round(Number(failedPay.amount) / 100) : (draft.amount || 1),
            paymentMethod: formatPaymentMethodFromRazorpay(failedPay, 'UPI AutoPay'),
            planName: draft.planName || rzpSub?.notes?.planName || '',
            razorpayPaymentId: fPayId,
            razorpayOrderId: failedPay?.order_id || '',
            razorpaySubscriptionId: sId,
            verifiedVia: 'RAZORPAY_SYNC',
            notes: errMsg,
          });
        }
        await cleanupStalePendingDrafts({ tenantId: tenant._id, type: draft.type, subId: sId });
        resolved.push({ type: draft.type, status: 'FAILED', paymentId: fPayId, message: errMsg });
        if (finalStatus !== 'SUCCESS' && finalStatus !== 'PENDING') {
          finalStatus = 'FAILED';
          finalMessage = errMsg;
        }
        continue;
      }

      const draftAgeMs = draft.createdAt ? Date.now() - new Date(draft.createdAt).getTime() : 0;
      if (dismissed || draftAgeMs > 15 * 60 * 1000) {
        // Do NOT cancel rzpSub on Razorpay right at ondismiss so any late UPI intent still settles cleanly
        if (draft._id) {
          await PaymentRecord.deleteOne({ _id: draft._id, status: 'PENDING' }).catch(() => {});
        }
        if (finalStatus === 'NO_PENDING') {
          finalStatus = 'CANCELLED';
        }
      }
      continue;
    }

    if (draft.razorpayOrderId) {
      await resolveOrderPayments(draft.razorpayOrderId, draft.type, draft);
      continue;
    }

    if (draft.razorpayPaymentId) {
      const p = await pollRazorpayPaymentStatus(razorpay, draft.razorpayPaymentId, 2, 1000).catch(() => null);
      if (p?.order_id) {
        await resolveOrderPayments(p.order_id, draft.type, draft);
      } else if (p?.status === 'failed') {
        await PaymentRecord.updateOne(
          { _id: draft._id },
          { $set: { status: 'FAILED', notes: p.error_description || p.error_reason || 'Payment failed' } }
        ).catch(() => {});
        if (finalStatus !== 'SUCCESS' && finalStatus !== 'PENDING') {
          finalStatus = 'FAILED';
          finalMessage = p.error_description || p.error_reason || 'Payment failed';
        }
      }
    }
  }

  await cache.del(`sub_overview_${tenant._id}`);
  await cache.del(`stats_${tenant._id}`);
  await invalidateTenantAuthCache(tenant._id, tenant.owner?._id || tenant.owner);

  return {
    status: finalStatus,
    message: finalMessage,
    resolved,
  };
}

/**
 * Full Admin / Super Admin Razorpay Payment & Subscription Reconciliation.
 * Safely syncs Pending checkouts + Subscription invoices + optional specific paymentId/orderId + missing GST invoices,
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

  // 0. Resolve any PENDING checkout records first
  const pendingRes = await reconcileTenantPendingPayments(tenantId, {
    orderId,
    paymentId,
    performedBy,
  }).catch((err) => ({ status: 'ERROR', error: err.message }));
  if (pendingRes?.resolved?.length > 0) {
    actions.push({ step: 'pending_sync', ...pendingRes });
  }

  // 1. Reconcile active/linked Razorpay Subscription & ALL historical/failed subscription IDs for this tenant
  const [pastSubRows, recentPayRows] = await Promise.all([
    Subscription.find({ tenant: tenant._id, razorpaySubscriptionId: { $nin: ['', null] } })
      .select('razorpaySubscriptionId')
      .lean(),
    PaymentRecord.find({ tenant: tenant._id })
      .sort({ createdAt: -1 })
      .limit(100)
      .lean(),
  ]);

  const knownSubIds = new Set();
  if (tenant.razorpaySubscriptionId) knownSubIds.add(String(tenant.razorpaySubscriptionId).trim());
  for (const s of pastSubRows || []) {
    if (s.razorpaySubscriptionId) knownSubIds.add(String(s.razorpaySubscriptionId).trim());
  }
  const knownOrderIds = new Set();
  const knownInvIds = new Set();
  const failedRetryOrderIds = new Set();
  for (const pr of recentPayRows || []) {
    if (pr.razorpaySubscriptionId) knownSubIds.add(String(pr.razorpaySubscriptionId).trim());
    if (pr.razorpayOrderId) {
      knownOrderIds.add(String(pr.razorpayOrderId).trim());
      if (pr.status === 'FAILED' || pr.status === 'PENDING') {
        failedRetryOrderIds.add(String(pr.razorpayOrderId).trim());
      }
    }
    if (pr.razorpayPaymentId && String(pr.razorpayPaymentId).startsWith('inv_fail_')) {
      knownInvIds.add(String(pr.razorpayPaymentId).replace(/^inv_fail_/, '').trim());
    }
  }

  if (tenant.razorpaySubscriptionId) {
    const subSync = await reconcileTenantAutoPayFromRazorpay(tenant, { bypassThrottle: true });
    actions.push({ step: 'subscription_sync', ...subSync });
  }

  // Also scan any previous/other Razorpay Subscription IDs linked to this tenant (e.g. if retry succeeded after replacement/cancellation)
  for (const oldSubId of knownSubIds) {
    if (!oldSubId || oldSubId === tenant.razorpaySubscriptionId) continue;
    try {
      const invList = await razorpay.invoices.all({ subscription_id: oldSubId, count: 50 }).catch(() => null);
      for (let inv of invList?.items || []) {
        if (inv?.id) knownInvIds.add(String(inv.id));
        if (inv?.order_id) knownOrderIds.add(String(inv.order_id));
        if (
          ((!inv.payment_id || !inv.order_id) ||
            (!inv.billing_start && !inv.billing_end && (!Array.isArray(inv.line_items) || inv.line_items.length === 0))) &&
          inv.id
        ) {
          const fullInv = await razorpay.invoices.fetch(inv.id).catch(() => null);
          if (fullInv) inv = fullInv;
          if (inv?.id) knownInvIds.add(String(inv.id));
          if (inv?.order_id) knownOrderIds.add(String(inv.order_id));
        }
        if (isAddonOnlyRazorpayInvoice(inv, tenant.autoPayAmount || 0)) continue;
        let payId = inv.payment_id || '';
        let paidAmt = inv.amount_paid || inv.amount;
        let capturedFound = false;
        let oldPayCreatedAt = inv.paid_at ? new Date(Number(inv.paid_at) * 1000) : (inv.issued_at ? new Date(Number(inv.issued_at) * 1000) : null);
        if ((!payId || inv.status !== 'paid') && inv.order_id) {
          const ordPays = await razorpay.orders.fetchPayments(inv.order_id).catch(() => null);
          let cap = (ordPays?.items || []).find((p) => p.status === 'captured');
          if (!cap) {
            const authP = (ordPays?.items || []).find((p) => p.status === 'authorized');
            if (authP?.id) {
              const capRes = await ensureRazorpayPaymentCaptured(razorpay, authP);
              if (capRes?.status === 'captured') cap = capRes;
            }
          }
          if (cap?.id && cap.status === 'captured') {
            payId = cap.id;
            paidAmt = cap.amount || paidAmt;
            capturedFound = true;
            if (cap.created_at) oldPayCreatedAt = new Date(Number(cap.created_at) * 1000);
          }
        }
        if (payId && (inv.status === 'paid' || capturedFound)) {
          const res = await processAutoPayRenewal({
            tenantId: tenant._id,
            subId: oldSubId,
            paymentId: payId,
            orderId: inv.order_id || '',
            amountInPaise: paidAmt,
            planId: tenant.autoPayPlan || tenant.currentSubscription?.plan?._id || tenant.currentSubscription?.plan,
            razorpayInvoiceId: inv.id || '',
            paymentCreatedAt: oldPayCreatedAt,
            source: 'RAZORPAY_SYNC',
          });
          if (res.renewed) actions.push({ step: 'historical_sub_renewal_recovered', subId: oldSubId, paymentId: payId, ...res });
        }
      }
    } catch {}
  }

  // Re-check any FAILED/PENDING order IDs on Razorpay in case a retry succeeded on the same order
  for (const ordId of failedRetryOrderIds) {
    if (orderId && ordId === orderId.trim()) continue;
    try {
      const ordRes = await reconcileTenantPendingPayments(tenant._id, { orderId: ordId, performedBy });
      if (ordRes?.resolved?.some((r) => r.status === 'SUCCESS')) {
        actions.push({ step: 'retry_order_recovered', orderId: ordId, ...ordRes });
      }
    } catch {}
  }

  // Global recent Razorpay payments safety scan for this tenant (catches captured or authorized payments even if webhook & order draft missed)
  if (!paymentId && !orderId && typeof razorpay.payments?.all === 'function') {
    try {
      const allPays = await razorpay.payments.all({ count: 100 }).catch(() => null);
      for (let p of allPays?.items || []) {
        const pNotes = p.notes || {};
        if (pNotes.type === 'PUBLIC_STORE_SIGNUP') continue;
        const belongsToTenant =
          (pNotes.tenantId && String(pNotes.tenantId) === String(tenant._id)) ||
          (p.order_id && knownOrderIds.has(String(p.order_id))) ||
          (p.invoice_id && knownInvIds.has(String(p.invoice_id))) ||
          (p.subscription_id && knownSubIds.has(String(p.subscription_id)));
        if (!belongsToTenant) continue;
        if (p.status === 'authorized') {
          p = await ensureRazorpayPaymentCaptured(razorpay, p);
        }
        if (!p || p.status !== 'captured') continue;

        const alreadySuccess = await PaymentRecord.exists({
          tenant: tenant._id,
          razorpayPaymentId: p.id,
          status: 'SUCCESS',
        });
        if (alreadySuccess) continue;

        const methodLabel = formatPaymentMethodFromRazorpay(p, 'RAZORPAY');
        if (pNotes.packId) {
          const res = await fulfillAddOnOrder({
            tenantId: tenant._id,
            packId: pNotes.packId,
            razorpayOrderId: p.order_id || '',
            razorpayPaymentId: p.id,
            verifiedVia: 'RAZORPAY_SCAN',
            performedByName: performedBy,
            amountInPaise: p.amount,
            paymentMethodLabel: methodLabel,
          });
          if (res.fulfilled) actions.push({ step: 'scan_booster_recovered', paymentId: p.id, ...res });
          continue;
        }

        if (p.invoice_id) {
          const inv = await razorpay.invoices.fetch(p.invoice_id).catch(() => null);
          if (inv && isAddonOnlyRazorpayInvoice(inv, tenant.autoPayAmount || 0)) {
            const authPlanId = pNotes.planId || tenant.autoPayPlan || tenant.currentSubscription?.plan?._id;
            const authPlan = authPlanId ? await Plan.findById(authPlanId) : null;
            if (authPlan) {
              const res = await activateAutoPayMandateRecord({
                tenant,
                plan: authPlan,
                cleanPayId: p.id,
                resolvedOrderId: p.order_id || '',
                resolvedSubId: inv.subscription_id || p.subscription_id || tenant.razorpaySubscriptionId || '',
                paidAmountRupees: Math.max(1, Math.round(Number(p.amount || 100) / 100)),
                resolvedMethod: methodLabel,
                verifiedVia: 'RAZORPAY_SCAN',
                performedByName: performedBy,
                asyncEmail: true,
              });
              actions.push({ step: 'scan_mandate_recovered', paymentId: p.id, ...res });
            }
            continue;
          }
          if (inv && (inv.billing_start || inv.subscription_id)) {
            const res = await processAutoPayRenewal({
              tenantId: tenant._id,
              subId: inv.subscription_id || tenant.razorpaySubscriptionId || null,
              paymentId: p.id,
              orderId: p.order_id || '',
              amountInPaise: p.amount,
              planId: pNotes.planId || tenant.autoPayPlan || tenant.currentSubscription?.plan?._id,
              razorpayInvoiceId: inv.id || p.invoice_id,
              source: 'RAZORPAY_SCAN',
            });
            if (res.renewed) actions.push({ step: 'scan_renewal_recovered', paymentId: p.id, ...res });
            continue;
          }
        }

        if (pNotes.type === 'UPI_AUTOPAY_MANDATE') {
          const authPlanId = pNotes.planId || tenant.currentSubscription?.plan?._id;
          const authPlan = authPlanId ? await Plan.findById(authPlanId) : null;
          if (authPlan) {
            const res = await activateAutoPayMandateRecord({
              tenant,
              plan: authPlan,
              cleanPayId: p.id,
              resolvedOrderId: p.order_id || '',
              resolvedSubId: '',
              paidAmountRupees: Math.max(1, Math.round(Number(p.amount || 100) / 100)),
              resolvedMethod: methodLabel,
              verifiedVia: 'RAZORPAY_SCAN',
              performedByName: performedBy,
              asyncEmail: true,
            });
            actions.push({ step: 'scan_mandate_recovered', paymentId: p.id, ...res });
          }
          continue;
        }

        const targetPlanId = pNotes.planId || tenant.currentSubscription?.plan?._id || tenant.autoPayPlan;
        if (pNotes.type === 'ADMIN_PLAN_UPGRADE' && targetPlanId) {
          const res = await activateOneTimeOrderSubscription({
            tenantId: tenant._id,
            planId: targetPlanId,
            razorpayOrderId: p.order_id || '',
            razorpayPaymentId: p.id,
            verifiedVia: 'RAZORPAY_SCAN',
            performedByName: performedBy,
            amountInPaise: p.amount,
            paymentMethodLabel: methodLabel,
            asyncEmail: true,
          });
          if (res.activated) actions.push({ step: 'scan_order_recovered', paymentId: p.id, ...res });
        }
      }
    } catch (scanErr) {
      console.warn('Global tenant Razorpay payments scan warning:', scanErr.message);
    }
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

  for (let p of resolvedPayments) {
    if (p.status === 'authorized') {
      p = await ensureRazorpayPaymentCaptured(razorpay, p);
    }
    if (!p || p.status !== 'captured') continue;
    const notes = p.notes || {};
    const methodLabel = formatPaymentMethodFromRazorpay(p, 'RAZORPAY');
    if (notes.packId) {
      const res = await fulfillAddOnOrder({
        tenantId: tenant._id,
        packId: notes.packId,
        razorpayOrderId: p.order_id || orderId || '',
        razorpayPaymentId: p.id,
        verifiedVia: 'ADMIN_RECONCILE',
        performedByName: performedBy,
        amountInPaise: p.amount,
        paymentMethodLabel: methodLabel,
      });
      actions.push({ step: 'reconcile_booster_payment', paymentId: p.id, ...res });
      continue;
    }

    if (p.invoice_id) {
      const inv = await razorpay.invoices.fetch(p.invoice_id).catch(() => null);
      if (inv && isAddonOnlyRazorpayInvoice(inv, tenant.autoPayAmount || 0)) {
        const authPlanId = notes.planId || tenant.autoPayPlan || tenant.currentSubscription?.plan?._id;
        const authPlan = authPlanId ? await Plan.findById(authPlanId) : null;
        if (authPlan) {
          const res = await activateAutoPayMandateRecord({
            tenant,
            plan: authPlan,
            cleanPayId: p.id,
            resolvedOrderId: p.order_id || orderId || '',
            resolvedSubId: inv.subscription_id || p.subscription_id || tenant.razorpaySubscriptionId || '',
            paidAmountRupees: Math.max(1, Math.round(Number(p.amount || 100) / 100)),
            resolvedMethod: methodLabel,
            verifiedVia: 'ADMIN_RECONCILE',
            performedByName: performedBy,
          });
          actions.push({ step: 'reconcile_mandate_auth_payment', paymentId: p.id, ...res });
        }
        continue;
      }
      if (inv && (inv.billing_start || inv.subscription_id)) {
        const res = await processAutoPayRenewal({
          tenantId: tenant._id,
          subId: inv.subscription_id || p.subscription_id || tenant.razorpaySubscriptionId || null,
          paymentId: p.id,
          orderId: p.order_id || orderId || '',
          amountInPaise: p.amount,
          planId: notes.planId || tenant.autoPayPlan || tenant.currentSubscription?.plan?._id,
          razorpayInvoiceId: inv.id || p.invoice_id,
          paymentCreatedAt: p.created_at ? new Date(Number(p.created_at) * 1000) : null,
          source: 'ADMIN_RECONCILE',
        });
        actions.push({ step: 'reconcile_renewal_payment', paymentId: p.id, ...res });
        continue;
      }
    }

    if (
      notes.type === 'UPI_AUTOPAY_MANDATE' ||
      (Number(notes.authAmount || 0) > 0 && Number(p.amount) === Math.round(Number(notes.authAmount) * 100) && !p.invoice_id)
    ) {
      const authPlanId = notes.planId || tenant.currentSubscription?.plan?._id;
      const authPlan = authPlanId ? await Plan.findById(authPlanId) : null;
      if (authPlan) {
        const res = await activateAutoPayMandateRecord({
          tenant,
          plan: authPlan,
          cleanPayId: p.id,
          resolvedOrderId: p.order_id || orderId || '',
          resolvedSubId: p.subscription_id || '',
          paidAmountRupees: Math.max(1, Math.round(Number(p.amount || 100) / 100)),
          resolvedMethod: methodLabel,
          verifiedVia: 'ADMIN_RECONCILE',
          performedByName: performedBy,
        });
        actions.push({ step: 'reconcile_mandate_auth_payment', paymentId: p.id, ...res });
      }
      continue;
    }

    const targetPlanId = notes.planId || tenant.currentSubscription?.plan?._id || tenant.autoPayPlan;
    if (notes.type === 'ADMIN_PLAN_UPGRADE' && targetPlanId) {
      const res = await activateOneTimeOrderSubscription({
        tenantId: tenant._id,
        planId: targetPlanId,
        razorpayOrderId: p.order_id || orderId || '',
        razorpayPaymentId: p.id,
        verifiedVia: 'ADMIN_RECONCILE',
        performedByName: performedBy,
        amountInPaise: p.amount,
        paymentMethodLabel: methodLabel,
      });
      actions.push({ step: 'reconcile_order_payment', paymentId: p.id, ...res });
    } else if (notes.type === 'AUTOPAY_RENEWAL' || p.subscription_id || (p.invoice_id && tenant.razorpaySubscriptionId)) {
      const res = await processAutoPayRenewal({
        tenantId: tenant._id,
        subId: p.subscription_id || tenant.razorpaySubscriptionId || null,
        paymentId: p.id,
        orderId: p.order_id || orderId || '',
        amountInPaise: p.amount,
        planId: targetPlanId,
        razorpayInvoiceId: p.invoice_id || '',
        paymentCreatedAt: p.created_at ? new Date(Number(p.created_at) * 1000) : null,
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
        paymentMethodLabel: methodLabel,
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

async function applyInitialAutoPayToProvisionedStore({
  tenantId,
  subscriptionId,
  subEndDate,
  plan,
  rzpSubscriptionId,
  paymentMethodLabel = 'UPI AutoPay',
  rzpSubObj = null,
}) {
  if (!tenantId || !subscriptionId || !plan || !rzpSubscriptionId) return null;
  const bDurType = plan.autoPayRenewalDurationType || plan.durationType;
  const bDurVal = plan.autoPayRenewalDurationValue || plan.durationValue || 1;
  let nextDebitDate = computePreExpirySubscriptionStartAt({
    endDate: subEndDate,
    billingDurationType: bDurType,
  }).nextDebitDate;
  let rzpSub = rzpSubObj;
  if (!rzpSub) {
    try {
      const { client: rzp } = await getRazorpayClientAndCreds();
      rzpSub = await rzp.subscriptions.fetch(rzpSubscriptionId);
    } catch {}
  }
  const unixTs = rzpSub?.charge_at || rzpSub?.current_end || rzpSub?.start_at;
  if (unixTs) nextDebitDate = new Date(Number(unixTs) * 1000);

  await Promise.all([
    Tenant.updateOne(
      { _id: tenantId },
      {
        $set: {
          isAutoPayEnabled: true,
          autoPayStatus: 'ACTIVE',
          autoPayMandateId: rzpSubscriptionId,
          razorpaySubscriptionId: rzpSubscriptionId,
          autoPayPlan: plan._id,
          autoPayPlanName: plan.name,
          autoPayAmount: Number(plan.price || 0),
          autoPayCycle: formatDurationLabel(bDurType, bDurVal),
          autoPayMethod: paymentMethodLabel || 'UPI AutoPay',
          autoPayAuthorizedAt: new Date(),
          autoPayNextDebitAt: nextDebitDate,
          autoPayRazorpayStatus: rzpSub?.status || 'active',
        },
      }
    ),
    Subscription.updateOne(
      { _id: subscriptionId },
      {
        $set: {
          paymentMode: 'AUTOPAY',
          razorpaySubscriptionId: rzpSubscriptionId,
          autoRenew: true,
          isAutoPayEnabled: true,
          autopayStatus: 'ACTIVE',
          autoPayMandateId: rzpSubscriptionId,
        },
      }
    ),
  ]);
  return { nextDebitDate, cycleLabel: formatDurationLabel(bDurType, bDurVal) };
}

/**
 * Provisions a pending public website signup payment idempotently (used by both Webhook & Scheduler API sync).
 */
async function recoverPendingPublicPurchase({
  razorpayOrderId = '',
  razorpaySubscriptionId = '',
  paymentId,
  paymentMethodLabel = 'RAZORPAY',
  paymentCreatedAt = null,
  verifiedVia = 'RAZORPAY_RECOVERY',
  sourceLabel = 'Website Purchase (Auto-Synced)',
}) {
  if ((!razorpayOrderId && !razorpaySubscriptionId) || !paymentId) {
    return { recovered: false, reason: 'missing_ids' };
  }

  const lockKey = razorpaySubscriptionId || razorpayOrderId;
  const lockAcquired = await acquirePaymentExecutionLock('PUBLIC_STORE_SIGNUP', lockKey);
  if (!lockAcquired) {
    return { recovered: false, reason: 'already_processing' };
  }

  try {
    const pendingQuery = razorpaySubscriptionId
      ? { $or: [{ razorpaySubscriptionId }, ...(razorpayOrderId ? [{ razorpayOrderId }] : [])] }
      : { razorpayOrderId };
    const pending = await PendingPurchase.findOne(pendingQuery);
    if (!pending) return { recovered: false, reason: 'pending_not_found' };
    if (pending.status !== 'PENDING') {
      return { recovered: false, alreadyProcessed: true, tenantId: pending.completedTenant || null };
    }

    const [alreadySub, existingUser, plan] = await Promise.all([
      Subscription.findOne({ transactionRef: paymentId }).select('_id tenant').lean(),
      User.findOne({ email: pending.email }).select('_id tenant').lean(),
      Plan.findById(pending.plan),
    ]);

    if (alreadySub || existingUser || !plan) {
      return {
        recovered: false,
        alreadyProcessed: Boolean(alreadySub || existingUser),
        tenantId: alreadySub?.tenant || existingUser?.tenant || null,
        reason: alreadySub ? 'already_provisioned' : existingUser ? 'user_exists' : 'plan_not_found',
      };
    }

    const effectiveSubId = String(razorpaySubscriptionId || pending.razorpaySubscriptionId || '').trim();
    const isAutoPaySignup = Boolean(pending.enableAutoPay && effectiveSubId);

    const tempPwd = crypto.randomBytes(6).toString('base64url');
    const { user, tenant: newTenant, subscription: newSub } = await provisionStoreAndSubscription({
      businessName: pending.businessName,
      ownerName: pending.ownerName,
      email: pending.email,
      password: tempPwd,
      phone: pending.phone,
      address: pending.address,
      city: pending.city,
      state: pending.state,
      pincode: pending.pincode,
      gstin: pending.gstin,
      plan,
      paymentStatus: 'PAID',
      paymentMethod: isAutoPaySignup ? 'UPI' : (paymentMethodLabel || 'RAZORPAY'),
      amountPaid: plan.price,
      transactionRef: paymentId,
      razorpayOrderId,
      notes: `${sourceLabel} (${isAutoPaySignup ? `AutoPay Sub: ${effectiveSubId}` : `Order: ${razorpayOrderId}`})`,
      performedBy: pending.email,
    });

    await User.updateOne({ _id: user._id }, { $set: { passwordHash: pending.passwordHash } });
    if (isAutoPaySignup) {
      await applyInitialAutoPayToProvisionedStore({
        tenantId: newTenant._id,
        subscriptionId: newSub._id,
        subEndDate: newSub.endDate,
        plan,
        rzpSubscriptionId: effectiveSubId,
        paymentMethodLabel,
      });
    }

    await PendingPurchase.updateOne(
      { _id: pending._id },
      { $set: { status: 'COMPLETED', completedTenant: newTenant._id, completedAt: new Date() } }
    );

    const rec = await recordPaymentEvent({
      tenantId: newTenant._id,
      planId: plan._id,
      subscriptionId: newSub._id,
      businessName: newTenant.businessName,
      ownerName: pending.ownerName,
      email: pending.email,
      phone: pending.phone,
      type: 'PLAN_PURCHASE',
      status: 'SUCCESS',
      amount: plan.price,
      paymentMethod: paymentMethodLabel || 'RAZORPAY',
      planName: plan.name,
      cycleLabel: formatDurationLabel(plan.durationType, plan.durationValue),
      razorpayPaymentId: paymentId,
      razorpayOrderId,
      razorpaySubscriptionId: isAutoPaySignup ? effectiveSubId : '',
      verifiedVia,
      notes: `${sourceLabel}: Store Activated${isAutoPaySignup ? ' + UPI AutoPay ON' : ''}`,
      eventCreatedAt: paymentCreatedAt,
    });

    const invBundle = await ensureGstInvoiceForPayment(rec, {
      tenant: newTenant,
      subscription: newSub,
      plan,
    }).catch(() => null);

    sendStoreActivationEmail({
      toEmail: pending.email,
      ownerName: pending.ownerName,
      businessName: newTenant.businessName,
      password: '(Same password chosen during checkout)',
      planName: plan.name,
      startDate: newSub.startDate,
      endDate: newSub.endDate,
      amountPaid: plan.price,
      paymentRef: paymentId,
      paymentModeLabel: isAutoPaySignup ? 'UPI AutoPay (Active)' : 'One-Time Payment (Razorpay)',
      billingCycle: formatDurationLabel(plan.durationType, plan.durationValue),
      invoiceNumber: invBundle?.invoiceNumber || '',
      attachmentBase64: invBundle?.attachmentBase64 || '',
      attachmentName: invBundle?.attachmentName || '',
    }).catch(() => {});

    notifySuperAdminNewStore({
      businessName: newTenant.businessName,
      ownerName: pending.ownerName,
      email: pending.email,
      phone: pending.phone,
      planName: plan.name,
      amountPaid: plan.price,
      paymentMethod: paymentMethodLabel || 'RAZORPAY',
      paymentRef: paymentId,
      source: sourceLabel,
    }).catch(() => {});

    return { recovered: true, tenantId: newTenant._id, subscriptionId: newSub._id };
  } finally {
    await releasePaymentExecutionLock('PUBLIC_STORE_SIGNUP', lockKey);
  }
}

/**
 * Webhook-less background sync for interrupted public website signups via Razorpay Orders & Subscriptions APIs.
 */
async function reconcilePendingPublicPurchases({ now = new Date() } = {}) {
  const cutoffRecent = new Date(now.getTime() - 20 * 1000);
  const cutoffOld = new Date(now.getTime() - 48 * 60 * 60 * 1000);
  const pendings = await PendingPurchase.find({
    status: 'PENDING',
    createdAt: { $gte: cutoffOld, $lte: cutoffRecent },
  })
    .sort({ createdAt: -1 })
    .limit(20)
    .lean();

  if (!pendings.length) return { checked: 0, recovered: 0 };

  const { client: razorpay } = await getRazorpayClientAndCreds();
  let recovered = 0;

  for (const p of pendings) {
    try {
      let settled = null;
      let items = [];
      let resolvedOrdId = p.razorpayOrderId || '';

      if (p.razorpaySubscriptionId && String(p.razorpayOrderId || '').startsWith('sub_pending_')) {
        const invList = await razorpay.invoices.all({ subscription_id: p.razorpaySubscriptionId, count: 10 }).catch(() => null);
        for (const inv of invList?.items || []) {
          if (inv.order_id) {
            const ordPays = await razorpay.orders.fetchPayments(inv.order_id).catch(() => null);
            const listItems = Array.isArray(ordPays?.items) ? ordPays.items : [];
            items.push(...listItems);
            if (!settled) {
              settled = listItems.find((x) => x.status === 'captured') || null;
              if (!settled) {
                const authP = listItems.find((x) => x.status === 'authorized');
                if (authP?.id) {
                  const cap = await ensureRazorpayPaymentCaptured(razorpay, authP);
                  if (cap?.status === 'captured') settled = cap;
                }
              }
              if (settled) resolvedOrdId = inv.order_id;
            }
          }
          if (!settled && inv.payment_id) {
            let payObj = await razorpay.payments.fetch(inv.payment_id).catch(() => null);
            if (payObj?.status === 'authorized') payObj = await ensureRazorpayPaymentCaptured(razorpay, payObj);
            if (payObj?.status === 'captured') {
              settled = payObj;
              if (payObj.order_id) resolvedOrdId = payObj.order_id;
            }
          }
        }
      } else {
        const ordPays = await razorpay.orders.fetchPayments(p.razorpayOrderId).catch(() => null);
        items = Array.isArray(ordPays?.items) ? ordPays.items : [];
        settled = items.find((x) => x.status === 'captured') || null;
        if (!settled) {
          const authP = items.find((x) => x.status === 'authorized');
          if (authP?.id) {
            const cap = await ensureRazorpayPaymentCaptured(razorpay, authP);
            if (cap?.status === 'captured') settled = cap;
          }
        }
      }

      if (settled?.id) {
        const methodLabel = formatPaymentMethodFromRazorpay(settled, 'RAZORPAY');
        const res = await recoverPendingPublicPurchase({
          razorpayOrderId: resolvedOrdId,
          razorpaySubscriptionId: p.razorpaySubscriptionId || '',
          paymentId: settled.id,
          paymentMethodLabel: methodLabel,
          paymentCreatedAt: settled.created_at ? new Date(Number(settled.created_at) * 1000) : null,
          verifiedVia: 'SCHEDULER_RECOVERY',
          sourceLabel: 'Website Purchase (Auto-Synced)',
        });
        if (res.recovered) recovered += 1;
      } else {
        const ageMs = now.getTime() - new Date(p.createdAt).getTime();
        const hasPendingOrCreated = items.some((x) => ['created', 'authorized'].includes(x.status));
        const hasFailed = items.some((x) => x.status === 'failed');
        if (!hasPendingOrCreated && hasFailed && ageMs > 30 * 60 * 1000) {
          await PendingPurchase.updateOne({ _id: p._id, status: 'PENDING' }, { $set: { status: 'FAILED' } }).catch(() => {});
        }
      }
    } catch {}
  }

  return { checked: pendings.length, recovered };
}

module.exports = {
  calculateStackedDatesForTenant,
  cancelRazorpaySubscriptionSafely,
  getOrCreateRazorpayPlan,
  mapRazorpayPeriodForPlan,
  computePreExpirySubscriptionStartAt,
  createCombinedPlanAutoPaySubscription,
  finalizeInvoiceAndConfirmationEmail,
  activateOneTimeOrderSubscription,
  fulfillAddOnOrder,
  activateAutoPayMandateRecord,
  processAutoPayRenewal,
  sendLifecycleEmailOnce,
  applyInitialAutoPayToProvisionedStore,
  recoverPendingPublicPurchase,
  reconcilePendingPublicPurchases,
  reconcileTenantAutoPayFromRazorpay,
  reconcileTenantPendingPayments,
  reconcileTenantAllRazorpayPayments,
  pollRazorpayPaymentStatus,
  isAddonOnlyRazorpayInvoice,
  formatPaymentMethodFromRazorpay,
  ensureRazorpayPaymentCaptured,
};

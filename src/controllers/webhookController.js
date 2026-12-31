const crypto = require('crypto');
const mongoose = require('mongoose');
const Tenant = require('../models/Tenant');
const User = require('../models/User');
const Subscription = require('../models/Subscription');
const Plan = require('../models/Plan');
const PaymentRecord = require('../models/PaymentRecord');
const ProcessedWebhook = require('../models/ProcessedWebhook');
const PendingPurchase = require('../models/PendingPurchase');
const cache = require('../utils/cache');
const { invalidateTenantAuthCache } = require('../middleware/auth');
const {
  sendStoreActivationEmail,
  notifySuperAdminNewStore,
} = require('../utils/emailService');
const { recordPaymentEvent } = require('../utils/paymentRecorder');
const {
  processAutoPayRenewal,
  sendLifecycleEmailOnce,
  activateOneTimeOrderSubscription,
  fulfillAddOnOrder,
  activateAutoPayMandateRecord,
  recoverPendingPublicPurchase,
  isAddonOnlyRazorpayInvoice,
  formatPaymentMethodFromRazorpay,
} = require('../utils/autoPayRenewalHelper');
const { getRazorpayClientAndCreds, resolveWebhookSecret } = require('../utils/razorpayHelper');
const { ensureGstInvoiceForPayment } = require('../utils/gstInvoicePdf');
const { computeGraceEndDate, formatISTDate, getISTParts } = require('../utils/istTime');
const { formatDurationLabel } = require('../utils/duration');
const { provisionStoreAndSubscription } = require('../utils/onboardingHelper');

async function resolveTenantFromWebhookPayload(payload) {
  const payment = payload.payment?.entity;
  const subEntity = payload.subscription?.entity;
  const invoiceEntity = payload.invoice?.entity;
  const paymentId = payment?.id || invoiceEntity?.payment_id || '';
  const orderId = payment?.order_id || invoiceEntity?.order_id || '';
  const subId = subEntity?.id || invoiceEntity?.subscription_id || '';
  const notes = { ...(invoiceEntity?.notes || {}), ...(subEntity?.notes || {}), ...(payment?.notes || {}) };

  let tenant = null;
  if (notes.tenantId && mongoose.Types.ObjectId.isValid(String(notes.tenantId))) {
    tenant = await Tenant.findById(notes.tenantId)
      .populate('owner', 'name email phone')
      .populate({ path: 'currentSubscription', populate: { path: 'plan' } });
  }
  if (!tenant && (subId || paymentId)) {
    const ors = [];
    if (subId) ors.push({ razorpaySubscriptionId: subId }, { autoPayMandateId: subId });
    if (paymentId) ors.push({ autoPayMandateId: paymentId });
    if (ors.length > 0) {
      tenant = await Tenant.findOne({ $or: ors })
        .populate('owner', 'name email phone')
        .populate({ path: 'currentSubscription', populate: { path: 'plan' } });
    }
  }
  if (!tenant && (subId || orderId || paymentId)) {
    let resolvedTenantId = null;
    if (subId) {
      const subDoc = await Subscription.findOne({ razorpaySubscriptionId: subId }).select('tenant').lean();
      if (subDoc?.tenant) resolvedTenantId = subDoc.tenant;
    }
    if (!resolvedTenantId) {
      const payOrs = [];
      if (subId) payOrs.push({ razorpaySubscriptionId: subId });
      if (orderId) payOrs.push({ razorpayOrderId: orderId });
      if (paymentId) payOrs.push({ razorpayPaymentId: paymentId });
      if (payOrs.length > 0) {
        const payDoc = await PaymentRecord.findOne({ $or: payOrs }).select('tenant').lean();
        if (payDoc?.tenant) resolvedTenantId = payDoc.tenant;
      }
    }
    if (resolvedTenantId) {
      tenant = await Tenant.findById(resolvedTenantId)
        .populate('owner', 'name email phone')
        .populate({ path: 'currentSubscription', populate: { path: 'plan' } });
    }
  }
  return { tenant, payment, subEntity, paymentId, subId, notes };
}

function buildWebhookEventId(req, event, payload) {
  const headerId = req.headers['x-razorpay-event-id'];
  if (headerId && String(headerId).trim()) {
    return String(headerId).trim();
  }
  const paymentId = payload?.payment?.entity?.id || '';
  const orderId = payload?.order?.entity?.id || payload?.payment?.entity?.order_id || '';
  const subId = payload?.subscription?.entity?.id || '';
  const createdAt = req.body?.created_at || '';
  const rawPart = `${event}:${subId}:${paymentId}:${orderId}:${createdAt}`;
  if (subId || paymentId || orderId) {
    return `derived_${crypto.createHash('sha256').update(rawPart).digest('hex').slice(0, 32)}`;
  }
  return `hash_${crypto.createHash('sha256').update(JSON.stringify(req.body || {})).digest('hex').slice(0, 32)}`;
}

function isStaleSubscriptionWebhook(tenant, subId) {
  return Boolean(
    subId &&
      tenant?.razorpaySubscriptionId &&
      String(subId).trim() !== String(tenant.razorpaySubscriptionId).trim()
  );
}

exports.handleRazorpayWebhook = async (req, res) => {
  let processedLog = null;
  try {
    // 1. Always enforce X-Razorpay-Signature verification against rawBody (env primary, GlobalSetting fallback)
    const webhookSecret = await resolveWebhookSecret();
    const signature = req.headers['x-razorpay-signature'];
    if (!webhookSecret) {
      return res.status(503).json({
        success: false,
        error: 'RAZORPAY_WEBHOOK_SECRET is not configured on the server.',
      });
    }
    if (!signature || typeof signature !== 'string') {
      return res.status(401).json({ success: false, error: 'Missing webhook signature' });
    }
    const payloadData = req.rawBody ? req.rawBody : req.body !== undefined ? JSON.stringify(req.body) : '';
    if (!payloadData) {
      return res.status(400).json({ success: false, error: 'Empty webhook payload' });
    }
    const expected = crypto
      .createHmac('sha256', webhookSecret)
      .update(payloadData)
      .digest('hex');
    const expectedBuf = Buffer.from(expected, 'utf8');
    const signatureBuf = Buffer.from(signature, 'utf8');
    if (expectedBuf.length !== signatureBuf.length || !crypto.timingSafeEqual(expectedBuf, signatureBuf)) {
      return res.status(401).json({ success: false, error: 'Invalid webhook signature' });
    }

    const event = req.body?.event;
    const payload = req.body?.payload;
    if (!event || !payload) {
      return res.status(200).json({ status: 'ignored_no_payload' });
    }

    // 2. Event-level idempotency via ProcessedWebhook collection (allows retry of FAILED or crashed >2m PROCESSING)
    const eventId = buildWebhookEventId(req, event, payload);
    try {
      processedLog = await ProcessedWebhook.create({
        eventId,
        event,
        razorpaySubscriptionId: payload.subscription?.entity?.id || '',
        razorpayPaymentId: payload.payment?.entity?.id || '',
        razorpayOrderId: payload.order?.entity?.id || payload.payment?.entity?.order_id || '',
        status: 'PROCESSING',
      });
    } catch (dupErr) {
      if (dupErr?.code === 11000) {
        const existingEvt = await ProcessedWebhook.findOne({ eventId });
        const staleProcessing =
          existingEvt?.status === 'PROCESSING' &&
          existingEvt?.updatedAt &&
          Date.now() - new Date(existingEvt.updatedAt).getTime() > 2 * 60 * 1000;
        if (existingEvt && (existingEvt.status === 'FAILED' || staleProcessing)) {
          existingEvt.status = 'PROCESSING';
          existingEvt.error = '';
          await existingEvt.save().catch(() => {});
          processedLog = existingEvt;
        } else {
          return res.status(200).json({ status: 'duplicate_event_ignored', eventId });
        }
      } else {
        throw dupErr;
      }
    }

    const { tenant, payment, subEntity, paymentId, subId, notes } = await resolveTenantFromWebhookPayload(payload);
    if (tenant?._id) {
      processedLog.tenant = tenant._id;
    }
    let resultSummary = tenant ? `handled:${event}` : `unresolved_tenant:${event}`;

    // 3A. subscription.authenticated -> Mandate authorized
    if (event === 'subscription.authenticated' && tenant) {
      if (isStaleSubscriptionWebhook(tenant, subId)) {
        resultSummary = `ignored_stale_authenticated:${subId}`;
      } else {
        let authPayment = payment;
        if (authPayment?.id && authPayment.status === 'authorized') {
          try {
            const { client: razorpay } = await getRazorpayClientAndCreds();
            const cap = await razorpay.payments.capture(authPayment.id, authPayment.amount, authPayment.currency || 'INR').catch(() => null);
            if (cap?.id) authPayment = cap;
          } catch {}
        }
        tenant.isAutoPayEnabled = true;
        tenant.autoPayStatus = 'ACTIVE';
        tenant.autoPayRazorpayStatus = subEntity?.status || 'authenticated';
        if (subEntity?.charge_at || subEntity?.start_at) {
          tenant.autoPayNextDebitAt = new Date(Number(subEntity.charge_at || subEntity.start_at) * 1000);
        }
        if (subId) {
          tenant.razorpaySubscriptionId = subId;
          tenant.autoPayMandateId = tenant.autoPayMandateId || subId;
        }
        tenant.autoPayAuthorizedAt = tenant.autoPayAuthorizedAt || new Date();
        tenant.autoPayFailureReason = null;
        await tenant.save();

        if (tenant.currentSubscription?._id) {
          await Subscription.updateOne(
            { _id: tenant.currentSubscription._id },
            {
              $set: {
                isAutoPayEnabled: true,
                autoRenew: true,
                autopayStatus: 'ACTIVE',
                ...(subId ? { razorpaySubscriptionId: subId } : {}),
              },
            }
          );
        }

        if (authPayment?.id || subId) {
          const authPlanId = tenant.autoPayPlan || tenant.currentSubscription?.plan?._id || notes.planId || null;
          const authPlan = authPlanId ? await Plan.findById(authPlanId).lean() : null;
          if (authPayment?.id && authPlan) {
            await activateAutoPayMandateRecord({
              tenant,
              plan: authPlan,
              cleanPayId: authPayment.id,
              resolvedOrderId: authPayment.order_id || '',
              resolvedSubId: subId || tenant.razorpaySubscriptionId || '',
              paidAmountRupees: authPayment.amount ? Math.max(1, Math.round(Number(authPayment.amount) / 100)) : 1,
              resolvedMethod: formatPaymentMethodFromRazorpay(authPayment, 'UPI AutoPay'),
              verifiedVia: 'WEBHOOK',
              asyncEmail: true,
            });
          } else if (subId) {
            await PaymentRecord.updateMany(
              {
                tenant: tenant._id,
                type: 'AUTOPAY_VERIFICATION',
                status: 'PENDING',
                razorpaySubscriptionId: subId,
              },
              { $set: { status: 'SUCCESS', verifiedVia: 'WEBHOOK', notes: 'AutoPay Mandate Authenticated via Webhook' } }
            ).catch(() => {});
          }
        }

        await cache.del(`sub_overview_${tenant._id}`);
        await cache.del(`stats_${tenant._id}`);
        await invalidateTenantAuthCache(tenant._id, tenant.owner?._id || tenant.owner);
        resultSummary = `authenticated:${subId || tenant._id}`;
      }
    }

    // 3B. subscription.activated -> First subscription payment active / enable software access (or recover 1-step public signup)
    else if (
      event === 'subscription.activated' &&
      (tenant || (notes.type === 'PUBLIC_STORE_SIGNUP_AUTOPAY' && subId && payment?.id))
    ) {
      if (!tenant && notes.type === 'PUBLIC_STORE_SIGNUP_AUTOPAY' && subId && payment?.id) {
        let actPay = payment;
        if (actPay.status === 'authorized') {
          try {
            const { client: razorpay } = await getRazorpayClientAndCreds();
            const cap = await razorpay.payments.capture(actPay.id, actPay.amount, actPay.currency || 'INR').catch(() => null);
            if (cap?.id) actPay = cap;
            else {
              const refetched = await razorpay.payments.fetch(actPay.id).catch(() => null);
              if (refetched?.id) actPay = refetched;
            }
          } catch {}
        }
        if (!['authorized', 'created', 'failed'].includes(actPay?.status)) {
          const pubRes = await recoverPendingPublicPurchase({
            razorpayOrderId: actPay.order_id || '',
            razorpaySubscriptionId: subId,
            paymentId: actPay.id,
            paymentMethodLabel: formatPaymentMethodFromRazorpay(actPay, 'UPI AutoPay'),
            paymentCreatedAt: actPay.created_at ? new Date(Number(actPay.created_at) * 1000) : null,
            verifiedVia: 'WEBHOOK_RECOVERY',
            sourceLabel: 'Website Purchase (AutoPay Webhook Recovery)',
          });
          if (pubRes.tenantId) processedLog.tenant = pubRes.tenantId;
          resultSummary = pubRes.recovered
            ? `public_autopay_activated_recovered:${pubRes.tenantId}`
            : `public_autopay_activated_skipped:${pubRes.reason || 'done'}`;
        } else {
          resultSummary = `public_autopay_awaiting_capture:${actPay?.id || subId}`;
        }
      } else if (notes.type !== 'COMBINED_PLAN_AUTOPAY' && isStaleSubscriptionWebhook(tenant, subId)) {
        resultSummary = `ignored_stale_activated:${subId}`;
      } else {
        const userExplicitlyStopped =
          notes.type !== 'COMBINED_PLAN_AUTOPAY' &&
          !tenant.isAutoPayEnabled &&
          ['CANCELLED', 'REVOKED', 'PAUSED'].includes(tenant.autoPayStatus);
        let actPayment = payment;
        if (actPayment?.id && actPayment.status === 'authorized') {
          try {
            const { client: razorpay } = await getRazorpayClientAndCreds();
            const cap = await razorpay.payments.capture(actPayment.id, actPayment.amount, actPayment.currency || 'INR').catch(() => null);
            if (cap?.id) actPayment = cap;
            else {
              const refetched = await razorpay.payments.fetch(actPayment.id).catch(() => null);
              if (refetched?.id) actPayment = refetched;
            }
          } catch {}
        }

        let invoiceEntity = payload.invoice?.entity || null;
        if (actPayment?.id && !invoiceEntity && actPayment.invoice_id) {
          try {
            const { client: razorpay } = await getRazorpayClientAndCreds();
            invoiceEntity = await razorpay.invoices.fetch(actPayment.invoice_id).catch(() => null);
          } catch {}
        }
        const subPlanPrice = Number(tenant.autoPayAmount || tenant.currentSubscription?.plan?.price || 0);
        const isAddonInv = isAddonOnlyRazorpayInvoice(invoiceEntity, subPlanPrice);
        const isCycleCharge = Boolean(actPayment?.id && Number(subEntity?.paid_count || 0) >= 1 && !isAddonInv);

        if (isCycleCharge && !['authorized', 'created', 'failed'].includes(actPayment?.status)) {
          await processAutoPayRenewal({
            tenantId: tenant._id,
            subId: subId || tenant.razorpaySubscriptionId || null,
            paymentId: actPayment.id,
            orderId: actPayment.order_id || '',
            amountInPaise: actPayment.amount,
            planId: notes.planId || tenant.autoPayPlan || null,
            razorpayInvoiceId: invoiceEntity?.id || actPayment.invoice_id || '',
            rzpSubChargeAt: subEntity?.charge_at ? new Date(Number(subEntity.charge_at) * 1000) : null,
            paymentCreatedAt: actPayment?.created_at
              ? new Date(Number(actPayment.created_at) * 1000)
              : invoiceEntity?.paid_at
                ? new Date(Number(invoiceEntity.paid_at) * 1000)
                : null,
            source: 'WEBHOOK',
          });
        } else if (
          notes.type === 'COMBINED_PLAN_AUTOPAY' &&
          notes.planId &&
          actPayment?.id &&
          !['authorized', 'created', 'failed'].includes(actPayment?.status)
        ) {
          await activateOneTimeOrderSubscription({
            tenantId: tenant._id,
            planId: notes.planId,
            razorpayOrderId: actPayment.order_id || '',
            razorpayPaymentId: actPayment.id,
            verifiedVia: 'WEBHOOK',
            amountInPaise: actPayment.amount,
            paymentMethodLabel: formatPaymentMethodFromRazorpay(actPayment, 'UPI AutoPay'),
            enableAutoPaySubId: subId || tenant.razorpaySubscriptionId || '',
            enableAutoPayNextDebitAt: subEntity?.charge_at ? new Date(Number(subEntity.charge_at) * 1000) : null,
            asyncEmail: true,
          });
        } else {
          if (!userExplicitlyStopped) {
            if (tenant.status !== 'ACTIVE' || tenant.graceEndDate) {
              tenant.status = 'ACTIVE';
              tenant.graceEndDate = null;
            }
            tenant.isAutoPayEnabled = true;
            tenant.autoPayStatus = 'ACTIVE';
          }
          tenant.autoPayRazorpayStatus = subEntity?.status || 'active';
          if (subEntity?.charge_at) {
            tenant.autoPayNextDebitAt = new Date(Number(subEntity.charge_at) * 1000);
          }
          if (subId) tenant.razorpaySubscriptionId = subId;
          tenant.autoPayPaymentUrl = '';
          tenant.autoPayFailureReason = null;
          await tenant.save();

          if (tenant.currentSubscription?._id && !userExplicitlyStopped) {
            await Subscription.updateOne(
              { _id: tenant.currentSubscription._id },
              {
                $set: {
                  status: 'ACTIVE',
                  autoRenew: true,
                  isAutoPayEnabled: true,
                  autopayStatus: 'ACTIVE',
                  ...(subId ? { razorpaySubscriptionId: subId } : {}),
                },
              }
            );
          }

          if (actPayment?.id && !isCycleCharge) {
            const existingAuth = await PaymentRecord.findOne({
              razorpayPaymentId: actPayment.id,
              type: 'AUTOPAY_VERIFICATION',
              status: 'SUCCESS',
            })
              .select('_id')
              .lean();

            if (!existingAuth) {
              const authPlanId = notes.planId || tenant.autoPayPlan || tenant.currentSubscription?.plan?._id;
              const authPlan = authPlanId ? await Plan.findById(authPlanId).lean() : null;
              if (authPlan) {
                await activateAutoPayMandateRecord({
                  tenant,
                  plan: authPlan,
                  cleanPayId: actPayment.id,
                  resolvedOrderId: actPayment.order_id || '',
                  resolvedSubId: subId || tenant.razorpaySubscriptionId || '',
                  paidAmountRupees: actPayment.amount ? Math.max(1, Math.round(Number(actPayment.amount) / 100)) : 1,
                  resolvedMethod: formatPaymentMethodFromRazorpay(actPayment, 'UPI AutoPay'),
                  verifiedVia: 'WEBHOOK',
                  asyncEmail: true,
                });
              }
            }
          }
        }

        await cache.del(`sub_overview_${tenant._id}`);
        await cache.del(`stats_${tenant._id}`);
        await invalidateTenantAuthCache(tenant._id, tenant.owner?._id || tenant.owner);
        resultSummary = `activated:${subId || tenant._id}`;
      }
    }

    // 3C. subscription.pending -> Renewal payment failed & Razorpay retry in progress -> Notify retry (keep ACTIVE until halted)
    else if (event === 'subscription.pending' && tenant) {
      if (isStaleSubscriptionWebhook(tenant, subId)) {
        resultSummary = `ignored_stale_pending:${subId}`;
      } else {
        const curEnd = tenant.currentSubscription?.endDate ? new Date(tenant.currentSubscription.endDate) : null;
        const stillHasPaidPeriod = Boolean(curEnd && curEnd > new Date());
        const configuredGraceDays = Math.max(0, Number(tenant.currentSubscription?.graceDays ?? tenant.currentSubscription?.plan?.graceDays ?? 0));
        const graceEnd = configuredGraceDays > 0 ? computeGraceEndDate(curEnd || new Date(), null, configuredGraceDays) : null;
        const inExplicitGrace = Boolean(!stillHasPaidPeriod && graceEnd && new Date() <= new Date(graceEnd));
        const effectiveStatus = stillHasPaidPeriod ? 'ACTIVE' : inExplicitGrace ? 'GRACE' : 'EXPIRED';

        tenant.autoPayStatus = 'PAYMENT_FAILED';
        tenant.autoPayRazorpayStatus = subEntity?.status || 'pending';
        if (subEntity?.charge_at) {
          tenant.autoPayNextDebitAt = new Date(Number(subEntity.charge_at) * 1000);
        }
        tenant.graceEndDate = inExplicitGrace ? (tenant.graceEndDate || graceEnd) : null;
        if (subEntity?.short_url) tenant.autoPayPaymentUrl = subEntity.short_url;
        tenant.autoPayFailureReason = payment?.error_description || 'Renewal debit failed; Razorpay retry in progress.';
        tenant.status = effectiveStatus;
        await tenant.save();

        if (tenant.currentSubscription?._id) {
          await Subscription.updateOne(
            { _id: tenant.currentSubscription._id },
            {
              $set: {
                status: effectiveStatus,
                graceEndDate: tenant.graceEndDate,
                autopayStatus: 'PAYMENT_FAILED',
              },
            }
          );
        }

        if (paymentId) {
          await recordPaymentEvent({
            tenantId: tenant._id,
            planId: tenant.autoPayPlan || null,
            subscriptionId: null,
            businessName: tenant.businessName,
            ownerName: tenant.owner?.name || tenant.businessName,
            email: tenant.email || tenant.owner?.email || '',
            phone: tenant.phone || tenant.owner?.phone || '',
            type: 'AUTOPAY_RENEWAL',
            status: 'FAILED',
            amount: payment?.amount ? Number(payment.amount) / 100 : (tenant.autoPayAmount || 0),
            paymentMethod: tenant.autoPayMethod || 'UPI AutoPay',
            planName: tenant.autoPayPlanName || '',
            razorpayPaymentId: paymentId,
            razorpayOrderId: payment?.order_id || '',
            razorpaySubscriptionId: subId || '',
            verifiedVia: 'WEBHOOK_PENDING',
            notes: tenant.autoPayFailureReason,
            eventCreatedAt: payment?.created_at ? new Date(Number(payment.created_at) * 1000) : req.body?.created_at ? new Date(Number(req.body.created_at) * 1000) : null,
          });
        }

        await cache.del(`sub_overview_${tenant._id}`);
        await cache.del(`stats_${tenant._id}`);
        await invalidateTenantAuthCache(tenant._id, tenant.owner?._id || tenant.owner);

        const toEmail = tenant.email || tenant.owner?.email;
        if (toEmail) {
          const invRef = payload.invoice?.entity?.id || payment?.invoice_id || paymentId || getISTParts(new Date()).dateKey;
          await sendLifecycleEmailOnce({
            tenantId: tenant._id,
            alertKey: `PENDING_RETRY:${subId || tenant.razorpaySubscriptionId}:${invRef}`,
            toEmail,
            ownerName: tenant.owner?.name || tenant.businessName,
            businessName: tenant.businessName,
            type: 'PENDING_RETRY',
            planName: tenant.autoPayPlanName || tenant.currentSubscription?.plan?.name || '',
            endDate: tenant.currentSubscription?.endDate || null,
            graceEndDate: tenant.graceEndDate,
            mandateId: subId || tenant.autoPayMandateId,
            reason: tenant.autoPayFailureReason,
            paymentUrl: subEntity?.short_url || tenant.autoPayPaymentUrl || '',
          });
        }
        resultSummary = `pending_grace:${tenant._id}`;
      }
    }

    // 3D. subscription.halted -> All payment retries failed -> Read-Only mode + manual payment link
    else if (event === 'subscription.halted' && tenant) {
      if (isStaleSubscriptionWebhook(tenant, subId)) {
        resultSummary = `ignored_stale_halted:${subId}`;
      } else {
        const curEnd = tenant.currentSubscription?.endDate ? new Date(tenant.currentSubscription.endDate) : null;
        const stillHasPaidPeriod = Boolean(curEnd && curEnd > new Date());
        const configuredGraceDays = Math.max(0, Number(tenant.currentSubscription?.graceDays ?? tenant.currentSubscription?.plan?.graceDays ?? 0));
        const graceEnd = configuredGraceDays > 0 ? (tenant.graceEndDate || computeGraceEndDate(curEnd || new Date(), null, configuredGraceDays)) : null;
        const inGrace = Boolean(!stillHasPaidPeriod && graceEnd && new Date() <= new Date(graceEnd));

        tenant.isAutoPayEnabled = false;
        tenant.autoPayStatus = 'PAYMENT_FAILED';
        tenant.autoPayRazorpayStatus = subEntity?.status || 'halted';
        tenant.graceEndDate = graceEnd;
        tenant.status = stillHasPaidPeriod ? 'ACTIVE' : inGrace ? 'GRACE' : 'EXPIRED';
        if (subEntity?.short_url) tenant.autoPayPaymentUrl = subEntity.short_url;
        tenant.autoPayFailureReason = payment?.error_description || 'All AutoPay payment retries failed — Read-Only mode active';
        await tenant.save();

        if (tenant.currentSubscription?._id) {
          await Subscription.updateOne(
            { _id: tenant.currentSubscription._id },
            {
              $set: {
                status: inGrace ? 'HALTED' : stillHasPaidPeriod ? 'ACTIVE' : 'EXPIRED',
                graceEndDate: graceEnd,
                autoRenew: false,
                isAutoPayEnabled: false,
                autopayStatus: 'PAYMENT_FAILED',
              },
            }
          );
        }

        if (paymentId) {
          await recordPaymentEvent({
            tenantId: tenant._id,
            planId: tenant.autoPayPlan || null,
            subscriptionId: null,
            businessName: tenant.businessName,
            ownerName: tenant.owner?.name || tenant.businessName,
            email: tenant.email || tenant.owner?.email || '',
            phone: tenant.phone || tenant.owner?.phone || '',
            type: 'AUTOPAY_RENEWAL',
            status: 'FAILED',
            amount: payment?.amount ? Number(payment.amount) / 100 : (tenant.autoPayAmount || 0),
            paymentMethod: tenant.autoPayMethod || 'UPI AutoPay',
            planName: tenant.autoPayPlanName || '',
            razorpayPaymentId: paymentId,
            razorpayOrderId: payment?.order_id || '',
            razorpaySubscriptionId: subId || '',
            verifiedVia: 'WEBHOOK_HALTED',
            notes: tenant.autoPayFailureReason,
            eventCreatedAt: payment?.created_at ? new Date(Number(payment.created_at) * 1000) : req.body?.created_at ? new Date(Number(req.body.created_at) * 1000) : null,
          });
        }

        await cache.del(`sub_overview_${tenant._id}`);
        await cache.del(`stats_${tenant._id}`);
        await invalidateTenantAuthCache(tenant._id, tenant.owner?._id || tenant.owner);

        const toEmail = tenant.email || tenant.owner?.email;
        if (toEmail) {
          const invRef = payload.invoice?.entity?.id || paymentId || getISTParts(new Date()).dateKey;
          await sendLifecycleEmailOnce({
            tenantId: tenant._id,
            alertKey: `HALTED:${subId || tenant.razorpaySubscriptionId}:${invRef}`,
            toEmail,
            ownerName: tenant.owner?.name || tenant.businessName,
            businessName: tenant.businessName,
            type: 'HALTED',
            planName: tenant.autoPayPlanName || tenant.currentSubscription?.plan?.name || '',
            endDate: tenant.currentSubscription?.endDate || null,
            graceEndDate: graceEnd,
            mandateId: subId || tenant.autoPayMandateId,
            reason: tenant.autoPayFailureReason,
            paymentUrl: subEntity?.short_url || tenant.autoPayPaymentUrl || '',
          });
        }
        resultSummary = `halted_readonly:${tenant._id}`;
      }
    }

    // 3E. External Mandate Revocation / Subscription Cancelled -> Stop auto-renew, KEEP paid access till endDate
    else if (
      (event === 'mandate.revoked' || event === 'subscription.cancelled') &&
      tenant
    ) {
      if (isStaleSubscriptionWebhook(tenant, subId)) {
        resultSummary = `ignored_stale_cancel:${subId}`;
      } else {
        const cancelledFromDashboard =
          tenant.autoPayStatus === 'CANCELLED' || Boolean(tenant.currentSubscription?.cancelAtCycleEnd);
        const isExternalUpiRevoke = event === 'mandate.revoked' || !cancelledFromDashboard;
        const nextApStatus = isExternalUpiRevoke ? 'REVOKED' : 'CANCELLED';
        const curEnd = tenant.currentSubscription?.endDate ? new Date(tenant.currentSubscription.endDate) : null;
        const stillHasPaidPeriod = Boolean(curEnd && curEnd > new Date());

        tenant.isAutoPayEnabled = false;
        tenant.autoPayStatus = nextApStatus;
        tenant.autoPayRazorpayStatus = subEntity?.status || 'cancelled';
        tenant.autoPayFailureReason = isExternalUpiRevoke
          ? `Mandate revoked via UPI app (${event})`
          : `Cancelled from dashboard (${event})`;
        if (stillHasPaidPeriod && tenant.status === 'EXPIRED') {
          tenant.status = 'ACTIVE';
        }
        await tenant.save();

        const currentSubMatchesMandate =
          tenant.currentSubscription?._id &&
          (!subId ||
            !tenant.currentSubscription.razorpaySubscriptionId ||
            String(tenant.currentSubscription.razorpaySubscriptionId) === String(subId) ||
            tenant.currentSubscription.paymentMode === 'AUTOPAY');

        if (currentSubMatchesMandate) {
          await Subscription.updateOne(
            { _id: tenant.currentSubscription._id },
            {
              $set: {
                isAutoPayEnabled: false,
                autoRenew: false,
                autopayStatus: nextApStatus,
                cancelAtCycleEnd: true,
                status: stillHasPaidPeriod ? 'CANCELLED_AT_CYCLE_END' : 'EXPIRED',
              },
            }
          );
        }

        await cache.del(`sub_overview_${tenant._id}`);
        await cache.del(`stats_${tenant._id}`);
        await invalidateTenantAuthCache(tenant._id, tenant.owner?._id || tenant.owner);

        const toEmail = tenant.email || tenant.owner?.email;
        if (toEmail) {
          const cancelType = isExternalUpiRevoke ? 'MANDATE_REVOKED' : 'CANCELLED_AT_CYCLE_END';
          await sendLifecycleEmailOnce({
            tenantId: tenant._id,
            alertKey: `${cancelType}:${subId || tenant.autoPayMandateId}:${getISTParts(new Date()).dateKey}`,
            toEmail,
            ownerName: tenant.owner?.name || tenant.businessName,
            businessName: tenant.businessName,
            type: cancelType,
            planName: tenant.autoPayPlanName || tenant.currentSubscription?.plan?.name || '',
            endDate: curEnd,
            mandateId: tenant.autoPayMandateId || subId,
            reason: tenant.autoPayFailureReason,
          });
        }
        resultSummary = `cancelled_retain_paid:${tenant._id}`;
      }
    }

    // 3F. subscription.paused / mandate.paused / subscription.resumed -> Sync status & notify
    else if ((event === 'subscription.paused' || event === 'mandate.paused') && tenant) {
      if (isStaleSubscriptionWebhook(tenant, subId)) {
        resultSummary = `ignored_stale_paused:${subId}`;
      } else {
        tenant.isAutoPayEnabled = false;
        tenant.autoPayStatus = 'PAUSED';
        tenant.autoPayRazorpayStatus = subEntity?.status || 'paused';
        tenant.autoPayFailureReason = `Mandate paused via UPI app (${event})`;
        await tenant.save();

        if (tenant.currentSubscription?._id) {
          await Subscription.updateOne(
            { _id: tenant.currentSubscription._id },
            { $set: { autoRenew: false, isAutoPayEnabled: false, autopayStatus: 'PAUSED' } }
          );
        }

        await cache.del(`sub_overview_${tenant._id}`);
        await cache.del(`stats_${tenant._id}`);
        await invalidateTenantAuthCache(tenant._id, tenant.owner?._id || tenant.owner);

        const toEmail = tenant.email || tenant.owner?.email;
        if (toEmail) {
          await sendLifecycleEmailOnce({
            tenantId: tenant._id,
            alertKey: `PAUSED:${subId || tenant.autoPayMandateId}:${getISTParts(new Date()).dateKey}`,
            toEmail,
            ownerName: tenant.owner?.name || tenant.businessName,
            businessName: tenant.businessName,
            type: 'PAUSED',
            planName: tenant.autoPayPlanName || tenant.currentSubscription?.plan?.name || '',
            endDate: tenant.currentSubscription?.endDate || null,
            mandateId: subId || tenant.autoPayMandateId,
          });
        }
        resultSummary = `paused:${tenant._id}`;
      }
    }

    else if (event === 'subscription.resumed' && tenant) {
      if (isStaleSubscriptionWebhook(tenant, subId)) {
        resultSummary = `ignored_stale_resumed:${subId}`;
      } else {
        const curEnd = tenant.currentSubscription?.endDate ? new Date(tenant.currentSubscription.endDate) : null;
        const stillHasPaidPeriod = Boolean(curEnd && curEnd > new Date());
        tenant.isAutoPayEnabled = true;
        tenant.autoPayStatus = 'ACTIVE';
        tenant.autoPayRazorpayStatus = subEntity?.status || 'active';
        if (subEntity?.charge_at) {
          tenant.autoPayNextDebitAt = new Date(Number(subEntity.charge_at) * 1000);
        }
        tenant.autoPayFailureReason = null;
        if (subId) tenant.razorpaySubscriptionId = subId;
        tenant.autoPayPaymentUrl = '';
        await tenant.save();

        if (tenant.currentSubscription?._id) {
          await Subscription.updateOne(
            { _id: tenant.currentSubscription._id },
            { $set: { ...(stillHasPaidPeriod ? { status: 'ACTIVE' } : {}), autoRenew: true, isAutoPayEnabled: true, autopayStatus: 'ACTIVE' } }
          );
        }

        await cache.del(`sub_overview_${tenant._id}`);
        await cache.del(`stats_${tenant._id}`);
        await invalidateTenantAuthCache(tenant._id, tenant.owner?._id || tenant.owner);

        const toEmail = tenant.email || tenant.owner?.email;
        if (toEmail) {
          await sendLifecycleEmailOnce({
            tenantId: tenant._id,
            alertKey: `RESUMED:${subId || tenant.autoPayMandateId}:${getISTParts(new Date()).dateKey}`,
            toEmail,
            ownerName: tenant.owner?.name || tenant.businessName,
            businessName: tenant.businessName,
            type: 'RESUMED',
            planName: tenant.autoPayPlanName || tenant.currentSubscription?.plan?.name || '',
            endDate: tenant.currentSubscription?.endDate || null,
            mandateId: subId || tenant.autoPayMandateId,
          });
        }
        resultSummary = `resumed:${tenant._id}`;
      }
    }

    // 3G. Payment Failed (`payment.failed`) — Classify accurately; NEVER let delayed/abandoned checkout failures corrupt an active AutoPay mandate
    else if (event === 'payment.failed' && tenant) {
      const orderEntity = payload.order?.entity;
      let invoiceEntity = payload.invoice?.entity || null;
      if (!invoiceEntity && payment?.invoice_id && (subId || Number(notes.authAmount || 0) > 0)) {
        try {
          const { client: razorpay } = await getRazorpayClientAndCreds();
          invoiceEntity = await razorpay.invoices.fetch(payment.invoice_id).catch(() => null);
        } catch {}
      }
      const orderNotes = { ...notes, ...(orderEntity?.notes || {}), ...(invoiceEntity?.notes || {}) };
      const errDesc = payment?.error_description || payment?.error_reason || 'Payment attempt failed';
      const failedMethod = formatPaymentMethodFromRazorpay(payment, tenant.autoPayMethod || 'RAZORPAY');
      const failedAmount = payment?.amount ? Math.round(Number(payment.amount) / 100) : 0;
      const failedOrderId = payment?.order_id || orderEntity?.id || invoiceEntity?.order_id || '';
      const paymentCreatedAtMs = payment?.created_at ? Number(payment.created_at) * 1000 : Date.now();

      if (orderNotes.type === 'PUBLIC_STORE_SIGNUP') {
        resultSummary = 'ignored_public_signup_failed';
      } else if (orderNotes.type === 'ADMIN_PLAN_UPGRADE') {
        await recordPaymentEvent({
          tenantId: tenant._id,
          planId: orderNotes.planId || null,
          businessName: tenant.businessName,
          ownerName: tenant.owner?.name || tenant.businessName,
          email: tenant.email || tenant.owner?.email || '',
          phone: tenant.phone || tenant.owner?.phone || '',
          type: 'PLAN_PURCHASE',
          status: 'FAILED',
          amount: failedAmount,
          paymentMethod: failedMethod,
          planName: orderNotes.planName || tenant.currentSubscription?.plan?.name || 'Plan Purchase',
          razorpayPaymentId: paymentId || '',
          razorpayOrderId: failedOrderId,
          verifiedVia: 'WEBHOOK',
          notes: errDesc,
        });
        await cache.del(`sub_overview_${tenant._id}`);
        resultSummary = `plan_purchase_failed:${paymentId}`;
      } else if (orderNotes.packId || ['SMS', 'WHATSAPP'].includes(orderNotes.type)) {
        await recordPaymentEvent({
          tenantId: tenant._id,
          businessName: tenant.businessName,
          ownerName: tenant.owner?.name || tenant.businessName,
          email: tenant.email || tenant.owner?.email || '',
          phone: tenant.phone || tenant.owner?.phone || '',
          type: 'BOOSTER_RECHARGE',
          status: 'FAILED',
          amount: failedAmount,
          paymentMethod: failedMethod,
          planName: orderNotes.type ? `${orderNotes.type} Booster Pack` : 'Booster Pack',
          razorpayPaymentId: paymentId || '',
          razorpayOrderId: failedOrderId,
          verifiedVia: 'WEBHOOK',
          notes: errDesc,
        });
        await cache.del(`sub_overview_${tenant._id}`);
        resultSummary = `booster_failed:${paymentId}`;
      } else {
        const effectiveSubId = subId || orderNotes.subscriptionId || '';
        const isExplicitMandateOrder = orderNotes.type === 'UPI_AUTOPAY_MANDATE';
        const isAddonInv = isAddonOnlyRazorpayInvoice(invoiceEntity, tenant.autoPayAmount || 0);
        const isInitialAuthAttempt =
          isExplicitMandateOrder ||
          isAddonInv ||
          (Number(orderNotes.authAmount || 0) > 0 &&
            Number(payment?.amount) === Math.round(Number(orderNotes.authAmount) * 100) &&
            !invoiceEntity?.billing_start &&
            (!subEntity || (Number(subEntity.paid_count || 0) === 0 && !['active', 'pending', 'halted'].includes(subEntity.status))));

        const isOlderThanActiveMandate = Boolean(
          tenant.isAutoPayEnabled &&
            tenant.autoPayStatus === 'ACTIVE' &&
            tenant.autoPayAuthorizedAt &&
            paymentCreatedAtMs < new Date(tenant.autoPayAuthorizedAt).getTime()
        );
        const isForDifferentSub = isStaleSubscriptionWebhook(tenant, effectiveSubId);

        const isCurrentSubscriptionRenewalFailure =
          !isInitialAuthAttempt &&
          !isForDifferentSub &&
          !isOlderThanActiveMandate &&
          Boolean(effectiveSubId && tenant.razorpaySubscriptionId && String(effectiveSubId) === String(tenant.razorpaySubscriptionId));

        await recordPaymentEvent({
          tenantId: tenant._id,
          planId: orderNotes.planId || tenant.autoPayPlan || null,
          subscriptionId: null,
          businessName: tenant.businessName,
          ownerName: tenant.owner?.name || tenant.businessName,
          email: tenant.email || tenant.owner?.email || '',
          phone: tenant.phone || tenant.owner?.phone || '',
          type: isInitialAuthAttempt ? 'AUTOPAY_VERIFICATION' : 'AUTOPAY_RENEWAL',
          status: 'FAILED',
          amount: failedAmount || (isInitialAuthAttempt ? 1 : (tenant.autoPayAmount || 0)),
          paymentMethod: failedMethod,
          planName: orderNotes.planName || tenant.autoPayPlanName || '',
          cycleLabel: orderNotes.cycle || tenant.autoPayCycle || '',
          razorpayPaymentId: paymentId || '',
          razorpayOrderId: failedOrderId,
          razorpaySubscriptionId: effectiveSubId,
          verifiedVia: 'WEBHOOK',
          notes: errDesc,
          eventCreatedAt: payment?.created_at ? new Date(Number(payment.created_at) * 1000) : null,
        });

        if (isCurrentSubscriptionRenewalFailure) {
          tenant.autoPayStatus = 'PAYMENT_FAILED';
          tenant.autoPayFailureReason = errDesc || 'Payment debit failed on due date';
          const configuredGraceDays = Math.max(0, Number(tenant.currentSubscription?.graceDays ?? tenant.currentSubscription?.plan?.graceDays ?? 0));
          if (configuredGraceDays > 0 && !tenant.graceEndDate && tenant.currentSubscription?.endDate && new Date(tenant.currentSubscription.endDate) <= new Date()) {
            tenant.graceEndDate = computeGraceEndDate(tenant.currentSubscription.endDate, null, configuredGraceDays);
          }
          await tenant.save();

          await invalidateTenantAuthCache(tenant._id, tenant.owner?._id || tenant.owner);

          const toEmail = tenant.email || tenant.owner?.email;
          if (toEmail) {
            const invRef = invoiceEntity?.id || payment?.invoice_id || paymentId || getISTParts(new Date()).dateKey;
            await sendLifecycleEmailOnce({
              tenantId: tenant._id,
              alertKey: `PENDING_RETRY:${effectiveSubId || tenant.razorpaySubscriptionId}:${invRef}`,
              toEmail,
              ownerName: tenant.owner?.name || tenant.businessName,
              businessName: tenant.businessName,
              type: 'PENDING_RETRY',
              planName: tenant.autoPayPlanName || tenant.currentSubscription?.plan?.name || '',
              endDate: tenant.currentSubscription?.endDate || null,
              graceEndDate: tenant.graceEndDate || null,
              mandateId: effectiveSubId || tenant.autoPayMandateId,
              reason: tenant.autoPayFailureReason,
            });
          }
          resultSummary = `autopay_renewal_failed:${paymentId}`;
        } else {
          resultSummary = `non_active_payment_failed_logged:${paymentId}`;
        }

        await cache.del(`sub_overview_${tenant._id}`);
        await cache.del(`stats_${tenant._id}`);
      }
    }

    // 3H. Payment Authorized / Captured / Order Paid / Subscription Charged / Invoice Paid
    else if (
      event === 'payment.authorized' ||
      event === 'payment.captured' ||
      event === 'order.paid' ||
      event === 'subscription.charged' ||
      event === 'invoice.paid'
    ) {
      const orderEntity = payload.order?.entity;
      let paymentEntity = payment;
      if (paymentEntity?.id && paymentEntity.status === 'authorized') {
        try {
          const { client: razorpay } = await getRazorpayClientAndCreds();
          const captured = await razorpay.payments
            .capture(paymentEntity.id, paymentEntity.amount, paymentEntity.currency || 'INR')
            .catch(() => null);
          if (captured?.id) {
            paymentEntity = captured;
          } else {
            const refetched = await razorpay.payments.fetch(paymentEntity.id).catch(() => null);
            if (refetched?.id) paymentEntity = refetched;
          }
        } catch {}
      }
      if (paymentEntity?.id && ['authorized', 'created', 'failed'].includes(paymentEntity.status)) {
        // Payment is not yet captured; do NOT grant final SUCCESS access yet
        resultSummary = `awaiting_capture:${paymentEntity.id}:${paymentEntity.status}`;
      } else {
      let invoiceEntity = payload.invoice?.entity || null;
      if (!invoiceEntity && paymentEntity?.invoice_id && (event === 'payment.authorized' || event === 'payment.captured' || event === 'order.paid')) {
        try {
          const { client: razorpay } = await getRazorpayClientAndCreds();
          invoiceEntity = await razorpay.invoices.fetch(paymentEntity.invoice_id).catch(() => null);
        } catch {}
      }
      const effectiveOrderId = paymentEntity?.order_id || orderEntity?.id || invoiceEntity?.order_id || '';
      const orderNotes = { ...notes, ...(orderEntity?.notes || {}), ...(invoiceEntity?.notes || {}) };
      const effectivePaymentId = paymentEntity?.id || invoiceEntity?.payment_id || '';
      const effectiveAmount = paymentEntity?.amount ?? invoiceEntity?.amount_paid ?? invoiceEntity?.amount ?? null;
      const methodLabel = formatPaymentMethodFromRazorpay(paymentEntity, 'RAZORPAY');
      const rzpEventCreatedAt = paymentEntity?.created_at
        ? new Date(Number(paymentEntity.created_at) * 1000)
        : invoiceEntity?.paid_at
          ? new Date(Number(invoiceEntity.paid_at) * 1000)
          : req.body?.created_at
            ? new Date(Number(req.body.created_at) * 1000)
            : null;

      const isAddonOnlyInvoice = isAddonOnlyRazorpayInvoice(invoiceEntity, tenant?.autoPayAmount || 0);
      const isAlreadyAuthCharge =
        effectivePaymentId &&
        Boolean(
          await PaymentRecord.findOne({
            razorpayPaymentId: effectivePaymentId,
            type: 'AUTOPAY_VERIFICATION',
            status: 'SUCCESS',
          })
            .select('_id')
            .lean()
        );
      const isInitialVerificationCharge =
        event !== 'subscription.charged' &&
        orderNotes.type !== 'COMBINED_PLAN_AUTOPAY' &&
        orderNotes.type !== 'PUBLIC_STORE_SIGNUP_AUTOPAY' &&
        (orderNotes.type === 'UPI_AUTOPAY_MANDATE' ||
          isAddonOnlyInvoice ||
          isAlreadyAuthCharge ||
          (Number(orderNotes.authAmount || 0) > 0 &&
            Number(effectiveAmount) === Math.round(Number(orderNotes.authAmount) * 100) &&
            !payment?.invoice_id &&
            !invoiceEntity &&
            subEntity?.status !== 'active'));

      const resolvedSubForPayment =
        subId || paymentEntity?.subscription_id || invoiceEntity?.subscription_id || orderNotes.subscriptionId || '';

      if (
        orderNotes.type === 'COMBINED_PLAN_AUTOPAY' &&
        (orderNotes.tenantId || tenant?._id) &&
        orderNotes.planId &&
        effectivePaymentId
      ) {
        const combTenantId = orderNotes.tenantId || tenant._id;
        const actRes = await activateOneTimeOrderSubscription({
          tenantId: combTenantId,
          planId: orderNotes.planId,
          razorpayOrderId: effectiveOrderId,
          razorpayPaymentId: effectivePaymentId,
          verifiedVia: 'WEBHOOK',
          amountInPaise: effectiveAmount,
          paymentMethodLabel: methodLabel,
          enableAutoPaySubId: resolvedSubForPayment,
          enableAutoPayNextDebitAt: subEntity?.charge_at ? new Date(Number(subEntity.charge_at) * 1000) : null,
          asyncEmail: true,
        });
        resultSummary = actRes.activated
          ? `combined_autopay_activated:${effectivePaymentId}`
          : `combined_autopay_already_processed:${effectivePaymentId}`;
      } else if (
        orderNotes.type === 'PUBLIC_STORE_SIGNUP_AUTOPAY' &&
        (resolvedSubForPayment || effectiveOrderId) &&
        effectivePaymentId
      ) {
        const pubRes = await recoverPendingPublicPurchase({
          razorpayOrderId: effectiveOrderId,
          razorpaySubscriptionId: resolvedSubForPayment,
          paymentId: effectivePaymentId,
          paymentMethodLabel: methodLabel,
          paymentCreatedAt: rzpEventCreatedAt,
          verifiedVia: 'WEBHOOK_RECOVERY',
          sourceLabel: 'Website Purchase (AutoPay Webhook Recovery)',
        });
        if (pubRes.tenantId) {
          processedLog.tenant = pubRes.tenantId;
        }
        resultSummary = pubRes.recovered
          ? `public_autopay_signup_recovered:${pubRes.tenantId}`
          : pubRes.alreadyProcessed
            ? 'public_autopay_signup_already_provisioned'
            : `public_autopay_signup_skipped:${pubRes.reason || 'not_found'}`;
      } else if (isInitialVerificationCharge) {
        if ((orderNotes.tenantId || tenant?._id) && (orderNotes.planId || tenant?.currentSubscription?.plan?._id) && effectivePaymentId && !isAlreadyAuthCharge) {
          const authTenant = tenant || (await Tenant.findById(orderNotes.tenantId).populate('owner', 'name email phone').populate('currentSubscription'));
          const authPlanId = orderNotes.planId || authTenant?.currentSubscription?.plan?._id || authTenant?.autoPayPlan;
          const authPlan = authPlanId ? await Plan.findById(authPlanId).lean() : null;
          if (authTenant && authPlan) {
            const resolvedSubFromInv = subId || invoiceEntity?.subscription_id || orderNotes.subscriptionId || '';
            await activateAutoPayMandateRecord({
              tenant: authTenant,
              plan: authPlan,
              cleanPayId: effectivePaymentId,
              resolvedOrderId: effectiveOrderId,
              resolvedSubId: resolvedSubFromInv,
              paidAmountRupees: effectiveAmount ? Math.max(1, Math.round(Number(effectiveAmount) / 100)) : 1,
              resolvedMethod: methodLabel,
              verifiedVia: 'WEBHOOK',
              asyncEmail: true,
            });
          }
        }
        resultSummary = 'ignored_initial_1rs_verification';
      } else if (orderNotes.packId && orderNotes.tenantId && effectivePaymentId) {
        const boosterRes = await fulfillAddOnOrder({
          tenantId: orderNotes.tenantId,
          packId: orderNotes.packId,
          razorpayOrderId: effectiveOrderId,
          razorpayPaymentId: effectivePaymentId,
          verifiedVia: 'WEBHOOK',
          amountInPaise: effectiveAmount,
          paymentMethodLabel: methodLabel,
          asyncEmail: true,
        });
        resultSummary = boosterRes.fulfilled
          ? `booster_recovered:${effectivePaymentId}`
          : `booster_already_processed:${effectivePaymentId}`;
      } else if (orderNotes.type === 'ADMIN_PLAN_UPGRADE' && orderNotes.tenantId && orderNotes.planId && effectivePaymentId) {
        // Recover one-time Admin Plan Purchase if user closed browser before verify-payment callback
        const actRes = await activateOneTimeOrderSubscription({
          tenantId: orderNotes.tenantId,
          planId: orderNotes.planId,
          razorpayOrderId: effectiveOrderId,
          razorpayPaymentId: effectivePaymentId,
          verifiedVia: 'WEBHOOK',
          amountInPaise: effectiveAmount,
          paymentMethodLabel: methodLabel,
          asyncEmail: true,
        });
        resultSummary = actRes.activated
          ? `order_recovered_activated:${effectivePaymentId}`
          : `order_already_processed:${effectivePaymentId}`;
      } else if (orderNotes.type === 'PUBLIC_STORE_SIGNUP' && effectiveOrderId && effectivePaymentId) {
        // Recover Website self-serve signup if user closed browser mid-payment
        const pubRes = await recoverPendingPublicPurchase({
          razorpayOrderId: effectiveOrderId,
          paymentId: effectivePaymentId,
          paymentMethodLabel: methodLabel,
          paymentCreatedAt: rzpEventCreatedAt,
          verifiedVia: 'WEBHOOK_RECOVERY',
          sourceLabel: 'Website Purchase (Webhook Recovery)',
        });
        if (pubRes.tenantId) {
          processedLog.tenant = pubRes.tenantId;
        }
        resultSummary = pubRes.recovered
          ? `public_signup_recovered:${pubRes.tenantId}`
          : pubRes.alreadyProcessed
            ? 'public_signup_already_provisioned'
            : `public_signup_skipped:${pubRes.reason || 'not_found'}`;
      } else if (
        (orderNotes.type === 'AUTOPAY_RENEWAL' ||
          event === 'subscription.charged' ||
          event === 'invoice.paid' ||
          Boolean(subId) ||
          Boolean(paymentEntity?.invoice_id)) &&
        effectivePaymentId
      ) {
        const result = await processAutoPayRenewal({
          tenantId: orderNotes.tenantId || tenant?._id || null,
          subId: subId || tenant?.razorpaySubscriptionId || null,
          paymentId: effectivePaymentId,
          orderId: effectiveOrderId,
          amountInPaise: effectiveAmount,
          planId: orderNotes.planId || null,
          razorpayInvoiceId: invoiceEntity?.id || paymentEntity?.invoice_id || '',
          rzpSubChargeAt: subEntity?.charge_at ? new Date(Number(subEntity.charge_at) * 1000) : null,
          paymentCreatedAt: rzpEventCreatedAt,
          source: 'WEBHOOK',
        });
        resultSummary = result.renewed
          ? `renewed:${effectivePaymentId}`
          : `renewal_skipped:${result.reason}`;
      }
      }
    }

    // 3I. Refund Created / Processed -> Annotate PaymentRecord cleanly so refunds remain visible
    else if ((event === 'refund.created' || event === 'refund.processed') && payload.refund?.entity) {
      const refEnt = payload.refund.entity;
      if (refEnt.payment_id) {
        const pr = await PaymentRecord.findOne({ razorpayPaymentId: refEnt.payment_id }).lean();
        if (pr) {
          const rrnPart = refEnt.acquirer_data?.rrn ? ` | RRN: ${refEnt.acquirer_data.rrn}` : '';
          const noteSuffix = `Refund ${event === 'refund.processed' ? 'Processed' : 'Initiated'} (${refEnt.id}${rrnPart})`;
          const nextNotes = pr.notes && pr.notes.includes(refEnt.id) ? pr.notes : [pr.notes, noteSuffix].filter(Boolean).join(' | ');
          await PaymentRecord.updateOne({ _id: pr._id }, { $set: { notes: nextNotes } }).catch(() => {});
          if (pr.tenant) {
            await cache.del(`sub_overview_${pr.tenant}`);
          }
        }
      }
      resultSummary = `refund_logged:${refEnt.id || event}`;
    }

    if (processedLog) {
      processedLog.status = 'PROCESSED';
      processedLog.resultSummary = resultSummary;
      processedLog.processedAt = new Date();
      await processedLog.save().catch(() => {});
    }

    return res.status(200).json({ status: 'ok', eventId, result: resultSummary });
  } catch (error) {
    console.error('[Razorpay Webhook Error]:', error);
    if (processedLog) {
      processedLog.status = 'FAILED';
      processedLog.error = error.message || 'Webhook processing error';
      await processedLog.save().catch(() => {});
    }
    return res.status(500).json({ error: error.message });
  }
};

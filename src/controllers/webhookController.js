const crypto = require('crypto');
const Tenant = require('../models/Tenant');
const Subscription = require('../models/Subscription');
const Plan = require('../models/Plan');
const { calculateSubscriptionDates } = require('../utils/duration');
const { applyPlanQuota } = require('../utils/quotaHelper');
const cache = require('../utils/cache');
const { invalidateTenantAuthCache } = require('../middleware/auth');
const { sendAutoPayStatusEmail, sendSubscriptionEventEmail } = require('../utils/emailService');
const { recordPaymentEvent } = require('../utils/paymentRecorder');

exports.handleRazorpayWebhook = async (req, res) => {
  try {
    // Verify webhook signature when RAZORPAY_WEBHOOK_SECRET is configured
    const webhookSecret = (process.env.RAZORPAY_WEBHOOK_SECRET || '').trim();
    const signature = req.headers['x-razorpay-signature'];
    if (webhookSecret) {
      if (!signature) {
        return res.status(401).json({ success: false, error: 'Missing webhook signature' });
      }
      const expected = crypto
        .createHmac('sha256', webhookSecret)
        .update(JSON.stringify(req.body))
        .digest('hex');
      if (expected !== signature) {
        return res.status(401).json({ success: false, error: 'Invalid webhook signature' });
      }
    }

    const event = req.body.event;
    const payload = req.body.payload;

    console.log(`[Razorpay Webhook] Received event: ${event}`);

    if (!payload) {
      return res.status(200).json({ status: 'ignored_no_payload' });
    }

    // 1. Mandate Revocation / Cancellation from Bank or UPI App (Google Pay / PhonePe / Paytm)
    if (
      event === 'mandate.revoked' ||
      event === 'mandate.paused' ||
      event === 'subscription.cancelled' ||
      event === 'subscription.paused' ||
      event === 'subscription.halted'
    ) {
      const paymentEntity = payload.payment?.entity;
      const subEntity = payload.subscription?.entity;
      const paymentId = paymentEntity?.id;
      const subId = subEntity?.id;

      // Find tenant matching this mandate ID or Razorpay Subscription ID
      const query = {
        $or: [
          ...(paymentId ? [{ autoPayMandateId: paymentId }] : []),
          ...(subId ? [{ autoPayMandateId: subId }, { razorpaySubscriptionId: subId }] : []),
        ],
      };

      if (query.$or.length > 0) {
        const tenant = await Tenant.findOne(query);
        if (tenant) {
          tenant.isAutoPayEnabled = false;
          tenant.autoPayStatus = 'CANCELLED';
          tenant.razorpaySubscriptionId = null;
          tenant.autoPayFailureReason = `Mandate cancelled or revoked on UPI / Bank platform (${event})`;
          await tenant.save();

          await recordPaymentEvent({
            tenantId: tenant._id,
            planId: plan._id,
            subscriptionId: newSub._id,
            businessName: tenant.businessName,
            ownerName: tenant.businessName,
            email: tenant.email || '',
            phone: tenant.phone || '',
            type: 'AUTOPAY_RENEWAL',
            status: 'SUCCESS',
            amount: plan.price,
            paymentMethod: 'UPI AutoPay',
            planName: plan.name,
            razorpayPaymentId: payment.id,
            razorpayOrderId: payment.order_id || '',
            razorpaySubscriptionId: subId || '',
            verifiedVia: 'WEBHOOK',
            notes: `AutoPay Recurring Debit (${plan.name})`,
          });

          if (tenant.currentSubscription) {
            await Subscription.findByIdAndUpdate(tenant.currentSubscription, {
              isAutoPayEnabled: false,
            });
          }

          await cache.del(`sub_overview_${tenant._id}`);
          await cache.del(`stats_${tenant._id}`);
          await invalidateTenantAuthCache(tenant._id, tenant.owner);
          if (tenant.email) {
            sendAutoPayStatusEmail({
              toEmail: tenant.email,
              ownerName: tenant.businessName,
              businessName: tenant.businessName,
              status: 'CANCELLED',
              mandateId: tenant.autoPayMandateId,
              method: tenant.autoPayMethod,
              reason: tenant.autoPayFailureReason,
            }).catch(() => {});
          }
          console.log(`[Webhook] AutoPay mandate cancelled for store: ${tenant.businessName}`);
        }
      }
    }

    // 2. AutoPay Payment Failed on Expiry
    if (event === 'payment.failed') {
      const payment = payload.payment?.entity;
      const subEntity = payload.subscription?.entity;
      const paymentId = payment?.id;
      const subId = subEntity?.id;
      const subNotes = subEntity?.notes || {};
      const notes = { ...subNotes, ...(payment?.notes || {}) };
      const tenantId = notes.tenantId;

      const tenant = tenantId
        ? await Tenant.findById(tenantId)
        : await Tenant.findOne({
            $or: [
              ...(paymentId ? [{ autoPayMandateId: paymentId }] : []),
              ...(subId ? [{ razorpaySubscriptionId: subId }, { autoPayMandateId: subId }] : []),
            ],
          });

      if (tenant) {
        tenant.autoPayStatus = 'PAYMENT_FAILED';
        tenant.autoPayFailureReason = payment?.error_description || 'Payment debit failed on due date';
        await tenant.save();

        await recordPaymentEvent({
          tenantId: tenant._id,
          planId: tenant.autoPayPlan || null,
          businessName: tenant.businessName,
          ownerName: tenant.businessName,
          email: tenant.email || '',
          phone: tenant.phone || '',
          type: 'AUTOPAY_RENEWAL',
          status: 'FAILED',
          amount: payment?.amount ? Number(payment.amount) / 100 : (tenant.autoPayAmount || 0),
          paymentMethod: tenant.autoPayMethod || 'UPI AutoPay',
          planName: tenant.autoPayPlanName || '',
          cycleLabel: tenant.autoPayCycle || '',
          razorpayPaymentId: paymentId || '',
          razorpayOrderId: payment?.order_id || '',
          razorpaySubscriptionId: subId || '',
          verifiedVia: 'WEBHOOK',
          notes: tenant.autoPayFailureReason,
        });
        await cache.del(`sub_overview_${tenant._id}`);
        await cache.del(`stats_${tenant._id}`);
        await invalidateTenantAuthCache(tenant._id, tenant.owner);
        if (tenant.email) {
          sendAutoPayStatusEmail({
            toEmail: tenant.email,
            ownerName: tenant.businessName,
            businessName: tenant.businessName,
            status: 'PAYMENT_FAILED',
            mandateId: tenant.autoPayMandateId,
            method: tenant.autoPayMethod,
            reason: tenant.autoPayFailureReason,
          }).catch(() => {});
        }
        console.log(`[Webhook] Payment failed for store: ${tenant.businessName}. Subscription will NOT be renewed!`);
      }
    }

    // 3. Payment Captured / Paid / Subscription Charged (Recurring Renewal)
    if (event === 'payment.captured' || event === 'order.paid' || event === 'subscription.charged') {
      const payment = payload.payment?.entity;
      const subEntity = payload.subscription?.entity;
      const subId = subEntity?.id;
      const subNotes = subEntity?.notes || {};
      const notes = { ...subNotes, ...(payment?.notes || {}) };
      const isInitialVerificationCharge =
        event !== 'subscription.charged' &&
        (notes.type === 'UPI_AUTOPAY_MANDATE' ||
          (notes.authAmount === '1' && Number(payment?.amount) === 100 && subEntity?.status !== 'active'));
      const isRenewalEvent =
        !isInitialVerificationCharge &&
        (notes.type === 'AUTOPAY_RENEWAL' || event === 'subscription.charged');

      if (isRenewalEvent && payment?.id) {
        // Idempotency guard so webhook retries never stack double days
        const alreadyRecorded = await Subscription.findOne({ transactionRef: payment.id }).lean();
        if (alreadyRecorded) {
          return res.status(200).json({ status: 'already_processed' });
        }

        const tenant = notes.tenantId
          ? await Tenant.findById(notes.tenantId).populate('currentSubscription')
          : subId
            ? await Tenant.findOne({ razorpaySubscriptionId: subId }).populate('currentSubscription')
            : null;
        const resolvedPlanId = notes.planId || tenant?.autoPayPlan;
        const plan = resolvedPlanId ? await Plan.findById(resolvedPlanId) : null;

        if (tenant && plan) {
          // Strict cancellation rule: do not auto-extend if admin cancelled AutoPay
          if (!tenant.isAutoPayEnabled && tenant.autoPayStatus === 'CANCELLED') {
            return res.status(200).json({ status: 'ignored_mandate_cancelled' });
          }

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

          const newSub = await Subscription.create({
            tenant: tenant._id,
            plan: plan._id,
            startDate: now,
            endDate,
            status: 'ACTIVE',
            paymentStatus: 'PAID',
            amountPaid: plan.price,
            planDays: durationDays,
            paymentMethod: 'UPI',
            isAutoPayEnabled: true,
            autoPayMandateId: tenant.autoPayMandateId || payment.id,
            transactionRef: payment.id,
            notes: `AutoPay Recurring Debit: ${payment.id} on ${now.toLocaleDateString('en-IN')}`,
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
            ownerName: tenant.businessName,
            email: tenant.email || '',
            phone: tenant.phone || '',
            type: 'AUTOPAY_RENEWAL',
            status: 'SUCCESS',
            amount: plan.price,
            paymentMethod: 'UPI AutoPay',
            planName: plan.name,
            razorpayPaymentId: payment.id,
            razorpayOrderId: payment.order_id || '',
            razorpaySubscriptionId: subId || '',
            verifiedVia: 'WEBHOOK',
            notes: `AutoPay Recurring Debit (${plan.name})`,
          });

          // Apply plan quotas while preserving lifetime booster credits
          await applyPlanQuota(tenant._id, plan);
          await cache.del(`sub_overview_${tenant._id}`);
          await cache.del(`stats_${tenant._id}`);
          await invalidateTenantAuthCache(tenant._id, tenant.owner);
          if (tenant.email) {
            sendSubscriptionEventEmail({
              toEmail: tenant.email,
              ownerName: tenant.businessName,
              businessName: tenant.businessName,
              eventTitle: 'AutoPay Subscription Renewed',
              summaryText: `Aapke UPI AutoPay mandate ke zariye ${plan.name} ka auto-renewal successfully complete ho gaya hai.`,
              planName: plan.name,
              amountPaid: plan.price,
              endDate,
              paymentMethod: 'UPI AutoPay',
              paymentRef: payment.id,
              notifySuperAdmin: true,
            }).catch(() => {});
          }
          console.log(`[Webhook] Subscription successfully auto-renewed for: ${tenant.businessName}`);
        }
      }
    }

    return res.status(200).json({ status: 'ok' });
  } catch (error) {
    console.error('[Razorpay Webhook Error]:', error);
    return res.status(500).json({ error: error.message });
  }
};

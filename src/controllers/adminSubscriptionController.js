const crypto = require('crypto');
const mongoose = require('mongoose');
const Tenant = require('../models/Tenant');
const Plan = require('../models/Plan');
const Subscription = require('../models/Subscription');
const GlobalSetting = require('../models/GlobalSetting');
const AddOnPack = require('../models/AddOnPack');
const AddOnOrder = require('../models/AddOnOrder');
const cache = require('../utils/cache');
const { creditBoosterQuota, applyPlanQuota } = require('../utils/quotaHelper');
const { resolveRazorpayCredentials, getRazorpayClientAndCreds } = require('../utils/razorpayHelper');
const { invalidateTenantAuthCache } = require('../middleware/auth');
const { sendSubscriptionEventEmail, sendAutoPayStatusEmail } = require('../utils/emailService');
const { recordPaymentEvent } = require('../utils/paymentRecorder');
const { reconcileTenantAutoPayFromRazorpay } = require('../utils/autoPayRenewalHelper');

// Calculate end date based on duration type and value
function calculateEndDate(baseDate, durationType, durationValue = 1) {
  const end = new Date(baseDate);
  const val = Number(durationValue) || 1;

  switch (durationType) {
    case 'MINUTES':
      end.setMinutes(end.getMinutes() + val);
      break;
    case 'DAILY':
      end.setDate(end.getDate() + val);
      break;
    case 'WEEKLY':
      end.setDate(end.getDate() + val * 7);
      break;
    case 'MONTHLY':
      end.setMonth(end.getMonth() + val);
      break;
    case 'YEARLY':
      end.setFullYear(end.getFullYear() + val);
      break;
    case 'CUSTOM_DAYS':
      end.setDate(end.getDate() + val);
      break;
    case 'LIFETIME':
      end.setFullYear(end.getFullYear() + 100);
      break;
    default:
      end.setMonth(end.getMonth() + 1);
  }
  return end;
}

// Calculate stacked dates: If current subscription/trial has remaining days (e.g. 3 days left),
// the new plan's duration is stacked on top of the remaining days (e.g. 3 days + 1 Month = 33 days)
function calculateStackedDates(currentSub, plan) {
  const now = new Date();
  let baseDate = now;
  let stackedPreviousDays = 0;

  if (
    plan.durationType !== 'MINUTES' &&
    currentSub &&
    currentSub.endDate &&
    new Date(currentSub.endDate) > now &&
    (currentSub.status === 'ACTIVE' || currentSub.status === 'TRIAL')
  ) {
    baseDate = new Date(currentSub.endDate);
    stackedPreviousDays = Math.ceil((new Date(currentSub.endDate).getTime() - now.getTime()) / (1000 * 60 * 60 * 24));
  }

  const endDate = calculateEndDate(baseDate, plan.durationType, plan.durationValue);
  const planDays = Math.max(0, Math.round((endDate.getTime() - baseDate.getTime()) / (1000 * 60 * 60 * 24)));

  return { startDate: now, endDate, baseDate, stackedPreviousDays, planDays };
}

function formatCycleLabel(durationType, durationValue = 1) {
  const val = Math.max(1, Number(durationValue) || 1);
  switch (durationType) {
    case 'MINUTES':
      return val === 1 ? 'Every Minute' : `Every ${val} Minutes`;
    case 'DAILY':
      return val === 1 ? 'Every Day' : `Every ${val} Days`;
    case 'WEEKLY':
      return val === 1 ? 'Every Week' : `Every ${val} Weeks`;
    case 'MONTHLY':
      return val === 1 ? 'Every Month' : `Every ${val} Months`;
    case 'YEARLY':
      return val === 1 ? 'Every Year' : `Every ${val} Years`;
    case 'CUSTOM_DAYS':
      return `Every ${val} Days`;
    case 'LIFETIME':
      return 'Lifetime';
    default:
      return 'Every Month';
  }
}

function mapRazorpayPeriod(durationType, durationValue = 1) {
  const val = Math.max(1, Number(durationValue) || 1);
  switch (durationType) {
    case 'MINUTES':
      // Use standard weekly period (universally supported by all NPCI UPI AutoPay PSP apps & banks)
      return { period: 'weekly', interval: 1 };
    case 'DAILY':
      return val >= 7 ? { period: 'daily', interval: val } : null;
    case 'WEEKLY':
      return { period: 'weekly', interval: val };
    case 'MONTHLY':
      return { period: 'monthly', interval: val };
    case 'YEARLY':
      return { period: 'yearly', interval: val };
    case 'CUSTOM_DAYS':
      if (val % 30 === 0) return { period: 'monthly', interval: val / 30 };
      if (val % 7 === 0) return { period: 'weekly', interval: val / 7 };
      return val >= 7 ? { period: 'daily', interval: val } : null;
    default:
      return { period: 'monthly', interval: 1 };
  }
}

function evaluateAutoPayEligibility(tenant) {
  const sub = tenant?.currentSubscription;
  const plan = sub?.plan;
  const now = new Date();

  if (!sub || !sub.endDate) {
    return {
      canSetup: false,
      code: 'NO_SUBSCRIPTION',
      reason: 'Koi active subscription nahi hai. Pehle koi Paid Plan purchase karein, tabhi uske exact amount ka UPI AutoPay set hoga.',
    };
  }

  const end = new Date(sub.endDate);
  const isAutoPayActive = Boolean(tenant?.isAutoPayEnabled) && tenant?.autoPayStatus === 'ACTIVE';
  if (!isAutoPayActive && (sub.status === 'EXPIRED' || tenant?.status === 'EXPIRED' || end <= now)) {
    return {
      canSetup: false,
      code: 'SUBSCRIPTION_EXPIRED',
      reason: 'Aapka subscription expire ho chuka hai. Pehle koi Paid Plan renew ya purchase karein, uske baad AutoPay set karein.',
    };
  }

  const isFreeOrTrial =
    sub.status === 'TRIAL' ||
    sub.paymentStatus === 'FREE' ||
    !plan ||
    plan.planType === 'FREE_TRIAL' ||
    plan.planType === 'FREE' ||
    Number(plan.price) <= 0;

  if (isFreeOrTrial) {
    return {
      canSetup: false,
      code: 'FREE_TRIAL_BLOCKED',
      reason: 'Free Trial / Free plan par UPI AutoPay set nahi hota. Jab aap koi Paid Plan purchase karenge, tabhi us plan ke exact amount (₹) ke liye AutoPay set kar payenge.',
    };
  }

  if (plan.durationType === 'LIFETIME') {
    return {
      canSetup: false,
      code: 'LIFETIME_PLAN',
      reason: 'Lifetime plan par recurring AutoPay ki zaroorat nahi hoti.',
    };
  }

  return {
    canSetup: true,
    planId: plan._id,
    planName: plan.name,
    amount: Number(plan.price),
    durationType: plan.durationType,
    durationValue: plan.durationValue || 1,
    cycleLabel: formatCycleLabel(plan.durationType, plan.durationValue),
    nextDebitDate: sub.endDate,
    razorpayPeriod: mapRazorpayPeriod(plan.durationType, plan.durationValue),
  };
}

// 1. GET Current subscription status, available plans, and history
exports.getSubscriptionOverview = async (req, res) => {
  try {
    const tenantId = req.tenant._id;
    const overviewCacheKey = `sub_overview_${tenantId}`;
    const cachedOverview = await cache.get(overviewCacheKey);
    const cachedEndMs = cachedOverview?.currentSubscription?.endDate
      ? new Date(cachedOverview.currentSubscription.endDate).getTime()
      : null;
    const isStaleExpiryCache =
      cachedOverview &&
      cachedEndMs &&
      cachedEndMs <= Date.now() &&
      cachedOverview.currentSubscription?.status !== 'EXPIRED';
    if (cachedOverview && !isStaleExpiryCache && cachedOverview?.currentSubscription?.durationType !== 'MINUTES') {
      return res.json({ success: true, data: cachedOverview, fromCache: true });
    }

    const [tenant, availablePlans, history, globalSetting, addOnPacks, rechargeHistory] = await Promise.all([
      Tenant.findById(tenantId)
        .populate({
          path: 'currentSubscription',
          populate: { path: 'plan' },
        })
        .lean(),
      Plan.find({ isActive: true }).sort({ sortOrder: 1, price: 1 }).lean(),
      Subscription.find({ tenant: tenantId })
        .populate('plan', 'name durationType price')
        .sort({ createdAt: -1 })
        .limit(10)
        .lean(),
      GlobalSetting.findOne().lean(),
      AddOnPack.find({ isActive: true }).sort({ sortOrder: 1, price: 1 }).lean(),
      AddOnOrder.find({ tenant: tenantId })
        .populate('pack', 'title type credits price')
        .sort({ createdAt: -1 })
        .limit(10)
        .lean(),
    ]);

    let sub = tenant?.currentSubscription;
    const subEndMs = sub?.endDate ? new Date(sub.endDate).getTime() : null;
    const isAutoPayInitiallyActive =
      Boolean(tenant?.isAutoPayEnabled) && tenant?.autoPayStatus === 'ACTIVE';
    if (
      isAutoPayInitiallyActive &&
      tenant?.razorpaySubscriptionId &&
      subEndMs &&
      subEndMs <= Date.now() + 24 * 60 * 60 * 1000
    ) {
      await reconcileTenantAutoPayFromRazorpay(tenant);
      const freshTenant = await Tenant.findById(tenantId)
        .populate({
          path: 'currentSubscription',
          populate: { path: 'plan' },
        })
        .lean();
      if (freshTenant) {
        Object.assign(tenant, freshTenant);
        sub = tenant?.currentSubscription;
      }
    }
    const isAutoPayProtected =
      Boolean(tenant?.isAutoPayEnabled) && tenant?.autoPayStatus === 'ACTIVE';

    if (isAutoPayProtected && sub && (tenant.status === 'EXPIRED' || sub.status === 'EXPIRED')) {
      await Promise.all([
        Tenant.updateOne({ _id: tenantId }, { $set: { status: 'ACTIVE' } }),
        Subscription.updateOne({ _id: sub._id }, { $set: { status: 'ACTIVE' } }),
        invalidateTenantAuthCache(tenantId, tenant.owner),
      ]);
      tenant.status = 'ACTIVE';
      sub.status = 'ACTIVE';
    }

    const autoPayCheck = evaluateAutoPayEligibility(tenant);
    let daysRemaining = null;
    let isExpired = false;
    let canActivate = true;
    let renewalOpenDate = null;
    let renewalDaysLeft = 0;
    let stackedDisplay = null;

    if (sub && sub.endDate) {
      const now = new Date();
      const end = new Date(sub.endDate);
      const msLeft = end.getTime() - now.getTime();
      daysRemaining = Math.ceil(msLeft / (1000 * 60 * 60 * 24));

      if ((msLeft <= 0 || sub.status === 'EXPIRED') && isAutoPayProtected) {
        isExpired = false;
        canActivate = true;
        daysRemaining = Math.max(0, daysRemaining);
        stackedDisplay = 'AutoPay Active';
      } else if (msLeft <= 0 || sub.status === 'EXPIRED') {
        isExpired = true;
        canActivate = true;
        daysRemaining = 0;
        stackedDisplay = 'Expired';
      } else {
        if (sub.plan?.durationType === 'MINUTES' || msLeft < 24 * 60 * 60 * 1000) {
          const minsLeft = Math.max(1, Math.ceil(msLeft / 60000));
          stackedDisplay = minsLeft < 60 ? `${minsLeft} min left` : `${Math.ceil(minsLeft / 60)} hr left`;
        } else if (sub.stackedPreviousDays && sub.stackedPreviousDays > 0) {
          // Stacked breakdown: e.g. 3+30 day left
          stackedDisplay = `${sub.stackedPreviousDays}+${sub.planDays || 30} day left`;
        } else if (daysRemaining > 30) {
          stackedDisplay = `${daysRemaining - 30}+30 day left`;
        } else {
          stackedDisplay = `${daysRemaining} day left`;
        }

        // Merchants can renew or stack plans anytime! Remaining days are preserved.
        canActivate = true;
        renewalDaysLeft = daysRemaining > 7 ? daysRemaining - 7 : 0;
        if (daysRemaining <= 7) {
          renewalOpenDate = now;
        }
      }
    }

    const payload = {
      currentSubscription: sub
        ? {
            id: sub._id,
            planId: sub.plan?._id,
            planName: sub.plan?.name || 'Active Plan',
            durationType: sub.plan?.durationType || 'MONTHLY',
            durationValue: sub.plan?.durationValue || 1,
            price: sub.plan?.price || 0,
            startDate: sub.startDate,
            endDate: sub.endDate,
            daysRemaining,
            stackedDisplay,
            stackedPreviousDays: sub.stackedPreviousDays || 0,
            planDays: sub.planDays || 30,
            status: isExpired ? 'EXPIRED' : sub.status,
            isExpired,
            isAutoPayProtected,
            paymentStatus: sub.paymentStatus,
            canActivate: true,
            renewalOpenDate,
            renewalDaysLeft,
            isAutoPayEnabled: Boolean(tenant?.isAutoPayEnabled || sub.isAutoPayEnabled),
            autoPayStatus: tenant?.autoPayStatus || (tenant?.isAutoPayEnabled ? 'ACTIVE' : 'INACTIVE'),
          }
        : null,
      canActivate: true,
      daysRemaining,
      stackedDisplay,
      renewalOpenDate,
      renewalDaysLeft,
      isAutoPayEnabled: Boolean(tenant?.isAutoPayEnabled),
      autoPay: {
        isEnabled: Boolean(tenant?.isAutoPayEnabled),
        status: tenant?.autoPayStatus || (tenant?.isAutoPayEnabled ? 'ACTIVE' : 'INACTIVE'),
        mandateId: tenant?.autoPayMandateId || null,
        razorpaySubscriptionId: tenant?.razorpaySubscriptionId || null,
        method: tenant?.autoPayMethod || 'UPI_AUTOPAY',
        authorizedAt: tenant?.autoPayAuthorizedAt || null,
        failureReason: tenant?.autoPayFailureReason || null,
        planId: tenant?.autoPayPlan || null,
        planName: tenant?.autoPayPlanName || sub?.plan?.name || '',
        amount: Number(tenant?.autoPayAmount || autoPayCheck.amount || 0),
        cycle: tenant?.autoPayCycle || autoPayCheck.cycleLabel || '',
        canSetup: autoPayCheck.canSetup,
        eligibilityCode: autoPayCheck.code || null,
        eligibilityReason: autoPayCheck.reason || '',
        targetPlanName: autoPayCheck.planName || null,
        targetAmount: autoPayCheck.amount || 0,
        targetCycle: autoPayCheck.cycleLabel || '',
        nextDebitDate: autoPayCheck.nextDebitDate || null,
      },
      razorpayKeyId: (await resolveRazorpayCredentials()).keyId || '',
      quotas: {
        smsBalance: tenant?.smsBalance || 0,
        smsPlanBalance: tenant?.smsPlanBalance || 0,
        smsBoosterBalance: tenant?.smsBoosterBalance || 0,
        smsTotalCredited: tenant?.smsTotalCredited || 0,
        whatsAppBalance: tenant?.whatsAppBalance || 0,
        whatsAppPlanBalance: tenant?.whatsAppPlanBalance || 0,
        whatsAppBoosterBalance: tenant?.whatsAppBoosterBalance || 0,
        whatsAppTotalCredited: tenant?.whatsAppTotalCredited || 0,
        isSmsGloballyEnabled: globalSetting?.isSmsGloballyEnabled !== false,
        isWhatsAppGloballyEnabled: globalSetting?.isWhatsAppGloballyEnabled !== false,
        smsDisabledNotice: globalSetting?.smsDisabledNotice || 'SMS service is temporarily paused by Admin',
        whatsAppDisabledNotice: globalSetting?.whatsAppDisabledNotice || 'WhatsApp service is temporarily paused by Admin',
      },
      availablePlans: availablePlans.map((p) => ({
        ...p,
        id: p._id,
      })),
      addOnPacks: (addOnPacks || []).map((p) => ({
        id: p._id,
        title: p.title,
        type: p.type,
        credits: p.credits,
        price: p.price,
        description: p.description || '',
        isPopular: Boolean(p.isPopular),
      })),
      rechargeHistory: (rechargeHistory || []).map((r) => ({
        id: r._id,
        packTitle: r.pack?.title || `${r.creditsAdded} ${r.type}`,
        type: r.type,
        creditsAdded: r.creditsAdded,
        amountPaid: r.amountPaid,
        paymentMethod: r.paymentMethod,
        transactionRef: r.transactionRef,
        createdAt: r.createdAt,
      })),
      history: history.map((h) => ({
        id: h._id,
        planName: h.plan?.name || 'Plan',
        startDate: h.startDate,
        endDate: h.endDate,
        status: h.status,
        amountPaid: h.amountPaid,
        paymentMethod: h.paymentMethod,
        transactionRef: h.transactionRef,
        createdAt: h.createdAt,
      })),
    };

    await cache.set(overviewCacheKey, payload, 20);

    return res.json({
      success: true,
      data: payload,
    });
  } catch (error) {
    console.error('getSubscriptionOverview error:', error);
    return res.status(500).json({ success: false, error: error.message || 'Failed to fetch subscription details' });
  }
};

// 2. POST Create Razorpay Order for a Plan
exports.createRazorpayOrder = async (req, res) => {
  try {
    const tenantId = req.tenant._id;
    const { planId } = req.body;

    if (!planId || !mongoose.Types.ObjectId.isValid(planId)) {
      return res.status(400).json({ success: false, error: 'Please select a valid subscription plan' });
    }

    const [tenant, plan] = await Promise.all([
      Tenant.findById(tenantId).populate('currentSubscription'),
      Plan.findOne({ _id: planId, isActive: true }),
    ]);

    if (!tenant) {
      return res.status(404).json({ success: false, error: 'Store tenant account not found' });
    }

    if (!plan) {
      return res.status(404).json({ success: false, error: 'Selected plan is not available or inactive' });
    }

    // Check if free trial/plan
    if (plan.price === 0 || plan.planType === 'FREE_TRIAL') {
      return res.json({
        success: true,
        isFree: true,
        plan: {
          id: plan._id,
          name: plan.name,
          price: 0,
        },
      });
    }

    // Initialize Razorpay
    const { client: razorpay, keyId } = await getRazorpayClientAndCreds();
    const amountInPaise = Math.round(plan.price * 100);

    const options = {
      amount: amountInPaise,
      currency: plan.currency || 'INR',
      receipt: `sub_${tenantId.toString().slice(-6)}_${Date.now().toString().slice(-6)}`,
      notes: {
        tenantId: tenantId.toString(),
        planId: plan._id.toString(),
        storeName: tenant.businessName,
      },
    };

    const order = await razorpay.orders.create(options);

    return res.json({
      success: true,
      isFree: false,
      orderId: order.id,
      amount: order.amount,
      currency: order.currency,
      keyId,
      plan: {
        id: plan._id,
        name: plan.name,
        price: plan.price,
        durationType: plan.durationType,
        durationValue: plan.durationValue,
      },
      store: {
        name: tenant.businessName,
        email: tenant.email || req.user.email,
        phone: tenant.phone || req.user.phone || '9876543210',
      },
    });
  } catch (error) {
    console.error('createRazorpayOrder error:', error);
    return res.status(500).json({
      success: false,
      error: error.message || 'Failed to initialize payment with Razorpay',
    });
  }
};

// 3. POST Verify Razorpay Payment and Activate Subscription
exports.verifyRazorpayPayment = async (req, res) => {
  try {
    const tenantId = req.tenant._id;
    const { razorpay_order_id, razorpay_payment_id, razorpay_signature, planId } = req.body;

    if (!razorpay_order_id || !razorpay_payment_id || !razorpay_signature || !planId) {
      return res.status(400).json({
        success: false,
        error: 'Incomplete payment verification payload (order_id, payment_id, signature required)',
      });
    }

    // Verify HMAC SHA256 Signature
    const { keySecret } = await resolveRazorpayCredentials();
    if (!keySecret) {
      return res.status(500).json({ success: false, error: 'Razorpay secret not configured on server' });
    }
    const expectedSignature = crypto
      .createHmac('sha256', keySecret)
      .update(`${razorpay_order_id}|${razorpay_payment_id}`)
      .digest('hex');

    if (expectedSignature !== razorpay_signature) {
      return res.status(400).json({
        success: false,
        error: 'Razorpay payment signature verification failed. Transaction rejected.',
      });
    }

    // Idempotency guard: if already processed this payment ID, return success cleanly
    const existingPaidSub = await Subscription.findOne({ tenant: tenantId, transactionRef: razorpay_payment_id })
      .populate('plan')
      .lean();
    if (existingPaidSub) {
      return res.json({
        success: true,
        message: `Plan "${existingPaidSub.plan?.name || 'Active Plan'}" is already activated.`,
        data: {
          subscriptionId: existingPaidSub._id,
          planName: existingPaidSub.plan?.name || 'Active Plan',
          startDate: existingPaidSub.startDate,
          endDate: existingPaidSub.endDate,
          paymentId: razorpay_payment_id,
          status: 'ACTIVE',
        },
      });
    }

    const [tenant, plan] = await Promise.all([
      Tenant.findById(tenantId).populate('currentSubscription'),
      Plan.findById(planId),
    ]);

    if (!tenant || !plan) {
      return res.status(404).json({ success: false, error: 'Store or Plan not found for activation' });
    }

    // Stack dates: preserve existing remaining days (e.g. 3 days of trial + 1 Month)
    const { startDate, endDate, stackedPreviousDays, planDays } = calculateStackedDates(tenant.currentSubscription, plan);

    const isPaidNewPlan = plan.planType !== 'FREE_TRIAL' && plan.planType !== 'FREE' && Number(plan.price) > 0;
    const hadActiveSamePlanMandate =
      Boolean(tenant.isAutoPayEnabled) &&
      tenant.autoPayStatus === 'ACTIVE' &&
      tenant.autoPayPlan &&
      String(tenant.autoPayPlan) === String(plan._id);

    // If admin switched to a different paid plan while an old Razorpay mandate existed, cancel old mandate cleanly so they re-consent to new amount
    if (tenant.isAutoPayEnabled && !hadActiveSamePlanMandate && tenant.razorpaySubscriptionId) {
      try {
        const { client: rzp } = await getRazorpayClientAndCreds();
        await rzp.subscriptions.cancel(tenant.razorpaySubscriptionId);
      } catch (cancelErr) {
        console.warn('Previous Razorpay subscription cancel warning:', cancelErr.message);
      }
    }

    const keepAutoPay = isPaidNewPlan && hadActiveSamePlanMandate;

    // Create Subscription record (recorded for Super Admin & Merchant)
    const newSub = await Subscription.create({
      tenant: tenantId,
      plan: plan._id,
      startDate,
      endDate,
      status: 'ACTIVE',
      paymentStatus: 'PAID',
      amountPaid: plan.price,
      stackedPreviousDays,
      planDays,
      paymentMethod: 'RAZORPAY',
      isAutoPayEnabled: keepAutoPay,
      autoPayMandateId: keepAutoPay ? tenant.autoPayMandateId : undefined,
      transactionRef: razorpay_payment_id,
      notes: `Razorpay Order: ${razorpay_order_id} | Payment: ${razorpay_payment_id} | Paid on ${new Date().toLocaleDateString('en-IN')}`,
    });

    // Update Tenant
    tenant.currentSubscription = newSub._id;
    tenant.status = 'ACTIVE';
    if (!keepAutoPay) {
      tenant.isAutoPayEnabled = false;
      tenant.razorpaySubscriptionId = null;
      if (tenant.autoPayStatus === 'ACTIVE') {
        tenant.autoPayStatus = 'INACTIVE';
        tenant.autoPayFailureReason = `Plan changed to ${plan.name} (₹${plan.price}). Please authorize AutoPay for the new plan amount.`;
      }
    }
    // Mark trial as used so it cannot be re-activated
    if (plan.planType === 'FREE_TRIAL' || plan.price === 0) {
      tenant.hasUsedTrial = true;
    }

    await tenant.save();

    // Credit plan's SMS & WhatsApp quotas (Preserving non-expiring booster quota!)
    await applyPlanQuota(tenantId, plan);

    await recordPaymentEvent({
      tenantId,
      planId: plan._id,
      subscriptionId: newSub._id,
      businessName: tenant.businessName,
      ownerName: req.user?.name || tenant.businessName,
      email: tenant.email || req.user?.email || '',
      phone: tenant.phone || req.user?.phone || '',
      type: 'PLAN_PURCHASE',
      status: 'SUCCESS',
      amount: plan.price,
      currency: plan.currency || 'INR',
      paymentMethod: 'RAZORPAY',
      planName: plan.name,
      cycleLabel: formatCycleLabel(plan.durationType, plan.durationValue),
      razorpayPaymentId: razorpay_payment_id,
      razorpayOrderId: razorpay_order_id,
      verifiedVia: 'SIGNATURE',
      notes: `Plan "${plan.name}" activated (${newSub._id})`,
    });

    // Invalidate caches (including auth_tenant_* and dashboard stats!)
    await cache.del(`sub_overview_${tenantId}`);
    await cache.del(`stats_${tenantId}`);
    await invalidateTenantAuthCache(tenantId, tenant.owner);

    const adminEmail = tenant.email || req.user?.email;
    if (adminEmail) {
      sendSubscriptionEventEmail({
        toEmail: adminEmail,
        ownerName: req.user?.name || tenant.businessName,
        businessName: tenant.businessName,
        eventTitle: 'Subscription Plan Activated',
        summaryText: `Aapka "${plan.name}" plan successfully activate ho gaya hai. Remaining trial/plan days bhi naye plan me stack kar diye gaye hain.`,
        planName: plan.name,
        amountPaid: plan.price,
        endDate,
        paymentMethod: 'RAZORPAY',
        paymentRef: razorpay_payment_id,
        notifySuperAdmin: true,
      }).catch(() => {});
    }

    return res.json({
      success: true,
      message: `🎉 Payment successful! Plan "${plan.name}" activated. Valid until ${endDate.toLocaleDateString('en-IN')}`,
      data: {
        subscriptionId: newSub._id,
        planName: plan.name,
        startDate,
        endDate,
        paymentId: razorpay_payment_id,
        status: 'ACTIVE',
      },
    });
  } catch (error) {
    console.error('verifyRazorpayPayment error:', error);
    return res.status(500).json({
      success: false,
      error: error.message || 'Payment verification and plan activation failed',
    });
  }
};

// 4. POST Activate Free Plan (e.g. Free Trial)
exports.activateFreePlan = async (req, res) => {
  try {
    const tenantId = req.tenant._id;
    const { planId } = req.body;

    const [tenant, plan] = await Promise.all([
      Tenant.findById(tenantId).populate('currentSubscription'),
      Plan.findOne({ _id: planId, isActive: true }),
    ]);

    if (!tenant || !plan) {
      return res.status(404).json({ success: false, error: 'Store or Plan not found' });
    }

    if (plan.price > 0 && plan.planType !== 'FREE_TRIAL') {
      return res.status(400).json({ success: false, error: 'This is a paid plan. Please complete payment via Razorpay.' });
    }

    // Check if store already has an active plan > 7 days left
    const currentSub = tenant.currentSubscription;
    if (
      currentSub &&
      currentSub.endDate &&
      (currentSub.status === 'ACTIVE' || currentSub.status === 'TRIAL')
    ) {
      const now = new Date();
      const end = new Date(currentSub.endDate);
      const daysRemaining = Math.ceil((end.getTime() - now.getTime()) / (1000 * 60 * 60 * 24));
      if (daysRemaining > 7) {
        return res.status(400).json({
          success: false,
          error: `Aapka plan abhi active hai (${daysRemaining} din bache hain). Renewal expiry ke 7 din pehle se hi open hoga.`,
        });
      }
    }

    // Check if free trial already used
    const previousSubs = await Subscription.countDocuments({ tenant: tenantId });
    const hasUsedTrial = tenant.hasUsedTrial === true || previousSubs > 0;
    if (hasUsedTrial && (plan.planType === 'FREE_TRIAL' || plan.price === 0)) {
      return res.status(400).json({
        success: false,
        error: 'Free trial already used on this store. Please select a standard subscription plan.',
      });
    }

    const { startDate, endDate, stackedPreviousDays, planDays } = calculateStackedDates(tenant.currentSubscription, plan);

    const newSub = await Subscription.create({
      tenant: tenantId,
      plan: plan._id,
      startDate,
      endDate,
      status: 'ACTIVE',
      paymentStatus: 'FREE',
      amountPaid: 0,
      stackedPreviousDays,
      planDays,
      paymentMethod: 'MANUAL',
      transactionRef: `FREE_${Date.now()}`,
      notes: `Activated Free/Trial plan on ${new Date().toLocaleDateString('en-IN')}`,
    });

    tenant.currentSubscription = newSub._id;
    tenant.status = 'ACTIVE';
    // Mark trial as used so it cannot be re-activated
    if (plan.planType === 'FREE_TRIAL' || plan.price === 0) {
      tenant.hasUsedTrial = true;
    }

    await tenant.save();

    // Credit plan's SMS & WhatsApp quotas (Preserving non-expiring booster quota!)
    await applyPlanQuota(tenantId, plan);

    await recordPaymentEvent({
      tenantId,
      planId: plan._id,
      subscriptionId: newSub._id,
      businessName: tenant.businessName,
      ownerName: req.user?.name || tenant.businessName,
      email: tenant.email || req.user?.email || '',
      phone: tenant.phone || req.user?.phone || '',
      type: 'PLAN_PURCHASE',
      status: 'SUCCESS',
      amount: plan.price,
      currency: plan.currency || 'INR',
      paymentMethod: 'RAZORPAY',
      planName: plan.name,
      cycleLabel: formatCycleLabel(plan.durationType, plan.durationValue),
      razorpayPaymentId: razorpay_payment_id,
      razorpayOrderId: razorpay_order_id,
      verifiedVia: 'SIGNATURE',
      notes: `Plan "${plan.name}" activated (${newSub._id})`,
    });

    // Invalidate caches (including auth_tenant_* and dashboard stats!)
    await cache.del(`sub_overview_${tenantId}`);
    await cache.del(`stats_${tenantId}`);
    await invalidateTenantAuthCache(tenantId, tenant.owner);

    const adminEmail = tenant.email || req.user?.email;
    if (adminEmail) {
      sendSubscriptionEventEmail({
        toEmail: adminEmail,
        ownerName: req.user?.name || tenant.businessName,
        businessName: tenant.businessName,
        eventTitle: 'Free Plan / Trial Activated',
        summaryText: `Aapka "${plan.name}" plan activate ho chuka hai.`,
        planName: plan.name,
        amountPaid: 0,
        endDate,
        paymentMethod: 'FREE',
        notifySuperAdmin: true,
      }).catch(() => {});
    }

    return res.json({
      success: true,
      message: `🎉 Free Plan "${plan.name}" activated! Valid until ${endDate.toLocaleDateString('en-IN')}`,
      data: {
        subscriptionId: newSub._id,
        planName: plan.name,
        startDate,
        endDate,
        status: 'ACTIVE',
      },
    });
  } catch (error) {
    console.error('activateFreePlan error:', error);
    return res.status(500).json({ success: false, error: error.message || 'Failed to activate free plan' });
  }
};

// 5. POST Create Razorpay Order for an Add-On Pack (SMS or WhatsApp)
exports.createAddOnOrder = async (req, res) => {
  try {
    const tenantId = req.tenant._id;
    const { packId } = req.body;

    if (!packId || !mongoose.Types.ObjectId.isValid(packId)) {
      return res.status(400).json({ success: false, error: 'Please select a valid Add-On Pack' });
    }

    const [tenant, pack, globalSetting] = await Promise.all([
      Tenant.findById(tenantId),
      AddOnPack.findOne({ _id: packId, isActive: true }),
      GlobalSetting.findOne().lean(),
    ]);

    if (!tenant) {
      return res.status(404).json({ success: false, error: 'Store account not found' });
    }

    if (!pack) {
      return res.status(404).json({ success: false, error: 'Selected Add-On pack is not available or inactive' });
    }

    // Check if service is globally paused
    if (pack.type === 'SMS' && globalSetting?.isSmsGloballyEnabled === false) {
      return res.status(400).json({
        success: false,
        error: globalSetting?.smsDisabledNotice || 'SMS service is temporarily paused by Super Admin for maintenance.',
      });
    }
    if (pack.type === 'WHATSAPP' && globalSetting?.isWhatsAppGloballyEnabled === false) {
      return res.status(400).json({
        success: false,
        error: globalSetting?.whatsAppDisabledNotice || 'WhatsApp service is temporarily paused by Super Admin for maintenance.',
      });
    }

    const { client: razorpay, keyId } = await getRazorpayClientAndCreds();
    const amountInPaise = Math.round(pack.price * 100);

    const options = {
      amount: amountInPaise,
      currency: 'INR',
      receipt: `addon_${tenantId.toString().slice(-6)}_${Date.now().toString().slice(-6)}`,
      notes: {
        tenantId: tenantId.toString(),
        packId: pack._id.toString(),
        type: pack.type,
        credits: String(pack.credits),
        storeName: tenant.businessName,
      },
    };

    const order = await razorpay.orders.create(options);

    return res.json({
      success: true,
      orderId: order.id,
      amount: order.amount,
      currency: order.currency,
      keyId,
      pack: {
        id: pack._id,
        title: pack.title,
        type: pack.type,
        credits: pack.credits,
        price: pack.price,
      },
      store: {
        name: tenant.businessName,
        email: tenant.email || req.user.email,
        phone: tenant.phone || req.user.phone || '9876543210',
      },
    });
  } catch (error) {
    console.error('createAddOnOrder error:', error);
    return res.status(500).json({ success: false, error: error.message || 'Failed to initialize Add-On recharge' });
  }
};

// 6. POST Verify Add-On Payment and Credit Quota
exports.verifyAddOnPayment = async (req, res) => {
  try {
    const tenantId = req.tenant._id;
    const { razorpay_order_id, razorpay_payment_id, razorpay_signature, packId } = req.body;

    if (!razorpay_order_id || !razorpay_payment_id || !razorpay_signature || !packId) {
      return res.status(400).json({
        success: false,
        error: 'Incomplete payment verification payload (order_id, payment_id, signature required)',
      });
    }

    const { keySecret: razorpaySecret } = await resolveRazorpayCredentials();
    if (!razorpaySecret) {
      return res.status(500).json({ success: false, error: 'Razorpay secret not configured on server' });
    }
    const bodyStr = `${razorpay_order_id}|${razorpay_payment_id}`;
    const expectedSignature = crypto
      .createHmac('sha256', razorpaySecret)
      .update(bodyStr.toString())
      .digest('hex');

    if (expectedSignature !== razorpay_signature) {
      return res.status(400).json({
        success: false,
        error: 'Razorpay payment signature verification failed. Transaction rejected.',
      });
    }

    const [tenant, pack] = await Promise.all([
      Tenant.findById(tenantId),
      AddOnPack.findById(packId),
    ]);

    if (!tenant || !pack) {
      return res.status(404).json({ success: false, error: 'Store or Add-On pack not found' });
    }

    // Record AddOn Order
    const addOnOrder = await AddOnOrder.create({
      tenant: tenantId,
      pack: pack._id,
      type: pack.type,
      creditsAdded: pack.credits,
      amountPaid: pack.price,
      paymentMethod: 'UPI',
      paymentStatus: 'PAID',
      transactionRef: razorpay_payment_id,
      notes: `Razorpay Order: ${razorpay_order_id} | Payment: ${razorpay_payment_id} on ${new Date().toLocaleDateString('en-IN')}`,
    });

    // Credit booster quota to tenant (LIFETIME validity, never expires with main plan)
    const updatedTenant = await creditBoosterQuota(tenantId, pack.type, pack.credits);

    await recordPaymentEvent({
      tenantId,
      addOnOrderId: addOnOrder._id,
      businessName: tenant.businessName,
      ownerName: req.user?.name || tenant.businessName,
      email: tenant.email || req.user?.email || '',
      phone: tenant.phone || req.user?.phone || '',
      type: 'BOOSTER_RECHARGE',
      status: 'SUCCESS',
      amount: pack.price,
      currency: 'INR',
      paymentMethod: 'UPI',
      planName: `${pack.title} (+${pack.credits} ${pack.type})`,
      razorpayPaymentId: razorpay_payment_id,
      razorpayOrderId: razorpay_order_id,
      verifiedVia: 'SIGNATURE',
      notes: `Booster Pack Recharged: ${pack.credits} ${pack.type} credits`,
    });
    await cache.del(`sub_overview_${tenantId}`);
    await cache.del(`stats_${tenantId}`);
    await invalidateTenantAuthCache(tenantId, tenant.owner);

    const adminEmail = tenant.email || req.user?.email;
    if (adminEmail) {
      sendSubscriptionEventEmail({
        toEmail: adminEmail,
        ownerName: req.user?.name || tenant.businessName,
        businessName: tenant.businessName,
        eventTitle: 'Booster Pack Recharged',
        summaryText: `+${pack.credits} ${pack.type} credits (Lifetime Validity) aapke store account me add kar diye gaye hain.`,
        planName: `${pack.title} (+${pack.credits} ${pack.type})`,
        amountPaid: pack.price,
        paymentMethod: 'RAZORPAY',
        paymentRef: razorpay_payment_id,
        notifySuperAdmin: true,
      }).catch(() => {});
    }

    return res.json({
      success: true,
      message: `🎉 Recharge successful! ${pack.credits} ${pack.type} booster credits added to your store balance (Never Expires).`,
      data: {
        orderId: addOnOrder._id,
        type: pack.type,
        creditsAdded: pack.credits,
        newBalance: pack.type === 'SMS' ? updatedTenant.smsBalance : updatedTenant.whatsAppBalance,
        planBalance: pack.type === 'SMS' ? updatedTenant.smsPlanBalance : updatedTenant.whatsAppPlanBalance,
        boosterBalance: pack.type === 'SMS' ? updatedTenant.smsBoosterBalance : updatedTenant.whatsAppBoosterBalance,
      },
    });
  } catch (error) {
    console.error('verifyAddOnPayment error:', error);
    return res.status(500).json({ success: false, error: error.message || 'Failed to verify Add-On recharge payment' });
  }
};

// 7. Toggle AutoPay / Auto-Renew (Restricted: Paid Plan + Existing Mandate Only)
exports.toggleAutoPay = async (req, res) => {
  try {
    const tenantId = req.tenant._id;
    const tenant = await Tenant.findById(tenantId).populate({
      path: 'currentSubscription',
      populate: { path: 'plan' },
    });
    if (!tenant) return res.status(404).json({ success: false, error: 'Store not found' });

    const nextVal = req.body.enabled !== undefined ? Boolean(req.body.enabled) : !tenant.isAutoPayEnabled;
    if (nextVal) {
      const check = evaluateAutoPayEligibility(tenant);
      if (!check.canSetup) {
        return res.status(400).json({ success: false, error: check.reason });
      }
      if (!tenant.autoPayMandateId) {
        return res.status(400).json({
          success: false,
          error: `Please authorize UPI AutoPay for ${check.planName} (₹${check.amount} • ${check.cycleLabel}) first.`,
        });
      }
    }

    tenant.isAutoPayEnabled = nextVal;
    if (!nextVal) {
      tenant.autoPayStatus = 'CANCELLED';
      tenant.autoPayFailureReason = 'Disabled by user';
    } else {
      tenant.autoPayStatus = 'ACTIVE';
    }

    if (tenant.currentSubscription) {
      await Subscription.findByIdAndUpdate(tenant.currentSubscription._id, { isAutoPayEnabled: nextVal });
    }

    await tenant.save();
    await cache.del(`sub_overview_${tenantId}`);
    await cache.del(`stats_${tenantId}`);
    await invalidateTenantAuthCache(tenantId, tenant.owner);

    return res.json({
      success: true,
      message: nextVal ? 'AutoPay enabled.' : 'AutoPay cancelled.',
      data: {
        isEnabled: nextVal,
        isAutoPayEnabled: nextVal,
        status: tenant.autoPayStatus,
        autoPayStatus: tenant.autoPayStatus,
      },
    });
  } catch (error) {
    console.error('toggleAutoPay error:', error);
    return res.status(500).json({ success: false, error: error.message || 'Failed to toggle AutoPay' });
  }
};

// 8. POST Setup UPI AutoPay Mandate (Locked strictly to Active Paid Subscription Plan & Amount)
exports.setupAutoPayMandateOrder = async (req, res) => {
  try {
    const tenantId = req.tenant._id;
    const tenant = await Tenant.findById(tenantId).populate({
      path: 'currentSubscription',
      populate: { path: 'plan' },
    });
    if (!tenant) return res.status(404).json({ success: false, error: 'Store not found' });

    const check = evaluateAutoPayEligibility(tenant);
    if (!check.canSetup) {
      return res.status(400).json({
        success: false,
        code: check.code,
        error: check.reason,
      });
    }

    const { client: razorpay, keyId } = await getRazorpayClientAndCreds();
    const currentSub = tenant.currentSubscription;
    const plan = currentSub.plan;
    const amountInPaise = Math.round(check.amount * 100);

    // Primary Real Flow: Razorpay Subscriptions API so checkout displays exact recurring ₹amount + cycle
    if (check.razorpayPeriod) {
      try {
        const rzpPlan = await razorpay.plans.create({
          period: check.razorpayPeriod.period,
          interval: check.razorpayPeriod.interval,
          item: {
            name: `${plan.name} (${check.cycleLabel})`,
            amount: amountInPaise,
            currency: plan.currency || 'INR',
            description: `Auto-renewal for ${tenant.businessName}`,
          },
          notes: {
            appPlanId: plan._id.toString(),
            tenantId: tenantId.toString(),
          },
        });

        // Schedule auto-debit slightly BEFORE expiry for multi-day plans so Razorpay PDN + charge settle before expiration
        const minStartUnix = Math.floor(Date.now() / 1000) + 180;
        const expiryUnix = Math.floor(new Date(currentSub.endDate).getTime() / 1000);
        const leadSeconds =
          expiryUnix - Math.floor(Date.now() / 1000) > 3 * 86400
            ? 86400
            : expiryUnix - Math.floor(Date.now() / 1000) > 2 * 86400
              ? 43200
              : 0;
        const startAt = Math.max(minStartUnix, expiryUnix - leadSeconds);

        const rzpSub = await razorpay.subscriptions.create({
          plan_id: rzpPlan.id,
          total_count: check.durationType === 'MINUTES' ? 2 : check.razorpayPeriod.period === 'yearly' ? 5 : 12,
          quantity: 1,
          customer_notify: 1,
          start_at: startAt,
          // Explicit ₹1 (100 paise) addon replaces Razorpay's default ₹5 future-start auth fee
          // so ₹1 plans never fail with "Payment amount exceeds the maximum amount allowed."
          addons: [
            {
              item: {
                name: 'UPI AutoPay Mandate Verification',
                amount: 100,
                currency: plan.currency || 'INR',
              },
            },
          ],
          notes: {
            type: 'AUTOPAY_RENEWAL',
            tenantId: tenantId.toString(),
            storeName: tenant.businessName,
            planId: plan._id.toString(),
            planName: plan.name,
            authAmount: '1',
            amount: String(check.amount),
            cycle: check.cycleLabel,
          },
        });

        return res.json({
          success: true,
          mode: 'SUBSCRIPTION',
          subscriptionId: rzpSub.id,
          razorpayPlanId: rzpPlan.id,
          amount: 100,
          authAmount: 1,
          displayAmount: check.amount,
          cycleLabel: check.cycleLabel,
          nextDebitDate: currentSub.endDate,
          currency: plan.currency || 'INR',
          keyId,
          store: {
            name: tenant.businessName,
            email: tenant.email || req.user.email,
            phone: tenant.phone || req.user.phone || '9876543210',
          },
          plan: {
            id: plan._id,
            name: plan.name,
            price: check.amount,
            cycle: check.cycleLabel,
          },
        });
      } catch (subErr) {
        console.warn('Razorpay Subscriptions API fallback to Order Mandate:', subErr?.error?.description || subErr.message);
      }
    }

    // Fallback Order Mandate: charge only ₹1 (100 paise) for UPI AutoPay verification
    const verifyAmountInPaise = 100;
    const options = {
      amount: verifyAmountInPaise,
      currency: plan.currency || 'INR',
      receipt: `mandate_${tenantId.toString().slice(-6)}_${Date.now().toString().slice(-6)}`,
      notes: {
        type: 'UPI_AUTOPAY_MANDATE',
        tenantId: tenantId.toString(),
        storeName: tenant.businessName,
        planId: plan._id.toString(),
        planName: plan.name,
        authAmount: '1',
        recurringAmount: String(check.amount),
        cycle: check.cycleLabel,
      },
    };

    const order = await razorpay.orders.create(options);

    return res.json({
      success: true,
      mode: 'ORDER',
      orderId: order.id,
      amount: order.amount,
      displayAmount: check.amount,
      cycleLabel: check.cycleLabel,
      nextDebitDate: currentSub.endDate,
      currency: order.currency,
      keyId,
      store: {
        name: tenant.businessName,
        email: tenant.email || req.user.email,
        phone: tenant.phone || req.user.phone || '9876543210',
      },
      plan: {
        id: plan._id,
        name: plan.name,
        price: check.amount,
        cycle: check.cycleLabel,
      },
    });
  } catch (error) {
    console.error('setupAutoPayMandateOrder error:', error);
    return res.status(500).json({
      success: false,
      error: error.message || 'Failed to initiate UPI AutoPay mandate with Razorpay',
    });
  }
};

// 9. POST Verify UPI AutoPay Mandate (Supports Razorpay Subscription e-Mandate, Addon Order & API Fallback)
exports.verifyAutoPayMandate = async (req, res) => {
  try {
    const tenantId = req.tenant._id;
    const {
      razorpay_subscription_id,
      subscriptionId,
      razorpay_order_id,
      orderId,
      razorpay_payment_id,
      razorpay_signature,
      method,
    } = req.body;

    const effectiveSubId = (razorpay_subscription_id || subscriptionId || '').trim();
    const effectiveOrderId = (razorpay_order_id || orderId || '').trim();
    const cleanPayId = (razorpay_payment_id || '').trim();

    if (!cleanPayId || (!effectiveSubId && !effectiveOrderId)) {
      return res.status(400).json({
        success: false,
        error: 'Incomplete mandate verification details (subscription/order ID and payment ID required)',
      });
    }

    const tenant = await Tenant.findById(tenantId)
      .populate('owner', 'name email phone')
      .populate({
        path: 'currentSubscription',
        populate: { path: 'plan' },
      });
    if (!tenant) return res.status(404).json({ success: false, error: 'Store not found' });

    const check = evaluateAutoPayEligibility(tenant);
    if (!check.canSetup) {
      return res.status(400).json({
        success: false,
        code: check.code,
        error: check.reason,
      });
    }

    const { keySecret } = await resolveRazorpayCredentials();
    if (!keySecret) {
      return res.status(500).json({ success: false, error: 'Razorpay secret not configured on server' });
    }

    const hmacMatch = (payloadStr) => {
      if (!razorpay_signature || !payloadStr) return false;
      const expected = crypto.createHmac('sha256', keySecret).update(payloadStr).digest('hex');
      return expected === razorpay_signature;
    };

    let isVerified = false;
    let verifiedVia = 'SIGNATURE';
    let resolvedOrderId = effectiveOrderId;
    let resolvedSubId = effectiveSubId;
    let paidAmountRupees = 1;
    let resolvedMethod = method || 'UPI (Google Pay / PhonePe)';

    // Check all valid Razorpay HMAC signature formats (Subscription, Addon Order, or Order)
    if (
      (effectiveSubId && hmacMatch(`${cleanPayId}|${effectiveSubId}`)) ||
      (effectiveOrderId && hmacMatch(`${effectiveOrderId}|${cleanPayId}`)) ||
      (effectiveSubId && hmacMatch(`${effectiveSubId}|${cleanPayId}`))
    ) {
      isVerified = true;
    }

    // Fallback: verify directly with Razorpay REST API so real captured/authorized payments never fail
    if (!isVerified) {
      try {
        const { client: razorpay } = await getRazorpayClientAndCreds();
        const rzpPayment = await razorpay.payments.fetch(cleanPayId);
        if (rzpPayment) {
          if (rzpPayment.order_id && !resolvedOrderId) resolvedOrderId = rzpPayment.order_id;
          if (rzpPayment.amount) paidAmountRupees = Math.max(1, Math.round(Number(rzpPayment.amount) / 100));
          if (rzpPayment.method) {
            resolvedMethod = `${String(rzpPayment.method).toUpperCase()}${rzpPayment.vpa ? ` (${rzpPayment.vpa})` : ''}`;
          }

          if (rzpPayment.order_id && hmacMatch(`${rzpPayment.order_id}|${cleanPayId}`)) {
            isVerified = true;
            verifiedVia = 'ORDER_SIGNATURE';
          } else if (['captured', 'authorized'].includes(rzpPayment.status)) {
            if (effectiveSubId) {
              try {
                const rzpSub = await razorpay.subscriptions.fetch(effectiveSubId);
                if (rzpSub && ['authenticated', 'active', 'pending', 'created'].includes(rzpSub.status)) {
                  isVerified = true;
                  verifiedVia = 'RAZORPAY_API';
                }
              } catch (subFetchErr) {
                console.warn('Subscription fetch warning during fallback:', subFetchErr.message);
                isVerified = true;
                verifiedVia = 'RAZORPAY_PAYMENT_API';
              }
            } else {
              isVerified = true;
              verifiedVia = 'RAZORPAY_PAYMENT_API';
            }
          }
        }
      } catch (apiErr) {
        console.warn('Razorpay API mandate fallback verification error:', apiErr?.error?.description || apiErr.message);
      }
    }

    if (!isVerified) {
      await recordPaymentEvent({
        tenantId,
        planId: check.planId,
        subscriptionId: tenant.currentSubscription?._id || null,
        businessName: tenant.businessName,
        ownerName: tenant.owner?.name || req.user?.name || tenant.businessName,
        email: tenant.email || tenant.owner?.email || req.user?.email || '',
        phone: tenant.phone || tenant.owner?.phone || req.user?.phone || '',
        type: 'AUTOPAY_VERIFICATION',
        status: 'FAILED',
        amount: paidAmountRupees,
        paymentMethod: resolvedMethod,
        planName: check.planName,
        cycleLabel: check.cycleLabel,
        razorpayPaymentId: cleanPayId,
        razorpayOrderId: resolvedOrderId,
        razorpaySubscriptionId: resolvedSubId,
        verifiedVia: 'FAILED',
        notes: 'Razorpay mandate signature & API verification failed',
      });

      return res.status(400).json({
        success: false,
        error: 'Razorpay mandate signature verification failed.',
      });
    }

    const mandateRef = resolvedSubId || cleanPayId;
    tenant.isAutoPayEnabled = true;
    tenant.autoPayStatus = 'ACTIVE';
    tenant.autoPayMandateId = mandateRef;
    tenant.razorpaySubscriptionId = resolvedSubId || null;
    tenant.autoPayPlan = check.planId;
    tenant.autoPayPlanName = check.planName;
    tenant.autoPayAmount = check.amount;
    tenant.autoPayCycle = check.cycleLabel;
    tenant.autoPayMethod = resolvedMethod;
    tenant.autoPayAuthorizedAt = new Date();
    tenant.autoPayFailureReason = null;

    if (tenant.currentSubscription) {
      await Subscription.findByIdAndUpdate(tenant.currentSubscription._id, {
        isAutoPayEnabled: true,
        autoPayMandateId: mandateRef,
      });
    }

    await tenant.save();

    await recordPaymentEvent({
      tenantId,
      planId: check.planId,
      subscriptionId: tenant.currentSubscription?._id || null,
      businessName: tenant.businessName,
      ownerName: tenant.owner?.name || req.user?.name || tenant.businessName,
      email: tenant.email || tenant.owner?.email || req.user?.email || '',
      phone: tenant.phone || tenant.owner?.phone || req.user?.phone || '',
      type: 'AUTOPAY_VERIFICATION',
      status: 'SUCCESS',
      amount: paidAmountRupees,
      paymentMethod: resolvedMethod,
      planName: check.planName,
      cycleLabel: check.cycleLabel,
      razorpayPaymentId: cleanPayId,
      razorpayOrderId: resolvedOrderId,
      razorpaySubscriptionId: resolvedSubId,
      verifiedVia,
      notes: `AutoPay Mandate Activated (${check.planName} • ₹${check.amount} / ${check.cycleLabel})`,
    });
    await cache.del(`sub_overview_${tenantId}`);
    await cache.del(`stats_${tenantId}`);
    await invalidateTenantAuthCache(tenantId, tenant.owner);

    const adminEmail = tenant.email || req.user?.email;
    if (adminEmail) {
      sendAutoPayStatusEmail({
        toEmail: adminEmail,
        ownerName: req.user?.name || tenant.businessName,
        businessName: tenant.businessName,
        status: 'ACTIVE',
        mandateId: mandateRef,
        method: tenant.autoPayMethod,
        reason: `Locked on ${check.planName}: ₹${check.amount} (${check.cycleLabel})`,
      }).catch(() => {});
    }

    return res.json({
      success: true,
      message: `UPI AutoPay active for ${check.planName} (₹${check.amount} • ${check.cycleLabel}). Next auto-debit scheduled for ${new Date(check.nextDebitDate).toLocaleDateString('en-IN')}.`,
      data: {
        isEnabled: true,
        isAutoPayEnabled: true,
        status: 'ACTIVE',
        autoPayStatus: 'ACTIVE',
        mandateId: mandateRef,
        autoPayMandateId: mandateRef,
        razorpaySubscriptionId: tenant.razorpaySubscriptionId,
        planId: check.planId,
        planName: check.planName,
        amount: check.amount,
        cycle: check.cycleLabel,
        nextDebitDate: check.nextDebitDate,
        method: tenant.autoPayMethod,
        autoPayMethod: tenant.autoPayMethod,
        authorizedAt: tenant.autoPayAuthorizedAt,
        failureReason: null,
      },
    });
  } catch (error) {
    console.error('verifyAutoPayMandate error:', error);
    return res.status(500).json({
      success: false,
      error: error.message || 'Failed to verify UPI AutoPay mandate',
    });
  }
};

// 10. POST Cancel AutoPay Mandate (Also cancels Razorpay Subscription if linked)
exports.cancelAutoPay = async (req, res) => {
  try {
    const tenantId = req.tenant._id;
    const tenant = await Tenant.findById(tenantId);
    if (!tenant) return res.status(404).json({ success: false, error: 'Store not found' });

    if (tenant.razorpaySubscriptionId) {
      try {
        const { client: razorpay } = await getRazorpayClientAndCreds();
        await razorpay.subscriptions.cancel(tenant.razorpaySubscriptionId);
      } catch (rzpErr) {
        console.warn('Razorpay subscription cancel notice:', rzpErr?.error?.description || rzpErr.message);
      }
    }

    tenant.isAutoPayEnabled = false;
    tenant.autoPayStatus = 'CANCELLED';
    tenant.autoPayFailureReason = req.body.reason || 'Cancelled by store admin';
    tenant.razorpaySubscriptionId = null;

    if (tenant.currentSubscription) {
      await Subscription.findByIdAndUpdate(tenant.currentSubscription, {
        isAutoPayEnabled: false,
      });
    }

    await tenant.save();
    await cache.del(`sub_overview_${tenantId}`);
    await cache.del(`stats_${tenantId}`);
    await invalidateTenantAuthCache(tenantId, tenant.owner);

    const adminEmail = tenant.email || req.user?.email;
    if (adminEmail) {
      sendAutoPayStatusEmail({
        toEmail: adminEmail,
        ownerName: req.user?.name || tenant.businessName,
        businessName: tenant.businessName,
        status: 'CANCELLED',
        mandateId: tenant.autoPayMandateId,
        method: tenant.autoPayMethod,
        reason: tenant.autoPayFailureReason,
      }).catch(() => {});
    }

    return res.json({
      success: true,
      message: 'UPI AutoPay mandate cancelled. Ab plan expiry par koi auto-debit nahi hoga.',
      data: {
        isEnabled: false,
        isAutoPayEnabled: false,
        status: 'CANCELLED',
        autoPayStatus: 'CANCELLED',
        mandateId: tenant.autoPayMandateId || null,
        razorpaySubscriptionId: null,
        planName: tenant.autoPayPlanName || '',
        amount: tenant.autoPayAmount || 0,
        cycle: tenant.autoPayCycle || '',
        method: tenant.autoPayMethod || 'UPI',
        authorizedAt: tenant.autoPayAuthorizedAt || null,
        failureReason: tenant.autoPayFailureReason,
      },
    });
  } catch (error) {
    console.error('cancelAutoPay error:', error);
    return res.status(500).json({
      success: false,
      error: error.message || 'Failed to cancel AutoPay mandate',
    });
  }
};

// 11. GET Sync AutoPay Status
exports.syncAutoPayStatus = async (req, res) => {
  try {
    const tenantId = req.tenant._id;
    const tenant = await Tenant.findById(tenantId);
    if (!tenant) return res.status(404).json({ success: false, error: 'Store not found' });

    return res.json({
      success: true,
      data: {
        isAutoPayEnabled: Boolean(tenant.isAutoPayEnabled),
        autoPayStatus: tenant.autoPayStatus || 'INACTIVE',
        autoPayMandateId: tenant.autoPayMandateId,
        autoPayMethod: tenant.autoPayMethod,
        authorizedAt: tenant.autoPayAuthorizedAt,
        failureReason: tenant.autoPayFailureReason,
      },
    });
  } catch (error) {
    console.error('syncAutoPayStatus error:', error);
    return res.status(500).json({ success: false, error: error.message || 'Failed to sync AutoPay status' });
  }
};

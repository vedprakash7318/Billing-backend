const crypto = require('crypto');
const mongoose = require('mongoose');
const Tenant = require('../models/Tenant');
const Plan = require('../models/Plan');
const Subscription = require('../models/Subscription');
const GlobalSetting = require('../models/GlobalSetting');
const AddOnPack = require('../models/AddOnPack');
const AddOnOrder = require('../models/AddOnOrder');
const AuditLog = require('../models/AuditLog');
const PaymentRecord = require('../models/PaymentRecord');
const cache = require('../utils/cache');
const { creditBoosterQuota, applyPlanQuota } = require('../utils/quotaHelper');
const { resolveRazorpayCredentials, getRazorpayClientAndCreds } = require('../utils/razorpayHelper');
const { invalidateTenantAuthCache } = require('../middleware/auth');
const {
  sendSubscriptionEventEmail,
  sendAutoPayStatusEmail,
} = require('../utils/emailService');
const { recordPaymentEvent } = require('../utils/paymentRecorder');
const {
  cancelRazorpaySubscriptionSafely,
  getOrCreateRazorpayPlan,
  mapRazorpayPeriodForPlan,
  computePreExpirySubscriptionStartAt,
  createCombinedPlanAutoPaySubscription,
  activateOneTimeOrderSubscription,
  fulfillAddOnOrder,
  activateAutoPayMandateRecord,
  sendLifecycleEmailOnce,
  reconcileTenantAutoPayFromRazorpay,
  reconcileTenantPendingPayments,
  reconcileTenantAllRazorpayPayments,
  pollRazorpayPaymentStatus,
  formatPaymentMethodFromRazorpay,
} = require('../utils/autoPayRenewalHelper');
const { getISTParts } = require('../utils/istTime');

function normalizeRazorpayContact(phone) {
  const digits = String(phone || '').replace(/\D/g, '');
  return digits.length >= 10 ? digits.slice(-10) : '';
}
const { ensureGstInvoiceForPayment } = require('../utils/gstInvoicePdf');
const {
  computeGraceEndDate,
  computeRetentionDate,
  formatISTDate,
  hasValidAutoPayProtection,
  GRACE_PERIOD_DAYS,
  DAY_MS,
} = require('../utils/istTime');

function timingSafeEqualStr(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  return bufA.length === bufB.length && crypto.timingSafeEqual(bufA, bufB);
}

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
    case 'MONTHLY': {
      const targetDay = end.getDate();
      end.setDate(1);
      end.setMonth(end.getMonth() + val);
      const lastDay = new Date(end.getFullYear(), end.getMonth() + 1, 0).getDate();
      end.setDate(Math.min(targetDay, lastDay));
      break;
    }
    case 'YEARLY': {
      const targetDay = end.getDate();
      const targetMonth = end.getMonth();
      end.setDate(1);
      end.setFullYear(end.getFullYear() + val, targetMonth, 1);
      const lastDay = new Date(end.getFullYear(), targetMonth + 1, 0).getDate();
      end.setDate(Math.min(targetDay, lastDay));
      break;
    }
    case 'CUSTOM_DAYS':
      end.setDate(end.getDate() + val);
      break;
    case 'LIFETIME':
      end.setFullYear(end.getFullYear() + 100);
      break;
    default: {
      const targetDay = end.getDate();
      end.setDate(1);
      end.setMonth(end.getMonth() + 1);
      const lastDay = new Date(end.getFullYear(), end.getMonth() + 1, 0).getDate();
      end.setDate(Math.min(targetDay, lastDay));
    }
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
  const isAutoPayActive = hasValidAutoPayProtection(tenant, sub, now);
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

  const billingDurationType = plan.autoPayRenewalDurationType || plan.durationType;
  const billingDurationValue = plan.autoPayRenewalDurationValue || plan.durationValue || 1;
  const { nextDebitDate: previewNextDebit } = computePreExpirySubscriptionStartAt({
    endDate: sub.endDate,
    billingDurationType,
  });

  return {
    canSetup: true,
    planId: plan._id,
    planName: plan.name,
    amount: Number(plan.price),
    authAmount: Number(plan.price) >= 5 ? 5 : Math.max(1, Math.round(Number(plan.price) || 1)),
    durationType: billingDurationType,
    durationValue: billingDurationValue,
    initialDurationType: plan.durationType,
    initialDurationValue: plan.durationValue || 1,
    isIntroAutoPayPlan: Boolean(plan.autoPayRenewalDurationType),
    cycleLabel: formatCycleLabel(billingDurationType, billingDurationValue),
    nextDebitDate: previewNextDebit,
    razorpayPeriod: mapRazorpayPeriodForPlan(billingDurationType, billingDurationValue),
  };
}

// 1. GET Current subscription status, available plans, and history
exports.getSubscriptionOverview = async (req, res) => {
  try {
    const tenantId = req.tenant._id;
    const overviewCacheKey = `sub_overview_${tenantId}`;
    const [cachedOverview, hasPendingPayment] = await Promise.all([
      cache.get(overviewCacheKey),
      PaymentRecord.exists({ tenant: tenantId, status: 'PENDING' }),
    ]);
    const cachedEndMs = cachedOverview?.currentSubscription?.endDate
      ? new Date(cachedOverview.currentSubscription.endDate).getTime()
      : null;
    const isStaleExpiryCache =
      cachedOverview &&
      ((cachedEndMs && cachedEndMs <= Date.now() && cachedOverview.currentSubscription?.status !== 'EXPIRED') ||
        (cachedOverview?.isAutoPayEnabled && cachedOverview?.autoPay?.status === 'ACTIVE' && cachedOverview?.currentSubscription?.status === 'EXPIRED') ||
        (cachedOverview?.autoPay?.status === 'PAYMENT_FAILED' && !cachedOverview?.autoPay?.paymentUrl));
    if (
      cachedOverview &&
      !hasPendingPayment &&
      !isStaleExpiryCache &&
      cachedOverview?.currentSubscription?.durationType !== 'MINUTES'
    ) {
      return res.json({ success: true, data: cachedOverview, fromCache: true });
    }

    if (hasPendingPayment) {
      const pendingThrottleKey = `pending_auto_sync_${tenantId}`;
      const recentlyCheckedPending = await cache.get(pendingThrottleKey);
      if (!recentlyCheckedPending) {
        await cache.set(pendingThrottleKey, true, 8);
        await reconcileTenantPendingPayments(tenantId, { performedBy: 'overview-auto-sync' }).catch(() => {});
      }
    }

    const [tenant, availablePlans, history, paymentRecords, globalSetting, addOnPacks, rechargeHistory] = await Promise.all([
      Tenant.findById(tenantId)
        .populate({
          path: 'currentSubscription',
          populate: { path: 'plan' },
        })
        .lean(),
      Plan.find({ isActive: true }).sort({ sortOrder: 1, price: 1 }).lean(),
      Subscription.find({ tenant: tenantId })
        .populate('plan', 'name durationType durationValue planType price')
        .sort({ createdAt: -1 })
        .limit(50)
        .lean(),
      PaymentRecord.find({ tenant: tenantId })
        .sort({ createdAt: -1 })
        .limit(100)
        .lean(),
      GlobalSetting.findOne().lean(),
      AddOnPack.find({ isActive: true }).sort({ sortOrder: 1, price: 1 }).lean(),
      AddOnOrder.find({ tenant: tenantId })
        .populate('pack', 'title type credits price')
        .sort({ createdAt: -1 })
        .limit(50)
        .lean(),
    ]);

    let sub = tenant?.currentSubscription;
    const subEndMs = sub?.endDate ? new Date(sub.endDate).getTime() : null;
    const isAutoPayInitiallyActive =
      Boolean(tenant?.razorpaySubscriptionId) &&
      (Boolean(tenant?.isAutoPayEnabled) || ['ACTIVE', 'PAYMENT_FAILED', 'CANCELLED', 'REVOKED'].includes(tenant?.autoPayStatus));
    if (
      isAutoPayInitiallyActive &&
      tenant?.razorpaySubscriptionId &&
      (!subEndMs ||
        subEndMs <= Date.now() + 24 * 60 * 60 * 1000 ||
        tenant?.status === 'EXPIRED' ||
        tenant?.autoPayStatus === 'PAYMENT_FAILED')
    ) {
      await reconcileTenantAutoPayFromRazorpay(tenant, {
        bypassThrottle: Boolean(
          subEndMs &&
            subEndMs <= Date.now() &&
            !['EXPIRED', 'GRACE'].includes(tenant?.status) &&
            !hasValidAutoPayProtection(tenant, sub, new Date())
        ),
      });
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
    const isAutoPayProtected = hasValidAutoPayProtection(tenant, sub, new Date());

    if (isAutoPayProtected && sub && (tenant.status === 'EXPIRED' || sub.status === 'EXPIRED' || sub.status === 'GRACE' || tenant.status === 'GRACE')) {
      await Promise.all([
        Tenant.updateOne({ _id: tenantId }, { $set: { status: 'ACTIVE', graceEndDate: null } }),
        Subscription.updateOne({ _id: sub._id }, { $set: { status: 'ACTIVE', graceEndDate: null } }),
        invalidateTenantAuthCache(tenantId, tenant.owner),
      ]).catch(() => {});
      tenant.status = 'ACTIVE';
      tenant.graceEndDate = null;
      sub.status = 'ACTIVE';
    }

    const autoPayCheck = evaluateAutoPayEligibility(tenant);
    let daysRemaining = null;
    let isExpired = false;
    let isGracePeriod = false;
    let isReadOnly = false;
    let accessState = 'ACTIVE';
    let graceEndDate = null;
    let canActivate = true;
    let renewalOpenDate = null;
    let renewalDaysLeft = 0;
    let stackedDisplay = null;

    let graceDaysTotal = 0;
    let graceDaysRemaining = 0;

    if (sub && sub.endDate) {
      const now = new Date();
      const end = new Date(sub.endDate);
      const msLeft = end.getTime() - now.getTime();
      daysRemaining = Math.ceil(msLeft / (1000 * 60 * 60 * 24));
      const configuredGraceDays = Math.max(0, Number(sub.graceDays ?? sub.plan?.graceDays ?? 0));
      if (configuredGraceDays > 0) {
        graceEndDate = sub.graceEndDate || tenant?.graceEndDate || computeGraceEndDate(end, null, configuredGraceDays);
      } else if (sub.status === 'HALTED' && (sub.graceEndDate || tenant?.graceEndDate)) {
        graceEndDate = sub.graceEndDate || tenant?.graceEndDate;
      } else {
        graceEndDate = null;
      }
      const graceEndMs = graceEndDate ? new Date(graceEndDate).getTime() : end.getTime();
      graceDaysTotal =
        graceEndDate && graceEndMs > end.getTime()
          ? Math.max(1, Math.round((graceEndMs - end.getTime()) / DAY_MS) || configuredGraceDays)
          : configuredGraceDays;
      graceDaysRemaining =
        graceDaysTotal <= 0
          ? 0
          : msLeft > 0
            ? graceDaysTotal
            : now.getTime() <= graceEndMs
              ? Math.max(1, Math.ceil((graceEndMs - now.getTime()) / DAY_MS))
              : 0;

      if (isAutoPayProtected) {
        isExpired = false;
        isGracePeriod = false;
        isReadOnly = false;
        accessState = 'ACTIVE';
        canActivate = true;
        daysRemaining = Math.max(0, daysRemaining);
        stackedDisplay = msLeft <= 0 ? 'AutoPay Pending Debit' : 'AutoPay Active';
      } else if ((sub.status === 'HALTED' && graceEndDate && now.getTime() <= graceEndMs) || (graceEndDate && msLeft <= 0 && now.getTime() <= graceEndMs)) {
        isExpired = false;
        isGracePeriod = true;
        isReadOnly = true;
        accessState = 'GRACE';
        canActivate = true;
        daysRemaining = 0;
        const graceDaysLeft = Math.max(1, Math.ceil((graceEndMs - now.getTime()) / (1000 * 60 * 60 * 24)));
        stackedDisplay = `Grace (${graceDaysLeft}d left)`;
      } else if (msLeft <= 0 || sub.status === 'EXPIRED' || sub.status === 'HALTED' || tenant?.status === 'EXPIRED') {
        isExpired = true;
        isGracePeriod = false;
        isReadOnly = true;
        accessState = 'EXPIRED';
        canActivate = true;
        daysRemaining = 0;
        stackedDisplay = 'Expired';
        if (tenant.status !== 'EXPIRED' || sub.status !== 'EXPIRED') {
          Promise.all([
            Tenant.updateOne({ _id: tenantId }, { $set: { status: 'EXPIRED' } }),
            Subscription.updateOne({ _id: sub._id }, { $set: { status: 'EXPIRED' } }),
            invalidateTenantAuthCache(tenantId, tenant.owner),
          ]).catch(() => {});
        }
      } else {
        accessState =
          sub.cancelAtCycleEnd || sub.status === 'CANCELLED_AT_CYCLE_END'
            ? 'CANCELLED_AT_CYCLE_END'
            : 'ACTIVE';
        if (sub.plan?.durationType === 'MINUTES' || msLeft < 24 * 60 * 60 * 1000) {
          const minsLeft = Math.max(1, Math.ceil(msLeft / 60000));
          stackedDisplay = minsLeft < 60 ? `${minsLeft} min left` : `${Math.ceil(minsLeft / 60)} hr left`;
        } else if (sub.stackedPreviousDays && sub.stackedPreviousDays > 0) {
          stackedDisplay = `${sub.stackedPreviousDays}+${sub.planDays || 30} day left`;
        } else {
          stackedDisplay = `${daysRemaining} day left`;
        }

        canActivate = true;
        renewalDaysLeft = daysRemaining > 7 ? daysRemaining - 7 : 0;
        if (daysRemaining <= 7) {
          renewalOpenDate = now;
        }
      }
    } else {
      isExpired = true;
      isReadOnly = true;
      accessState = 'EXPIRED';
    }

    const subsById = new Map(history.map((h) => [String(h._id), h]));
    const subsByTx = new Map(
      history.filter((h) => h.transactionRef).map((h) => [String(h.transactionRef), h])
    );
    const addOnsById = new Map((rechargeHistory || []).map((r) => [String(r._id), r]));
    const addOnsByTx = new Map(
      (rechargeHistory || []).filter((r) => r.transactionRef).map((r) => [String(r.transactionRef), r])
    );
    const matchedSubIds = new Set();
    const matchedAddOnIds = new Set();
    const unifiedHistory = [];

    for (const pr of paymentRecords || []) {
      const isSuperAdminPr =
        pr.type === 'ADMIN_ASSIGNED' ||
        pr.verifiedVia === 'SUPER_ADMIN' ||
        pr.verifiedVia === 'MANUAL' ||
        (!String(pr.razorpayPaymentId || '').startsWith('pay_') && /extended with|super admin/i.test(pr.notes || ''));
      const resolvedType = isSuperAdminPr ? 'ADMIN_ASSIGNED' : (pr.type || 'PLAN_PURCHASE');
      const canConsumeSub =
        pr.status === 'SUCCESS' && (resolvedType === 'PLAN_PURCHASE' || resolvedType === 'AUTOPAY_RENEWAL' || resolvedType === 'ADMIN_ASSIGNED');
      const linkedSub = canConsumeSub
        ? (pr.subscription && subsById.get(String(pr.subscription))) ||
          (pr.razorpayPaymentId && subsByTx.get(String(pr.razorpayPaymentId))) ||
          null
        : null;
      if (linkedSub) matchedSubIds.add(String(linkedSub._id));

      if (pr.addOnOrder && addOnsById.has(String(pr.addOnOrder))) {
        matchedAddOnIds.add(String(pr.addOnOrder));
      } else if (resolvedType === 'BOOSTER_RECHARGE' && pr.razorpayPaymentId && addOnsByTx.has(String(pr.razorpayPaymentId))) {
        matchedAddOnIds.add(String(addOnsByTx.get(String(pr.razorpayPaymentId))._id));
      }

      const createdAtVal = pr.createdAt || linkedSub?.createdAt || new Date();
      unifiedHistory.push({
        id: `pay_${pr._id}`,
        paymentRecordId: String(pr._id),
        source: 'PAYMENT',
        type: resolvedType,
        status: pr.status || 'SUCCESS',
        cycleStatus: linkedSub?.status || pr.status || 'SUCCESS',
        title: linkedSub?.plan?.name || pr.planName || 'Payment',
        cycleLabel: pr.cycleLabel || (linkedSub?.plan ? formatCycleLabel(linkedSub.plan.durationType, linkedSub.plan.durationValue) : ''),
        description: pr.notes || linkedSub?.notes || '',
        amount: Number(pr.amount ?? linkedSub?.amountPaid ?? 0),
        paymentMethod: pr.paymentMethod || linkedSub?.paymentMethod || (resolvedType === 'ADMIN_ASSIGNED' ? 'MANUAL' : 'RAZORPAY'),
        startDate: linkedSub?.startDate || null,
        endDate: linkedSub?.endDate || null,
        razorpayPaymentId: pr.razorpayPaymentId || '',
        razorpayOrderId: pr.razorpayOrderId || '',
        razorpaySubscriptionId: resolvedType === 'ADMIN_ASSIGNED' ? '' : (pr.razorpaySubscriptionId || ''),
        invoiceNumber:
          pr.status === 'SUCCESS'
            ? pr.invoiceNumber || (linkedSub && resolvedType !== 'ADMIN_ASSIGNED' ? linkedSub.gstInvoiceNumber : '') || ''
            : '',
        canDownloadReceipt: Boolean(pr.status === 'SUCCESS' && Number(pr.amount || 0) > 0 && resolvedType !== 'ADMIN_ASSIGNED'),
        verifiedVia: pr.verifiedVia || '',
        createdAt: createdAtVal,
        dateKey: getISTParts(createdAtVal).dateKey,
      });
    }

    for (const h of history) {
      if (matchedSubIds.has(String(h._id))) continue;
      const isFree =
        h.paymentStatus === 'FREE' ||
        Number(h.amountPaid || 0) === 0 ||
        h.plan?.planType === 'FREE_TRIAL' ||
        h.plan?.planType === 'FREE';
      const isSuperAdminSub =
        h.paymentMode === 'MANUAL' ||
        h.paymentMethod === 'MANUAL' ||
        /extended with|super admin/i.test(h.notes || '') ||
        (h.paymentMode === 'AUTOPAY' && !h.transactionRef && !/autopay.*renew/i.test(h.notes || ''));
      const resolvedSubType = isSuperAdminSub
        ? 'ADMIN_ASSIGNED'
        : isFree
          ? 'FREE_TRIAL'
          : h.paymentMode === 'AUTOPAY'
            ? 'AUTOPAY_RENEWAL'
            : 'PLAN_PURCHASE';
      const normStatus = h.paymentStatus === 'PENDING' ? 'PENDING' : 'SUCCESS';
      const createdAtVal = h.createdAt || h.startDate || new Date();
      unifiedHistory.push({
        id: `sub_${h._id}`,
        paymentRecordId: null,
        source: 'SUBSCRIPTION',
        type: resolvedSubType,
        status: normStatus,
        cycleStatus: h.status || 'ACTIVE',
        title: h.plan?.name || 'Subscription Plan',
        cycleLabel: h.plan ? formatCycleLabel(h.plan.durationType, h.plan.durationValue) : '',
        description: h.notes || (isSuperAdminSub ? 'Super Admin Activated Plan' : isFree ? 'Free Trial / Complimentary Activation' : 'Plan Activated'),
        amount: Number(h.amountPaid || 0),
        paymentMethod: h.paymentMethod || (isSuperAdminSub ? 'MANUAL' : isFree ? 'FREE' : 'MANUAL'),
        startDate: h.startDate || null,
        endDate: h.endDate || null,
        razorpayPaymentId: h.transactionRef || '',
        razorpayOrderId: h.razorpayOrderId || '',
        razorpaySubscriptionId: resolvedSubType === 'AUTOPAY_RENEWAL' ? (h.razorpaySubscriptionId || '') : '',
        invoiceNumber: isSuperAdminSub ? '' : (h.gstInvoiceNumber || ''),
        canDownloadReceipt: false,
        verifiedVia: isSuperAdminSub ? 'SUPER_ADMIN' : (h.paymentMethod || ''),
        createdAt: createdAtVal,
        dateKey: getISTParts(createdAtVal).dateKey,
      });
    }

    for (const r of rechargeHistory || []) {
      if (matchedAddOnIds.has(String(r._id))) continue;
      const normStatus =
        r.paymentStatus === 'FAILED' ? 'FAILED' : r.paymentStatus === 'PENDING' ? 'PENDING' : 'SUCCESS';
      const createdAtVal = r.createdAt || new Date();
      unifiedHistory.push({
        id: `addon_${r._id}`,
        paymentRecordId: null,
        source: 'ADDON',
        type: 'BOOSTER_RECHARGE',
        status: normStatus,
        cycleStatus: r.paymentStatus || 'PAID',
        title: r.pack?.title || `${r.creditsAdded} ${r.type} Booster`,
        cycleLabel: `+${r.creditsAdded} ${r.type}`,
        description: r.notes || `Booster credits (+${r.creditsAdded} ${r.type})`,
        amount: Number(r.amountPaid || 0),
        paymentMethod: r.paymentMethod || 'UPI',
        startDate: null,
        endDate: null,
        razorpayPaymentId: r.transactionRef || '',
        razorpayOrderId: '',
        razorpaySubscriptionId: '',
        invoiceNumber: '',
        canDownloadReceipt: false,
        verifiedVia: '',
        createdAt: createdAtVal,
        dateKey: getISTParts(createdAtVal).dateKey,
      });
    }

    unifiedHistory.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());

    const payload = {
      currentSubscription: sub
        ? {
            id: sub._id,
            planId: sub.plan?._id,
            planName: sub.plan?.name || 'Active Plan',
            planType: sub.plan?.planType || 'PAID',
            durationType: sub.plan?.durationType || 'MONTHLY',
            durationValue: sub.plan?.durationValue || 1,
            price: sub.plan?.price || 0,
            startDate: sub.startDate,
            endDate: sub.endDate,
            graceEndDate,
            graceDaysTotal,
            graceDaysRemaining,
            dataRetentionUntil: sub.dataRetentionUntil || tenant?.dataRetentionUntil || computeRetentionDate(sub.endDate),
            daysRemaining,
            stackedDisplay,
            stackedPreviousDays: sub.stackedPreviousDays || 0,
            planDays: sub.planDays || 30,
            status: isExpired ? 'EXPIRED' : isGracePeriod ? 'GRACE' : sub.status,
            accessState,
            isExpired,
            isGracePeriod,
            isReadOnly,
            isAutoPayProtected,
            cancelAtCycleEnd: Boolean(sub.cancelAtCycleEnd || sub.status === 'CANCELLED_AT_CYCLE_END'),
            paymentStatus: sub.paymentStatus,
            paymentMode: sub.paymentMode || (tenant?.isAutoPayEnabled ? 'AUTOPAY' : 'ONE_TIME'),
            gstInvoiceNumber: sub.gstInvoiceNumber || '',
            canActivate: true,
            renewalOpenDate,
            renewalDaysLeft,
            isAutoPayEnabled: Boolean(tenant?.isAutoPayEnabled || sub.isAutoPayEnabled),
            autoPayStatus: tenant?.autoPayStatus || (tenant?.isAutoPayEnabled ? 'ACTIVE' : 'INACTIVE'),
            autoPayNextDebitAt: tenant?.autoPayNextDebitAt || null,
            autoPayPaymentUrl: tenant?.autoPayPaymentUrl || '',
          }
        : null,
      accessState,
      isGracePeriod,
      isReadOnly,
      graceEndDate,
      graceDaysTotal,
      graceDaysRemaining,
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
        paymentUrl: tenant?.autoPayPaymentUrl || '',
        planId: tenant?.autoPayPlan || null,
        planName: tenant?.autoPayPlanName || sub?.plan?.name || '',
        amount: Number(tenant?.autoPayAmount || autoPayCheck.amount || 0),
        cycle: tenant?.autoPayCycle || autoPayCheck.cycleLabel || '',
        canSetup: autoPayCheck.canSetup,
        eligibilityCode: autoPayCheck.code || null,
        eligibilityReason: autoPayCheck.reason || '',
        targetPlanName: autoPayCheck.planName || null,
        targetAmount: autoPayCheck.amount || 0,
        authAmount: autoPayCheck.authAmount ?? (Number(autoPayCheck.amount || tenant?.autoPayAmount || 0) >= 5 ? 5 : 1),
        targetCycle: autoPayCheck.cycleLabel || '',
        isIntroAutoPayPlan: Boolean(sub?.plan?.autoPayRenewalDurationType || autoPayCheck.isIntroAutoPayPlan),
        nextDebitDate: tenant?.autoPayNextDebitAt || autoPayCheck.nextDebitDate || null,
        razorpayStatus: tenant?.autoPayRazorpayStatus || '',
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
        paymentMode: h.paymentMode || 'ONE_TIME',
        transactionRef: h.transactionRef,
        gstInvoiceNumber: h.gstInvoiceNumber || '',
        createdAt: h.createdAt,
      })),
      paymentRecords: (paymentRecords || []).map((pr) => ({
        id: pr._id,
        subscriptionId: pr.subscription ? String(pr.subscription) : null,
        type: pr.type,
        status: pr.status || 'SUCCESS',
        planName: pr.planName,
        cycleLabel: pr.cycleLabel || '',
        amount: pr.amount,
        paymentMethod: pr.paymentMethod,
        invoiceNumber: pr.invoiceNumber || '',
        razorpayPaymentId: pr.razorpayPaymentId || '',
        razorpayOrderId: pr.razorpayOrderId || '',
        razorpaySubscriptionId: pr.razorpaySubscriptionId || '',
        notes: pr.notes || '',
        createdAt: pr.createdAt,
      })),
      paymentHistory: unifiedHistory,
    };

    if (!hasPendingPayment) {
      await cache.set(overviewCacheKey, payload, 20);
    }

    return res.json({
      success: true,
      data: payload,
    });
  } catch (error) {
    console.error('getSubscriptionOverview error:', error);
    return res.status(500).json({ success: false, error: error.message || 'Failed to fetch subscription details' });
  }
};

// 2. POST Create Razorpay Order (or 1-Step Combined Plan + AutoPay Subscription) for a Plan
exports.createRazorpayOrder = async (req, res) => {
  try {
    const tenantId = req.tenant._id;
    const { planId, enableAutoPay = false } = req.body;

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
    if (plan.price <= 0 || plan.planType === 'FREE_TRIAL' || plan.planType === 'FREE') {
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

    const hasActiveSamePlanAutoPay =
      Boolean(tenant.isAutoPayEnabled) &&
      tenant.autoPayStatus === 'ACTIVE' &&
      tenant.autoPayPlan &&
      String(tenant.autoPayPlan) === String(plan._id);

    const wantsOneStepAutoPay =
      Boolean(enableAutoPay) &&
      plan.durationType !== 'LIFETIME' &&
      !hasActiveSamePlanAutoPay;

    if (wantsOneStepAutoPay) {
      const billingDurationType = plan.autoPayRenewalDurationType || plan.durationType;
      const billingDurationValue = plan.autoPayRenewalDurationValue || plan.durationValue || 1;
      const cycleLabel = formatCycleLabel(billingDurationType, billingDurationValue);
      const { endDate: projectedEndDate } = calculateStackedDates(tenant.currentSubscription, plan);

      const combined = await createCombinedPlanAutoPaySubscription({
        razorpay,
        keyId,
        plan,
        projectedEndDate,
        billingDurationType,
        billingDurationValue,
        amountInPaise,
        cycleLabel,
        businessName: tenant.businessName,
        tenantId,
        notes: {
          type: 'COMBINED_PLAN_AUTOPAY',
          tenantId: tenantId.toString(),
          planId: plan._id.toString(),
          planName: plan.name,
          storeName: tenant.businessName,
        },
      });

      if (combined?.rzpSub?.id) {
        await recordPaymentEvent({
          tenantId,
          planId: plan._id,
          businessName: tenant.businessName,
          ownerName: req.user?.name || tenant.businessName,
          email: tenant.email || req.user?.email || '',
          phone: tenant.phone || req.user?.phone || '',
          type: 'PLAN_PURCHASE',
          status: 'PENDING',
          amount: plan.price,
          currency: plan.currency || 'INR',
          paymentMethod: 'UPI',
          planName: plan.name,
          cycleLabel,
          razorpaySubscriptionId: combined.rzpSub.id,
          verifiedVia: 'CHECKOUT_INITIATED',
          notes: `1-step Plan + AutoPay checkout initiated for ${plan.name} (Sub: ${combined.rzpSub.id})`,
        });
        await cache.del(`sub_overview_${tenantId}`);

        return res.json({
          success: true,
          isFree: false,
          mode: 'SUBSCRIPTION',
          autoPayEnabledAtPurchase: true,
          subscriptionId: combined.rzpSub.id,
          amount: amountInPaise,
          currency: plan.currency || 'INR',
          keyId,
          nextDebitDate: combined.nextDebitDate,
          plan: {
            id: plan._id,
            name: plan.name,
            price: plan.price,
            durationType: plan.durationType,
            durationValue: plan.durationValue,
            cycleLabel,
          },
          store: {
            name: tenant.businessName,
            email: tenant.email || req.user.email,
            phone: normalizeRazorpayContact(tenant.phone || req.user.phone),
          },
        });
      }
    }

    const options = {
      amount: amountInPaise,
      currency: plan.currency || 'INR',
      payment_capture: 1,
      receipt: `sub_${tenantId.toString().slice(-6)}_${Date.now().toString().slice(-6)}`,
      notes: {
        type: 'ADMIN_PLAN_UPGRADE',
        tenantId: tenantId.toString(),
        planId: plan._id.toString(),
        planName: plan.name,
        storeName: tenant.businessName,
      },
    };

    const order = await razorpay.orders.create(options);

    await recordPaymentEvent({
      tenantId,
      planId: plan._id,
      businessName: tenant.businessName,
      ownerName: req.user?.name || tenant.businessName,
      email: tenant.email || req.user?.email || '',
      phone: tenant.phone || req.user?.phone || '',
      type: 'PLAN_PURCHASE',
      status: 'PENDING',
      amount: plan.price,
      currency: plan.currency || 'INR',
      paymentMethod: 'RAZORPAY',
      planName: plan.name,
      cycleLabel: formatCycleLabel(plan.durationType, plan.durationValue),
      razorpayOrderId: order.id,
      verifiedVia: 'CHECKOUT_INITIATED',
      notes: `Checkout initiated for ${plan.name} (Order: ${order.id})`,
    });
    await cache.del(`sub_overview_${tenantId}`);

    return res.json({
      success: true,
      isFree: false,
      mode: 'ORDER',
      autoPayEnabledAtPurchase: false,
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
        phone: normalizeRazorpayContact(tenant.phone || req.user.phone),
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

// 3. POST Verify Razorpay Payment (Order or 1-Step Combined AutoPay Subscription) and Activate Subscription
exports.verifyRazorpayPayment = async (req, res) => {
  try {
    const tenantId = req.tenant._id;
    const {
      razorpay_order_id = '',
      razorpay_payment_id = '',
      razorpay_signature = '',
      razorpay_subscription_id = '',
      subscriptionId = '',
      planId,
    } = req.body;

    const effectiveSubId = String(razorpay_subscription_id || subscriptionId || '').trim();
    const effectiveOrderId = String(razorpay_order_id || '').trim();

    if (!razorpay_payment_id || !planId || (!effectiveOrderId && !effectiveSubId)) {
      return res.status(400).json({
        success: false,
        error: 'Incomplete payment verification payload (payment_id, planId, and order_id or subscription_id required)',
      });
    }

    const { keySecret } = await resolveRazorpayCredentials();
    if (!keySecret) {
      return res.status(500).json({ success: false, error: 'Razorpay secret not configured on server' });
    }

    let isVerified = false;
    let verifiedVia = 'SIGNATURE';
    let paymentMethodLabel = effectiveSubId ? 'UPI AutoPay' : 'RAZORPAY';
    let amountInPaise = null;
    let resolvedOrderId = effectiveOrderId;
    let rzpSubNextDebitAt = null;

    if (razorpay_signature) {
      if (effectiveSubId) {
        const expectedSubSig = crypto
          .createHmac('sha256', keySecret)
          .update(`${razorpay_payment_id}|${effectiveSubId}`)
          .digest('hex');
        if (timingSafeEqualStr(expectedSubSig, razorpay_signature)) {
          isVerified = true;
        }
      }
      if (!isVerified && effectiveOrderId) {
        const expectedOrderSig = crypto
          .createHmac('sha256', keySecret)
          .update(`${effectiveOrderId}|${razorpay_payment_id}`)
          .digest('hex');
        if (timingSafeEqualStr(expectedOrderSig, razorpay_signature)) {
          isVerified = true;
        }
      }
    }

    // Verify order/subscription ownership, plan & amount against Razorpay & capture authorized payments
    try {
      const { client: razorpay } = await getRazorpayClientAndCreds();
      const [rzpOrder, rzpSub, rzpPayInit] = await Promise.all([
        effectiveOrderId ? razorpay.orders.fetch(effectiveOrderId).catch(() => null) : Promise.resolve(null),
        effectiveSubId ? razorpay.subscriptions.fetch(effectiveSubId).catch(() => null) : Promise.resolve(null),
        isVerified
          ? razorpay.payments.fetch(razorpay_payment_id).catch(() => null)
          : pollRazorpayPaymentStatus(razorpay, razorpay_payment_id, 3, 1200).catch(() => null),
      ]);

      if (rzpSub?.notes?.tenantId && String(rzpSub.notes.tenantId) !== String(tenantId)) {
        return res.status(403).json({ success: false, error: 'Subscription does not belong to this store.' });
      }
      if (rzpSub?.notes?.planId && String(rzpSub.notes.planId) !== String(planId)) {
        return res.status(400).json({ success: false, error: 'Subscription plan mismatch. Transaction rejected.' });
      }
      if (rzpSub) {
        const unixTs = rzpSub.charge_at || rzpSub.current_end || rzpSub.start_at;
        if (unixTs) rzpSubNextDebitAt = new Date(Number(unixTs) * 1000);
      }

      if (rzpOrder?.notes?.tenantId && String(rzpOrder.notes.tenantId) !== String(tenantId)) {
        return res.status(403).json({ success: false, error: 'Order does not belong to this store.' });
      }
      if (rzpOrder?.notes?.planId && String(rzpOrder.notes.planId) !== String(planId)) {
        return res.status(400).json({ success: false, error: 'Order plan mismatch. Transaction rejected.' });
      }
      const reqPlan = await Plan.findById(planId).select('name price durationType durationValue').lean();
      if (reqPlan && rzpOrder?.amount && Math.round(Number(reqPlan.price) * 100) > Number(rzpOrder.amount)) {
        return res.status(400).json({ success: false, error: 'Paid order amount does not match selected plan price.' });
      }

      let rzpPayment = rzpPayInit;
      const matchesOrder = !effectiveOrderId || !rzpPayment?.order_id || rzpPayment.order_id === effectiveOrderId;
      const matchesSub = !effectiveSubId || !rzpPayment?.subscription_id || rzpPayment.subscription_id === effectiveSubId;
      if (rzpPayment && matchesOrder && matchesSub) {
        if (!resolvedOrderId && rzpPayment.order_id) {
          resolvedOrderId = rzpPayment.order_id;
        }
        paymentMethodLabel = formatPaymentMethodFromRazorpay(rzpPayment, paymentMethodLabel);
        amountInPaise = rzpPayment.amount;
        if (
          effectiveSubId &&
          !rzpOrder &&
          reqPlan &&
          rzpPayment.amount &&
          Math.round(Number(reqPlan.price) * 100) > Number(rzpPayment.amount)
        ) {
          return res.status(400).json({ success: false, error: 'Paid amount does not match selected plan price.' });
        }

        if (rzpPayment.status === 'authorized') {
          try {
            rzpPayment = await razorpay.payments.capture(
              razorpay_payment_id,
              rzpPayment.amount,
              rzpPayment.currency || 'INR'
            );
          } catch {
            const refetched = await razorpay.payments.fetch(razorpay_payment_id).catch(() => null);
            if (refetched) rzpPayment = refetched;
          }
        }

        if (!isVerified && rzpPayment.status === 'captured') {
          isVerified = true;
          verifiedVia = 'RAZORPAY_API';
        } else if (rzpPayment.status === 'created' || rzpPayment.status === 'authorized') {
          const tenantInfo = await Tenant.findById(tenantId).select('businessName email phone').lean();
          await recordPaymentEvent({
            tenantId,
            planId,
            businessName: tenantInfo?.businessName || '',
            ownerName: req.user?.name || tenantInfo?.businessName || '',
            email: tenantInfo?.email || req.user?.email || '',
            phone: tenantInfo?.phone || req.user?.phone || '',
            type: 'PLAN_PURCHASE',
            status: 'PENDING',
            amount: rzpPayment.amount ? Math.round(Number(rzpPayment.amount) / 100) : (reqPlan?.price || 0),
            paymentMethod: paymentMethodLabel,
            planName: reqPlan?.name || '',
            cycleLabel: reqPlan ? formatCycleLabel(reqPlan.durationType, reqPlan.durationValue) : '',
            razorpayPaymentId: razorpay_payment_id,
            razorpayOrderId: resolvedOrderId,
            razorpaySubscriptionId: effectiveSubId,
            verifiedVia: 'RAZORPAY_API_PENDING',
            notes: 'Payment received by Razorpay; awaiting bank capture/confirmation.',
          });
          await cache.del(`sub_overview_${tenantId}`);
          return res.status(202).json({
            success: true,
            pending: true,
            status: 'PENDING',
            message: 'Payment bank se confirm ho raha hai. Kuch seconds me automatic activate ho jayega.',
            data: {
              orderId: resolvedOrderId,
              subscriptionId: effectiveSubId,
              paymentId: razorpay_payment_id,
              status: 'PENDING',
            },
          });
        } else if (!isVerified && rzpPayment.status === 'failed') {
          const failMsg = rzpPayment.error_description || rzpPayment.error_reason || 'Payment failed at gateway.';
          const tenantInfo = await Tenant.findById(tenantId).select('businessName email phone').lean();
          await recordPaymentEvent({
            tenantId,
            planId,
            businessName: tenantInfo?.businessName || '',
            ownerName: req.user?.name || tenantInfo?.businessName || '',
            email: tenantInfo?.email || req.user?.email || '',
            phone: tenantInfo?.phone || req.user?.phone || '',
            type: 'PLAN_PURCHASE',
            status: 'FAILED',
            amount: rzpPayment.amount ? Math.round(Number(rzpPayment.amount) / 100) : (reqPlan?.price || 0),
            paymentMethod: paymentMethodLabel,
            planName: reqPlan?.name || '',
            razorpayPaymentId: razorpay_payment_id,
            razorpayOrderId: resolvedOrderId,
            razorpaySubscriptionId: effectiveSubId,
            verifiedVia: 'RAZORPAY_API',
            notes: failMsg,
          });
          await cache.del(`sub_overview_${tenantId}`);
          return res.status(400).json({ success: false, error: failMsg });
        }
      }
    } catch (apiErr) {
      console.warn('verifyRazorpayPayment API check note:', apiErr?.error?.description || apiErr.message);
    }

    if (!isVerified) {
      return res.status(400).json({
        success: false,
        error: 'Razorpay payment signature verification failed. Transaction rejected.',
      });
    }

    try {
      const result = await activateOneTimeOrderSubscription({
        tenantId,
        planId,
        razorpayOrderId: resolvedOrderId,
        razorpayPaymentId: razorpay_payment_id,
        verifiedVia,
        performedByName: req.user?.name || '',
        amountInPaise,
        paymentMethodLabel,
        enableAutoPaySubId: effectiveSubId,
        enableAutoPayNextDebitAt: rzpSubNextDebitAt,
        asyncEmail: true,
      });

      if (result.alreadyProcessed && result.subscription) {
        return res.json({
          success: true,
          message: `Plan "${result.subscription.plan?.name || 'Active Plan'}" is already activated.`,
          data: {
            subscriptionId: result.subscription._id,
            planName: result.subscription.plan?.name || 'Active Plan',
            startDate: result.subscription.startDate,
            endDate: result.subscription.endDate,
            paymentId: razorpay_payment_id,
            autoPayEnabled: Boolean(result.subscription.isAutoPayEnabled || effectiveSubId),
            razorpaySubscriptionId: effectiveSubId || result.subscription.razorpaySubscriptionId || '',
            status: 'ACTIVE',
          },
        });
      }

      if (result.stillProcessing) {
        return res.status(202).json({
          success: true,
          pending: true,
          status: 'PENDING',
          message: 'Payment confirmation process ho raha hai. Kuch seconds me automatic activate ho jayega.',
          data: {
            orderId: resolvedOrderId,
            subscriptionId: effectiveSubId,
            paymentId: razorpay_payment_id,
            status: 'PENDING',
          },
        });
      }

      if (!result.activated) {
        return res.status(404).json({ success: false, error: 'Store or Plan not found for activation' });
      }

      return res.json({
        success: true,
        message: effectiveSubId
          ? `🎉 Payment successful! Plan "${result.plan.name}" activated with AutoPay ON (renews before expiry). Valid until ${formatISTDate(result.subscription.endDate)}`
          : `🎉 Payment successful! Plan "${result.plan.name}" activated. Valid until ${formatISTDate(result.subscription.endDate)}`,
        data: {
          subscriptionId: result.subscription._id,
          planName: result.plan.name,
          startDate: result.subscription.startDate,
          endDate: result.subscription.endDate,
          paymentId: razorpay_payment_id,
          invoiceNumber: result.invoiceNumber || '',
          autoPayEnabled: Boolean(effectiveSubId || result.subscription.isAutoPayEnabled),
          razorpaySubscriptionId: effectiveSubId || result.subscription.razorpaySubscriptionId || '',
          status: 'ACTIVE',
        },
      });
    } catch (dbErr) {
      await Promise.all([
        AuditLog.create({
          action: 'PAYMENT_VERIFIED_DB_RECOVERY_NEEDED',
          entity: 'Tenant',
          entityId: tenantId.toString(),
          performedBy: req.user?.email || 'admin',
          details: { razorpay_order_id: resolvedOrderId, razorpay_subscription_id: effectiveSubId, razorpay_payment_id, planId, error: dbErr.message },
        }).catch(() => {}),
        recordPaymentEvent({
          tenantId,
          planId,
          type: 'PLAN_PURCHASE',
          status: 'PENDING',
          razorpayPaymentId: razorpay_payment_id,
          razorpayOrderId: resolvedOrderId,
          razorpaySubscriptionId: effectiveSubId,
          verifiedVia: 'SIGNATURE_RECOVERY_PENDING',
          notes: `Payment signature verified but DB save hit error: ${dbErr.message}`,
        }),
      ]);
      throw dbErr;
    }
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
    const planGraceDays = Math.max(0, Number(plan.graceDays) || 0);
    const graceEndDate = computeGraceEndDate(endDate, null, planGraceDays);
    const dataRetentionUntil = computeRetentionDate(endDate);
    const isTrialPlan = plan.planType === 'FREE_TRIAL';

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
      status: isTrialPlan ? 'TRIAL' : 'ACTIVE',
      paymentStatus: 'FREE',
      paymentMode: 'FREE',
      amountPaid: 0,
      stackedPreviousDays,
      planDays,
      paymentMethod: 'FREE',
      transactionRef: `FREE_${Date.now()}`,
      notes: `Activated Free/Trial plan on ${formatISTDate(new Date())}`,
    });

    tenant.currentSubscription = newSub._id;
    tenant.status = isTrialPlan ? 'TRIAL' : 'ACTIVE';
    tenant.graceEndDate = null;
    tenant.dataRetentionUntil = dataRetentionUntil;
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
      amount: 0,
      currency: plan.currency || 'INR',
      paymentMethod: 'FREE',
      planName: plan.name,
      cycleLabel: formatCycleLabel(plan.durationType, plan.durationValue),
      verifiedVia: 'FREE_PLAN',
      notes: `Free Plan / Trial "${plan.name}" activated (${newSub._id})`,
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
      message: `🎉 Free Plan "${plan.name}" activated! Valid until ${formatISTDate(endDate)}`,
      data: {
        subscriptionId: newSub._id,
        planName: plan.name,
        startDate,
        endDate,
        status: isTrialPlan ? 'TRIAL' : 'ACTIVE',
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
      payment_capture: 1,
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

    await recordPaymentEvent({
      tenantId,
      businessName: tenant.businessName,
      ownerName: req.user?.name || tenant.businessName,
      email: tenant.email || req.user?.email || '',
      phone: tenant.phone || req.user?.phone || '',
      type: 'BOOSTER_RECHARGE',
      status: 'PENDING',
      amount: pack.price,
      currency: 'INR',
      paymentMethod: 'RAZORPAY',
      planName: `${pack.title} (+${pack.credits} ${pack.type})`,
      razorpayOrderId: order.id,
      verifiedVia: 'CHECKOUT_INITIATED',
      notes: `Booster recharge initiated: ${pack.credits} ${pack.type} (Order: ${order.id})`,
    });
    await cache.del(`sub_overview_${tenantId}`);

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
        phone: normalizeRazorpayContact(tenant.phone || req.user.phone),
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

    if (!razorpay_order_id || !razorpay_payment_id || !packId) {
      return res.status(400).json({
        success: false,
        error: 'Incomplete payment verification payload (order_id, payment_id required)',
      });
    }

    const { keySecret: razorpaySecret } = await resolveRazorpayCredentials();
    if (!razorpaySecret) {
      return res.status(500).json({ success: false, error: 'Razorpay secret not configured on server' });
    }

    let isVerified = false;
    let verifiedVia = 'SIGNATURE';
    let paymentMethodLabel = 'UPI';
    let amountInPaise = null;

    if (razorpay_signature) {
      const expectedSignature = crypto
        .createHmac('sha256', razorpaySecret)
        .update(`${razorpay_order_id}|${razorpay_payment_id}`)
        .digest('hex');
      if (timingSafeEqualStr(expectedSignature, razorpay_signature)) {
        isVerified = true;
      }
    }

    try {
      const { client: razorpay } = await getRazorpayClientAndCreds();
      const [rzpOrder, rzpPayInit] = await Promise.all([
        razorpay.orders.fetch(razorpay_order_id).catch(() => null),
        isVerified
          ? razorpay.payments.fetch(razorpay_payment_id).catch(() => null)
          : pollRazorpayPaymentStatus(razorpay, razorpay_payment_id, 3, 1200).catch(() => null),
      ]);

      if (rzpOrder?.notes?.tenantId && String(rzpOrder.notes.tenantId) !== String(tenantId)) {
        return res.status(403).json({ success: false, error: 'Order does not belong to this store.' });
      }
      if (rzpOrder?.notes?.packId && String(rzpOrder.notes.packId) !== String(packId)) {
        return res.status(400).json({ success: false, error: 'Order pack mismatch. Transaction rejected.' });
      }
      const packCheck = await AddOnPack.findById(packId).select('title type credits price').lean();
      if (packCheck && rzpOrder?.amount && Math.round(Number(packCheck.price) * 100) > Number(rzpOrder.amount)) {
        return res.status(400).json({ success: false, error: 'Paid order amount does not match selected pack price.' });
      }

      let rzpPayment = rzpPayInit;
      if (rzpPayment && (!rzpPayment.order_id || rzpPayment.order_id === razorpay_order_id)) {
        paymentMethodLabel = formatPaymentMethodFromRazorpay(rzpPayment, 'UPI');
        amountInPaise = rzpPayment.amount;
        if (rzpPayment.status === 'authorized') {
          try {
            rzpPayment = await razorpay.payments.capture(
              razorpay_payment_id,
              rzpPayment.amount,
              rzpPayment.currency || 'INR'
            );
          } catch {
            const refetched = await razorpay.payments.fetch(razorpay_payment_id).catch(() => null);
            if (refetched) rzpPayment = refetched;
          }
        }

        if (!isVerified && rzpPayment.status === 'captured') {
          isVerified = true;
          verifiedVia = 'RAZORPAY_API';
        } else if (rzpPayment.status === 'created' || rzpPayment.status === 'authorized') {
          const tenantInfo = await Tenant.findById(tenantId).select('businessName email phone').lean();
          await recordPaymentEvent({
            tenantId,
            businessName: tenantInfo?.businessName || '',
            ownerName: req.user?.name || tenantInfo?.businessName || '',
            email: tenantInfo?.email || req.user?.email || '',
            phone: tenantInfo?.phone || req.user?.phone || '',
            type: 'BOOSTER_RECHARGE',
            status: 'PENDING',
            amount: rzpPayment.amount ? Math.round(Number(rzpPayment.amount) / 100) : (packCheck?.price || 0),
            paymentMethod: paymentMethodLabel,
            planName: packCheck ? `${packCheck.title} (+${packCheck.credits} ${packCheck.type})` : 'Booster Pack',
            razorpayPaymentId: razorpay_payment_id,
            razorpayOrderId: razorpay_order_id,
            verifiedVia: 'RAZORPAY_API_PENDING',
            notes: 'Booster payment received; awaiting bank capture/confirmation.',
          });
          await cache.del(`sub_overview_${tenantId}`);
          return res.status(202).json({
            success: true,
            pending: true,
            status: 'PENDING',
            message: 'Recharge payment bank se confirm ho raha hai. Kuch seconds me credits add ho jayenge.',
            data: {
              orderId: razorpay_order_id,
              paymentId: razorpay_payment_id,
              status: 'PENDING',
            },
          });
        } else if (!isVerified && rzpPayment.status === 'failed') {
          const failMsg = rzpPayment.error_description || rzpPayment.error_reason || 'Recharge payment failed.';
          const tenantInfo = await Tenant.findById(tenantId).select('businessName email phone').lean();
          await recordPaymentEvent({
            tenantId,
            businessName: tenantInfo?.businessName || '',
            ownerName: req.user?.name || tenantInfo?.businessName || '',
            email: tenantInfo?.email || req.user?.email || '',
            phone: tenantInfo?.phone || req.user?.phone || '',
            type: 'BOOSTER_RECHARGE',
            status: 'FAILED',
            amount: rzpPayment.amount ? Math.round(Number(rzpPayment.amount) / 100) : (packCheck?.price || 0),
            paymentMethod: paymentMethodLabel,
            planName: packCheck ? `${packCheck.title} (+${packCheck.credits} ${packCheck.type})` : 'Booster Pack',
            razorpayPaymentId: razorpay_payment_id,
            razorpayOrderId: razorpay_order_id,
            verifiedVia: 'RAZORPAY_API',
            notes: failMsg,
          });
          await cache.del(`sub_overview_${tenantId}`);
          return res.status(400).json({ success: false, error: failMsg });
        }
      }
    } catch (apiErr) {
      console.warn('verifyAddOnPayment API check note:', apiErr?.error?.description || apiErr.message);
    }

    if (!isVerified) {
      return res.status(400).json({
        success: false,
        error: 'Razorpay payment signature verification failed. Transaction rejected.',
      });
    }

    const result = await fulfillAddOnOrder({
      tenantId,
      packId,
      razorpayOrderId: razorpay_order_id,
      razorpayPaymentId: razorpay_payment_id,
      verifiedVia,
      performedByName: req.user?.name || '',
      amountInPaise,
      paymentMethodLabel,
      asyncEmail: true,
    });

    if (result.alreadyProcessed && result.addOnOrder) {
      const t = result.tenant || (await Tenant.findById(tenantId).lean());
      const ord = result.addOnOrder;
      return res.json({
        success: true,
        message: `Recharge already credited (+${ord.creditsAdded} ${ord.type} credits).`,
        data: {
          orderId: ord._id,
          type: ord.type,
          creditsAdded: ord.creditsAdded,
          newBalance: ord.type === 'SMS' ? (t?.smsBalance || 0) : (t?.whatsAppBalance || 0),
          planBalance: ord.type === 'SMS' ? (t?.smsPlanBalance || 0) : (t?.whatsAppPlanBalance || 0),
          boosterBalance: ord.type === 'SMS' ? (t?.smsBoosterBalance || 0) : (t?.whatsAppBoosterBalance || 0),
        },
      });
    }

    if (result.stillProcessing) {
      return res.status(202).json({
        success: true,
        pending: true,
        status: 'PENDING',
        message: 'Recharge credits add ho rahe hain. Kuch seconds me balance update ho jayega.',
        data: { orderId: razorpay_order_id, paymentId: razorpay_payment_id, status: 'PENDING' },
      });
    }

    if (!result.fulfilled) {
      return res.status(404).json({ success: false, error: 'Store or Add-On pack not found' });
    }

    const { addOnOrder, pack, updatedTenant } = result;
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
      if (!tenant.razorpaySubscriptionId) {
        return res.status(400).json({
          success: false,
          error: `Please authorize UPI AutoPay for ${check.planName} (₹${check.amount} • ${check.cycleLabel}) first.`,
        });
      }
      try {
        const { client: razorpay } = await getRazorpayClientAndCreds();
        const rzpSub = await razorpay.subscriptions.fetch(tenant.razorpaySubscriptionId);
        if (!rzpSub || !['authenticated', 'active'].includes(rzpSub.status)) {
          return res.status(400).json({
            success: false,
            error: `Razorpay AutoPay mandate is ${rzpSub?.status || 'inactive'}. Please authorize a fresh AutoPay mandate.`,
          });
        }
        tenant.autoPayRazorpayStatus = rzpSub.status;
      } catch (fetchErr) {
        return res.status(400).json({
          success: false,
          error: fetchErr?.error?.description || fetchErr.message || 'Unable to verify mandate on Razorpay.',
        });
      }
    } else if (tenant.razorpaySubscriptionId) {
      try {
        const { client: razorpay } = await getRazorpayClientAndCreds();
        const cancelRes = await cancelRazorpaySubscriptionSafely(razorpay, tenant.razorpaySubscriptionId);
        if (cancelRes?.cancelMode === 'IMMEDIATE') {
          tenant.razorpaySubscriptionId = null;
        }
        tenant.autoPayRazorpayStatus = 'cancelled';
      } catch (cancelErr) {
        return res.status(502).json({
          success: false,
          error: cancelErr?.error?.description || cancelErr.message || 'Failed to cancel AutoPay mandate on Razorpay.',
        });
      }
    }

    tenant.isAutoPayEnabled = nextVal;
    if (!nextVal) {
      tenant.autoPayStatus = 'CANCELLED';
      tenant.autoPayFailureReason = 'Disabled by user';
    } else {
      tenant.autoPayStatus = 'ACTIVE';
      tenant.autoPayFailureReason = null;
    }

    if (tenant.currentSubscription) {
      const stillPaid = tenant.currentSubscription.endDate && new Date(tenant.currentSubscription.endDate) > new Date();
      await Subscription.findByIdAndUpdate(tenant.currentSubscription._id, {
        isAutoPayEnabled: nextVal,
        autoRenew: nextVal,
        autopayStatus: nextVal ? 'ACTIVE' : 'CANCELLED',
        ...(!nextVal && stillPaid ? { cancelAtCycleEnd: true, status: 'CANCELLED_AT_CYCLE_END' } : {}),
      });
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
    // Razorpay default future-start UPI AutoPay auth fee is ₹5 (500 paise) — covers ₹2.36 fee on >=₹5 plans;
    // capped at plan amount (e.g. ₹1 on ₹1 plans) so UPI mandate max_amount never fails.
    const authAmountInPaise = amountInPaise >= 500 ? 500 : Math.max(100, amountInPaise);
    const authAmountRupees = Math.max(1, Math.round(authAmountInPaise / 100));

    // Before cancelling any non-ACTIVE Razorpay subscription, reconcile first so any completed retry renews cleanly
    if (tenant.razorpaySubscriptionId && tenant.autoPayStatus !== 'ACTIVE') {
      await reconcileTenantAutoPayFromRazorpay(tenant, { bypassThrottle: true }).catch(() => {});
      const refreshed = await Tenant.findById(tenantId).select('isAutoPayEnabled autoPayStatus razorpaySubscriptionId').lean();
      if (refreshed?.isAutoPayEnabled && refreshed?.autoPayStatus === 'ACTIVE') {
        return res.status(409).json({
          success: false,
          code: 'AUTOPAY_ALREADY_RECOVERED',
          error: 'Your previous AutoPay payment succeeded and AutoPay is already active! Refreshing status.',
        });
      }
      await cancelRazorpaySubscriptionSafely(razorpay, tenant.razorpaySubscriptionId, false).catch(() => {});
    }

    // Cancel any lingering uncompleted Razorpay Subscription created during an abandoned setup attempt by this store
    const lingeringDrafts = await PaymentRecord.find({
      tenant: tenantId,
      type: 'AUTOPAY_VERIFICATION',
      status: 'PENDING',
      razorpaySubscriptionId: { $nin: ['', null] },
    })
      .sort({ createdAt: -1 })
      .limit(5)
      .lean();
    for (const draft of lingeringDrafts) {
      if (draft.razorpaySubscriptionId && draft.razorpaySubscriptionId !== tenant.razorpaySubscriptionId) {
        try {
          const dSub = await razorpay.subscriptions.fetch(draft.razorpaySubscriptionId).catch(() => null);
          if (dSub?.status === 'created') {
            await cancelRazorpaySubscriptionSafely(razorpay, draft.razorpaySubscriptionId, false).catch(() => {});
          }
        } catch {}
      }
    }

    // Primary Real Flow: Razorpay Subscriptions API so checkout displays exact recurring ₹amount + cycle
    if (check.razorpayPeriod) {
      try {
        const rzpPlan = await getOrCreateRazorpayPlan({
          razorpay,
          keyId,
          plan,
          razorpayPeriod: check.razorpayPeriod,
          amountInPaise,
          cycleLabel: check.cycleLabel,
          businessName: tenant.businessName,
          tenantId,
        });

        const { startAt } = computePreExpirySubscriptionStartAt({
          endDate: currentSub.endDate,
          billingDurationType: check.durationType,
        });

        const rzpSub = await razorpay.subscriptions.create({
          plan_id: rzpPlan.id,
          total_count:
            check.durationType === 'MINUTES'
              ? 3
              : check.razorpayPeriod.period === 'yearly'
                ? 5
                : check.razorpayPeriod.period === 'monthly'
                  ? 24
                  : 52,
          quantity: 1,
          customer_notify: 1,
          start_at: startAt,
          // Explicit mandate verification addon (₹5 on >=₹5 plans, capped at plan price for ₹1–₹4 plans)
          addons: [
            {
              item: {
                name: 'UPI AutoPay Mandate Verification',
                amount: authAmountInPaise,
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
            authAmount: String(authAmountRupees),
            amount: String(check.amount),
            cycle: check.cycleLabel,
          },
        });

        await recordPaymentEvent({
          tenantId,
          planId: plan._id,
          subscriptionId: null,
          businessName: tenant.businessName,
          ownerName: req.user?.name || tenant.businessName,
          email: tenant.email || req.user?.email || '',
          phone: tenant.phone || req.user?.phone || '',
          type: 'AUTOPAY_VERIFICATION',
          status: 'PENDING',
          amount: authAmountRupees,
          currency: plan.currency || 'INR',
          paymentMethod: 'UPI AutoPay',
          planName: plan.name,
          cycleLabel: check.cycleLabel,
          razorpaySubscriptionId: rzpSub.id,
          verifiedVia: 'CHECKOUT_INITIATED',
          notes: `UPI AutoPay mandate initiated for ${plan.name} (${rzpSub.id})`,
        });
        await cache.del(`sub_overview_${tenantId}`);

        return res.json({
          success: true,
          mode: 'SUBSCRIPTION',
          subscriptionId: rzpSub.id,
          razorpayPlanId: rzpPlan.id,
          amount: authAmountInPaise,
          authAmount: authAmountRupees,
          displayAmount: check.amount,
          cycleLabel: check.cycleLabel,
          nextDebitDate: new Date(startAt * 1000),
          currency: plan.currency || 'INR',
          keyId,
          store: {
            name: tenant.businessName,
            email: tenant.email || req.user.email,
            phone: normalizeRazorpayContact(tenant.phone || req.user.phone),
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

    // Fallback Order Mandate (only when Razorpay subscription creation isn't possible): include payment_capture: 1
    const verifyAmountInPaise = authAmountInPaise;
    const options = {
      amount: verifyAmountInPaise,
      currency: plan.currency || 'INR',
      payment_capture: 1,
      receipt: `mandate_${tenantId.toString().slice(-6)}_${Date.now().toString().slice(-6)}`,
      notes: {
        type: 'UPI_AUTOPAY_MANDATE',
        tenantId: tenantId.toString(),
        storeName: tenant.businessName,
        planId: plan._id.toString(),
        planName: plan.name,
        authAmount: String(authAmountRupees),
        recurringAmount: String(check.amount),
        cycle: check.cycleLabel,
      },
    };

    const order = await razorpay.orders.create(options);

    await recordPaymentEvent({
      tenantId,
      planId: plan._id,
      subscriptionId: null,
      businessName: tenant.businessName,
      ownerName: req.user?.name || tenant.businessName,
      email: tenant.email || req.user?.email || '',
      phone: tenant.phone || req.user?.phone || '',
      type: 'AUTOPAY_VERIFICATION',
      status: 'PENDING',
      amount: authAmountRupees,
      currency: plan.currency || 'INR',
      paymentMethod: 'UPI AutoPay',
      planName: plan.name,
      cycleLabel: check.cycleLabel,
      razorpayOrderId: order.id,
      verifiedVia: 'CHECKOUT_INITIATED',
      notes: `UPI AutoPay mandate initiated for ${plan.name} (Order: ${order.id})`,
    });
    await cache.del(`sub_overview_${tenantId}`);

    return res.json({
      success: true,
      mode: 'ORDER',
      orderId: order.id,
      amount: order.amount,
      authAmount: authAmountRupees,
      displayAmount: check.amount,
      cycleLabel: check.cycleLabel,
      nextDebitDate: currentSub.endDate,
      currency: order.currency,
      keyId,
      store: {
        name: tenant.businessName,
        email: tenant.email || req.user.email,
        phone: normalizeRazorpayContact(tenant.phone || req.user.phone),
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

    let check = evaluateAutoPayEligibility(tenant);
    if (!check.canSetup && check.code === 'SUBSCRIPTION_EXPIRED') {
      const subEnd = tenant.currentSubscription?.endDate ? new Date(tenant.currentSubscription.endDate) : null;
      const planObj = tenant.currentSubscription?.plan;
      const isPaidNonTrial =
        planObj &&
        tenant.currentSubscription?.status !== 'TRIAL' &&
        planObj.planType !== 'FREE_TRIAL' &&
        planObj.planType !== 'FREE' &&
        Number(planObj.price) > 0 &&
        planObj.durationType !== 'LIFETIME';
      if (isPaidNonTrial && subEnd && Date.now() - subEnd.getTime() <= 4 * 60 * 60 * 1000) {
        const billingDurationType = planObj.autoPayRenewalDurationType || planObj.durationType;
        const billingDurationValue = planObj.autoPayRenewalDurationValue || planObj.durationValue || 1;
        check = {
          canSetup: true,
          planId: planObj._id,
          planName: planObj.name,
          amount: Number(planObj.price),
          durationType: billingDurationType,
          durationValue: billingDurationValue,
          cycleLabel: formatCycleLabel(billingDurationType, billingDurationValue),
          nextDebitDate: new Date(Date.now() + (billingDurationType === 'MINUTES' ? 180 : 25 * 3600) * 1000),
        };
      }
    }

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
      return timingSafeEqualStr(expected, razorpay_signature);
    };

    let isVerified = false;
    let verifiedVia = 'SIGNATURE';
    let resolvedOrderId = effectiveOrderId;
    let resolvedSubId = effectiveSubId;
    let paidAmountRupees = check.authAmount ?? (Number(check.amount) >= 5 ? 5 : 1);
    let resolvedMethod = method || 'UPI (Google Pay / PhonePe)';
    let pendingState = false;
    let failureReason = 'Razorpay mandate signature & API verification failed';

    // Check all valid Razorpay HMAC signature formats (Subscription, Addon Order, or Order)
    if (
      (effectiveSubId && hmacMatch(`${cleanPayId}|${effectiveSubId}`)) ||
      (effectiveOrderId && hmacMatch(`${effectiveOrderId}|${cleanPayId}`)) ||
      (effectiveSubId && hmacMatch(`${effectiveSubId}|${cleanPayId}`))
    ) {
      isVerified = true;
    }

    // Verify ownership & capture authorized ₹1 payment on Razorpay REST API cleanly
    try {
      const { client: razorpay } = await getRazorpayClientAndCreds();
      const [rzpPaymentInit, rzpSub] = await Promise.all([
        isVerified
          ? razorpay.payments.fetch(cleanPayId).catch(() => null)
          : pollRazorpayPaymentStatus(razorpay, cleanPayId, 3, 1200).catch(() => null),
        effectiveSubId ? razorpay.subscriptions.fetch(effectiveSubId).catch(() => null) : Promise.resolve(null),
      ]);

      let rzpPayment = rzpPaymentInit;
      if (rzpPayment && rzpPayment.status === 'authorized') {
        try {
          rzpPayment = await razorpay.payments.capture(
            cleanPayId,
            rzpPayment.amount,
            rzpPayment.currency || 'INR'
          );
        } catch {
          const refetched = await razorpay.payments.fetch(cleanPayId).catch(() => null);
          if (refetched) rzpPayment = refetched;
        }
      }

      if (rzpPayment) {
        if (rzpPayment.order_id && !resolvedOrderId) resolvedOrderId = rzpPayment.order_id;
        if (rzpPayment.amount) paidAmountRupees = Math.max(1, Math.round(Number(rzpPayment.amount) / 100));
        resolvedMethod = formatPaymentMethodFromRazorpay(rzpPayment, resolvedMethod);

        // Verify payment actually belongs to this subscription/order/tenant when signature isn't already verified
        let paymentBelongsToTarget = isVerified;
        if (!paymentBelongsToTarget) {
          if (effectiveOrderId && rzpPayment.order_id === effectiveOrderId) paymentBelongsToTarget = true;
          if (effectiveSubId && rzpPayment.subscription_id === effectiveSubId) paymentBelongsToTarget = true;
          if (rzpPayment.notes?.tenantId && String(rzpPayment.notes.tenantId) === String(tenantId)) paymentBelongsToTarget = true;
          if (!paymentBelongsToTarget && effectiveSubId && rzpPayment.invoice_id) {
            const pInv = await razorpay.invoices.fetch(rzpPayment.invoice_id).catch(() => null);
            if (pInv && String(pInv.subscription_id) === String(effectiveSubId)) {
              paymentBelongsToTarget = true;
            }
          }
          if (!paymentBelongsToTarget && effectiveSubId && typeof razorpay.invoices?.all === 'function') {
            const subInvs = await razorpay.invoices.all({ subscription_id: effectiveSubId, count: 10 }).catch(() => null);
            if ((subInvs?.items || []).some((inv) => inv.payment_id === cleanPayId || (rzpPayment.order_id && inv.order_id === rzpPayment.order_id))) {
              paymentBelongsToTarget = true;
            }
          }
          if (!paymentBelongsToTarget && rzpSub && ['authenticated', 'active'].includes(rzpSub.status)) {
            if (!rzpSub.notes?.tenantId || String(rzpSub.notes.tenantId) === String(tenantId)) {
              paymentBelongsToTarget = true;
            }
          }
          if (!paymentBelongsToTarget && rzpPayment.status === 'created' && (!rzpSub?.notes?.tenantId || String(rzpSub.notes.tenantId) === String(tenantId))) {
            pendingState = true;
          }
        }

        if (!isVerified && paymentBelongsToTarget) {
          if (rzpPayment.order_id && hmacMatch(`${rzpPayment.order_id}|${cleanPayId}`)) {
            isVerified = true;
            verifiedVia = 'ORDER_SIGNATURE';
          } else if (
            rzpPayment.status === 'captured' &&
            (!effectiveSubId || !rzpSub || ['authenticated', 'active', 'pending'].includes(rzpSub.status))
          ) {
            isVerified = true;
            verifiedVia = rzpSub ? 'RAZORPAY_API' : 'RAZORPAY_PAYMENT_API';
          } else if (
            rzpPayment.status === 'authorized' &&
            rzpSub &&
            ['authenticated', 'active'].includes(rzpSub.status)
          ) {
            isVerified = true;
            verifiedVia = 'RAZORPAY_API';
          } else if (rzpPayment.status === 'created' || (rzpPayment.status === 'authorized' && (!rzpSub || rzpSub.status === 'created'))) {
            pendingState = true;
          } else if (rzpPayment.status === 'failed') {
            failureReason = rzpPayment.error_description || rzpPayment.error_reason || 'UPI AutoPay authorization failed.';
          }
        } else if (!isVerified && rzpPayment.status === 'failed') {
          failureReason = rzpPayment.error_description || rzpPayment.error_reason || 'UPI AutoPay authorization failed.';
        }
      } else if (!isVerified && rzpSub && ['authenticated', 'active'].includes(rzpSub.status)) {
        if (!rzpSub.notes?.tenantId || String(rzpSub.notes.tenantId) === String(tenantId)) {
          isVerified = true;
          verifiedVia = 'RAZORPAY_SUB_API';
        }
      }
    } catch (apiErr) {
      console.warn('Razorpay API mandate verification check note:', apiErr?.error?.description || apiErr.message);
    }

    if (pendingState && !isVerified) {
      await recordPaymentEvent({
        tenantId,
        planId: check.planId,
        subscriptionId: null,
        businessName: tenant.businessName,
        ownerName: tenant.owner?.name || req.user?.name || tenant.businessName,
        email: tenant.email || tenant.owner?.email || req.user?.email || '',
        phone: tenant.phone || tenant.owner?.phone || req.user?.phone || '',
        type: 'AUTOPAY_VERIFICATION',
        status: 'PENDING',
        amount: paidAmountRupees,
        paymentMethod: resolvedMethod,
        planName: check.planName,
        cycleLabel: check.cycleLabel,
        razorpayPaymentId: cleanPayId,
        razorpayOrderId: resolvedOrderId,
        razorpaySubscriptionId: resolvedSubId,
        verifiedVia: 'RAZORPAY_API_PENDING',
        notes: 'UPI AutoPay mandate received; awaiting confirmation from your UPI app/bank.',
      });
      await cache.del(`sub_overview_${tenantId}`);
      return res.status(202).json({
        success: true,
        pending: true,
        status: 'PENDING',
        message: 'UPI AutoPay authorization bank se confirm ho raha hai. Kuch seconds me active ho jayega.',
        data: {
          subscriptionId: resolvedSubId,
          orderId: resolvedOrderId,
          paymentId: cleanPayId,
          status: 'PENDING',
        },
      });
    }

    if (!isVerified) {
      await recordPaymentEvent({
        tenantId,
        planId: check.planId,
        subscriptionId: null,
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
        notes: failureReason,
      });
      await cache.del(`sub_overview_${tenantId}`);

      return res.status(400).json({
        success: false,
        error: failureReason || 'Razorpay mandate signature verification failed.',
      });
    }

    const mandateResult = await activateAutoPayMandateRecord({
      tenant,
      plan: tenant.currentSubscription.plan,
      cleanPayId,
      resolvedOrderId,
      resolvedSubId,
      paidAmountRupees,
      resolvedMethod,
      verifiedVia,
      performedByName: req.user?.name || '',
      asyncEmail: true,
    });

    return res.json({
      success: true,
      message: `UPI AutoPay active for ${check.planName} (₹${check.amount} • ${check.cycleLabel}). Next auto-debit scheduled for ${new Date(mandateResult.nextDebitDate || check.nextDebitDate).toLocaleDateString('en-IN')}.`,
      data: {
        isEnabled: true,
        isAutoPayEnabled: true,
        status: 'ACTIVE',
        autoPayStatus: 'ACTIVE',
        mandateId: mandateResult.mandateRef || resolvedSubId || cleanPayId,
        autoPayMandateId: mandateResult.mandateRef || resolvedSubId || cleanPayId,
        razorpaySubscriptionId: tenant.razorpaySubscriptionId,
        planId: check.planId,
        planName: check.planName,
        amount: check.amount,
        cycle: check.cycleLabel,
        nextDebitDate: mandateResult.nextDebitDate || check.nextDebitDate,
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

// 10. POST Cancel AutoPay Mandate (Uses Razorpay cancel_at_cycle_end: 1 where supported, preserves paid access)
exports.cancelAutoPay = async (req, res) => {
  try {
    const tenantId = req.tenant._id;
    const tenant = await Tenant.findById(tenantId).populate('currentSubscription');
    if (!tenant) return res.status(404).json({ success: false, error: 'Store not found' });

    const activeSubId = tenant.razorpaySubscriptionId;
    let rzpCancelMode = 'LOCAL_ONLY';

    if (activeSubId) {
      try {
        const { client: razorpay } = await getRazorpayClientAndCreds();
        const result = await cancelRazorpaySubscriptionSafely(razorpay, activeSubId);
        rzpCancelMode = result?.cancelMode || 'CANCEL_AT_CYCLE_END';
      } catch (rzpErr) {
        const desc = String(rzpErr?.error?.description || rzpErr.message || '').toLowerCase();
        if (desc.includes('already cancelled') || desc.includes('not cancelable') || desc.includes('does not exist') || desc.includes('completed')) {
          rzpCancelMode = 'IMMEDIATE';
        } else {
          return res.status(502).json({
            success: false,
            error: rzpErr?.error?.description || rzpErr.message || 'Failed to cancel AutoPay mandate with Razorpay. Please retry.',
          });
        }
      }
    }

    const reasonText = req.body.reason || 'Cancelled by store admin';
    tenant.isAutoPayEnabled = false;
    tenant.autoPayStatus = 'CANCELLED';
    tenant.autoPayRazorpayStatus = 'cancelled';
    tenant.autoPayFailureReason = reasonText;
    // Keep razorpaySubscriptionId reference if cancel_at_cycle_end so webhook/reconcile recognizes it
    if (rzpCancelMode === 'IMMEDIATE' || rzpCancelMode === 'LOCAL_ONLY') {
      tenant.razorpaySubscriptionId = null;
    }

    const currentSub = tenant.currentSubscription;
    let exactEndDate = currentSub?.endDate || new Date();
    const isStillPaid = new Date(exactEndDate) > new Date();

    if (currentSub) {
      await Subscription.findByIdAndUpdate(currentSub._id, {
        isAutoPayEnabled: false,
        autoRenew: false,
        autopayStatus: 'CANCELLED',
        cancelAtCycleEnd: isStillPaid,
        status: isStillPaid ? 'CANCELLED_AT_CYCLE_END' : 'CANCELLED',
      });
    }

    await tenant.save();
    await cache.del(`sub_overview_${tenantId}`);
    await cache.del(`stats_${tenantId}`);
    await invalidateTenantAuthCache(tenantId, tenant.owner);

    const adminEmail = tenant.email || req.user?.email;
    const endDateFormatted = formatISTDate(exactEndDate);
    if (adminEmail) {
      await sendLifecycleEmailOnce({
        tenantId: tenant._id,
        alertKey: `CANCELLED_AT_CYCLE_END:${tenant.razorpaySubscriptionId || tenant.autoPayMandateId || 'local'}:${getISTParts(new Date()).dateKey}`,
        toEmail: adminEmail,
        ownerName: req.user?.name || tenant.businessName,
        businessName: tenant.businessName,
        eventType: 'CANCELLED_AT_CYCLE_END',
        planName: tenant.autoPayPlanName || 'Subscription Plan',
        endDate: exactEndDate,
        reason: reasonText,
      });
    }

    return res.json({
      success: true,
      message: isStillPaid
        ? `Auto-renewal cancelled. Your plan remains active until ${endDateFormatted}.`
        : 'UPI AutoPay mandate cancelled. No further auto-debits will occur.',
      data: {
        isEnabled: false,
        isAutoPayEnabled: false,
        autoRenew: false,
        cancelAtCycleEnd: isStillPaid,
        accessUntil: exactEndDate,
        accessUntilFormatted: endDateFormatted,
        status: 'CANCELLED',
        autoPayStatus: 'CANCELLED',
        mandateId: tenant.autoPayMandateId || null,
        razorpaySubscriptionId: tenant.razorpaySubscriptionId || null,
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

// 11. GET Sync AutoPay Status (Live sync from Razorpay where subscription ID exists)
exports.syncAutoPayStatus = async (req, res) => {
  try {
    const tenantId = req.tenant._id;
    let tenant = await Tenant.findById(tenantId);
    if (!tenant) return res.status(404).json({ success: false, error: 'Store not found' });

    if (tenant.razorpaySubscriptionId) {
      try {
        await reconcileTenantAutoPayFromRazorpay(tenant, { bypassThrottle: true });
        tenant = (await Tenant.findById(tenantId)) || tenant;
      } catch (syncErr) {
        console.warn('Live Razorpay sync notice:', syncErr.message);
      }
    }

    return res.json({
      success: true,
      data: {
        isAutoPayEnabled: Boolean(tenant.isAutoPayEnabled),
        autoPayStatus: tenant.autoPayStatus || 'INACTIVE',
        autoPayMandateId: tenant.autoPayMandateId,
        razorpaySubscriptionId: tenant.razorpaySubscriptionId || null,
        autoPayMethod: tenant.autoPayMethod,
        authorizedAt: tenant.autoPayAuthorizedAt,
        failureReason: tenant.autoPayFailureReason,
        paymentUrl: tenant.autoPayPaymentUrl || '',
      },
    });
  } catch (error) {
    console.error('syncAutoPayStatus error:', error);
    return res.status(500).json({ success: false, error: error.message || 'Failed to sync AutoPay status' });
  }
};

// 12. POST Reconcile Store Payments with Razorpay (safe idempotent admin sync)
exports.reconcileOwnPayments = async (req, res) => {
  try {
    const tenantId = req.tenant._id;
    const { razorpayPaymentId, razorpayOrderId } = req.body || {};

    const result = await reconcileTenantAllRazorpayPayments(tenantId, {
      orderId: razorpayOrderId || '',
      paymentId: razorpayPaymentId || '',
      performedBy: req.user?.email || req.user?._id?.toString() || 'store-admin',
    });

    await cache.del(`sub_overview_${tenantId}`);
    await cache.del(`stats_${tenantId}`);
    await invalidateTenantAuthCache(tenantId, req.tenant?.owner);

    const renewedOrActivated = (result.actions || []).filter((a) => a.renewed || a.activated || a.renewedAny).length;
    return res.json({
      success: true,
      message: renewedOrActivated > 0 || result.generatedInvoices > 0
        ? `Synced ${renewedOrActivated} subscription/payment update(s) & ${result.generatedInvoices || 0} GST invoice(s) from Razorpay.`
        : 'Subscription and payment records are already up to date with Razorpay.',
      data: result,
    });
  } catch (error) {
    console.error('reconcileOwnPayments error:', error);
    return res.status(500).json({
      success: false,
      error: error.message || 'Failed to reconcile payments with Razorpay',
    });
  }
};

// 13. GET Download SaaS GST Invoice PDF for a PaymentRecord
exports.downloadSaasGstInvoicePdf = async (req, res) => {
  try {
    const tenantId = req.tenant._id;
    const { paymentId } = req.params;

    const payment = await PaymentRecord.findOne({ _id: paymentId, tenant: tenantId }).lean();
    if (!payment) {
      return res.status(404).json({ success: false, error: 'Payment record not found' });
    }
    if (payment.status !== 'SUCCESS') {
      return res.status(400).json({ success: false, error: 'GST Invoice is only available for successful payments' });
    }

    const [tenant, subDoc] = await Promise.all([
      Tenant.findById(tenantId).lean(),
      payment.subscription ? Subscription.findById(payment.subscription).populate('plan').lean() : Promise.resolve(null),
    ]);
    const invoiceResult = await ensureGstInvoiceForPayment(payment, {
      tenant,
      subscription: subDoc,
      plan: subDoc?.plan || null,
    });

    const filename = `${invoiceResult?.invoiceNumber || `Invoice-${paymentId}`}.pdf`;
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    return res.send(invoiceResult.pdfBuffer);
  } catch (error) {
    console.error('downloadSaasGstInvoicePdf error:', error);
    return res.status(500).json({
      success: false,
      error: error.message || 'Failed to generate GST Invoice PDF',
    });
  }
};

// 14. POST Check / Recover Pending Checkout Order or Subscription (used on modal dismiss / timeout recovery)
exports.checkPendingPayment = async (req, res) => {
  try {
    const tenantId = req.tenant._id;
    const {
      orderId = '',
      subscriptionId = '',
      paymentId = '',
      failedPaymentId = '',
      failureReason = '',
      dismissed = false,
    } = req.body || {};

    const result = await reconcileTenantPendingPayments(tenantId, {
      orderId,
      subscriptionId,
      paymentId,
      failedPaymentId,
      failureReason,
      dismissed: Boolean(dismissed),
      performedBy: req.user?.email || req.user?._id?.toString() || 'store-admin',
    });

    return res.json({
      success: true,
      status: result.status,
      message: result.message || '',
      data: result,
    });
  } catch (error) {
    console.error('checkPendingPayment error:', error);
    return res.status(500).json({
      success: false,
      error: error.message || 'Failed to check pending payment status',
    });
  }
};

// 15. POST Quietly Log Failed Checkout Attempt (so retries in modal preserve failed attempt history without false UI panic)
exports.recordFailedAttempt = async (req, res) => {
  try {
    const tenantId = req.tenant._id;
    const {
      type = 'PLAN_PURCHASE',
      planId = null,
      planName = '',
      amount = 0,
      razorpay_payment_id = '',
      razorpay_order_id = '',
      razorpay_subscription_id = '',
      reason = 'Payment attempt failed',
    } = req.body || {};

    const cleanPayId = String(razorpay_payment_id || '').trim();
    if (!cleanPayId) {
      return res.json({ success: true, skipped: true });
    }

    const tenant = await Tenant.findById(tenantId).select('businessName email phone').lean();
    let methodLabel = 'RAZORPAY';
    let resolvedAmount = Number(amount) || 0;
    try {
      const { client: razorpay } = await getRazorpayClientAndCreds();
      const rzpPay = await razorpay.payments.fetch(cleanPayId).catch(() => null);
      if (rzpPay) {
        const belongsToTenant =
          (!rzpPay.notes?.tenantId || String(rzpPay.notes.tenantId) === String(tenantId)) &&
          (!rzpPay.subscription_id || !tenant.razorpaySubscriptionId || String(rzpPay.subscription_id) === String(razorpay_subscription_id || tenant.razorpaySubscriptionId));
        if (!belongsToTenant) {
          return res.status(403).json({ success: false, error: 'Payment record mismatch' });
        }
        if (['captured', 'authorized'].includes(rzpPay.status)) {
          return res.json({ success: true, alreadySucceeded: true });
        }
        methodLabel = formatPaymentMethodFromRazorpay(rzpPay, methodLabel);
        if (rzpPay.amount) resolvedAmount = Math.round(Number(rzpPay.amount) / 100);
      }
    } catch {}

    const allowedTypes = ['PLAN_PURCHASE', 'BOOSTER_RECHARGE', 'AUTOPAY_VERIFICATION'];
    const safeType = allowedTypes.includes(type) ? type : 'PLAN_PURCHASE';

    await recordPaymentEvent({
      tenantId,
      planId: planId && mongoose.Types.ObjectId.isValid(planId) ? planId : null,
      subscriptionId: null,
      businessName: tenant?.businessName || '',
      ownerName: req.user?.name || tenant?.businessName || '',
      email: tenant?.email || req.user?.email || '',
      phone: tenant?.phone || req.user?.phone || '',
      type: safeType,
      status: 'FAILED',
      amount: resolvedAmount,
      paymentMethod: methodLabel,
      planName: planName || '',
      razorpayPaymentId: cleanPayId,
      razorpayOrderId: String(razorpay_order_id || '').trim(),
      razorpaySubscriptionId: String(razorpay_subscription_id || '').trim(),
      verifiedVia: 'CHECKOUT_ATTEMPT',
      notes: String(reason || 'Payment attempt failed'),
    });

    await cache.del(`sub_overview_${tenantId}`);
    return res.json({ success: true });
  } catch (error) {
    console.warn('recordFailedAttempt warning:', error.message);
    return res.json({ success: false });
  }
};

const mongoose = require('mongoose');
const bcrypt = require('bcryptjs');
const Tenant = require('../models/Tenant');
const User = require('../models/User');
const Plan = require('../models/Plan');
const Subscription = require('../models/Subscription');
const AuditLog = require('../models/AuditLog');
const AddOnOrder = require('../models/AddOnOrder');
const PaymentRecord = require('../models/PaymentRecord');
const ProcessedWebhook = require('../models/ProcessedWebhook');
const cache = require('../utils/cache');
const { calculateSubscriptionDates, formatDurationLabel } = require('../utils/duration');
const { recordPaymentEvent } = require('../utils/paymentRecorder');
const { creditBoosterQuota, applyPlanQuota } = require('../utils/quotaHelper');
const { invalidateTenantAuthCache, invalidateUserAuthCache } = require('../middleware/auth');
const { provisionStoreAndSubscription } = require('../utils/onboardingHelper');
const { sendStoreActivationEmail, sendSubscriptionEventEmail } = require('../utils/emailService');
const {
  reconcileTenantAllRazorpayPayments,
  reconcileTenantAutoPayFromRazorpay,
  cancelRazorpaySubscriptionSafely,
} = require('../utils/autoPayRenewalHelper');
const { getRazorpayClientAndCreds } = require('../utils/razorpayHelper');
const { runSubscriptionAndAutoPayCheck } = require('../utils/notificationScheduler');
const { computeGraceEndDate, computeRetentionDate, hasValidAutoPayProtection, GRACE_PERIOD_DAYS, DAY_MS } = require('../utils/istTime');

function attachGraceMetadata(t) {
  const sub = t?.currentSubscription;
  const now = new Date();
  const isAutoPayProtected = hasValidAutoPayProtection(t, sub, now);
  const end = sub?.endDate ? new Date(sub.endDate) : null;
  const configuredGraceDays = Math.max(0, Number(sub?.graceDays ?? sub?.plan?.graceDays ?? 0));
  if (configuredGraceDays <= 0 && sub?.status !== 'HALTED') {
    return {
      graceEndDate: null,
      graceDaysTotal: 0,
      graceDaysRemaining: 0,
      isInGraceWindow: false,
      isAutoPayProtected,
    };
  }
  const graceEnd = t?.graceEndDate
    ? new Date(t.graceEndDate)
    : sub?.graceEndDate
      ? new Date(sub.graceEndDate)
      : end && configuredGraceDays > 0
        ? computeGraceEndDate(end, null, configuredGraceDays)
        : null;
  const graceDaysTotal =
    end && graceEnd
      ? Math.max(1, Math.round((graceEnd.getTime() - end.getTime()) / DAY_MS) || configuredGraceDays)
      : configuredGraceDays;
  let graceDaysRemaining = graceDaysTotal;
  if (end && graceEnd) {
    if (now > graceEnd) {
      graceDaysRemaining = 0;
    } else if (now > end) {
      graceDaysRemaining = Math.max(1, Math.ceil((graceEnd.getTime() - now.getTime()) / DAY_MS));
    }
  }
  const isInGraceWindow = Boolean(
    end &&
      graceEnd &&
      now > end &&
      now <= graceEnd &&
      t?.status !== 'SUSPENDED' &&
      !isAutoPayProtected
  );
  return {
    graceEndDate: graceEnd,
    graceDaysTotal,
    graceDaysRemaining,
    isInGraceWindow,
    isAutoPayProtected,
  };
}

function escapeRegex(text) {
  if (!text) return '';
  return text.replace(/[-[\]{}()*+?.,\\^$|#\s]/g, '\\$&');
}

// GET Tenants with Server-side Pagination & Searching
exports.getTenants = async (req, res) => {
  try {
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.max(1, Math.min(100, parseInt(req.query.limit, 10) || 10));
    const search = req.query.search ? req.query.search.trim() : '';
    const status = req.query.status;
    const planId = req.query.planId;
    const autoPay = req.query.autoPay;
    const sortBy = req.query.sortBy || 'createdAt';
    const sortOrder = req.query.sortOrder === 'asc' ? 1 : -1;

    let filter = {};

    if (status && status !== 'ALL') {
      filter.status = status;
    }

    if (autoPay === 'ACTIVE') {
      filter.isAutoPayEnabled = true;
      filter.autoPayStatus = 'ACTIVE';
    } else if (autoPay === 'OFF') {
      filter.isAutoPayEnabled = { $ne: true };
    } else if (autoPay === 'CANCELLED') {
      filter.autoPayStatus = 'CANCELLED';
    }

    if (planId && planId !== 'ALL' && mongoose.Types.ObjectId.isValid(planId)) {
      const matchingSubs = await Subscription.find({ plan: planId }).select('_id');
      const subIds = matchingSubs.map((s) => s._id);
      filter.currentSubscription = { $in: subIds };
    }

    if (search) {
      const safeSearch = escapeRegex(search);
      // Find matching users first
      const matchingUsers = await User.find({
        $or: [
          { name: { $regex: safeSearch, $options: 'i' } },
          { email: { $regex: safeSearch, $options: 'i' } },
          { phone: { $regex: safeSearch, $options: 'i' } },
        ],
      }).select('_id');

      const userIds = matchingUsers.map((u) => u._id);

      filter.$or = [
        { businessName: { $regex: safeSearch, $options: 'i' } },
        { slug: { $regex: safeSearch, $options: 'i' } },
        { phone: { $regex: safeSearch, $options: 'i' } },
        { email: { $regex: safeSearch, $options: 'i' } },
        { gstin: { $regex: safeSearch, $options: 'i' } },
        { owner: { $in: userIds } },
      ];
    }

    const skip = (page - 1) * limit;

    const [total, tenants] = await Promise.all([
      Tenant.countDocuments(filter),
      Tenant.find(filter)
        .sort({ [sortBy]: sortOrder })
        .skip(skip)
        .limit(limit)
        .populate('owner', 'name email phone status createdAt')
        .populate({
          path: 'currentSubscription',
          populate: { path: 'plan' },
        })
        .lean(),
    ]);

    // Format for client UI with explicit Grace Days & Grace End Date metadata
    const formattedTenants = tenants.map((t) => ({
      ...t,
      ...attachGraceMetadata(t),
      id: t._id,
      subscriptions: t.currentSubscription ? [t.currentSubscription] : [],
    }));

    const totalPages = Math.ceil(total / limit) || 1;

    return res.json({
      success: true,
      data: formattedTenants,
      pagination: {
        page,
        limit,
        total,
        totalPages,
        hasNext: page < totalPages,
        hasPrev: page > 1,
      },
    });
  } catch (error) {
    console.error('getTenants error:', error);
    return res.status(500).json({ success: false, error: error.message || 'Server error fetching tenants' });
  }
};

// GET Single Tenant by ID
exports.getTenantById = async (req, res) => {
  try {
    const { id } = req.params;
    if (!id || !mongoose.Types.ObjectId.isValid(id)) {
      return res.status(404).json({ success: false, error: 'Tenant not found (invalid ID)' });
    }

    let tenant = await Tenant.findById(id)
      .populate('owner', 'name email phone status createdAt')
      .populate({
        path: 'currentSubscription',
        populate: { path: 'plan' },
      })
      .lean();

    if (!tenant) {
      return res.status(404).json({ success: false, error: 'Tenant not found' });
    }

    const subEndMs = tenant.currentSubscription?.endDate ? new Date(tenant.currentSubscription.endDate).getTime() : null;
    if (
      tenant.razorpaySubscriptionId &&
      (tenant.isAutoPayEnabled || ['ACTIVE', 'PAYMENT_FAILED', 'CANCELLED', 'REVOKED'].includes(tenant.autoPayStatus)) &&
      (!subEndMs || subEndMs <= Date.now() + 24 * 60 * 60 * 1000 || tenant.status === 'EXPIRED')
    ) {
      await reconcileTenantAutoPayFromRazorpay(tenant, {
        bypassThrottle: Boolean(tenant.status === 'EXPIRED' && tenant.autoPayStatus === 'ACTIVE'),
      });
      const syncedTenant = await Tenant.findById(id)
        .populate('owner', 'name email phone status createdAt')
        .populate({
          path: 'currentSubscription',
          populate: { path: 'plan' },
        })
        .lean();
      if (syncedTenant) tenant = syncedTenant;
    }

    const [subscriptions, payments, processedWebhooks, reconciliationLogs] = await Promise.all([
      Subscription.find({ tenant: tenant._id })
        .sort({ createdAt: -1 })
        .populate('plan')
        .lean(),
      PaymentRecord.find({ tenant: tenant._id })
        .sort({ createdAt: -1 })
        .limit(50)
        .lean(),
      ProcessedWebhook.find({ tenant: tenant._id })
        .sort({ createdAt: -1 })
        .limit(20)
        .lean(),
      AuditLog.find({ entity: 'Tenant', entityId: tenant._id.toString(), action: 'RECONCILE_RAZORPAY' })
        .sort({ createdAt: -1 })
        .limit(10)
        .lean(),
    ]);

    return res.json({
      success: true,
      data: {
        ...tenant,
        ...attachGraceMetadata(tenant),
        id: tenant._id,
        subscriptions,
        payments,
        processedWebhooks,
        reconciliationLogs,
      },
    });
  } catch (error) {
    console.error('getTenantById error:', error);
    return res.status(500).json({ success: false, error: error.message || 'Server error fetching tenant' });
  }
};

// Create Tenant & Admin (Onboarding)
exports.createTenant = async (req, res) => {
  try {
    const {
      businessName,
      ownerName,
      email,
      password,
      phone,
      address,
      city,
      state,
      pincode,
      gstin,
      planId,
      customDurationDays,
      customStartDate,
      paymentStatus = 'PAID',
      paymentMethod = 'MANUAL',
      amountPaid,
      notes,
    } = req.body;

    if (!businessName || !businessName.trim()) {
      return res.status(400).json({ success: false, error: 'Business name is required' });
    }
    if (!ownerName || !ownerName.trim()) {
      return res.status(400).json({ success: false, error: 'Owner/Admin name is required' });
    }
    if (!email || !email.includes('@')) {
      return res.status(400).json({ success: false, error: 'Valid email is required' });
    }
    if (!password || password.length < 6) {
      return res.status(400).json({ success: false, error: 'Password must be at least 6 characters' });
    }
    if (!planId || !mongoose.Types.ObjectId.isValid(planId)) {
      return res.status(400).json({ success: false, error: 'Please select a valid subscription plan' });
    }

    const cleanEmail = email.toLowerCase().trim();
    const existingUser = await User.findOne({ email: cleanEmail });
    if (existingUser) {
      return res.status(409).json({ success: false, error: 'User with this email already exists' });
    }

    const plan = await Plan.findById(planId);
    if (!plan) {
      return res.status(404).json({ success: false, error: 'Selected plan not found' });
    }

    const { tenant, subscription } = await provisionStoreAndSubscription({
      businessName,
      ownerName,
      email,
      password,
      phone,
      address,
      city,
      state,
      pincode,
      gstin,
      plan,
      customDurationDays,
      customStartDate,
      paymentStatus,
      paymentMethod,
      amountPaid,
      notes,
      performedBy: req.user?.email || 'admin@saasbilling.com',
    });

    sendStoreActivationEmail({
      toEmail: email.toLowerCase().trim(),
      ownerName: ownerName.trim(),
      businessName: tenant.businessName,
      password,
      planName: plan.name,
      endDate: subscription.endDate,
      amountPaid: subscription.amountPaid,
      paymentRef: `ONBOARD_${subscription._id.toString().slice(-6).toUpperCase()}`,
    }).catch(() => {});

    return res.status(201).json({
      success: true,
      message: 'Business client & admin onboarded successfully',
      data: { ...tenant.toObject(), id: tenant._id },
    });
  } catch (error) {
    console.error('createTenant error:', error);
    return res.status(500).json({ success: false, error: error.message || 'Server error creating tenant' });
  }
};

// Extend / Renew Subscription
exports.extendSubscription = async (req, res) => {
  try {
    const { id } = req.params;
    if (!id || !mongoose.Types.ObjectId.isValid(id)) {
      return res.status(404).json({ success: false, error: 'Tenant not found (invalid ID)' });
    }

    const {
      planId,
      durationType,
      durationValue,
      customDays,
      customStartDate,
      paymentStatus = 'PAID',
      paymentMethod = 'UPI',
      amountPaid,
      notes,
    } = req.body;

    const tenant = await Tenant.findById(id)
      .populate('owner', 'name email phone')
      .populate('currentSubscription');
    if (!tenant) {
      return res.status(404).json({ success: false, error: 'Tenant not found' });
    }

    if (!planId || !mongoose.Types.ObjectId.isValid(planId)) {
      return res.status(400).json({ success: false, error: 'Valid plan ID is required' });
    }

    const plan = await Plan.findById(planId);
    if (!plan) {
      return res.status(404).json({ success: false, error: 'Plan not found' });
    }

    const effectiveDurationType = customDays ? 'CUSTOM_DAYS' : (durationType || plan.durationType);
    const effectiveDurationValue = customDays
      ? Number(customDays)
      : durationValue
      ? Number(durationValue)
      : plan.durationValue;

    const now = new Date();
    let startDate = now;
    if (
      effectiveDurationType !== 'MINUTES' &&
      tenant.currentSubscription &&
      tenant.currentSubscription.endDate &&
      new Date(tenant.currentSubscription.endDate) > now &&
      !customStartDate
    ) {
      startDate = new Date(tenant.currentSubscription.endDate);
    } else if (customStartDate) {
      startDate = new Date(customStartDate);
    }

    const dates = calculateSubscriptionDates(effectiveDurationType, effectiveDurationValue, startDate);
    const planGraceDays = Math.max(0, Number(plan.graceDays) || 0);
    const graceEndDate = computeGraceEndDate(dates.endDate, null, planGraceDays);
    const dataRetentionUntil = computeRetentionDate(dates.endDate);
    const isTrialOrFree = plan.planType === 'FREE_TRIAL' || plan.planType === 'FREE';
    const normPayStatus = isTrialOrFree ? 'FREE' : paymentStatus;
    const isPaidExtension = normPayStatus === 'PAID' || normPayStatus === 'FREE' || normPayStatus === 'WAIVED';

    const newSub = await Subscription.create({
      tenant: tenant._id,
      user: tenant.owner?._id || tenant.owner || null,
      productType: 'BILLING',
      plan: plan._id,
      startDate: dates.startDate,
      endDate: dates.endDate,
      graceDays: planGraceDays,
      graceEndDate,
      dataRetentionUntil,
      status: !isPaidExtension ? 'EXPIRED' : plan.planType === 'FREE_TRIAL' ? 'TRIAL' : 'ACTIVE',
      paymentStatus: normPayStatus,
      paymentMode: 'MANUAL',
      amountPaid: (amountPaid !== undefined && amountPaid !== null && amountPaid !== '') ? Number(amountPaid) : plan.price,
      planDays: dates.durationDays || 0,
      paymentMethod: paymentMethod || 'MANUAL',
      notes: notes ? notes.trim() : `Super Admin Activated: ${plan.name}`,
    });

    tenant.currentSubscription = newSub._id;
    tenant.dataRetentionUntil = dataRetentionUntil;
    if (isPaidExtension) {
      tenant.status = plan.planType === 'FREE_TRIAL' ? 'TRIAL' : 'ACTIVE';
      tenant.graceEndDate = null;
      tenant.autoPayPaymentUrl = '';
      if (tenant.autoPayStatus === 'PAYMENT_FAILED') {
        tenant.autoPayFailureReason = null;
      }
    }
    const existingApPlanId = tenant.autoPayPlan ? String(tenant.autoPayPlan) : '';
    if (tenant.razorpaySubscriptionId && existingApPlanId && existingApPlanId !== String(plan._id)) {
      try {
        const { client: rzp } = await getRazorpayClientAndCreds();
        await cancelRazorpaySubscriptionSafely(rzp, tenant.razorpaySubscriptionId, false);
        tenant.razorpaySubscriptionId = null;
      } catch (cancelErr) {
        console.warn('extendSubscription old AutoPay cancel warning:', cancelErr.message);
      }
      tenant.isAutoPayEnabled = false;
      tenant.autoPayStatus = 'INACTIVE';
      tenant.autoPayFailureReason = `Plan changed by Super Admin to ${plan.name}`;
    }
    await tenant.save();

    await recordPaymentEvent({
      tenantId: tenant._id,
      planId: plan._id,
      subscriptionId: newSub._id,
      businessName: tenant.businessName,
      ownerName: tenant.owner?.name || req.user?.name || tenant.businessName,
      email: tenant.email || tenant.owner?.email || '',
      phone: tenant.phone || tenant.owner?.phone || '',
      type: 'ADMIN_ASSIGNED',
      status: paymentStatus === 'FAILED' ? 'FAILED' : paymentStatus === 'PENDING' ? 'PENDING' : 'SUCCESS',
      amount: Number(newSub.amountPaid || 0),
      paymentMethod: newSub.paymentMethod || 'MANUAL',
      planName: plan.name,
      cycleLabel: formatDurationLabel(effectiveDurationType, effectiveDurationValue),
      razorpayPaymentId: '',
      verifiedVia: 'SUPER_ADMIN',
      notes: newSub.notes,
    });

    if (isPaidExtension) {
      // Credit plan's SMS & WhatsApp quotas if included (Preserving booster quota!)
      await applyPlanQuota(tenant._id, plan);
    }
    const ownerIdStr = tenant.owner?._id ? tenant.owner._id.toString() : tenant.owner ? tenant.owner.toString() : '';
    await cache.del(`sub_overview_${id}`);
    await cache.del(`stats_${id}`);
    await invalidateTenantAuthCache(tenant._id, ownerIdStr);

    try {
      await AuditLog.create({
        action: 'EXTEND_SUBSCRIPTION',
        entity: 'Subscription',
        entityId: newSub._id.toString(),
        details: { businessName: tenant.businessName, plan: plan.name, endDate: dates.endDate },
        performedBy: req.user?.email || 'admin@saasbilling.com',
      });
    } catch (auditErr) {
      console.warn('AuditLog extend warning:', auditErr.message);
    }

    if (tenant.email) {
      sendSubscriptionEventEmail({
        toEmail: tenant.email,
        ownerName: tenant.businessName,
        businessName: tenant.businessName,
        eventTitle: 'Subscription Extended by Super Admin',
        summaryText: `Aapke store "${tenant.businessName}" ka "${plan.name}" subscription Super Admin dwara extend/activate kiya gaya hai.`,
        planName: plan.name,
        amountPaid: newSub.amountPaid,
        endDate: dates.endDate,
        paymentMethod: newSub.paymentMethod,
        notifySuperAdmin: false,
      }).catch(() => {});
    }

    return res.json({
      success: true,
      message: 'Subscription extended successfully',
      data: newSub,
    });
  } catch (error) {
    console.error('extendSubscription error:', error);
    return res.status(500).json({ success: false, error: error.message || 'Server error extending subscription' });
  }
};

// Update Tenant & Reset Password
exports.updateTenant = async (req, res) => {
  try {
    const { id } = req.params;
    if (!id || !mongoose.Types.ObjectId.isValid(id)) {
      return res.status(404).json({ success: false, error: 'Tenant not found (invalid ID)' });
    }

    const { businessName, ownerName, phone, city, state, gstin, status, newPassword } = req.body;

    const tenant = await Tenant.findById(id);
    if (!tenant) {
      return res.status(404).json({ success: false, error: 'Tenant not found' });
    }

    if (businessName) tenant.businessName = businessName.trim();
    if (phone !== undefined) tenant.phone = phone ? phone.trim() : null;
    if (city !== undefined) tenant.city = city ? city.trim() : null;
    if (state !== undefined) tenant.state = state ? state.trim() : null;
    if (gstin !== undefined) tenant.gstin = gstin ? gstin.trim().toUpperCase() : null;
    if (status) tenant.status = status;
    await tenant.save();

    // Update User
    const userUpdate = {};
    if (ownerName) userUpdate.name = ownerName.trim();
    if (phone !== undefined) userUpdate.phone = phone ? phone.trim() : null;
    if (status) userUpdate.status = status === 'SUSPENDED' ? 'SUSPENDED' : 'ACTIVE';
    if (newPassword && newPassword.length >= 6) {
      userUpdate.passwordHash = await bcrypt.hash(newPassword, 10);
    }

    if (Object.keys(userUpdate).length > 0) {
      await User.findByIdAndUpdate(tenant.owner, userUpdate);
      if (status) {
        await User.updateMany({ tenant: tenant._id }, { $set: { status: status === 'SUSPENDED' ? 'SUSPENDED' : 'ACTIVE' } });
      }
    }

    const staffUsers = await User.find({ tenant: tenant._id }).select('_id').lean();
    await Promise.all([
      cache.del(`sub_overview_${id}`),
      cache.del(`stats_${id}`),
      invalidateTenantAuthCache(tenant._id, tenant.owner),
      invalidateUserAuthCache(tenant.owner),
      ...staffUsers.map((u) => invalidateUserAuthCache(u._id)),
    ]).catch(() => {});

    return res.json({
      success: true,
      message: 'Admin and business updated successfully',
    });
  } catch (error) {
    console.error('updateTenant error:', error);
    return res.status(500).json({ success: false, error: error.message || 'Server error updating tenant' });
  }
};

// Delete Tenant
exports.deleteTenant = async (req, res) => {
  try {
    const { id } = req.params;
    if (!id || !mongoose.Types.ObjectId.isValid(id)) {
      return res.status(404).json({ success: false, error: 'Tenant not found (invalid ID)' });
    }

    const tenant = await Tenant.findById(id).populate('currentSubscription');
    if (!tenant) {
      return res.status(404).json({ success: false, error: 'Tenant not found' });
    }

    const forceDelete = req.query.force === 'true' || req.body?.force === true;
    const retentionUntil =
      tenant.dataRetentionUntil ||
      tenant.currentSubscription?.dataRetentionUntil ||
      (tenant.currentSubscription?.endDate ? computeRetentionDate(tenant.currentSubscription.endDate) : null);
    if (!forceDelete && retentionUntil && new Date() < new Date(retentionUntil)) {
      return res.status(409).json({
        success: false,
        error: `90-day data retention policy is active until ${new Date(retentionUntil).toLocaleDateString('en-IN', { timeZone: 'Asia/Kolkata' })}. Pass ?force=true to permanently purge early.`,
      });
    }

    if (tenant.razorpaySubscriptionId) {
      try {
        const { client: rzp } = await getRazorpayClientAndCreds();
        await cancelRazorpaySubscriptionSafely(rzp, tenant.razorpaySubscriptionId, false);
      } catch {}
    }

    const Invoice = require('../models/Invoice');
    const Product = require('../models/Product');
    const Category = require('../models/Category');
    const BillSetting = require('../models/BillSetting');
    const PaymentMode = require('../models/PaymentMode');
    const MessageLog = require('../models/MessageLog');
    const SupportTicket = require('../models/SupportTicket');
    const staffUsers = await User.find({ tenant: tenant._id }).select('_id').lean();

    await Promise.all([
      Subscription.deleteMany({ tenant: tenant._id }),
      PaymentRecord.deleteMany({ tenant: tenant._id }),
      AddOnOrder.deleteMany({ tenant: tenant._id }),
      Invoice.deleteMany({ tenant: tenant._id }),
      Product.deleteMany({ tenant: tenant._id }),
      Category.deleteMany({ tenant: tenant._id }),
      BillSetting.deleteMany({ tenant: tenant._id }),
      PaymentMode.deleteMany({ tenant: tenant._id }),
      MessageLog.deleteMany({ tenant: tenant._id }),
      SupportTicket.deleteMany({ tenant: tenant._id }),
      User.deleteMany({ tenant: tenant._id }),
      User.findByIdAndDelete(tenant.owner),
      Tenant.findByIdAndDelete(id),
    ]);

    await Promise.all([
      cache.del(`sub_overview_${id}`),
      cache.del(`stats_${id}`),
      invalidateTenantAuthCache(tenant._id, tenant.owner),
      invalidateUserAuthCache(tenant.owner),
      ...staffUsers.map((u) => invalidateUserAuthCache(u._id)),
    ]).catch(() => {});

    return res.json({ success: true, message: 'Tenant and admin credentials deleted' });
  } catch (error) {
    console.error('deleteTenant error:', error);
    return res.status(500).json({ success: false, error: error.message || 'Server error deleting tenant' });
  }
};

// Grant Free Booster / Quota Pack to Tenant (Super Admin action)
exports.grantBooster = async (req, res) => {
  try {
    const { id } = req.params;
    const { type, credits, note } = req.body;

    if (!id || !mongoose.Types.ObjectId.isValid(id)) {
      return res.status(404).json({ success: false, error: 'Tenant not found (invalid ID)' });
    }

    if (!['SMS', 'WHATSAPP'].includes(type)) {
      return res.status(400).json({ success: false, error: 'Invalid booster type. Must be SMS or WHATSAPP.' });
    }

    const numCredits = parseInt(credits, 10);
    if (!numCredits || numCredits <= 0) {
      return res.status(400).json({ success: false, error: 'Credits must be a positive number (e.g. 50, 100, 500).' });
    }

    const tenant = await Tenant.findById(id);
    if (!tenant) {
      return res.status(404).json({ success: false, error: 'Tenant not found.' });
    }

    // Credit booster quota (Never expires with main plan)
    const updatedTenant = await creditBoosterQuota(tenant._id, type, numCredits);

    await AddOnOrder.create({
      tenant: tenant._id,
      type,
      creditsAdded: numCredits,
      amountPaid: 0,
      paymentMethod: 'SUPER_ADMIN_GRANT',
      paymentStatus: 'PAID',
      transactionRef: `FREE_GRANT_${Date.now()}`,
      notes: note || `Super Admin free complimentary ${type} booster pack`,
    });

    try {
      await AuditLog.create({
        action: 'GRANT_FREE_BOOSTER',
        entity: 'Tenant',
        entityId: tenant._id.toString(),
        details: { businessName: tenant.businessName, type, credits: numCredits, note },
        performedBy: req.user?.email || 'superadmin@billing.com',
      });
    } catch (e) {}

    if (tenant.email) {
      sendSubscriptionEventEmail({
        toEmail: tenant.email,
        ownerName: tenant.businessName,
        businessName: tenant.businessName,
        eventTitle: `${numCredits} ${type} Booster Credits Credited`,
        summaryText: `Super Admin ne aapke store "${tenant.businessName}" me +${numCredits} ${type} booster credits add kiye hain.`,
        planName: `${numCredits} ${type} Booster`,
        amountPaid: 0,
        paymentMethod: 'SUPER_ADMIN_GRANT',
        notifySuperAdmin: false,
      }).catch(() => {});
    }

    await cache.delPattern(`*${id}*`);
    await cache.flush();

    return res.json({
      success: true,
      message: `🎉 Successfully gifted ${numCredits} free ${type} booster credits to ${tenant.businessName}!`,
      data: {
        smsBalance: updatedTenant.smsBalance,
        whatsAppBalance: updatedTenant.whatsAppBalance,
        smsPlanBalance: updatedTenant.smsPlanBalance,
        smsBoosterBalance: updatedTenant.smsBoosterBalance,
        whatsAppPlanBalance: updatedTenant.whatsAppPlanBalance,
        whatsAppBoosterBalance: updatedTenant.whatsAppBoosterBalance,
      },
    });
  } catch (error) {
    console.error('grantBooster error:', error);
    return res.status(500).json({ success: false, error: error.message || 'Failed to grant booster' });
  }
};

// Super Admin: Manual / Idempotent Payment & Subscription Reconciliation with Razorpay
exports.reconcileTenantPayments = async (req, res) => {
  try {
    const { id } = req.params;
    const { orderId = '', paymentId = '' } = req.body || {};

    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ success: false, error: 'Invalid tenant ID' });
    }

    const result = await reconcileTenantAllRazorpayPayments(id, {
      orderId,
      paymentId,
      performedBy: req.user?.email || 'super-admin',
    });

    await cache.delPattern(`*${id}*`);
    await cache.flush();

    return res.json({
      success: true,
      message: 'Razorpay payment & subscription reconciliation completed safely.',
      data: result,
    });
  } catch (error) {
    console.error('reconcileTenantPayments error:', error);
    return res.status(500).json({
      success: false,
      error: error.message || 'Failed to reconcile payments with Razorpay',
    });
  }
};

// Super Admin: Run live AutoPay & Expiry check across all due/active AutoPay stores right now
exports.runAutoPaySyncAll = async (req, res) => {
  try {
    const apTenants = await Tenant.find({
      status: { $ne: 'SUSPENDED' },
      $or: [
        { isAutoPayEnabled: true },
        { razorpaySubscriptionId: { $nin: [null, ''] } },
      ],
    })
      .populate('owner', 'name email phone')
      .populate({ path: 'currentSubscription', populate: { path: 'plan' } })
      .lean();

    const perStore = [];
    let renewedCount = 0;
    let healedTrialCount = 0;
    let failedOrPendingCount = 0;

    for (const t of apTenants) {
      const r = await reconcileTenantAutoPayFromRazorpay(t, { bypassThrottle: true });
      if (r.renewedAny) renewedCount += 1;
      if (r.healedInvalidTrialAutoPay) healedTrialCount += 1;
      if (['pending', 'halted', 'cancelled', 'paused'].includes(r.rzpSubStatus)) {
        failedOrPendingCount += 1;
      }
      perStore.push({
        tenantId: t._id,
        businessName: t.businessName,
        subId: t.razorpaySubscriptionId || null,
        ...r,
      });
    }

    const schedulerSummary = await runSubscriptionAndAutoPayCheck();

    await AuditLog.create({
      action: 'RUN_AUTOPAY_SYNC_ALL',
      entity: 'System',
      entityId: 'autopay-sync',
      performedBy: req.user?.email || 'super-admin',
      details: { renewedCount, healedTrialCount, failedOrPendingCount, totalChecked: apTenants.length, schedulerSummary },
    }).catch(() => {});

    return res.json({
      success: true,
      message: `Checked ${apTenants.length} AutoPay store(s): ${renewedCount} renewed, ${failedOrPendingCount} pending/failed on Razorpay, ${healedTrialCount} legacy trial(s) healed.`,
      data: {
        checkedAutoPayStores: apTenants.length,
        renewedCount,
        healedTrialCount,
        failedOrPendingCount,
        perStore,
        schedulerSummary,
      },
    });
  } catch (error) {
    console.error('runAutoPaySyncAll error:', error);
    return res.status(500).json({
      success: false,
      error: error.message || 'Failed to run AutoPay sync across stores',
    });
  }
};

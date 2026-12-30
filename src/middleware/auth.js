const jwt = require('jsonwebtoken');
const User = require('../models/User');
const Tenant = require('../models/Tenant');
const cache = require('../utils/cache');
const { computeGraceEndDate, hasValidAutoPayProtection } = require('../utils/istTime');

const JWT_SECRET = process.env.JWT_SECRET || 'super_secret_jwt_key_billing_saas_2026_express_mongo';
const AUTH_CACHE_TTL = 60; // seconds (invalidated automatically on profile/tenant mutations)

async function invalidateUserAuthCache(userId) {
  if (!userId) return;
  await Promise.all([
    cache.del(`auth_user_${userId}`),
    cache.del(`auth_tenant_owner_${userId}`),
  ]);
}

async function invalidateTenantAuthCache(tenantId, ownerId) {
  if (tenantId) {
    await cache.delPattern(`*${tenantId}*`);
  }
  if (ownerId) {
    await cache.del(`auth_tenant_owner_${ownerId}`);
  }
}

const verifyToken = async (req, res, next) => {
  try {
    let token = null;
    const authHeader = req.headers.authorization;
    if (authHeader && authHeader.startsWith('Bearer ')) {
      token = authHeader.split(' ')[1];
    }

    if (!token) {
      return res.status(401).json({ success: false, error: 'Authentication token required' });
    }

    const decoded = jwt.verify(token, JWT_SECRET);
    const userCacheKey = `auth_user_${decoded.userId}`;
    let user = await cache.get(userCacheKey);
    if (!user) {
      user = await User.findById(decoded.userId).select('-passwordHash').lean();
      if (user && !user.isDeleted && user.status !== 'SUSPENDED') {
        await cache.set(userCacheKey, user, AUTH_CACHE_TTL);
      }
    }
    if (!user || user.isDeleted) {
      return res.status(401).json({ success: false, error: 'User not found or account deactivated' });
    }

    if (user.status === 'SUSPENDED') {
      return res.status(403).json({ success: false, error: 'Account suspended' });
    }

    req.user = user;
    next();
  } catch (error) {
    return res.status(401).json({ success: false, error: 'Invalid or expired token' });
  }
};

const requireSuperAdmin = (req, res, next) => {
  if (!req.user || req.user.role !== 'SUPER_ADMIN') {
    return res.status(403).json({ success: false, error: 'Forbidden: Super Admin access required' });
  }
  next();
};

const requireAdmin = (req, res, next) => {
  if (!req.user || (req.user.role !== 'ADMIN' && req.user.role !== 'SUPER_ADMIN' && req.user.role !== 'STAFF')) {
    return res.status(403).json({ success: false, error: 'Forbidden: Admin access required' });
  }
  next();
};

const requireStoreOwner = (req, res, next) => {
  if (!req.user || (req.user.role !== 'ADMIN' && req.user.role !== 'SUPER_ADMIN')) {
    return res.status(403).json({
      success: false,
      error: 'Access denied: Only Store Admin can perform this action.',
    });
  }
  next();
};

const attachTenant = async (req, res, next) => {
  try {
    if (!req.user) {
      return res.status(401).json({ success: false, error: 'Authentication required' });
    }

    let tenant = null;
    if (req.user.role === 'STAFF' && req.user.tenant) {
      const tKey = `auth_tenant_id_${req.user.tenant}`;
      tenant = await cache.get(tKey);
      if (!tenant) {
        tenant = await Tenant.findById(req.user.tenant)
          .populate({
            path: 'currentSubscription',
            populate: { path: 'plan' },
          })
          .lean();
        if (tenant) await cache.set(tKey, tenant, AUTH_CACHE_TTL);
      }
    } else if (req.headers['x-tenant-id'] && req.user.role === 'SUPER_ADMIN') {
      const overrideId = req.headers['x-tenant-id'];
      const tKey = `auth_tenant_id_${overrideId}`;
      tenant = await cache.get(tKey);
      if (!tenant) {
        tenant = await Tenant.findById(overrideId)
          .populate({
            path: 'currentSubscription',
            populate: { path: 'plan' },
          })
          .lean();
        if (tenant) await cache.set(tKey, tenant, AUTH_CACHE_TTL);
      }
    } else {
      const ownerKey = `auth_tenant_owner_${req.user._id}`;
      tenant = await cache.get(ownerKey);
      if (!tenant) {
        tenant = await Tenant.findOne({ owner: req.user._id })
          .populate({
            path: 'currentSubscription',
            populate: { path: 'plan' },
          })
          .lean();
        if (tenant) await cache.set(ownerKey, tenant, AUTH_CACHE_TTL);
      }
    }

    if (!tenant) {
      return res.status(404).json({ success: false, error: 'No associated store/tenant found for this admin' });
    }

    if (tenant.status === 'SUSPENDED') {
      return res.status(403).json({ success: false, error: 'Store access has been suspended by Super Admin' });
    }

    // Check Subscription status and calculate 3-state access (ACTIVE | GRACE | EXPIRED)
    const now = new Date();
    let currentSub = tenant.currentSubscription;
    const isPaidNonTrialSub =
      Boolean(currentSub) &&
      currentSub.status !== 'TRIAL' &&
      Number(currentSub?.plan?.price ?? tenant.autoPayAmount ?? 0) > 0;
    let isAutoPayActive =
      Boolean(tenant.isAutoPayEnabled) &&
      tenant.autoPayStatus === 'ACTIVE' &&
      Boolean(tenant.razorpaySubscriptionId) &&
      isPaidNonTrialSub;
    const rawSubExpired =
      !currentSub ||
      currentSub.status === 'EXPIRED' ||
      currentSub.status === 'GRACE' ||
      currentSub.status === 'HALTED' ||
      tenant.status === 'EXPIRED' ||
      tenant.status === 'GRACE' ||
      (currentSub.endDate && new Date(currentSub.endDate) < now);

    // Pre-expiry sync (<24h left) OR expired sync (up to 14d post-expiry) when AutoPay is linked
    const msToEnd = currentSub?.endDate ? new Date(currentSub.endDate).getTime() - now.getTime() : null;
    const withinPostExpirySyncWindow = msToEnd === null || (msToEnd <= 0 && now.getTime() - new Date(currentSub.endDate).getTime() <= 14 * 24 * 60 * 60 * 1000);
    const shouldReconcileAutoPay =
      Boolean(tenant.razorpaySubscriptionId) &&
      isPaidNonTrialSub &&
      (Boolean(tenant.isAutoPayEnabled) || ['ACTIVE', 'PAYMENT_FAILED', 'CANCELLED', 'REVOKED'].includes(tenant.autoPayStatus)) &&
      ((msToEnd !== null && msToEnd <= 24 * 60 * 60 * 1000 && msToEnd > 0) ||
        (rawSubExpired && (withinPostExpirySyncWindow || tenant.status === 'ACTIVE')) ||
        tenant.autoPayStatus === 'PAYMENT_FAILED');

    if (shouldReconcileAutoPay) {
      const { reconcileTenantAutoPayFromRazorpay } = require('../utils/autoPayRenewalHelper');
      const needsImmediateExpiryCheck = Boolean(
        currentSub?.endDate &&
          new Date(currentSub.endDate) <= now &&
          (!['EXPIRED', 'GRACE'].includes(tenant.status) || tenant.autoPayStatus === 'ACTIVE')
      );
      await reconcileTenantAutoPayFromRazorpay(tenant, { bypassThrottle: needsImmediateExpiryCheck });
      const refreshed = await Tenant.findById(tenant._id)
        .populate({
          path: 'currentSubscription',
          populate: { path: 'plan' },
        })
        .lean();
      if (refreshed) {
        tenant = refreshed;
        currentSub = tenant.currentSubscription;
        isAutoPayActive = hasValidAutoPayProtection(tenant, currentSub, new Date());
      }
    }

    isAutoPayActive = hasValidAutoPayProtection(tenant, currentSub, new Date());

    let accessState = 'ACTIVE';
    let isGracePeriod = false;
    let isReadOnly = false;
    let isExpired = false;
    const configuredGraceDays = Math.max(0, Number(currentSub?.graceDays ?? currentSub?.plan?.graceDays ?? 0));
    let graceEndDate =
      configuredGraceDays > 0
        ? tenant.graceEndDate ||
          currentSub?.graceEndDate ||
          (currentSub?.endDate ? computeGraceEndDate(currentSub.endDate, null, configuredGraceDays) : null)
        : currentSub?.status === 'HALTED'
          ? tenant.graceEndDate || currentSub?.graceEndDate || null
          : null;

    const endPassed = Boolean(currentSub?.endDate && new Date(currentSub.endDate) <= now);
    const hasPaidActivePeriod =
      Boolean(currentSub) &&
      currentSub.status !== 'HALTED' &&
      (isAutoPayActive ||
        (currentSub.status !== 'EXPIRED' &&
          currentSub.status !== 'GRACE' &&
          tenant.status !== 'EXPIRED' &&
          tenant.status !== 'GRACE' &&
          !endPassed));

    if (hasPaidActivePeriod) {
      accessState = 'ACTIVE';
      isGracePeriod = false;
      isReadOnly = false;
      isExpired = false;
      if (tenant.status === 'EXPIRED' || tenant.status === 'GRACE' || currentSub.status === 'EXPIRED' || currentSub.status === 'GRACE') {
        const Subscription = require('../models/Subscription');
        await Promise.all([
          Tenant.updateOne({ _id: tenant._id }, { $set: { status: 'ACTIVE', graceEndDate: null } }),
          Subscription.updateOne({ _id: currentSub._id }, { $set: { status: 'ACTIVE', graceEndDate: null } }),
          invalidateTenantAuthCache(tenant._id, tenant.owner),
        ]).catch(() => {});
        tenant.status = 'ACTIVE';
        currentSub.status = 'ACTIVE';
      }
    } else if (!currentSub) {
      accessState = 'EXPIRED';
      isExpired = true;
      isReadOnly = true;
    } else if (graceEndDate && now <= new Date(graceEndDate)) {
      accessState = 'GRACE';
      isGracePeriod = true;
      isReadOnly = true;
      isExpired = true;
      if (tenant.status !== 'GRACE' || currentSub.status === 'ACTIVE') {
        const Subscription = require('../models/Subscription');
        await Promise.all([
          Tenant.updateOne({ _id: tenant._id }, { $set: { status: 'GRACE', graceEndDate } }),
          Subscription.updateOne(
            { _id: currentSub._id },
            { $set: { status: currentSub.status === 'HALTED' ? 'HALTED' : 'GRACE', graceEndDate } }
          ),
          invalidateTenantAuthCache(tenant._id, tenant.owner),
        ]).catch(() => {});
        tenant.status = 'GRACE';
      }
    } else {
      accessState = 'EXPIRED';
      isGracePeriod = false;
      isReadOnly = true;
      isExpired = true;
      if (tenant.status !== 'EXPIRED' || currentSub.status !== 'EXPIRED') {
        const Subscription = require('../models/Subscription');
        await Promise.all([
          Tenant.updateOne({ _id: tenant._id }, { $set: { status: 'EXPIRED' } }),
          Subscription.updateOne({ _id: currentSub._id }, { $set: { status: 'EXPIRED' } }),
          invalidateTenantAuthCache(tenant._id, tenant.owner),
        ]).catch(() => {});
        tenant.status = 'EXPIRED';
        currentSub.status = 'EXPIRED';
      }
    }

    req.subscriptionAccessState = accessState;
    req.isGracePeriod = isGracePeriod;
    req.isReadOnly = isReadOnly;
    req.isSubscriptionExpired = isExpired;
    req.graceEndDate = graceEndDate;

    // During GRACE period, Staff can log in for read-only view/export; write routes remain blocked by requireActiveSubscription.
    // Once Grace Period ends (accessState === 'EXPIRED'), block Staff completely until Store Admin renews.
    if (req.user.role === 'STAFF' && accessState === 'EXPIRED') {
      return res.status(403).json({
        success: false,
        error: 'Store subscription and grace period have expired. Please contact Store Admin to renew the subscription.',
        isSubscriptionExpired: true,
        isGracePeriod: false,
        subscriptionAccessState: 'EXPIRED',
      });
    }

    req.tenant = tenant;
    next();
  } catch (error) {
    return res.status(500).json({ success: false, error: error.message });
  }
};

const requireActiveSubscription = (req, res, next) => {
  if (req.isGracePeriod || req.isSubscriptionExpired) {
    const errorMsg = req.isGracePeriod
      ? 'Account is currently in Grace Period (Read-Only mode). Viewing existing bills and exporting data remain available, while creating or modifying bills/products is paused until renewal.'
      : 'Your subscription plan has expired. Please renew or activate a plan to add products, categories, or create new bills.';
    return res.status(403).json({
      success: false,
      error: errorMsg,
      isSubscriptionExpired: true,
      isGracePeriod: Boolean(req.isGracePeriod),
      isReadOnly: Boolean(req.isReadOnly),
      subscriptionAccessState: req.subscriptionAccessState || 'EXPIRED',
      graceEndDate: req.graceEndDate || null,
    });
  }
  next();
};

module.exports = {
  verifyToken,
  requireSuperAdmin,
  requireAdmin,
  requireStoreOwner,
  attachTenant,
  requireActiveSubscription,
  invalidateUserAuthCache,
  invalidateTenantAuthCache,
};

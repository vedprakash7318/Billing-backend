const jwt = require('jsonwebtoken');
const User = require('../models/User');
const Tenant = require('../models/Tenant');
const cache = require('../utils/cache');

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

    // Check Subscription status and calculate expiry
    const now = new Date();
    let currentSub = tenant.currentSubscription;
    let isAutoPayActive =
      Boolean(tenant.isAutoPayEnabled) && tenant.autoPayStatus === 'ACTIVE';
    let isExpired =
      !currentSub ||
      currentSub.status === 'EXPIRED' ||
      tenant.status === 'EXPIRED' ||
      (currentSub.endDate && new Date(currentSub.endDate) < now);

    // Pre-expiry sync (<24h left) OR expired sync when AutoPay is active
    const msToEnd = currentSub?.endDate ? new Date(currentSub.endDate).getTime() - now.getTime() : null;
    const shouldReconcileAutoPay =
      isAutoPayActive &&
      tenant.razorpaySubscriptionId &&
      (isExpired || (msToEnd !== null && msToEnd <= 24 * 60 * 60 * 1000));

    if (shouldReconcileAutoPay) {
      const { reconcileTenantAutoPayFromRazorpay } = require('../utils/autoPayRenewalHelper');
      await reconcileTenantAutoPayFromRazorpay(tenant);
      const refreshed = await Tenant.findById(tenant._id)
        .populate({
          path: 'currentSubscription',
          populate: { path: 'plan' },
        })
        .lean();
      if (refreshed) {
        tenant = refreshed;
        currentSub = tenant.currentSubscription;
        isAutoPayActive = Boolean(tenant.isAutoPayEnabled) && tenant.autoPayStatus === 'ACTIVE';
      }
    }

    // Never expire or pause billing while an active AutoPay mandate is awaiting/processing renewal
    if (isAutoPayActive && currentSub) {
      isExpired = false;
      if (tenant.status === 'EXPIRED' || currentSub.status === 'EXPIRED') {
        const Subscription = require('../models/Subscription');
        await Promise.all([
          Tenant.updateOne({ _id: tenant._id }, { $set: { status: 'ACTIVE' } }),
          Subscription.updateOne({ _id: currentSub._id }, { $set: { status: 'ACTIVE' } }),
          invalidateTenantAuthCache(tenant._id, tenant.owner),
        ]);
        tenant.status = 'ACTIVE';
        currentSub.status = 'ACTIVE';
      }
    } else {
      isExpired =
        !currentSub ||
        currentSub.status === 'EXPIRED' ||
        tenant.status === 'EXPIRED' ||
        (currentSub.endDate && new Date(currentSub.endDate) < now);
    }

    req.isSubscriptionExpired = isExpired;

    // RULE: If employee (STAFF) attempts access when subscription is expired, block them completely
    if (req.user.role === 'STAFF' && isExpired) {
      return res.status(403).json({
        success: false,
        error: 'Store subscription has expired. Please contact Store Admin to renew the subscription.',
        isSubscriptionExpired: true,
      });
    }

    req.tenant = tenant;
    next();
  } catch (error) {
    return res.status(500).json({ success: false, error: error.message });
  }
};

const requireActiveSubscription = (req, res, next) => {
  if (req.isSubscriptionExpired) {
    return res.status(403).json({
      success: false,
      error: 'Your subscription plan has expired. Please renew or activate a plan to add products, categories, or create new bills.',
      isSubscriptionExpired: true,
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

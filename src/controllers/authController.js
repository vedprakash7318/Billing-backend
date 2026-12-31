const path = require('path');
const fs = require('fs');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const User = require('../models/User');
const Tenant = require('../models/Tenant');
const Subscription = require('../models/Subscription');
const cache = require('../utils/cache');
const { invalidateUserAuthCache, invalidateTenantAuthCache } = require('../middleware/auth');

const LOGOS_DIR = path.resolve(__dirname, '../../uploads/logos');

function removeLocalLogoFile(logoUrl) {
  if (!logoUrl || typeof logoUrl !== 'string') return;
  if (!logoUrl.startsWith('/uploads/logos/')) return;
  const fileName = path.basename(logoUrl);
  if (!fileName || fileName.includes('..')) return;
  const resolved = path.resolve(LOGOS_DIR, fileName);
  if (!resolved.startsWith(LOGOS_DIR)) return;
  try {
    if (fs.existsSync(resolved)) {
      fs.unlinkSync(resolved);
    }
  } catch (err) {
    console.warn('Logo cleanup warning:', err.message);
  }
}

const JWT_SECRET = process.env.JWT_SECRET || 'super_secret_jwt_key_billing_saas_2026_express_mongo';

function sanitizeTenantForStaff(tenant) {
  if (!tenant) return null;
  return {
    _id: tenant._id,
    id: tenant._id,
    businessName: tenant.businessName,
    slug: tenant.slug,
    logo: tenant.logo || '',
    status: tenant.status,
    isAutoPayEnabled: Boolean(tenant.isAutoPayEnabled),
    autoPayStatus: tenant.autoPayStatus || 'INACTIVE',
    currentSubscription: tenant.currentSubscription,
  };
}

// Super Admin Login
exports.superAdminLogin = async (req, res) => {
  try {
    const { email, password } = req.body;
    if (!email || !password) {
      return res.status(400).json({ success: false, error: 'Email and password are required' });
    }

    const user = await User.findOne({ email: email.toLowerCase().trim() });
    if (!user || user.role !== 'SUPER_ADMIN') {
      return res.status(401).json({ success: false, error: 'Invalid super admin credentials' });
    }

    const isMatch = await bcrypt.compare(password, user.passwordHash);
    if (!isMatch) {
      return res.status(401).json({ success: false, error: 'Invalid super admin credentials' });
    }

    const token = jwt.sign(
      { userId: user._id, email: user.email, role: user.role, name: user.name },
      JWT_SECRET,
      { expiresIn: '3650d' } // 10 years permanent session until manual logout
    );

    return res.json({
      success: true,
      message: 'Super Admin login successful',
      token,
      user: {
        id: user._id,
        name: user.name,
        email: user.email,
        role: user.role,
      },
    });
  } catch (error) {
    return res.status(500).json({ success: false, error: error.message });
  }
};

// Client Admin / Staff Login
exports.clientAdminLogin = async (req, res) => {
  try {
    const { email, password } = req.body;
    if (!email || !password) {
      return res.status(400).json({ success: false, error: 'Email and password are required' });
    }

    const user = await User.findOne({ email: email.toLowerCase().trim() });
    if (!user || (user.role !== 'ADMIN' && user.role !== 'SUPER_ADMIN' && user.role !== 'STAFF')) {
      return res.status(401).json({ success: false, error: 'Invalid user credentials' });
    }

    if (user.isDeleted) {
      return res.status(403).json({ success: false, error: 'This staff account has been removed by Store Admin' });
    }

    if (user.status === 'SUSPENDED') {
      return res.status(403).json({ success: false, error: 'Your account is suspended' });
    }

    const isMatch = await bcrypt.compare(password, user.passwordHash);
    if (!isMatch) {
      return res.status(401).json({ success: false, error: 'Invalid user credentials' });
    }

    let tenant = null;
    if (user.role === 'STAFF' && user.tenant) {
      tenant = await Tenant.findById(user.tenant).populate({
        path: 'currentSubscription',
        populate: { path: 'plan' },
      });

      // RULE: Staff / Employee cannot login if subscription is expired (First check Razorpay if AutoPay linked)
      const currentSub = tenant?.currentSubscription;
      const now = new Date();
      const hasLinkedAutoPay =
        Boolean(tenant?.razorpaySubscriptionId) &&
        (Boolean(tenant?.isAutoPayEnabled) || ['ACTIVE', 'PAYMENT_FAILED', 'CANCELLED', 'REVOKED'].includes(tenant?.autoPayStatus));
      if (hasLinkedAutoPay && (!currentSub?.endDate || new Date(currentSub.endDate) <= now || tenant?.autoPayStatus === 'PAYMENT_FAILED')) {
        const { reconcileTenantAutoPayFromRazorpay } = require('../utils/autoPayRenewalHelper');
        await reconcileTenantAutoPayFromRazorpay(tenant, {
          bypassThrottle: Boolean(currentSub?.endDate && new Date(currentSub.endDate) <= now && tenant?.status !== 'EXPIRED'),
        });
        tenant = await Tenant.findById(user.tenant).populate({
          path: 'currentSubscription',
          populate: { path: 'plan' },
        });
      }
      const { computeGraceEndDate, hasValidAutoPayProtection } = require('../utils/istTime');
      const latestSub = tenant?.currentSubscription;
      const autoPayProtected = hasValidAutoPayProtection(tenant, latestSub, now);
      const configuredGraceDays = Math.max(0, Number(latestSub?.graceDays ?? latestSub?.plan?.graceDays ?? 0));
      const graceEnd =
        configuredGraceDays > 0
          ? tenant?.graceEndDate ||
            latestSub?.graceEndDate ||
            (latestSub?.endDate ? computeGraceEndDate(latestSub.endDate, null, configuredGraceDays) : null)
          : latestSub?.status === 'HALTED'
            ? tenant?.graceEndDate || latestSub?.graceEndDate || null
            : null;

      const isPostGraceExpired =
        !autoPayProtected &&
        (!latestSub ||
          latestSub.status === 'EXPIRED' ||
          tenant?.status === 'EXPIRED' ||
          (latestSub.endDate && new Date(latestSub.endDate) <= now && (!graceEnd || now > new Date(graceEnd))));

      if (isPostGraceExpired) {
        return res.status(403).json({
          success: false,
          error: 'Store subscription and grace period have expired. Only Store Admin can login to view details and renew the subscription.',
          isSubscriptionExpired: true,
        });
      }
    } else {
      tenant = await Tenant.findOne({ owner: user._id }).populate({
        path: 'currentSubscription',
        populate: { path: 'plan' },
      });
      const hasLinkedAutoPay =
        Boolean(tenant?.razorpaySubscriptionId) &&
        (Boolean(tenant?.isAutoPayEnabled) || ['ACTIVE', 'PAYMENT_FAILED', 'CANCELLED', 'REVOKED'].includes(tenant?.autoPayStatus));
      if (hasLinkedAutoPay) {
        const curEnd = tenant.currentSubscription?.endDate ? new Date(tenant.currentSubscription.endDate) : null;
        if (!curEnd || curEnd <= new Date() || tenant?.autoPayStatus === 'PAYMENT_FAILED') {
          const { reconcileTenantAutoPayFromRazorpay } = require('../utils/autoPayRenewalHelper');
          await reconcileTenantAutoPayFromRazorpay(tenant, {
            bypassThrottle: Boolean(curEnd && curEnd <= new Date() && (tenant?.status !== 'EXPIRED' || tenant?.autoPayStatus === 'ACTIVE')),
          });
          tenant = await Tenant.findOne({ owner: user._id }).populate({
            path: 'currentSubscription',
            populate: { path: 'plan' },
          });
        }
      }
      // Heal ACTIVE if waiting in scheduled AutoPay debit window, else enforce EXPIRED past endDate
      if (tenant?.currentSubscription) {
        const { computeGraceEndDate, hasValidAutoPayProtection } = require('../utils/istTime');
        const subDoc = tenant.currentSubscription;
        if (hasValidAutoPayProtection(tenant, subDoc, new Date())) {
          if (tenant.status !== 'ACTIVE' || subDoc.status !== 'ACTIVE') {
            await Promise.all([
              Tenant.updateOne({ _id: tenant._id }, { $set: { status: 'ACTIVE', graceEndDate: null } }),
              Subscription.updateOne({ _id: subDoc._id }, { $set: { status: 'ACTIVE', graceEndDate: null } }),
            ]).catch(() => {});
            tenant.status = 'ACTIVE';
            subDoc.status = 'ACTIVE';
          }
        } else if (subDoc.endDate && new Date(subDoc.endDate) <= new Date()) {
          const cGraceDays = Math.max(0, Number(subDoc.graceDays ?? subDoc.plan?.graceDays ?? 0));
          const gEnd =
            cGraceDays > 0
              ? tenant.graceEndDate || subDoc.graceEndDate || computeGraceEndDate(subDoc.endDate, null, cGraceDays)
              : subDoc.status === 'HALTED'
                ? tenant.graceEndDate || subDoc.graceEndDate || null
                : null;
          if (!gEnd || new Date() > new Date(gEnd)) {
            if (tenant.status !== 'EXPIRED' || subDoc.status !== 'EXPIRED') {
              await Promise.all([
                Tenant.updateOne({ _id: tenant._id }, { $set: { status: 'EXPIRED' } }),
                Subscription.updateOne({ _id: subDoc._id }, { $set: { status: 'EXPIRED' } }),
              ]).catch(() => {});
              tenant.status = 'EXPIRED';
              subDoc.status = 'EXPIRED';
            }
          }
        }
      }
    }

    const token = jwt.sign(
      { userId: user._id, email: user.email, role: user.role, name: user.name, tenantId: tenant?._id },
      JWT_SECRET,
      { expiresIn: '3650d' } // 10 years permanent session until manual logout
    );

    return res.json({
      success: true,
      message: 'Login successful',
      token,
      user: {
        id: user._id,
        name: user.name,
        email: user.email,
        role: user.role,
        designation: user.designation,
        tenant: user.role === 'STAFF' ? sanitizeTenantForStaff(tenant) : tenant,
      },
    });
  } catch (error) {
    return res.status(500).json({ success: false, error: error.message });
  }
};

// Get Current User
exports.getMe = async (req, res) => {
  return res.json({
    success: true,
    user: req.user,
  });
};

// Get Full Profile (User + Store/Tenant)
exports.getProfile = async (req, res) => {
  try {
    const user = await User.findById(req.user._id).select('-passwordHash');
    if (!user) return res.status(404).json({ success: false, error: 'User not found' });

    let tenant = null;
    if (user.role === 'STAFF' && user.tenant) {
      const rawTenant = await Tenant.findById(user.tenant).lean();
      tenant = sanitizeTenantForStaff(rawTenant);
    } else {
      tenant = await Tenant.findOne({ owner: user._id }).populate({
        path: 'currentSubscription',
        populate: { path: 'plan' },
      });
    }

    return res.json({
      success: true,
      data: {
        user,
        tenant,
      },
    });
  } catch (error) {
    return res.status(500).json({ success: false, error: error.message });
  }
};

// Update Profile & Store Details
exports.updateProfile = async (req, res) => {
  try {
    const user = await User.findById(req.user._id);
    if (!user) return res.status(404).json({ success: false, error: 'User not found' });

    const {
      name,
      phone,
      password,
      businessName,
      address,
      city,
      state,
      pincode,
      gstin,
      logo,
    } = req.body;

    if (name && name.trim()) user.name = name.trim();
    if (phone !== undefined) user.phone = phone.trim();

    if (password !== undefined && password.trim().length > 0) {
      if (password.trim().length < 6) {
        return res.status(400).json({ success: false, error: 'Password must be at least 6 characters' });
      }
      const salt = await bcrypt.genSalt(10);
      user.passwordHash = await bcrypt.hash(password.trim(), salt);
    }

    await user.save();

    // STAFF can only update their personal profile (never Admin / Store details)
    let tenant = null;
    if (user.role === 'STAFF') {
      if (user.tenant) {
        const rawTenant = await Tenant.findById(user.tenant).lean();
        tenant = sanitizeTenantForStaff(rawTenant);
      }
    } else if (user.role === 'ADMIN' || user.role === 'SUPER_ADMIN') {
      tenant = await Tenant.findOne({ owner: user._id }).populate({ path: 'currentSubscription', populate: { path: 'plan' } });
      if (tenant) {
        const { hasValidAutoPayProtection } = require('../utils/istTime');
        const hasStoreMutation =
          businessName !== undefined ||
          address !== undefined ||
          city !== undefined ||
          state !== undefined ||
          pincode !== undefined ||
          gstin !== undefined ||
          logo !== undefined;
        const apProtected = hasValidAutoPayProtection(tenant, tenant.currentSubscription, new Date());
        if (hasStoreMutation && (tenant.status === 'SUSPENDED' || (!apProtected && ['EXPIRED', 'GRACE'].includes(tenant.status)))) {
          return res.status(403).json({
            success: false,
            error: 'Store settings cannot be modified while account is in Read-Only/Expired/Suspended state.',
          });
        }
        if (businessName && businessName.trim()) tenant.businessName = businessName.trim();
        if (address !== undefined) tenant.address = address.trim();
        if (city !== undefined) tenant.city = city.trim();
        if (state !== undefined) tenant.state = state.trim();
        if (pincode !== undefined) tenant.pincode = pincode.trim();
        if (gstin !== undefined) tenant.gstin = gstin.trim().toUpperCase();
        if (phone !== undefined) tenant.phone = phone.trim();
        if (logo !== undefined) tenant.logo = logo.trim();
        await tenant.save();

        // Also sync with BillSetting so receipt reflects the updated businessName/address/phone/gstin
        const BillSetting = require('../models/BillSetting');
        await BillSetting.updateOne(
          { tenant: tenant._id },
          {
            $set: {
              businessName: tenant.businessName,
              address: tenant.address,
              phone: tenant.phone,
              gstin: tenant.gstin,
            },
          }
        );
      }
    }

    const updatedUser = await User.findById(user._id).select('-passwordHash');
    await invalidateUserAuthCache(user._id);
    if (tenant?._id) {
      await cache.del(`stats_${tenant._id}`);
      await invalidateTenantAuthCache(tenant._id, user._id);
    }

    return res.json({
      success: true,
      message: 'Profile updated successfully',
      data: {
        user: updatedUser,
        tenant,
      },
    });
  } catch (error) {
    return res.status(500).json({ success: false, error: error.message });
  }
};

// Upload Store Logo Image into local uploads/logos
exports.uploadStoreLogo = async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ success: false, error: 'Please select a store logo image file.' });
    }

    const tenant = await Tenant.findById(req.tenant._id);
    if (!tenant) {
      if (req.file?.path && fs.existsSync(req.file.path)) {
        try { fs.unlinkSync(req.file.path); } catch {}
      }
      return res.status(404).json({ success: false, error: 'Store not found' });
    }

    const previousLogo = tenant.logo;
    const nextLogo = `/uploads/logos/${req.file.filename}`;
    tenant.logo = nextLogo;
    await tenant.save();

    if (previousLogo && previousLogo !== nextLogo) {
      removeLocalLogoFile(previousLogo);
    }

    await cache.del(`stats_${tenant._id}`);
    await invalidateTenantAuthCache(tenant._id, req.user._id);

    return res.json({
      success: true,
      message: 'Store logo uploaded successfully!',
      logo: nextLogo,
      data: {
        logo: nextLogo,
        tenant,
      },
    });
  } catch (error) {
    if (req.file?.path && fs.existsSync(req.file.path)) {
      try { fs.unlinkSync(req.file.path); } catch {}
    }
    return res.status(500).json({ success: false, error: error.message || 'Failed to upload store logo' });
  }
};

// Delete Store Logo Image from local uploads/logos
exports.deleteStoreLogo = async (req, res) => {
  try {
    const tenant = await Tenant.findById(req.tenant._id);
    if (!tenant) {
      return res.status(404).json({ success: false, error: 'Store not found' });
    }

    removeLocalLogoFile(tenant.logo);
    tenant.logo = '';
    await tenant.save();

    await cache.del(`stats_${tenant._id}`);
    await invalidateTenantAuthCache(tenant._id, req.user._id);

    return res.json({
      success: true,
      message: 'Store logo removed successfully.',
      data: {
        logo: '',
        tenant,
      },
    });
  } catch (error) {
    return res.status(500).json({ success: false, error: error.message || 'Failed to remove store logo' });
  }
};

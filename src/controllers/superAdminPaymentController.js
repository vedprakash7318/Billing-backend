const mongoose = require('mongoose');
const PaymentRecord = require('../models/PaymentRecord');
const Tenant = require('../models/Tenant');
const User = require('../models/User');
const Subscription = require('../models/Subscription');
const AddOnOrder = require('../models/AddOnOrder');

let lastHistoricalSyncAt = 0;

function escapeRegex(text) {
  if (!text) return '';
  return text.replace(/[-[\]{}()*+?.,\\^$|#\s]/g, '\\$&');
}

async function ensureHistoricalPaymentsSynced() {
  if (Date.now() - lastHistoricalSyncAt < 60 * 1000) return;
  try {
    const [paidSubs, paidAddOns] = await Promise.all([
      Subscription.find({ amountPaid: { $gt: 0 }, paymentStatus: 'PAID' })
        .populate({
          path: 'tenant',
          select: 'businessName email phone owner',
          populate: { path: 'owner', select: 'name email phone' },
        })
        .populate('plan', 'name durationType durationValue')
        .lean(),
      AddOnOrder.find({ paymentStatus: 'PAID', amountPaid: { $gt: 0 } })
        .populate({
          path: 'tenant',
          select: 'businessName email phone owner',
          populate: { path: 'owner', select: 'name email phone' },
        })
        .populate('pack', 'title type credits')
        .lean(),
    ]);

    for (const s of paidSubs) {
      if (!s.tenant) continue;
      const existing = await PaymentRecord.findOne({
        $or: [
          { subscription: s._id },
          ...(s.transactionRef ? [{ razorpayPaymentId: s.transactionRef }] : []),
        ],
      })
        .select('_id')
        .lean();
      if (existing) continue;

      const isSuperAdmin =
        s.paymentMethod === 'MANUAL' ||
        s.paymentMode === 'MANUAL' ||
        /extended with|super admin/i.test(s.notes || '') ||
        (s.paymentMode === 'AUTOPAY' && !s.transactionRef && !/autopay.*renew/i.test(s.notes || ''));
      const isRenewal = !isSuperAdmin && (s.notes || '').toLowerCase().includes('autopay recurring');
      await PaymentRecord.create({
        tenant: s.tenant._id,
        plan: s.plan?._id || null,
        subscription: s._id,
        businessName: s.tenant.businessName || '',
        ownerName: s.tenant.owner?.name || s.tenant.businessName || '',
        email: s.tenant.email || s.tenant.owner?.email || '',
        phone: s.tenant.phone || s.tenant.owner?.phone || '',
        type: isSuperAdmin ? 'ADMIN_ASSIGNED' : isRenewal ? 'AUTOPAY_RENEWAL' : 'PLAN_PURCHASE',
        status: 'SUCCESS',
        amount: s.amountPaid || 0,
        currency: 'INR',
        paymentMethod: s.paymentMethod || 'RAZORPAY',
        planName: s.plan?.name || 'Subscription Plan',
        razorpayPaymentId: s.transactionRef || '',
        verifiedVia: isSuperAdmin ? 'SUPER_ADMIN' : s.paymentMethod === 'MANUAL' ? 'MANUAL' : 'HISTORICAL_SYNC',
        notes: s.notes || '',
        createdAt: s.createdAt,
        updatedAt: s.updatedAt,
      });
    }

    for (const o of paidAddOns) {
      if (!o.tenant) continue;
      const existing = await PaymentRecord.findOne({
        $or: [
          { addOnOrder: o._id },
          ...(o.transactionRef ? [{ razorpayPaymentId: o.transactionRef }] : []),
        ],
      })
        .select('_id')
        .lean();
      if (existing) continue;

      await PaymentRecord.create({
        tenant: o.tenant._id,
        addOnOrder: o._id,
        businessName: o.tenant.businessName || '',
        ownerName: o.tenant.owner?.name || o.tenant.businessName || '',
        email: o.tenant.email || o.tenant.owner?.email || '',
        phone: o.tenant.phone || o.tenant.owner?.phone || '',
        type: 'BOOSTER_RECHARGE',
        status: 'SUCCESS',
        amount: o.amountPaid || 0,
        currency: 'INR',
        paymentMethod: o.paymentMethod || 'UPI',
        planName: o.pack ? `${o.pack.title} (+${o.creditsAdded} ${o.type})` : `${o.type} Booster`,
        razorpayPaymentId: o.transactionRef || '',
        verifiedVia: 'HISTORICAL_SYNC',
        notes: o.notes || '',
        createdAt: o.createdAt,
        updatedAt: o.updatedAt,
      });
    }

    lastHistoricalSyncAt = Date.now();
  } catch (err) {
    console.warn('Historical payment sync warning:', err.message);
  }
}

// GET /api/super-admin/payments
exports.getPaymentRecords = async (req, res) => {
  try {
    await ensureHistoricalPaymentsSynced();

    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.max(1, Math.min(100, parseInt(req.query.limit, 10) || 20));
    const search = req.query.search ? req.query.search.trim() : '';
    const type = req.query.type || 'ALL';
    const status = req.query.status || 'ALL';

    const filter = {};
    if (type !== 'ALL') filter.type = type;
    if (status !== 'ALL') filter.status = status;

    if (search) {
      const safe = escapeRegex(search);
      filter.$or = [
        { businessName: { $regex: safe, $options: 'i' } },
        { ownerName: { $regex: safe, $options: 'i' } },
        { email: { $regex: safe, $options: 'i' } },
        { phone: { $regex: safe, $options: 'i' } },
        { planName: { $regex: safe, $options: 'i' } },
        { invoiceNumber: { $regex: safe, $options: 'i' } },
        { razorpayPaymentId: { $regex: safe, $options: 'i' } },
        { razorpayOrderId: { $regex: safe, $options: 'i' } },
        { razorpaySubscriptionId: { $regex: safe, $options: 'i' } },
      ];
    }

    const skip = (page - 1) * limit;

    const [total, records, aggSummary, autoPayActiveCount, failedCount, pendingCount] = await Promise.all([
      PaymentRecord.countDocuments(filter),
      PaymentRecord.find(filter)
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit)
        .populate('tenant', 'businessName slug isAutoPayEnabled autoPayStatus')
        .lean(),
      PaymentRecord.aggregate([
        { $match: { status: 'SUCCESS' } },
        { $group: { _id: null, totalAmount: { $sum: '$amount' }, count: { $sum: 1 } } },
      ]),
      Tenant.countDocuments({ isAutoPayEnabled: true, autoPayStatus: 'ACTIVE' }),
      PaymentRecord.countDocuments({ status: 'FAILED' }),
      PaymentRecord.countDocuments({ status: 'PENDING' }),
    ]);

    const totalPages = Math.ceil(total / limit) || 1;

    return res.json({
      success: true,
      data: records.map((r) => ({ ...r, id: r._id })),
      pagination: {
        page,
        limit,
        total,
        totalPages,
        hasNext: page < totalPages,
        hasPrev: page > 1,
      },
      summary: {
        totalTransactions: aggSummary[0]?.count || 0,
        totalCollected: aggSummary[0]?.totalAmount || 0,
        autoPayActiveCount,
        failedCount,
        pendingCount,
      },
    });
  } catch (error) {
    console.error('getPaymentRecords error:', error);
    return res.status(500).json({ success: false, error: error.message || 'Failed to load payment records' });
  }
};

// GET /api/super-admin/payments/autopay-users
exports.getAutoPayUsers = async (req, res) => {
  try {
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.max(1, Math.min(100, parseInt(req.query.limit, 10) || 20));
    const search = req.query.search ? req.query.search.trim() : '';
    const autoPayStatus = req.query.autoPayStatus || 'ACTIVE';

    const filter = {};
    if (autoPayStatus === 'ACTIVE') {
      filter.isAutoPayEnabled = true;
      filter.autoPayStatus = 'ACTIVE';
    } else if (autoPayStatus === 'ALL') {
      filter.$or = [
        { isAutoPayEnabled: true },
        { autoPayStatus: { $in: ['ACTIVE', 'CANCELLED', 'REVOKED', 'PAUSED', 'PAYMENT_FAILED'] } },
      ];
    } else {
      filter.autoPayStatus = autoPayStatus;
    }

    if (search) {
      const safe = escapeRegex(search);
      const matchingUsers = await User.find({
        $or: [
          { name: { $regex: safe, $options: 'i' } },
          { email: { $regex: safe, $options: 'i' } },
          { phone: { $regex: safe, $options: 'i' } },
        ],
      })
        .select('_id')
        .lean();
      const userIds = matchingUsers.map((u) => u._id);

      const searchOr = [
        { businessName: { $regex: safe, $options: 'i' } },
        { slug: { $regex: safe, $options: 'i' } },
        { email: { $regex: safe, $options: 'i' } },
        { phone: { $regex: safe, $options: 'i' } },
        { autoPayPlanName: { $regex: safe, $options: 'i' } },
        { autoPayMandateId: { $regex: safe, $options: 'i' } },
        { razorpaySubscriptionId: { $regex: safe, $options: 'i' } },
        { owner: { $in: userIds } },
      ];
      if (filter.$or) {
        filter.$and = [{ $or: filter.$or }, { $or: searchOr }];
        delete filter.$or;
      } else {
        filter.$or = searchOr;
      }
    }

    const skip = (page - 1) * limit;

    const [total, tenants, activeCount, cancelledCount, revokedCount, pausedCount, failedCount, activeAmountAgg] = await Promise.all([
      Tenant.countDocuments(filter),
      Tenant.find(filter)
        .sort({ autoPayAuthorizedAt: -1, updatedAt: -1 })
        .skip(skip)
        .limit(limit)
        .populate('owner', 'name email phone')
        .populate({
          path: 'currentSubscription',
          populate: { path: 'plan', select: 'name price durationType durationValue' },
        })
        .lean(),
      Tenant.countDocuments({ isAutoPayEnabled: true, autoPayStatus: 'ACTIVE', status: { $ne: 'SUSPENDED' } }),
      Tenant.countDocuments({ autoPayStatus: 'CANCELLED' }),
      Tenant.countDocuments({ autoPayStatus: 'REVOKED' }),
      Tenant.countDocuments({ autoPayStatus: 'PAUSED' }),
      Tenant.countDocuments({ autoPayStatus: 'PAYMENT_FAILED' }),
      Tenant.aggregate([
        { $match: { isAutoPayEnabled: true, autoPayStatus: 'ACTIVE', status: { $ne: 'SUSPENDED' } } },
        { $group: { _id: null, totalRecurring: { $sum: '$autoPayAmount' } } },
      ]),
    ]);

    const totalPages = Math.ceil(total / limit) || 1;

    return res.json({
      success: true,
      data: tenants.map((t) => ({ ...t, id: t._id })),
      pagination: {
        page,
        limit,
        total,
        totalPages,
        hasNext: page < totalPages,
        hasPrev: page > 1,
      },
      summary: {
        activeCount,
        cancelledCount,
        revokedCount,
        pausedCount,
        failedCount,
        totalRecurringValue: activeAmountAgg[0]?.totalRecurring || 0,
      },
    });
  } catch (error) {
    console.error('getAutoPayUsers error:', error);
    return res.status(500).json({ success: false, error: error.message || 'Failed to load AutoPay users' });
  }
};

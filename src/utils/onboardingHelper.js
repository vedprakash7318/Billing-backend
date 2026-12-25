const bcrypt = require('bcryptjs');
const User = require('../models/User');
const Tenant = require('../models/Tenant');
const Subscription = require('../models/Subscription');
const BillSetting = require('../models/BillSetting');
const PaymentMode = require('../models/PaymentMode');
const AuditLog = require('../models/AuditLog');
const { calculateSubscriptionDates } = require('./duration');
const { computeGraceEndDate, computeRetentionDate } = require('./istTime');

/**
 * Provision a new Store Tenant, Store Admin User, Subscription, default BillSetting & PaymentModes.
 * Rolls back partial records if any step fails so retries with the same email are never blocked.
 */
async function provisionStoreAndSubscription({
  businessName,
  ownerName,
  email,
  password,
  phone = '',
  address = '',
  city = '',
  state = '',
  pincode = '',
  gstin = '',
  plan,
  customDurationDays,
  customStartDate,
  paymentStatus = 'PAID',
  paymentMethod = 'MANUAL',
  amountPaid,
  transactionRef = '',
  razorpayOrderId = '',
  notes = '',
  performedBy = 'system',
}) {
  const cleanEmail = email.toLowerCase().trim();
  const cleanBusiness = businessName.trim();
  const cleanOwner = ownerName.trim();

  let slug = cleanBusiness
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/(^-|-$)+/g, '');
  if (!slug) slug = `shop-${Date.now()}`;

  const existingSlug = await Tenant.findOne({ slug });
  if (existingSlug) {
    slug = `${slug}-${Date.now().toString().slice(-4)}`;
  }

  let dates;
  if (customDurationDays && Number(customDurationDays) > 0) {
    dates = calculateSubscriptionDates('CUSTOM_DAYS', Number(customDurationDays), customStartDate);
  } else {
    dates = calculateSubscriptionDates(plan.durationType, plan.durationValue, customStartDate);
  }

  const isFreePlan = plan.planType === 'FREE_TRIAL' || plan.planType === 'FREE' || Number(plan.price) === 0;
  const initialStatus = plan.planType === 'FREE_TRIAL' ? 'TRIAL' : 'ACTIVE';
  const passwordHash = await bcrypt.hash(password, 10);

  let createdUser = null;
  let createdTenant = null;
  let createdSub = null;

  try {
    createdUser = await User.create({
      name: cleanOwner,
      email: cleanEmail,
      passwordHash,
      role: 'ADMIN',
      phone: phone ? phone.trim() : null,
      status: 'ACTIVE',
    });

    const initialSmsQuota = plan.freeSmsQuota && plan.freeSmsQuota > 0 ? Number(plan.freeSmsQuota) : 0;
    const initialWhatsAppQuota =
      plan.freeWhatsAppQuota && plan.freeWhatsAppQuota > 0 ? Number(plan.freeWhatsAppQuota) : 0;

    const planGraceDays = Math.max(0, Number(plan.graceDays) || 0);
    const computedGraceEnd = computeGraceEndDate(dates.endDate, null, planGraceDays);

    createdTenant = await Tenant.create({
      businessName: cleanBusiness,
      slug,
      owner: createdUser._id,
      phone: phone ? phone.trim() : null,
      email: cleanEmail,
      address: address ? address.trim() : null,
      city: city ? city.trim() : null,
      state: state ? state.trim() : null,
      pincode: pincode ? pincode.trim() : null,
      gstin: gstin ? gstin.trim().toUpperCase() : null,
      status: initialStatus,
      graceEndDate: computedGraceEnd,
      dataRetentionUntil: computeRetentionDate(dates.endDate),
      smsPlanBalance: initialSmsQuota,
      smsBoosterBalance: 0,
      smsBalance: initialSmsQuota,
      smsTotalCredited: initialSmsQuota,
      whatsAppPlanBalance: initialWhatsAppQuota,
      whatsAppBoosterBalance: 0,
      whatsAppBalance: initialWhatsAppQuota,
      whatsAppTotalCredited: initialWhatsAppQuota,
    });

    const resolvedAmount =
      amountPaid !== undefined && amountPaid !== null && amountPaid !== ''
        ? Number(amountPaid)
        : Number(plan.price) || 0;

    createdSub = await Subscription.create({
      tenant: createdTenant._id,
      user: createdUser._id,
      productType: 'BILLING',
      plan: plan._id,
      startDate: dates.startDate,
      endDate: dates.endDate,
      graceDays: planGraceDays,
      graceEndDate: computedGraceEnd,
      dataRetentionUntil: computeRetentionDate(dates.endDate),
      status: initialStatus,
      paymentStatus: isFreePlan ? 'FREE' : paymentStatus,
      paymentMode: isFreePlan ? 'FREE' : paymentMethod === 'RAZORPAY' ? 'ONE_TIME' : 'MANUAL',
      amountPaid: resolvedAmount,
      planDays: dates.durationDays,
      paymentMethod: paymentMethod || (isFreePlan ? 'FREE' : 'MANUAL'),
      razorpayOrderId: razorpayOrderId || '',
      autoRenew: false,
      autopayStatus: 'INACTIVE',
      transactionRef: transactionRef || undefined,
      notes: notes ? notes.trim() : `Subscribed to ${plan.name}`,
    });

    createdTenant.currentSubscription = createdSub._id;
    if (plan.planType === 'FREE_TRIAL' || plan.planType === 'FREE') {
      createdTenant.hasUsedTrial = true;
    }
    await createdTenant.save();

    const fullAddress = [address, city, state, pincode].filter((x) => x && x.trim()).join(', ');
    await Promise.all([
      BillSetting.create({
        tenant: createdTenant._id,
        headerTitle: 'TAX INVOICE',
        businessName: cleanBusiness,
        phone: phone ? phone.trim() : '',
        address: fullAddress,
        gstin: gstin ? gstin.trim().toUpperCase() : '',
      }).catch(() => {}),
      PaymentMode.insertMany([
        { tenant: createdTenant._id, name: 'Cash', code: 'CASH', icon: 'Banknote', color: 'text-emerald-600', isActive: true, isDefault: true, sortOrder: 1 },
        { tenant: createdTenant._id, name: 'UPI', code: 'UPI', icon: 'QrCode', color: 'text-purple-600', isActive: true, isDefault: false, sortOrder: 2 },
        { tenant: createdTenant._id, name: 'Card', code: 'CARD', icon: 'CreditCard', color: 'text-blue-600', isActive: true, isDefault: false, sortOrder: 3 },
      ]).catch(() => {}),
      AuditLog.create({
        action: 'CREATE_TENANT',
        entity: 'Tenant',
        entityId: createdTenant._id.toString(),
        details: { businessName: createdTenant.businessName, plan: plan.name, email: cleanEmail, paymentMethod },
        performedBy,
      }).catch(() => {}),
    ]);

    return { user: createdUser, tenant: createdTenant, subscription: createdSub, dates };
  } catch (err) {
    // Atomic cleanup on failure so partial user/tenant never blocks retries
    if (createdSub?._id) await Subscription.deleteOne({ _id: createdSub._id }).catch(() => {});
    if (createdTenant?._id) {
      await Promise.all([
        BillSetting.deleteOne({ tenant: createdTenant._id }).catch(() => {}),
        PaymentMode.deleteMany({ tenant: createdTenant._id }).catch(() => {}),
        Tenant.deleteOne({ _id: createdTenant._id }).catch(() => {}),
      ]);
    }
    if (createdUser?._id) await User.deleteOne({ _id: createdUser._id }).catch(() => {});
    throw err;
  }
}

module.exports = { provisionStoreAndSubscription };

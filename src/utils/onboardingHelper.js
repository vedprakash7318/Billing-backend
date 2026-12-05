const bcrypt = require('bcryptjs');
const User = require('../models/User');
const Tenant = require('../models/Tenant');
const Subscription = require('../models/Subscription');
const BillSetting = require('../models/BillSetting');
const PaymentMode = require('../models/PaymentMode');
const AuditLog = require('../models/AuditLog');
const { calculateSubscriptionDates } = require('./duration');

/**
 * Provision a new Store Tenant, Store Admin User, Subscription, default BillSetting & PaymentModes.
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

  const user = await User.create({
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

  const tenant = await Tenant.create({
    businessName: cleanBusiness,
    slug,
    owner: user._id,
    phone: phone ? phone.trim() : null,
    email: cleanEmail,
    address: address ? address.trim() : null,
    city: city ? city.trim() : null,
    state: state ? state.trim() : null,
    pincode: pincode ? pincode.trim() : null,
    gstin: gstin ? gstin.trim().toUpperCase() : null,
    status: initialStatus,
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

  const subscription = await Subscription.create({
    tenant: tenant._id,
    plan: plan._id,
    startDate: dates.startDate,
    endDate: dates.endDate,
    status: initialStatus,
    paymentStatus: isFreePlan ? 'FREE' : paymentStatus,
    amountPaid: resolvedAmount,
    planDays: dates.durationDays,
    paymentMethod: paymentMethod || 'MANUAL',
    transactionRef: transactionRef || undefined,
    notes: notes ? notes.trim() : `Subscribed to ${plan.name}`,
  });

  tenant.currentSubscription = subscription._id;
  if (plan.planType === 'FREE_TRIAL' || plan.planType === 'FREE') {
    tenant.hasUsedTrial = true;
  }
  await tenant.save();

  // Initialize default BillSetting & default PaymentModes for immediate POS readiness
  const fullAddress = [address, city, state, pincode].filter((x) => x && x.trim()).join(', ');
  await Promise.all([
    BillSetting.create({
      tenant: tenant._id,
      headerTitle: 'TAX INVOICE',
      businessName: cleanBusiness,
      phone: phone ? phone.trim() : '',
      address: fullAddress,
      gstin: gstin ? gstin.trim().toUpperCase() : '',
    }).catch(() => {}),
    PaymentMode.insertMany([
      { tenant: tenant._id, name: 'Cash', code: 'CASH', icon: 'Banknote', color: 'text-emerald-600', isActive: true, isDefault: true, sortOrder: 1 },
      { tenant: tenant._id, name: 'UPI', code: 'UPI', icon: 'QrCode', color: 'text-purple-600', isActive: true, isDefault: false, sortOrder: 2 },
      { tenant: tenant._id, name: 'Card', code: 'CARD', icon: 'CreditCard', color: 'text-blue-600', isActive: true, isDefault: false, sortOrder: 3 },
    ]).catch(() => {}),
    AuditLog.create({
      action: 'CREATE_TENANT',
      entity: 'Tenant',
      entityId: tenant._id.toString(),
      details: { businessName: tenant.businessName, plan: plan.name, email: cleanEmail, paymentMethod },
      performedBy,
    }).catch(() => {}),
  ]);

  return { user, tenant, subscription, dates };
}

module.exports = { provisionStoreAndSubscription };

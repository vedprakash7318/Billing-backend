const Tenant = require('../models/Tenant');
const cache = require('./cache');

/**
 * Deduct 1 credit with priority:
 * 1st: Deduct from Plan Quota (since plan quota expires with subscription)
 * 2nd: Once Plan Quota is 0, deduct from Booster Quota (booster has lifetime validity)
 * Total balance is always: Plan Balance + Booster Balance
 */
async function deductMessageQuota(tenantId, type) {
  if (type !== 'SMS' && type !== 'WHATSAPP') {
    throw new Error('Invalid message quota type');
  }

  const isSms = type === 'SMS';
  const planField = isSms ? 'smsPlanBalance' : 'whatsAppPlanBalance';
  const boosterField = isSms ? 'smsBoosterBalance' : 'whatsAppBoosterBalance';
  const totalField = isSms ? 'smsBalance' : 'whatsAppBalance';
  const label = isSms ? 'SMS' : 'WhatsApp';

  let deductedFrom = 'NONE';
  // 1st priority: atomically deduct from expiring Plan quota
  let updatedTenant = await Tenant.findOneAndUpdate(
    { _id: tenantId, [planField]: { $gte: 1 } },
    [
      {
        $set: {
          [planField]: { $max: [0, { $subtract: [{ $ifNull: [`$${planField}`, 0] }, 1] }] },
          [totalField]: {
            $max: [
              0,
              {
                $add: [
                  { $max: [0, { $subtract: [{ $ifNull: [`$${planField}`, 0] }, 1] }] },
                  { $ifNull: [`$${boosterField}`, 0] },
                ],
              },
            ],
          },
        },
      },
    ],
    { new: true }
  );
  if (updatedTenant) {
    deductedFrom = 'PLAN';
  } else {
    // 2nd priority: atomically deduct from lifetime Booster quota
    updatedTenant = await Tenant.findOneAndUpdate(
      { _id: tenantId, [boosterField]: { $gte: 1 } },
      [
        {
          $set: {
            [boosterField]: { $max: [0, { $subtract: [{ $ifNull: [`$${boosterField}`, 0] }, 1] }] },
            [totalField]: {
              $max: [
                0,
                {
                  $add: [
                    { $ifNull: [`$${planField}`, 0] },
                    { $max: [0, { $subtract: [{ $ifNull: [`$${boosterField}`, 0] }, 1] }] },
                  ],
                },
              ],
            },
          },
        },
      ],
      { new: true }
    );
    if (updatedTenant) {
      deductedFrom = 'BOOSTER';
    } else {
      // Fallback for legacy flat totals without plan/booster breakdown
      updatedTenant = await Tenant.findOneAndUpdate(
        { _id: tenantId, [totalField]: { $gte: 1 } },
        { $inc: { [totalField]: -1 } },
        { new: true }
      );
      if (updatedTenant) deductedFrom = 'LEGACY';
    }
  }

  if (!updatedTenant) {
    const exists = await Tenant.exists({ _id: tenantId });
    if (!exists) throw new Error('Store tenant not found');
    throw new Error(`Insufficient ${label} credit balance`);
  }

  const newTotal = updatedTenant[totalField] || 0;
  await cache.del(`sub_overview_${tenantId}`);
  await cache.del(`stats_${tenantId}`);

  return {
    success: true,
    deductedFrom,
    type,
    newTotal,
    smsPlanBalance: updatedTenant.smsPlanBalance,
    smsBoosterBalance: updatedTenant.smsBoosterBalance,
    whatsAppPlanBalance: updatedTenant.whatsAppPlanBalance,
    whatsAppBoosterBalance: updatedTenant.whatsAppBoosterBalance,
  };
}

/**
 * Credit Booster Pack to Tenant:
 * Booster quota has LIFETIME validity (never expires with main plan).
 */
async function creditBoosterQuota(tenantId, type, credits) {
  const tenant = await Tenant.findById(tenantId);
  if (!tenant) throw new Error('Store tenant not found');

  const count = Number(credits) || 0;

  if (type === 'SMS') {
    tenant.smsBoosterBalance = (tenant.smsBoosterBalance || 0) + count;
    tenant.smsTotalCredited = (tenant.smsTotalCredited || 0) + count;
    tenant.smsBalance = (tenant.smsPlanBalance || 0) + (tenant.smsBoosterBalance || 0);
  } else if (type === 'WHATSAPP') {
    tenant.whatsAppBoosterBalance = (tenant.whatsAppBoosterBalance || 0) + count;
    tenant.whatsAppTotalCredited = (tenant.whatsAppTotalCredited || 0) + count;
    tenant.whatsAppBalance = (tenant.whatsAppPlanBalance || 0) + (tenant.whatsAppBoosterBalance || 0);
  }

  await tenant.save();
  await cache.del(`sub_overview_${tenantId}`);
  await cache.delPattern(`*${tenantId}*`);

  return tenant;
}

/**
 * Credit / Renew Plan Quota to Tenant:
 * When a plan is activated, extended, or renewed:
 * - Plan balance is set or updated with new plan's included quota.
 * - BOOSTER BALANCE IS PRESERVED 100% (NEVER EXPIRES!).
 * - Total available balance becomes: new plan quota + preserved booster balance.
 */
async function applyPlanQuota(tenantId, plan) {
  const tenant = await Tenant.findById(tenantId);
  if (!tenant) throw new Error('Store tenant not found');

  const freeSms = Number(plan?.freeSmsQuota || 0);
  const freeWhatsApp = Number(plan?.freeWhatsAppQuota || 0);

  // Set new plan quota (or add to existing if stacking)
  tenant.smsPlanBalance = freeSms;
  tenant.smsTotalCredited = (tenant.smsTotalCredited || 0) + freeSms;
  // Booster balance is preserved! Total = Plan + Booster
  tenant.smsBalance = tenant.smsPlanBalance + (tenant.smsBoosterBalance || 0);

  tenant.whatsAppPlanBalance = freeWhatsApp;
  tenant.whatsAppTotalCredited = (tenant.whatsAppTotalCredited || 0) + freeWhatsApp;
  // Booster balance is preserved! Total = Plan + Booster
  tenant.whatsAppBalance = tenant.whatsAppPlanBalance + (tenant.whatsAppBoosterBalance || 0);

  await tenant.save();
  await cache.del(`sub_overview_${tenantId}`);
  await cache.delPattern(`*${tenantId}*`);

  return tenant;
}

module.exports = {
  deductMessageQuota,
  creditBoosterQuota,
  applyPlanQuota,
};

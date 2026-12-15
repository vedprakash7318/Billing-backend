const Tenant = require('../models/Tenant');
const Subscription = require('../models/Subscription');
const cache = require('./cache');
const { invalidateTenantAuthCache } = require('../middleware/auth');
const {
  sendAutoPayPreDebitReminderEmail,
  sendExpiryNotificationEmail,
} = require('./emailService');
const { reconcileTenantAutoPayFromRazorpay } = require('./autoPayRenewalHelper');

const TWO_DAYS_MS = 2 * 24 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

let isRunning = false;

/**
 * Checks active subscriptions for:
 *  1. Expired subscriptions (marks status EXPIRED + sends expiry email once per cycle)
 *  2. AutoPay active stores due within 2 days (sends 2-day pre-debit balance reminder once per cycle)
 *  3. Manual-renewal stores due within 2 days (sends expiry warning email once per cycle)
 */
async function runSubscriptionAndAutoPayCheck() {
  if (isRunning) return { skipped: true };
  isRunning = true;

  const summary = { checked: 0, autoPayReminders: 0, expiryWarnings: 0, expiredNotices: 0 };

  try {
    const now = new Date();
    const tenants = await Tenant.find({
      status: { $ne: 'SUSPENDED' },
      currentSubscription: { $ne: null },
    })
      .populate({
        path: 'currentSubscription',
        populate: { path: 'plan' },
      })
      .lean();

    for (const tenant of tenants) {
      const sub = tenant.currentSubscription;
      if (!sub || !sub.endDate) continue;
      summary.checked += 1;

      const endMs = new Date(sub.endDate).getTime();
      const msLeft = endMs - now.getTime();
      const planName = sub.plan?.name || 'Subscription Plan';
      const toEmail = tenant.email;
      const isAutoPayActive = Boolean(tenant.isAutoPayEnabled) && tenant.autoPayStatus === 'ACTIVE';

      // Pre-expiry live sync: within 24h before expiry, check if Razorpay already processed early renewal
      if (msLeft > 0 && msLeft <= DAY_MS && isAutoPayActive && tenant.razorpaySubscriptionId) {
        const preSync = await reconcileTenantAutoPayFromRazorpay(tenant);
        if (preSync.renewedAny) {
          continue;
        }
      }

      // 1. Expired subscription handling (with AutoPay protection!)
      if (msLeft <= 0) {
        if (isAutoPayActive && tenant.razorpaySubscriptionId) {
          const syncRes = await reconcileTenantAutoPayFromRazorpay(tenant);
          if (syncRes.renewedAny) {
            continue;
          }
          // Re-fetch lightweight AutoPay flags in case Razorpay explicitly halted/cancelled the mandate
          const freshFlags = await Tenant.findById(tenant._id)
            .select('isAutoPayEnabled autoPayStatus status')
            .lean();
          const stillAutoPayActive =
            Boolean(freshFlags?.isAutoPayEnabled) && freshFlags?.autoPayStatus === 'ACTIVE';

          if (stillAutoPayActive) {
            // AutoPay is active & not failed/cancelled: NEVER expire or pause billing; heal if needed
            if (sub.status === 'EXPIRED' || freshFlags.status === 'EXPIRED') {
              await Promise.all([
                Subscription.updateOne({ _id: sub._id }, { $set: { status: 'ACTIVE' } }),
                Tenant.updateOne({ _id: tenant._id }, { $set: { status: 'ACTIVE' } }),
                cache.del(`sub_overview_${tenant._id}`),
                cache.del(`stats_${tenant._id}`),
                invalidateTenantAuthCache(tenant._id, tenant.owner),
              ]);
            }
            continue;
          }
        }

        if (isAutoPayActive && !tenant.razorpaySubscriptionId) {
          if (sub.status === 'EXPIRED' || tenant.status === 'EXPIRED') {
            await Promise.all([
              Subscription.updateOne({ _id: sub._id }, { $set: { status: 'ACTIVE' } }),
              Tenant.updateOne({ _id: tenant._id }, { $set: { status: 'ACTIVE' } }),
              cache.del(`sub_overview_${tenant._id}`),
              cache.del(`stats_${tenant._id}`),
              invalidateTenantAuthCache(tenant._id, tenant.owner),
            ]);
          }
          continue;
        }

        if (sub.status === 'ACTIVE' || sub.status === 'TRIAL' || tenant.status === 'ACTIVE' || tenant.status === 'TRIAL') {
          await Promise.all([
            Subscription.updateOne({ _id: sub._id }, { $set: { status: 'EXPIRED' } }),
            Tenant.updateOne({ _id: tenant._id }, { $set: { status: 'EXPIRED' } }),
            cache.del(`sub_overview_${tenant._id}`),
            cache.del(`stats_${tenant._id}`),
            invalidateTenantAuthCache(tenant._id, tenant.owner),
          ]);
        }

        if (toEmail && !sub.expiredEmailSentAt) {
          const locked = await Subscription.findOneAndUpdate(
            { _id: sub._id, expiredEmailSentAt: null },
            { $set: { expiredEmailSentAt: new Date() } }
          );
          if (locked) {
            await sendExpiryNotificationEmail({
              toEmail,
              ownerName: tenant.businessName,
              businessName: tenant.businessName,
              planName,
              endDate: sub.endDate,
              isExpired: true,
              daysLeft: 0,
            });
            summary.expiredNotices += 1;
          }
        }
        continue;
      }

      // 2. Within 2 days before expiry/debit
      if (msLeft <= TWO_DAYS_MS && toEmail) {

        if (isAutoPayActive && !sub.autoPayReminderSentAt) {
          const locked = await Subscription.findOneAndUpdate(
            { _id: sub._id, autoPayReminderSentAt: null },
            { $set: { autoPayReminderSentAt: new Date() } }
          );
          if (locked) {
            await sendAutoPayPreDebitReminderEmail({
              toEmail,
              ownerName: tenant.businessName,
              businessName: tenant.businessName,
              planName,
              amount: sub.plan?.price || sub.amountPaid || 0,
              debitDate: sub.endDate,
              method: tenant.autoPayMethod,
              mandateId: tenant.autoPayMandateId,
            });
            summary.autoPayReminders += 1;
          }
        } else if (!isAutoPayActive && !sub.expiryReminderSentAt) {
          const locked = await Subscription.findOneAndUpdate(
            { _id: sub._id, expiryReminderSentAt: null },
            { $set: { expiryReminderSentAt: new Date() } }
          );
          if (locked) {
            const daysLeft = Math.max(1, Math.ceil(msLeft / DAY_MS));
            await sendExpiryNotificationEmail({
              toEmail,
              ownerName: tenant.businessName,
              businessName: tenant.businessName,
              planName,
              endDate: sub.endDate,
              isExpired: false,
              daysLeft,
            });
            summary.expiryWarnings += 1;
          }
        }
      }
    }
  } catch (err) {
    console.warn('[NotificationScheduler] Run error:', err.message || err);
  } finally {
    isRunning = false;
  }

  return summary;
}

function startNotificationScheduler() {
  // Run once shortly after boot, then every 60 seconds so short test plans trigger expiry/reminders promptly
  setTimeout(() => {
    runSubscriptionAndAutoPayCheck().catch(() => {});
  }, 15000);

  const timer = setInterval(() => {
    runSubscriptionAndAutoPayCheck().catch(() => {});
  }, 60 * 1000);

  if (typeof timer.unref === 'function') {
    timer.unref();
  }
}

module.exports = { runSubscriptionAndAutoPayCheck, startNotificationScheduler };

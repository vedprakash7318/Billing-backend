const Tenant = require('../models/Tenant');
const Subscription = require('../models/Subscription');
const PaymentRecord = require('../models/PaymentRecord');
const cache = require('./cache');
const { invalidateTenantAuthCache } = require('../middleware/auth');
const {
  sendAutoPayPreDebitReminderEmail,
  sendOneTimeRenewalReminderEmail,
} = require('./emailService');
const {
  reconcileTenantAutoPayFromRazorpay,
  reconcileTenantPendingPayments,
  reconcilePendingPublicPurchases,
} = require('./autoPayRenewalHelper');
const {
  DAY_MS,
  getISTCalendarDaysRemaining,
  computeGraceEndDate,
  computeRetentionDate,
  hasValidAutoPayProtection,
} = require('./istTime');

const AUTOPAY_PRE_DEBIT_WINDOW_MS = 26 * 60 * 60 * 1000;

let isRunning = false;

/**
 * Checks whether a given reminder stage has already been SENT for this Subscription document,
 * or marks FAILED/SENT atomically so restarts never lose or duplicate reminders.
 */
async function sendReminderStageOnce({
  subId,
  stage,
  email,
  sendFn,
  legacyField = null,
}) {
  if (!email) return { skipped: true, reason: 'no_email' };

  const alreadySent = await Subscription.findOne({
    _id: subId,
    reminderLogs: { $elemMatch: { stage, status: { $in: ['SENT', 'SENDING'] } } },
  })
    .select('_id')
    .lean();

  if (alreadySent) {
    return { skipped: true, reason: 'already_sent' };
  }

  // Claim lock atomically (clean any stale FAILED attempt or >5m crashed SENDING lock first, then push SENDING)
  const staleSendingCutoff = new Date(Date.now() - 5 * 60 * 1000);
  await Subscription.updateOne(
    { _id: subId },
    {
      $pull: {
        reminderLogs: {
          stage,
          $or: [{ status: 'FAILED' }, { status: 'SENDING', lastAttemptAt: { $lte: staleSendingCutoff } }],
        },
      },
    }
  );

  const claimRes = await Subscription.updateOne(
    {
      _id: subId,
      reminderLogs: { $not: { $elemMatch: { stage, status: { $in: ['SENT', 'SENDING'] } } } },
    },
    {
      $push: {
        reminderLogs: {
          stage,
          sentAt: new Date(),
          lastAttemptAt: new Date(),
          attempts: 1,
          status: 'SENDING',
          lastError: '',
          timezone: 'Asia/Kolkata',
        },
      },
    }
  );

  if (!claimRes || claimRes.modifiedCount === 0) {
    return { skipped: true, reason: 'locked_concurrently' };
  }

  try {
    const result = await sendFn();
    const succeeded = result && result.sent !== false;

    if (succeeded) {
      const updateSet = {
        'reminderLogs.$.status': 'SENT',
        'reminderLogs.$.sentAt': new Date(),
        'reminderLogs.$.lastAttemptAt': new Date(),
        'reminderLogs.$.lastError': '',
        lastReminderSentAt: new Date(),
      };
      if (legacyField) {
        updateSet[legacyField] = new Date();
      }
      await Subscription.updateOne(
        { _id: subId, 'reminderLogs.stage': stage, 'reminderLogs.status': 'SENDING' },
        { $set: updateSet }
      );
      return { sent: true, stage };
    }

    await Subscription.updateOne(
      { _id: subId, 'reminderLogs.stage': stage, 'reminderLogs.status': 'SENDING' },
      {
        $set: {
          'reminderLogs.$.status': 'FAILED',
          'reminderLogs.$.sentAt': new Date(),
          'reminderLogs.$.lastAttemptAt': new Date(),
          'reminderLogs.$.lastError': result?.error || result?.reason || 'Email delivery failed',
        },
      }
    );
    return { sent: false, stage, error: result?.error || result?.reason || 'Email send failed' };
  } catch (err) {
    await Subscription.updateOne(
      { _id: subId, 'reminderLogs.stage': stage, 'reminderLogs.status': 'SENDING' },
      {
        $set: {
          'reminderLogs.$.status': 'FAILED',
          'reminderLogs.$.sentAt': new Date(),
          'reminderLogs.$.lastAttemptAt': new Date(),
          'reminderLogs.$.lastError': err.message || 'Unhandled email error',
        },
      }
    );
    return { sent: false, stage, error: err.message };
  }
}

/**
 * Checks active/grace subscriptions in Asia/Kolkata (IST):
 *  1. AutoPay active users (~24 hours before debit): sends Billing App AUTOPAY_24H email with Manage/Cancel links.
 *  2. AutoPay near/past endDate: reconciles live with Razorpay first; handles HALTED (Grace Read-Only) vs active renewal.
 *  3. One-time / cancelled-at-cycle-end users:
 *     - T_MINUS_7 (7 days before expiry in IST)
 *     - T_MINUS_3 (3 days before expiry in IST + UPI AutoPay suggestion)
 *     - T_MINUS_1 (1 day before expiry in IST — urgent warning)
 *     - EXPIRY_DAY (on IST expiry date)
 *     - GRACE_ACTIVE (after endDate while <= graceEndDate — marks GRACE Read-Only)
 *     - GRACE_END (after graceEndDate — marks EXPIRED paywall, preserves data >= 90 days)
 */
async function runSubscriptionAndAutoPayCheck(nowOverride = null, options = {}) {
  if (isRunning) return { skipped: true };
  isRunning = true;

  const summary = {
    checked: 0,
    autoPayReminders: 0,
    oneTimeReminders: { T_MINUS_7: 0, T_MINUS_3: 0, T_MINUS_1: 0, EXPIRY_DAY: 0, GRACE_ACTIVE: 0, GRACE_END: 0 },
    failedEmails: 0,
    graceTransitions: 0,
    expiredTransitions: 0,
  };

  try {
    const now = nowOverride ? new Date(nowOverride) : new Date();

    // 0. Zero-webhook recovery: reconcile interrupted public signups & pending store checkouts directly via Razorpay API
    if (!options?.tenantId) {
      await reconcilePendingPublicPurchases({ now }).catch(() => {});
    }
    try {
      const pendingTenantQuery = {
        status: 'PENDING',
        createdAt: {
          $gte: new Date(now.getTime() - 48 * 60 * 60 * 1000),
          $lte: new Date(now.getTime() - 20 * 1000),
        },
        ...(options?.tenantId ? { tenant: options.tenantId } : {}),
      };
      const pendingRecs = await PaymentRecord.find(pendingTenantQuery).select('tenant').lean();
      const pendingTenantIds = [...new Set((pendingRecs || []).map((r) => r.tenant && String(r.tenant)).filter(Boolean))].slice(0, 25);
      for (const pTid of pendingTenantIds) {
        await reconcileTenantPendingPayments(pTid, { performedBy: 'SCHEDULER_SYNC' }).catch(() => {});
      }
    } catch {}

    const tenantQuery = {
      status: { $ne: 'SUSPENDED' },
      currentSubscription: { $ne: null },
      ...(options?.tenantId ? { _id: options.tenantId } : {}),
    };
    const tenants = await Tenant.find(tenantQuery)
      .populate('owner', 'name email')
      .populate({
        path: 'currentSubscription',
        populate: { path: 'plan' },
      })
      .lean();

    for (const tenant of tenants) {
      const sub = tenant.currentSubscription;
      if (!sub || !sub.endDate) continue;
      summary.checked += 1;

      const endDate = new Date(sub.endDate);
      const endMs = endDate.getTime();
      const msLeft = endMs - now.getTime();
      const daysLeftIST = getISTCalendarDaysRemaining(endDate, now);
      const planName = sub.plan?.name || 'Subscription Plan';
      const toEmail = tenant.email || tenant.owner?.email;
      const ownerName = tenant.owner?.name || tenant.businessName;
      const isPaidNonTrial =
        sub.status !== 'TRIAL' &&
        Number(sub.plan?.price ?? tenant.autoPayAmount ?? 0) > 0;
      const isAutoPayActive =
        Boolean(tenant.isAutoPayEnabled) &&
        tenant.autoPayStatus === 'ACTIVE' &&
        Boolean(tenant.razorpaySubscriptionId) &&
        isPaidNonTrial &&
        sub.status !== 'HALTED';

      // Auto-heal invalid Free Trial / unlinked AutoPay flags so trials transition normally
      if (tenant.isAutoPayEnabled && !tenant.razorpaySubscriptionId && !isPaidNonTrial) {
        await reconcileTenantAutoPayFromRazorpay(tenant, { bypassThrottle: true });
      }

      const configuredGraceDays = Math.max(0, Number(sub.graceDays ?? sub.plan?.graceDays ?? 0));
      const graceEndDate =
        configuredGraceDays > 0
          ? tenant.graceEndDate
            ? new Date(tenant.graceEndDate)
            : sub.graceEndDate
              ? new Date(sub.graceEndDate)
              : computeGraceEndDate(endDate, null, configuredGraceDays)
          : sub.status === 'HALTED' && (tenant.graceEndDate || sub.graceEndDate)
            ? new Date(tenant.graceEndDate || sub.graceEndDate)
            : null;
      const dataRetentionUntil = sub.dataRetentionUntil || computeRetentionDate(endDate);

      // Ensure dataRetentionUntil & normalized graceEndDate are recorded
      if (
        !sub.dataRetentionUntil ||
        !tenant.dataRetentionUntil ||
        (configuredGraceDays === 0 && sub.status !== 'HALTED' && (sub.graceEndDate || tenant.graceEndDate))
      ) {
        await Promise.all([
          Subscription.updateOne({ _id: sub._id }, { $set: { dataRetentionUntil, graceEndDate } }),
          Tenant.updateOne(
            { _id: tenant._id },
            {
              $set: {
                dataRetentionUntil,
                ...(configuredGraceDays === 0 && sub.status !== 'HALTED' ? { graceEndDate: null } : {}),
              },
            }
          ),
        ]).catch(() => {});
      }

      // ── A. UPI AUTOPAY ACTIVE OR PENDING RETRY FLOW ─────────────────────────────
      if (
        isPaidNonTrial &&
        tenant.razorpaySubscriptionId &&
        (Boolean(tenant.isAutoPayEnabled) || ['ACTIVE', 'PAYMENT_FAILED'].includes(tenant.autoPayStatus))
      ) {
        // Near-expiry, expired (up to 14d), or failed-retry live sync: check every 60s;
        // Otherwise run lightweight periodic sync every 10m so external UPI-app mandate revokes are caught without webhooks.
        const isHotAutoPayWindow =
          (msLeft <= DAY_MS && now.getTime() - endMs <= 14 * DAY_MS) ||
          tenant.autoPayStatus === 'PAYMENT_FAILED';
        let shouldRunAutoPaySync = isHotAutoPayWindow;
        if (!shouldRunAutoPaySync) {
          const periodicKey = `autopay_periodic_${tenant._id}`;
          const recentlyPolled = await cache.get(periodicKey);
          if (!recentlyPolled) {
            shouldRunAutoPaySync = true;
            await cache.set(periodicKey, true, 600);
          }
        }
        if (shouldRunAutoPaySync) {
          const preSync = await reconcileTenantAutoPayFromRazorpay(tenant, {
            bypassThrottle: msLeft <= 0 && tenant.status === 'ACTIVE',
          });
          if (preSync.renewedAny) {
            continue;
          }
        }

        // Keep in ACTIVE AutoPay flow while paid period OR waiting within scheduled debit settlement window (no failure yet)
        const freshFlags = await Tenant.findById(tenant._id)
          .select('isAutoPayEnabled autoPayStatus autoPayRazorpayStatus autoPayNextDebitAt autoPayAmount status graceEndDate')
          .lean();
        const freshSub = await Subscription.findById(sub._id).select('status cancelAtCycleEnd').lean();
        const stillAutoPayActive = hasValidAutoPayProtection(
          { ...tenant, ...(freshFlags || {}), currentSubscription: { ...sub, ...(freshSub || {}) } },
          { ...sub, ...(freshSub || {}) },
          now
        );

        if (stillAutoPayActive) {
          // Repair accidentally marked expired/grace states while AutoPay debit is still scheduled/pending (not failed)
          if (sub.status === 'EXPIRED' || sub.status === 'GRACE' || freshFlags?.status === 'EXPIRED' || freshFlags?.status === 'GRACE') {
            await Promise.all([
              Subscription.updateOne({ _id: sub._id }, { $set: { status: 'ACTIVE', graceEndDate: null } }),
              Tenant.updateOne({ _id: tenant._id }, { $set: { status: 'ACTIVE', graceEndDate: null } }),
              cache.del(`sub_overview_${tenant._id}`),
              cache.del(`stats_${tenant._id}`),
              invalidateTenantAuthCache(tenant._id, tenant.owner?._id || tenant.owner),
            ]);
          }

          // ~24 hours pre-debit reminder (based on scheduled debit timestamp when available)
          const debitTarget = freshFlags?.autoPayNextDebitAt || tenant.autoPayNextDebitAt || sub.endDate;
          const debitMsLeft = debitTarget ? new Date(debitTarget).getTime() - now.getTime() : msLeft;
          const debitDaysLeftIST = getISTCalendarDaysRemaining(debitTarget, now);
          if (
            sub.plan?.durationType !== 'MINUTES' &&
            debitMsLeft > 0 &&
            (debitMsLeft <= AUTOPAY_PRE_DEBIT_WINDOW_MS || debitDaysLeftIST === 1) &&
            toEmail
          ) {
            const res = await sendReminderStageOnce({
              subId: sub._id,
              stage: 'AUTOPAY_24H',
              email: toEmail,
              legacyField: 'autoPayReminderSentAt',
              sendFn: () =>
                sendAutoPayPreDebitReminderEmail({
                  toEmail,
                  ownerName,
                  businessName: tenant.businessName,
                  planName,
                  amount: sub.plan?.price || tenant.autoPayAmount || sub.amountPaid || 0,
                  debitDate: debitTarget,
                  method: tenant.autoPayMethod,
                  mandateId: tenant.autoPayMandateId,
                }),
            });
            if (res.sent) summary.autoPayReminders += 1;
            else if (res.sent === false) summary.failedEmails += 1;
          }

          continue;
        }
      }

      // ── B. ONE-TIME / CANCELLED-AT-CYCLE-END / HALTED REMINDER & GRACE FLOW ────
      if (
        tenant.razorpaySubscriptionId &&
        ['CANCELLED', 'REVOKED'].includes(tenant.autoPayStatus) &&
        msLeft <= 0 &&
        now.getTime() - endMs <= 7 * DAY_MS
      ) {
        const postCancelSync = await reconcileTenantAutoPayFromRazorpay(tenant);
        if (postCancelSync.renewedAny) {
          continue;
        }
      }

      // 1. Pre-expiry scheduled reminders (T-7, T-3, T-1 in IST)
      if (msLeft > 0) {
        let stage = null;
        let legacyField = null;
        if (daysLeftIST === 7) {
          stage = 'T_MINUS_7';
        } else if (daysLeftIST === 3) {
          stage = 'T_MINUS_3';
        } else if (daysLeftIST === 1) {
          stage = 'T_MINUS_1';
          legacyField = 'expiryReminderSentAt';
        } else if (daysLeftIST === 0) {
          stage = 'EXPIRY_DAY';
        }

        if (stage && toEmail) {
          const res = await sendReminderStageOnce({
            subId: sub._id,
            stage,
            email: toEmail,
            legacyField,
            sendFn: () =>
              sendOneTimeRenewalReminderEmail({
                toEmail,
                ownerName,
                businessName: tenant.businessName,
                planName,
                amount: sub.plan?.price || sub.amountPaid || 0,
                endDate: sub.endDate,
                graceEndDate,
                stage,
              }),
          });
          if (res.sent) summary.oneTimeReminders[stage] += 1;
          else if (res.sent === false) summary.failedEmails += 1;
        }
        continue;
      }

      // 2. End date has passed (msLeft <= 0): check GRACE (only when graceEndDate is configured) vs POST-GRACE EXPIRED
      if (graceEndDate && now <= graceEndDate) {
        // Enter or stay in GRACE PERIOD (Read-Only mode)
        if (
          sub.status !== 'GRACE' ||
          tenant.status !== 'GRACE' ||
          !tenant.graceEndDate
        ) {
          await Promise.all([
            Subscription.updateOne(
              { _id: sub._id },
              { $set: { status: sub.status === 'HALTED' ? 'HALTED' : 'GRACE', graceEndDate, dataRetentionUntil } }
            ),
            Tenant.updateOne(
              { _id: tenant._id },
              { $set: { status: 'GRACE', graceEndDate, dataRetentionUntil } }
            ),
            cache.del(`sub_overview_${tenant._id}`),
            cache.del(`stats_${tenant._id}`),
            invalidateTenantAuthCache(tenant._id, tenant.owner?._id || tenant.owner),
          ]);
          summary.graceTransitions += 1;
        }

        // Send EXPIRY_DAY if it wasn't sent earlier before exact expiry timestamp
        if (toEmail) {
          const expRes = await sendReminderStageOnce({
            subId: sub._id,
            stage: 'EXPIRY_DAY',
            email: toEmail,
            legacyField: 'expiredEmailSentAt',
            sendFn: () =>
              sendOneTimeRenewalReminderEmail({
                toEmail,
                ownerName,
                businessName: tenant.businessName,
                planName,
                amount: sub.plan?.price || sub.amountPaid || 0,
                endDate: sub.endDate,
                graceEndDate,
                stage: 'EXPIRY_DAY',
              }),
          });
          if (expRes.sent) summary.oneTimeReminders.EXPIRY_DAY += 1;
          else if (expRes.sent === false) summary.failedEmails += 1;

          const graceRes = await sendReminderStageOnce({
            subId: sub._id,
            stage: 'GRACE_ACTIVE',
            email: toEmail,
            sendFn: () =>
              sendOneTimeRenewalReminderEmail({
                toEmail,
                ownerName,
                businessName: tenant.businessName,
                planName,
                amount: sub.plan?.price || sub.amountPaid || 0,
                endDate: sub.endDate,
                graceEndDate,
                stage: 'GRACE_ACTIVE',
              }),
          });
          if (graceRes.sent) summary.oneTimeReminders.GRACE_ACTIVE += 1;
          else if (graceRes.sent === false) summary.failedEmails += 1;
        }
        continue;
      }

      // 3. Post-Grace Period (now > graceEndDate): Transition to EXPIRED (Paywall; NEVER delete customer data)
      if (sub.status !== 'EXPIRED' || tenant.status !== 'EXPIRED') {
        await Promise.all([
          Subscription.updateOne(
            { _id: sub._id },
            { $set: { status: 'EXPIRED', graceEndDate, dataRetentionUntil } }
          ),
          Tenant.updateOne(
            { _id: tenant._id },
            { $set: { status: 'EXPIRED', graceEndDate, dataRetentionUntil } }
          ),
          cache.del(`sub_overview_${tenant._id}`),
          cache.del(`stats_${tenant._id}`),
          invalidateTenantAuthCache(tenant._id, tenant.owner?._id || tenant.owner),
        ]);
        summary.expiredTransitions += 1;
      }

      if (toEmail) {
        const postExpiryStage = graceEndDate ? 'GRACE_END' : 'EXPIRY_DAY';
        const endRes = await sendReminderStageOnce({
          subId: sub._id,
          stage: postExpiryStage,
          email: toEmail,
          legacyField: postExpiryStage === 'EXPIRY_DAY' ? 'expiredEmailSentAt' : null,
          sendFn: () =>
            sendOneTimeRenewalReminderEmail({
              toEmail,
              ownerName,
              businessName: tenant.businessName,
              planName,
              amount: sub.plan?.price || sub.amountPaid || 0,
              endDate: sub.endDate,
              graceEndDate,
              stage: postExpiryStage,
            }),
        });
        if (endRes.sent) summary.oneTimeReminders[postExpiryStage] += 1;
        else if (endRes.sent === false) summary.failedEmails += 1;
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
  // Startup catch-up within 15s, then check every 60 seconds so server restarts never drop reminders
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

module.exports = {
  runSubscriptionAndAutoPayCheck,
  startNotificationScheduler,
  sendReminderStageOnce,
};

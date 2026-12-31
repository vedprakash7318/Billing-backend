const IST_TIMEZONE = 'Asia/Kolkata';
const DAY_MS = 24 * 60 * 60 * 1000;
const GRACE_PERIOD_DAYS = Math.max(0, Number(process.env.GRACE_PERIOD_DAYS) || 0);
const DATA_RETENTION_DAYS = Math.max(90, Number(process.env.DATA_RETENTION_DAYS) || 90);
const AUTOPAY_MULTI_DAY_BUFFER_MS = 30 * 60 * 60 * 1000; // Covers Razorpay PDN + T+25h UPI AutoPay execution window past max(endDate, autoPayNextDebitAt) while zero failures exist
const AUTOPAY_MINUTES_BUFFER_MS = 5 * 60 * 1000; // Covers 180s minimum lead + settlement check on MINUTES test plans while active & unfailed

function getAutoPayBufferMs(durationType) {
  return durationType === 'MINUTES' ? AUTOPAY_MINUTES_BUFFER_MS : AUTOPAY_MULTI_DAY_BUFFER_MS;
}

/**
 * Protects AutoPay-enabled stores ONLY when:
 * 1. Mandate is genuinely ACTIVE (not PAYMENT_FAILED, CANCELLED, REVOKED, PAUSED, HALTED), AND
 * 2. Either current paid period is still valid (now <= endDate), OR for non-MINUTES plans
 *    we are still inside Razorpay's scheduled auto-debit settlement window (max(endDate, autoPayNextDebitAt) + 24h)
 *    waiting for Razorpay to execute/attempt the debit without a failure yet.
 * As soon as a debit attempt fails or 24h past scheduled debit passes unpaid, returns false so store expires immediately.
 */
function hasValidAutoPayProtection(tenant, sub, now = new Date()) {
  if (!tenant || !sub) return false;
  const isPaidNonTrial =
    sub.status !== 'TRIAL' &&
    sub.paymentStatus !== 'FREE' &&
    Number(sub.plan?.price ?? tenant.autoPayAmount ?? 0) > 0;
  const rzpStatus = String(tenant.autoPayRazorpayStatus || '').toLowerCase();
  const rzpBlocked = ['pending', 'halted', 'cancelled', 'paused'].includes(rzpStatus);
  const mandateActive =
    Boolean(tenant.isAutoPayEnabled) &&
    tenant.autoPayStatus === 'ACTIVE' &&
    Boolean(tenant.razorpaySubscriptionId) &&
    isPaidNonTrial &&
    !rzpBlocked &&
    !sub.cancelAtCycleEnd &&
    sub.status !== 'HALTED' &&
    sub.status !== 'CANCELLED_AT_CYCLE_END' &&
    sub.status !== 'CANCELLED';
  if (!mandateActive) return false;
  if (!sub.endDate) return true;
  const endMs = new Date(sub.endDate).getTime();
  if (now.getTime() <= endMs) return true;
  const nextDebitMs = tenant.autoPayNextDebitAt ? new Date(tenant.autoPayNextDebitAt).getTime() : 0;
  const isMinutesPlan = sub.plan?.durationType === 'MINUTES';
  const effectiveNextDebitMs =
    Number.isFinite(nextDebitMs) && nextDebitMs > 0
      ? (isMinutesPlan ? (nextDebitMs <= endMs + 15 * 60 * 1000 ? nextDebitMs : 0) : nextDebitMs)
      : 0;
  const scheduledBaseMs = Math.max(endMs, effectiveNextDebitMs);
  return now.getTime() <= scheduledBaseMs + getAutoPayBufferMs(sub.plan?.durationType);
}

function getISTParts(dateInput = new Date()) {
  const date = dateInput instanceof Date ? dateInput : new Date(dateInput);
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: IST_TIMEZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  }).formatToParts(date);

  const map = {};
  for (const p of parts) {
    if (p.type !== 'literal') map[p.type] = Number(p.value);
  }
  return {
    year: map.year,
    month: map.month,
    day: map.day,
    hour: map.hour === 24 ? 0 : map.hour,
    minute: map.minute,
    second: map.second,
    dateKey: `${map.year}-${String(map.month).padStart(2, '0')}-${String(map.day).padStart(2, '0')}`,
  };
}

/**
 * Returns whole calendar day difference `(targetISTDay - nowISTDay)`.
 * Example: today 21 Dec -> target 22 Dec returns 1 (T-1), target 21 Dec returns 0 (Expiry Day), yesterday returns -1.
 */
function getISTCalendarDaysRemaining(targetDate, nowDate = new Date()) {
  if (!targetDate) return null;
  const targetParts = getISTParts(targetDate);
  const nowParts = getISTParts(nowDate);
  const targetUtcMidnight = Date.UTC(targetParts.year, targetParts.month - 1, targetParts.day);
  const nowUtcMidnight = Date.UTC(nowParts.year, nowParts.month - 1, nowParts.day);
  return Math.round((targetUtcMidnight - nowUtcMidnight) / DAY_MS);
}

function formatISTDate(dateInput) {
  if (!dateInput) return 'N/A';
  return new Date(dateInput).toLocaleDateString('en-IN', {
    timeZone: IST_TIMEZONE,
    day: '2-digit',
    month: 'short',
    year: 'numeric',
  });
}

function formatISTDateTime(dateInput) {
  if (!dateInput) return 'N/A';
  return `${new Date(dateInput).toLocaleString('en-IN', {
    timeZone: IST_TIMEZONE,
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: true,
  })} IST`;
}

function getISTDayBounds(dateInput = new Date()) {
  const { dateKey } = getISTParts(dateInput);
  const start = new Date(`${dateKey}T00:00:00.000+05:30`);
  const end = new Date(`${dateKey}T23:59:59.999+05:30`);
  return { dateKey, start, end };
}

function computeGraceEndDate(endDate, durationTypeOrGraceDays = null, explicitGraceDays = null) {
  const days =
    typeof explicitGraceDays === 'number'
      ? Math.max(0, explicitGraceDays)
      : typeof durationTypeOrGraceDays === 'number'
        ? Math.max(0, durationTypeOrGraceDays)
        : GRACE_PERIOD_DAYS;
  if (days <= 0) return null;
  const base = endDate ? new Date(endDate) : new Date();
  return new Date(base.getTime() + days * DAY_MS);
}

function computeRetentionDate(endDate) {
  const base = endDate ? new Date(endDate) : new Date();
  return new Date(base.getTime() + DATA_RETENTION_DAYS * DAY_MS);
}

module.exports = {
  IST_TIMEZONE,
  DAY_MS,
  GRACE_PERIOD_DAYS,
  DATA_RETENTION_DAYS,
  AUTOPAY_MULTI_DAY_BUFFER_MS,
  AUTOPAY_MINUTES_BUFFER_MS,
  getAutoPayBufferMs,
  hasValidAutoPayProtection,
  getISTParts,
  getISTCalendarDaysRemaining,
  getISTDayBounds,
  formatISTDate,
  formatISTDateTime,
  computeGraceEndDate,
  computeRetentionDate,
};

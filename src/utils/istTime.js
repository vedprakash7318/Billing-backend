const IST_TIMEZONE = 'Asia/Kolkata';
const DAY_MS = 24 * 60 * 60 * 1000;
const GRACE_PERIOD_DAYS = Math.max(3, Math.min(5, Number(process.env.GRACE_PERIOD_DAYS) || 4));
const DATA_RETENTION_DAYS = Math.max(90, Number(process.env.DATA_RETENTION_DAYS) || 90);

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

function computeGraceEndDate(endDate, durationType = 'MONTHLY') {
  const base = endDate ? new Date(endDate) : new Date();
  // Short-minute QA plans still get a clear grace window (4 days by default on day+ plans)
  return new Date(base.getTime() + GRACE_PERIOD_DAYS * DAY_MS);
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
  getISTParts,
  getISTCalendarDaysRemaining,
  formatISTDate,
  formatISTDateTime,
  computeGraceEndDate,
  computeRetentionDate,
};

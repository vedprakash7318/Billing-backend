/**
 * Calculate dynamic start and end dates based on duration types
 */
function calculateSubscriptionDates(durationType, durationValue = 1, startDateInput = null) {
  const startDate = startDateInput ? new Date(startDateInput) : new Date();
  const endDate = new Date(startDate);
  const val = Math.max(1, Number(durationValue) || 1);

  switch (durationType) {
    case 'MINUTES':
      endDate.setMinutes(endDate.getMinutes() + val);
      break;

    case 'DAILY':
      endDate.setDate(endDate.getDate() + val);
      break;

    case 'WEEKLY':
      endDate.setDate(endDate.getDate() + val * 7);
      break;

    case 'MONTHLY': {
      const targetDay = endDate.getDate();
      endDate.setDate(1);
      endDate.setMonth(endDate.getMonth() + val);
      const lastDay = new Date(endDate.getFullYear(), endDate.getMonth() + 1, 0).getDate();
      endDate.setDate(Math.min(targetDay, lastDay));
      break;
    }

    case 'YEARLY': {
      const targetDay = endDate.getDate();
      const targetMonth = endDate.getMonth();
      endDate.setDate(1);
      endDate.setFullYear(endDate.getFullYear() + val, targetMonth, 1);
      const lastDay = new Date(endDate.getFullYear(), targetMonth + 1, 0).getDate();
      endDate.setDate(Math.min(targetDay, lastDay));
      break;
    }

    case 'CUSTOM_DAYS':
      endDate.setDate(endDate.getDate() + val);
      break;

    case 'LIFETIME':
      endDate.setFullYear(endDate.getFullYear() + 100);
      break;

    default:
      endDate.setDate(endDate.getDate() + 30);
      break;
  }

  const durationDays = Math.max(0, Math.round((endDate.getTime() - startDate.getTime()) / (1000 * 60 * 60 * 24)));
  return { startDate, endDate, durationDays };
}

function formatDurationLabel(durationType, durationValue = 1) {
  const val = Number(durationValue) || 1;
  switch (durationType) {
    case 'MINUTES':
      return `${val} ${val === 1 ? 'Minute' : 'Minutes'}`;
    case 'DAILY':
      return `${val} ${val === 1 ? 'Day' : 'Days'}`;
    case 'WEEKLY':
      return `${val} ${val === 1 ? 'Week' : 'Weeks'}`;
    case 'MONTHLY':
      return `${val} ${val === 1 ? 'Month' : 'Months'}`;
    case 'YEARLY':
      return `${val} ${val === 1 ? 'Year' : 'Years'}`;
    case 'CUSTOM_DAYS':
      return `${val} Custom Days`;
    case 'LIFETIME':
      return 'Lifetime Access';
    default:
      return `${val} Days`;
  }
}

module.exports = {
  calculateSubscriptionDates,
  formatDurationLabel,
};

import { dayOfWeek, diffDays } from '../time.js';

/** Does a subscription's pattern call for a delivery on `date`? (Skips and pauses are applied separately.) */
export function isScheduled(sub, date) {
  if (date < sub.start_date) return false;
  if (sub.end_date && date >= sub.end_date) return false;
  switch (sub.frequency) {
    case 'daily':
      return true;
    case 'alternate':
      return diffDays(sub.start_date, date) % 2 === 0;
    case 'weekdays':
      return (sub.weekdays || []).includes(dayOfWeek(date));
    default:
      return false;
  }
}

/** Quantity on `date`: the most recent change that has taken effect, else the original quantity. */
export function quantityOn(sub, changes, date) {
  let qty = sub.qty;
  let best = '';
  for (const c of changes) {
    if (c.effective_from <= date && c.effective_from >= best) {
      best = c.effective_from;
      qty = c.qty;
    }
  }
  return qty;
}

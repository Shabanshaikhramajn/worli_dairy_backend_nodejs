import { addDays, istDate, istInstant } from '../time.js';

/**
 * Orders for date D lock at `cutoffTime` on the evening before (D - 1). After that moment the dairy is
 * procuring and packing, so nothing for D may change.
 */
export function lockInstant(date, cutoffTime) {
  return istInstant(addDays(date, -1), cutoffTime);
}

export function isLocked(date, nowMs, cutoffTime) {
  return nowMs >= lockInstant(date, cutoffTime);
}

/**
 * The first delivery date a customer can still change. Before the cutoff that is tomorrow; from the
 * cutoff onwards it is the day after tomorrow.
 */
export function earliestEditableDate(nowMs, cutoffTime) {
  let date = addDays(istDate(nowMs), 1);
  while (isLocked(date, nowMs, cutoffTime)) date = addDays(date, 1);
  return date;
}

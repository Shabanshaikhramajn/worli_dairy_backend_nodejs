/**
 * Delivery streak = consecutive deliveries that succeeded and were paid for.
 *
 * Input: one record per day that had a *locked order*: {date, status, payment_failed}. Days with no order at
 * all (alternate-day gaps, customer skips, vacation pauses) simply have no record, so they never break the
 * streak and never count towards it — a vacation *freezes* the streak.
 *
 * Walking back from the newest day:
 *   delivered and paid      -> +1
 *   delivered, payment failed-> the streak ends here
 *   not delivered           -> neutral (usually the dairy's miss — the customer is not punished)
 */
export function computeStreak(records) {
  const sorted = [...records].sort((a, b) => (a.date < b.date ? 1 : -1)); // newest first
  let streak = 0;
  for (const r of sorted) {
    if (r.status === 'pending') continue;
    if (r.status === 'delivered') {
      if (r.payment_failed) break;
      streak += 1;
    }
  }
  return streak;
}

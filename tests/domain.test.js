import test from 'node:test';
import assert from 'node:assert/strict';
import { earliestEditableDate, isLocked, lockInstant } from '../src/domain/cutoff.js';
import { decideDeliveryAttempt, lockoutInstant } from '../src/domain/lockout.js';
import { deliveryDiscount, isEligible, pickBest, rechargeBonus } from '../src/domain/offers.js';
import { isScheduled, quantityOn } from '../src/domain/schedule.js';
import { computeStreak } from '../src/domain/streak.js';
import { addDays, dayOfWeek, diffDays, istDate, istInstant, monthRange } from '../src/time.js';

const T = (date, hhmm) => istInstant(date, hhmm);

test('IST helpers ignore the machine time zone', () => {
  assert.equal(istDate(Date.UTC(2026, 2, 9, 18, 29, 59)), '2026-03-09'); // 23:59:59 IST
  assert.equal(istDate(Date.UTC(2026, 2, 9, 18, 30, 0)), '2026-03-10'); // 00:00 IST
  assert.equal(istInstant('2026-03-10', '07:00'), Date.UTC(2026, 2, 10, 1, 30));
  assert.equal(addDays('2026-02-28', 1), '2026-03-01');
  assert.equal(addDays('2026-12-31', 1), '2027-01-01');
  assert.equal(diffDays('2026-03-01', '2026-03-10'), 9);
  assert.equal(dayOfWeek('2026-03-10'), 2); // Tuesday
  assert.deepEqual(monthRange('2026-02'), { from: '2026-02-01', to: '2026-02-28' });
});

test('order cutoff: tomorrow is editable until 20:00 IST sharp, then only the day after', () => {
  assert.equal(earliestEditableDate(T('2026-03-10', '19:59'), '20:00'), '2026-03-11');
  assert.equal(earliestEditableDate(T('2026-03-10', '20:00'), '20:00'), '2026-03-12');
  assert.equal(earliestEditableDate(T('2026-03-10', '23:59'), '20:00'), '2026-03-12');
  assert.equal(earliestEditableDate(T('2026-03-11', '00:01'), '20:00'), '2026-03-12'); // after midnight, still locked
  assert.equal(earliestEditableDate(T('2026-03-11', '19:59'), '20:00'), '2026-03-12');
  assert.equal(isLocked('2026-03-11', T('2026-03-10', '20:00') - 1, '20:00'), false);
  assert.equal(isLocked('2026-03-11', T('2026-03-10', '20:00'), '20:00'), true);
  assert.equal(lockInstant('2026-03-11', '20:00'), T('2026-03-10', '20:00'));
});

test('order cutoff follows the configured time', () => {
  assert.equal(earliestEditableDate(T('2026-03-10', '21:30'), '22:00'), '2026-03-11');
  assert.equal(earliestEditableDate(T('2026-03-10', '22:00'), '22:00'), '2026-03-12');
  assert.equal(earliestEditableDate(T('2026-03-10', '15:00'), '14:00'), '2026-03-12');
});

test('rider lockout: online actions are accepted before 07:00 and refused from 07:00', () => {
  const lockoutAtMs = lockoutInstant('2026-03-10', '07:00');
  const base = { lockoutAtMs, graceMs: 180 * 60_000, claim: null };
  assert.equal(decideDeliveryAttempt({ ...base, nowMs: lockoutAtMs - 1 }).accept, true);
  assert.equal(decideDeliveryAttempt({ ...base, nowMs: lockoutAtMs }).accept, false);
  assert.equal(decideDeliveryAttempt({ ...base, nowMs: lockoutAtMs + 60_000 }).reason, 'missed_window');
});

test('offline claim: 6:55 action synced at 7:20 is accepted only with a consistent time anchor', () => {
  const lockoutAtMs = lockoutInstant('2026-03-10', '07:00');
  const anchorServerMs = T('2026-03-10', '06:00'); // server clock at the rider's last sync
  const now = T('2026-03-10', '07:20');
  const ok = { anchorServerMs, elapsedMs: 55 * 60_000, anchorDeviceMs: 1_000_000, deviceMs: 1_000_000 + 55 * 60_000 };
  const decide = (claim) => decideDeliveryAttempt({ nowMs: now, lockoutAtMs, graceMs: 180 * 60_000, claim });

  const accepted = decide(ok);
  assert.equal(accepted.accept, true);
  assert.equal(accepted.late, true);
  assert.equal(accepted.estimatedMs, T('2026-03-10', '06:55'));

  // No anchor, or a claim that lands after the lockout -> refused.
  assert.equal(decide(null).accept, false);
  assert.equal(decide({ ...ok, elapsedMs: 75 * 60_000, deviceMs: ok.anchorDeviceMs + 75 * 60_000 }).accept, false);
  // Rider moved the phone clock back: wall-clock elapsed no longer matches monotonic elapsed.
  assert.equal(decide({ ...ok, deviceMs: ok.anchorDeviceMs - 3600_000 }).detail, 'Phone clock changed after the last sync.');
  // Claimed time in the future.
  assert.equal(decideDeliveryAttempt({ nowMs: T('2026-03-10', '07:01'), lockoutAtMs, graceMs: 180 * 60_000, claim: { ...ok, elapsedMs: 3 * 3600_000, deviceMs: ok.anchorDeviceMs + 3 * 3600_000 } }).accept, false);
  // GPS time that disagrees with the claimed time by more than 5 minutes.
  assert.equal(decide({ ...ok, gpsMs: T('2026-03-10', '06:30') }).accept, false);
  assert.equal(decide({ ...ok, gpsMs: T('2026-03-10', '06:54') }).accept, true);
  // Synced too long after the lockout.
  assert.equal(decideDeliveryAttempt({ nowMs: T('2026-03-10', '10:30'), lockoutAtMs, graceMs: 180 * 60_000, claim: ok }).accept, false);
});

test('subscription schedule: daily, alternate days, chosen weekdays, and quantity changes', () => {
  const daily = { frequency: 'daily', start_date: '2026-03-10' };
  assert.equal(isScheduled(daily, '2026-03-09'), false);
  assert.equal(isScheduled(daily, '2026-03-10'), true);
  const alt = { frequency: 'alternate', start_date: '2026-03-10' };
  assert.deepEqual(['2026-03-10', '2026-03-11', '2026-03-12'].map((d) => isScheduled(alt, d)), [true, false, true]);
  const wk = { frequency: 'weekdays', weekdays: [1, 3], start_date: '2026-03-01' }; // Mon, Wed
  assert.deepEqual(['2026-03-09', '2026-03-10', '2026-03-11'].map((d) => isScheduled(wk, d)), [true, false, true]);
  assert.equal(isScheduled({ ...daily, end_date: '2026-03-15' }, '2026-03-15'), false);
  const changes = [{ effective_from: '2026-03-12', qty: 3 }, { effective_from: '2026-03-14', qty: 1 }];
  assert.deepEqual(['2026-03-11', '2026-03-12', '2026-03-13', '2026-03-14'].map((d) => quantityOn({ qty: 2 }, changes, d)), [2, 3, 3, 1]);
});

test('offer maths: eligibility, discounts and best-offer choice', () => {
  const intro = { type: 'intro_price', value: 100, category: 'milk', new_customers_only: 1, start_date: '2026-03-01', end_date: '2026-03-31', usage_limit_per_customer: 7, active: 1 };
  const lines = [{ qty: 2, unit_price_paise: 6000, category: 'milk' }, { qty: 1, unit_price_paise: 4500, category: 'dairy' }];
  assert.equal(deliveryDiscount(intro, lines), 2 * (6000 - 100)); // only milk, ₹59 off each pack
  const pct = { type: 'percent_off', value: 10, category: null };
  assert.equal(deliveryDiscount(pct, lines), 1200 + 450);
  assert.equal(deliveryDiscount({ type: 'intro_price', value: 9000, category: null }, lines), 0); // never a negative saving

  const facts = { date: '2026-03-10', usedCount: 0, isNewCustomer: true, addressAlreadyClaimed: false };
  assert.equal(isEligible(intro, facts), true);
  assert.equal(isEligible(intro, { ...facts, usedCount: 7 }), false); // per-customer limit reached
  assert.equal(isEligible(intro, { ...facts, isNewCustomer: false }), false);
  assert.equal(isEligible(intro, { ...facts, addressAlreadyClaimed: true }), false); // second account, same home
  assert.equal(isEligible(intro, { ...facts, date: '2026-04-01' }), false); // expired
  assert.equal(isEligible({ ...intro, active: 0 }, facts), false); // switched off

  const bonus = { type: 'recharge_bonus', value: 10_000, min_amount_paise: 200_000 };
  assert.equal(rechargeBonus(bonus, 199_900), 0);
  assert.equal(rechargeBonus(bonus, 200_000), 10_000);
  assert.equal(pickBest([{ offer: 'a', discount: 100 }, { offer: 'b', discount: 900 }, { offer: 'c', discount: 0 }]).offer, 'b');
  assert.equal(pickBest([{ offer: 'a', discount: 0 }]), null);
});

test('streak: counts delivered+paid days, ignores gaps and misses, ends at a failed payment', () => {
  const d = (date, status, payment_failed = 0) => ({ date, status, payment_failed });
  assert.equal(computeStreak([d('2026-03-01', 'delivered'), d('2026-03-02', 'delivered'), d('2026-03-03', 'delivered')]), 3);
  // A day we failed to deliver is neutral — it does not break the streak.
  assert.equal(computeStreak([d('2026-03-01', 'delivered'), d('2026-03-02', 'not_delivered'), d('2026-03-03', 'delivered')]), 2);
  // A failed payment ends it: only days after it count.
  assert.equal(computeStreak([d('2026-03-01', 'delivered'), d('2026-03-02', 'delivered', 1), d('2026-03-03', 'delivered')]), 1);
  assert.equal(computeStreak([]), 0);
});

import { earliestEditableDate } from '../domain/cutoff.js';
import { isScheduled, quantityOn } from '../domain/schedule.js';
import { badRequest, conflict, forbidden, notFound } from '../errors.js';
import { addDays, isValidDate, istDate } from '../time.js';
import { linesFor, loadSubscriptions, subscriptionOn, subscriptionState } from './orders.js';
import { getSettings } from './settings.js';

export function formatTime12(hhmm) {
  const [h, m] = hhmm.split(':').map(Number);
  const suffix = h >= 12 ? 'PM' : 'AM';
  return `${h % 12 === 0 ? 12 : h % 12}:${String(m).padStart(2, '0')} ${suffix}`;
}

/** What the customer may still change, and the sentence the app shows about it. */
export function editWindow(ctx) {
  const settings = getSettings(ctx.db);
  const now = ctx.now();
  const today = istDate(now);
  const tomorrow = addDays(today, 1);
  const earliest = earliestEditableDate(now, settings.cutoffTime);
  const tomorrowLocked = earliest !== tomorrow;
  const cutoff = formatTime12(settings.cutoffTime);
  return {
    today,
    tomorrow,
    earliest_editable_date: earliest,
    tomorrow_locked: tomorrowLocked,
    cutoff_time: settings.cutoffTime,
    message: tomorrowLocked
      ? `Tomorrow's order locked at ${cutoff}. Changes you make now apply from ${earliest}.`
      : `Changes made before ${cutoff} tonight apply from tomorrow (${earliest}).`,
  };
}

function ownSubscription(db, userId, id) {
  const sub = db.get('SELECT * FROM subscriptions WHERE id = ? AND status = ?', id, 'active');
  if (!sub) throw notFound('Subscription not found.');
  if (sub.user_id !== userId) throw forbidden();
  sub.weekdays = JSON.parse(sub.weekdays || '[]');
  return sub;
}

function checkQty(qty, max = 20) {
  const n = Number(qty);
  if (!Number.isInteger(n) || n < 1 || n > max) throw badRequest(`Quantity must be between 1 and ${max}.`);
  return n;
}

function lockedError(window, what) {
  return conflict(
    `${what} for tomorrow is locked — the dairy has already started packing. The earliest day you can change is ${window.earliest_editable_date}.`,
    'ORDER_LOCKED',
    { earliest_editable_date: window.earliest_editable_date },
  );
}

export function createSubscription(ctx, userId, input) {
  const { db } = ctx;
  const user = db.get('SELECT * FROM users WHERE id = ?', userId);
  if (!user.name || !user.address) throw badRequest('Please add your name and delivery address first.', 'PROFILE_INCOMPLETE');
  const product = db.get('SELECT * FROM products WHERE id = ?', Number(input.product_id));
  if (!product || !product.active) throw badRequest('That product is not available.');
  const qty = checkQty(input.qty);
  if (!['daily', 'alternate', 'weekdays'].includes(input.frequency)) throw badRequest('Frequency must be daily, alternate or weekdays.');
  let weekdays = [];
  if (input.frequency === 'weekdays') {
    weekdays = [...new Set((input.weekdays || []).map(Number))].filter((d) => Number.isInteger(d) && d >= 0 && d <= 6).sort();
    if (weekdays.length === 0) throw badRequest('Choose at least one weekday.');
  }
  const window = editWindow(ctx);
  let start = input.start_date || window.earliest_editable_date;
  if (!isValidDate(start)) throw badRequest('Start date must be YYYY-MM-DD.');
  const adjusted = start < window.earliest_editable_date;
  if (adjusted) start = window.earliest_editable_date;
  if (start > addDays(window.today, 90)) throw badRequest('Start date is too far ahead.');
  const res = db.run(
    'INSERT INTO subscriptions (user_id, product_id, qty, frequency, weekdays, start_date, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    userId, product.id, qty, input.frequency, JSON.stringify(weekdays), start, 'active', ctx.now(),
  );
  return {
    id: Number(res.lastInsertRowid),
    start_date: start,
    adjusted,
    message: adjusted ? `Your subscription starts on ${start}, because tomorrow's order is already locked.` : `Your subscription starts on ${start}.`,
  };
}

export function changeQuantity(ctx, userId, subId, qtyRaw) {
  const { db } = ctx;
  ownSubscription(db, userId, subId);
  const qty = checkQty(qtyRaw);
  const window = editWindow(ctx);
  db.tx(() => {
    db.run('DELETE FROM sub_qty_changes WHERE subscription_id = ? AND effective_from >= ?', subId, window.earliest_editable_date);
    db.run('INSERT INTO sub_qty_changes (subscription_id, effective_from, qty, created_at) VALUES (?, ?, ?, ?)', subId, window.earliest_editable_date, qty, ctx.now());
  });
  return {
    applied_from: window.earliest_editable_date,
    adjusted: window.tomorrow_locked,
    message: window.tomorrow_locked
      ? `Quantity changes from ${window.earliest_editable_date}. Tomorrow's order was already locked at ${formatTime12(window.cutoff_time)}.`
      : `Quantity changes from tomorrow (${window.earliest_editable_date}).`,
  };
}

export function skipDay(ctx, userId, subId, date) {
  const { db } = ctx;
  const sub = ownSubscription(db, userId, subId);
  if (!isValidDate(date)) throw badRequest('Date must be YYYY-MM-DD.');
  const window = editWindow(ctx);
  if (date < window.earliest_editable_date) throw lockedError(window, 'Skipping');
  if (date > addDays(window.today, 90)) throw badRequest('Date is too far ahead.');
  if (!isScheduled(sub, date)) throw badRequest('No delivery is scheduled for that day.');
  db.run('INSERT OR IGNORE INTO sub_skips (subscription_id, date, created_at) VALUES (?, ?, ?)', subId, date, ctx.now());
  return { date, message: `Skipped ${date}. You won't be charged for it.` };
}

export function unskipDay(ctx, userId, subId, date) {
  const { db } = ctx;
  ownSubscription(db, userId, subId);
  const window = editWindow(ctx);
  if (date < window.earliest_editable_date) throw lockedError(window, 'Changing');
  db.run('DELETE FROM sub_skips WHERE subscription_id = ? AND date = ?', subId, date);
  return { date };
}

export function pauseRange(ctx, userId, subId, from, to) {
  const { db } = ctx;
  ownSubscription(db, userId, subId);
  if (!isValidDate(from) || !isValidDate(to)) throw badRequest('Dates must be YYYY-MM-DD.');
  if (to < from) throw badRequest('The pause must end on or after it starts.');
  const window = editWindow(ctx);
  const appliedFrom = from < window.earliest_editable_date ? window.earliest_editable_date : from;
  if (to < appliedFrom) throw lockedError(window, 'Pausing');
  if (to > addDays(window.today, 365)) throw badRequest('Pause is too long.');
  const res = db.run('INSERT INTO sub_pauses (subscription_id, from_date, to_date, created_at) VALUES (?, ?, ?, ?)', subId, appliedFrom, to, ctx.now());
  return {
    id: Number(res.lastInsertRowid),
    applied_from: appliedFrom,
    applied_to: to,
    adjusted: appliedFrom !== from,
    message: appliedFrom !== from
      ? `Pause starts ${appliedFrom} — tomorrow's order was already locked at ${formatTime12(window.cutoff_time)}. Deliveries resume after ${to}.`
      : `Paused ${appliedFrom} to ${to}. Deliveries resume the day after.`,
  };
}

export function removePause(ctx, userId, subId, pauseId) {
  const { db } = ctx;
  ownSubscription(db, userId, subId);
  const pause = db.get('SELECT * FROM sub_pauses WHERE id = ? AND subscription_id = ?', pauseId, subId);
  if (!pause) throw notFound('Pause not found.');
  const window = editWindow(ctx);
  if (pause.to_date < window.earliest_editable_date) throw lockedError(window, 'Resuming');
  if (pause.from_date >= window.earliest_editable_date) {
    db.run('DELETE FROM sub_pauses WHERE id = ?', pauseId);
  } else {
    db.run('UPDATE sub_pauses SET to_date = ? WHERE id = ?', addDays(window.earliest_editable_date, -1), pauseId);
  }
  return { resumes_from: window.earliest_editable_date };
}

export function cancelSubscription(ctx, userId, subId) {
  const { db } = ctx;
  const sub = ownSubscription(db, userId, subId);
  const window = editWindow(ctx);
  if (sub.start_date >= window.earliest_editable_date) {
    db.run("UPDATE subscriptions SET status = 'cancelled' WHERE id = ?", subId);
  } else {
    db.run('UPDATE subscriptions SET end_date = ? WHERE id = ?', window.earliest_editable_date, subId);
  }
  return { last_delivery_before: window.earliest_editable_date, message: `Your last delivery will be before ${window.earliest_editable_date}.` };
}

export function addOneTime(ctx, userId, input) {
  const { db } = ctx;
  const user = db.get('SELECT * FROM users WHERE id = ?', userId);
  if (!user.address) throw badRequest('Please add your delivery address first.', 'PROFILE_INCOMPLETE');
  const product = db.get('SELECT * FROM products WHERE id = ?', Number(input.product_id));
  if (!product || !product.active) throw badRequest('That product is not available.');
  const qty = checkQty(input.qty, 10);
  const window = editWindow(ctx);
  const date = input.date || window.earliest_editable_date;
  if (!isValidDate(date)) throw badRequest('Date must be YYYY-MM-DD.');
  if (date < window.earliest_editable_date) throw lockedError(window, 'Adding items');
  if (date > addDays(window.today, 30)) throw badRequest('Date is too far ahead.');
  const res = db.run('INSERT INTO addons (user_id, product_id, qty, date, created_at) VALUES (?, ?, ?, ?, ?)', userId, product.id, qty, date, ctx.now());
  return { id: Number(res.lastInsertRowid), date, message: `${qty} × ${product.name} added to your ${date} delivery.` };
}

export function removeAddon(ctx, userId, addonId) {
  const { db } = ctx;
  const addon = db.get('SELECT * FROM addons WHERE id = ? AND user_id = ?', addonId, userId);
  if (!addon) throw notFound('Add-on not found.');
  const window = editWindow(ctx);
  if (addon.date < window.earliest_editable_date) throw lockedError(window, 'Removing items');
  db.run('DELETE FROM addons WHERE id = ?', addonId);
}

export function listSubscriptions(ctx, userId) {
  const { db } = ctx;
  const window = editWindow(ctx);
  return loadSubscriptions(db, userId).map((sub) => {
    const state = subscriptionState(db, sub);
    let next = null;
    for (let d = window.tomorrow, i = 0; i < 60 && !next; i += 1, d = addDays(d, 1)) {
      const r = subscriptionOn(db, sub, d, state);
      if (r.qty > 0) next = { date: d, qty: r.qty };
    }
    return {
      id: sub.id,
      product_id: sub.product_id,
      product_name: sub.product_name,
      unit: sub.unit,
      unit_price_paise: sub.price_paise,
      qty: sub.qty,
      current_qty: quantityOn(sub, state.changes, window.earliest_editable_date),
      frequency: sub.frequency,
      weekdays: sub.weekdays,
      start_date: sub.start_date,
      end_date: sub.end_date,
      next_delivery: next,
      pending_qty_changes: state.changes.filter((c) => c.effective_from >= window.earliest_editable_date),
      skips: state.skips.filter((s) => s.date >= window.today),
      pauses: state.pauses.filter((p) => p.to_date >= window.today),
    };
  });
}

export function upcomingAddons(db, userId, fromDate) {
  return db.all(
    `SELECT a.id, a.date, a.qty, p.name AS product_name, p.unit FROM addons a JOIN products p ON p.id = a.product_id
      WHERE a.user_id = ? AND a.date >= ? ORDER BY a.date, a.id`,
    userId, fromDate,
  );
}

export { linesFor };

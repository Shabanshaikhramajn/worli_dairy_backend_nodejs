import { isLocked, lockInstant } from '../domain/cutoff.js';
import { isScheduled, quantityOn } from '../domain/schedule.js';
import { addDays, istDate } from '../time.js';
import { getSettings } from './settings.js';

/**
 * Order resolution — the single place that answers "what does customer X get on date D?".
 * Before the cutoff the answer is computed live from subscriptions, skips, pauses and add-ons.
 * After the cutoff `materialize` freezes it into `deliveries` rows, and from then on the rider route,
 * the demand sheet and billing all read those rows. One source of truth.
 */

export function loadSubscriptions(db, userId) {
  const subs = db.all(
    `SELECT s.*, p.name AS product_name, p.unit, p.price_paise, p.category, p.returnable, p.active AS product_active
       FROM subscriptions s JOIN products p ON p.id = s.product_id
      WHERE s.user_id = ? AND s.status = 'active' ORDER BY s.id`,
    userId,
  );
  for (const s of subs) s.weekdays = JSON.parse(s.weekdays || '[]');
  return subs;
}

export function subscriptionState(db, sub) {
  return {
    changes: db.all('SELECT effective_from, qty FROM sub_qty_changes WHERE subscription_id = ?', sub.id),
    skips: db.all('SELECT id, date FROM sub_skips WHERE subscription_id = ? ORDER BY date', sub.id),
    pauses: db.all('SELECT id, from_date, to_date FROM sub_pauses WHERE subscription_id = ? ORDER BY from_date', sub.id),
  };
}

/** What a subscription contributes on `date`: {qty} or null, plus why not (for the calendar). */
export function subscriptionOn(db, sub, date, state = subscriptionState(db, sub)) {
  if (!isScheduled(sub, date)) return { qty: 0, why: 'not_scheduled' };
  if (state.skips.some((s) => s.date === date)) return { qty: 0, why: 'skipped' };
  if (state.pauses.some((p) => date >= p.from_date && date <= p.to_date)) return { qty: 0, why: 'paused' };
  return { qty: quantityOn(sub, state.changes, date), why: null };
}

/** Live order lines for one customer on one date (subscriptions + one-time add-ons). */
export function linesFor(db, userId, date) {
  const lines = [];
  for (const sub of loadSubscriptions(db, userId)) {
    const { qty } = subscriptionOn(db, sub, date);
    if (qty > 0) {
      lines.push({
        product_id: sub.product_id, name: sub.product_name, unit: sub.unit, qty,
        unit_price_paise: sub.price_paise, category: sub.category, returnable: sub.returnable, source: 'subscription',
      });
    }
  }
  const addons = db.all(
    `SELECT a.qty, p.id AS product_id, p.name, p.unit, p.price_paise, p.category, p.returnable
       FROM addons a JOIN products p ON p.id = a.product_id WHERE a.user_id = ? AND a.date = ? ORDER BY a.id`,
    userId, date,
  );
  for (const a of addons) {
    lines.push({
      product_id: a.product_id, name: a.name, unit: a.unit, qty: a.qty,
      unit_price_paise: a.price_paise, category: a.category, returnable: a.returnable, source: 'addon',
    });
  }
  return lines;
}

function customersWithOrders(db, date) {
  return db
    .all(
      `SELECT u.* FROM users u
        WHERE u.role = 'consumer' AND u.active = 1
          AND (EXISTS (SELECT 1 FROM subscriptions s WHERE s.user_id = u.id AND s.status = 'active')
               OR EXISTS (SELECT 1 FROM addons a WHERE a.user_id = u.id AND a.date = ?))
        ORDER BY u.route_seq, u.id`,
      date,
    );
}

/**
 * Freezes the order for `date` into delivery rows. Idempotent: a customer who already has a row for the date
 * is left alone, so running it twice (the timer and a request racing) is safe. Prices are snapshotted here.
 */
export function materialize(ctx, date) {
  const { db } = ctx;
  return db.tx(() => {
    let created = 0;
    for (const user of customersWithOrders(db, date)) {
      if (db.get('SELECT 1 FROM deliveries WHERE user_id = ? AND date = ?', user.id, date)) continue;
      const lines = linesFor(db, user.id, date);
      if (lines.length === 0) continue;
      const res = db.run(
        'INSERT INTO deliveries (user_id, date, rider_id, seq, status, created_at) VALUES (?, ?, ?, ?, ?, ?)',
        user.id, date, user.rider_id, user.route_seq, 'pending', ctx.now(),
      );
      for (const l of lines) {
        db.run(
          `INSERT INTO delivery_items (delivery_id, product_id, name, unit, qty, unit_price_paise, category, returnable, source)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          res.lastInsertRowid, l.product_id, l.name, l.unit, l.qty, l.unit_price_paise, l.category, l.returnable, l.source,
        );
      }
      created += 1;
    }
    return created;
  });
}

/** Materializes every date whose cutoff has passed and that has no rows yet (today and tomorrow, normally). */
export function materializeDueDates(ctx) {
  const settings = getSettings(ctx.db);
  const today = istDate(ctx.now());
  for (const date of [today, addDays(today, 1), addDays(today, 2)]) {
    if (isLocked(date, ctx.now(), settings.cutoffTime)) materialize(ctx, date);
  }
}

/** Demand sheet for a date: live before the cutoff, frozen (from delivery rows) after. */
export function demandFor(ctx, date) {
  const { db } = ctx;
  const settings = getSettings(db);
  const locked = isLocked(date, ctx.now(), settings.cutoffTime);
  let rows;
  let customers;
  if (locked) {
    materialize(ctx, date);
    rows = db.all(
      `SELECT i.product_id, i.name, i.unit, SUM(i.qty) AS qty
         FROM delivery_items i JOIN deliveries d ON d.id = i.delivery_id
        WHERE d.date = ? GROUP BY i.product_id, i.name, i.unit ORDER BY i.name`,
      date,
    );
    customers = db.get('SELECT COUNT(*) AS n FROM deliveries WHERE date = ?', date).n;
  } else {
    const totals = new Map();
    customers = 0;
    for (const user of customersWithOrders(db, date)) {
      const lines = linesFor(db, user.id, date);
      if (lines.length === 0) continue;
      customers += 1;
      for (const l of lines) {
        const t = totals.get(l.product_id) || { product_id: l.product_id, name: l.name, unit: l.unit, qty: 0 };
        t.qty += l.qty;
        totals.set(l.product_id, t);
      }
    }
    rows = [...totals.values()].sort((a, b) => a.name.localeCompare(b.name));
  }
  return {
    date,
    locked,
    lock_at: lockInstant(date, settings.cutoffTime),
    customers,
    rows: rows.map((r) => ({ ...r, qty: Number(r.qty) })),
  };
}

export function deliveryItems(db, deliveryId) {
  return db.all('SELECT product_id, name, unit, qty, unit_price_paise, category, returnable, source FROM delivery_items WHERE delivery_id = ? ORDER BY id', deliveryId);
}

export function grossOf(items) {
  return items.reduce((sum, i) => sum + i.qty * i.unit_price_paise, 0);
}

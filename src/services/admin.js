import { badRequest, conflict, notFound } from '../errors.js';
import { addDays, eachDate, istDate } from '../time.js';
import { sweepLockout } from './delivery.js';
import { loadSubscriptions, materializeDueDates } from './orders.js';
import { balanceOf, postTxn } from './wallet.js';

/* ---------- Products ---------- */

function validateProduct(input) {
  const price = Number(input.price_paise);
  if (!input.name || String(input.name).trim().length < 2) throw badRequest('Product name is required.');
  if (!input.unit || !String(input.unit).trim()) throw badRequest('Unit is required, e.g. "500 ml".');
  if (!Number.isInteger(price) || price < 0 || price > 10_000_000) throw badRequest('Price must be a whole number of paise.');
  return {
    name: String(input.name).trim(), unit: String(input.unit).trim(), price,
    category: input.category === 'milk' ? 'milk' : 'dairy', returnable: input.returnable ? 1 : 0, active: input.active === false ? 0 : 1,
  };
}

export function listProducts(db) {
  return db.all('SELECT * FROM products ORDER BY active DESC, category, name').map(presentProduct);
}

export function presentProduct(p) {
  return { id: p.id, name: p.name, unit: p.unit, price_paise: p.price_paise, category: p.category, returnable: Boolean(p.returnable), active: Boolean(p.active) };
}

export function createProduct(ctx, input) {
  const p = validateProduct(input);
  const res = ctx.db.run('INSERT INTO products (name, unit, price_paise, category, returnable, active, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)', p.name, p.unit, p.price, p.category, p.returnable, p.active, ctx.now());
  return presentProduct(ctx.db.get('SELECT * FROM products WHERE id = ?', res.lastInsertRowid));
}

export function updateProduct(ctx, id, patch) {
  const existing = ctx.db.get('SELECT * FROM products WHERE id = ?', id);
  if (!existing) throw notFound('Product not found.');
  const p = validateProduct({
    name: patch.name ?? existing.name, unit: patch.unit ?? existing.unit,
    price_paise: patch.price_paise ?? existing.price_paise, category: patch.category ?? existing.category,
    returnable: patch.returnable ?? Boolean(existing.returnable), active: patch.active ?? Boolean(existing.active),
  });
  ctx.db.run('UPDATE products SET name=?, unit=?, price_paise=?, category=?, returnable=?, active=? WHERE id=?', p.name, p.unit, p.price, p.category, p.returnable, p.active, id);
  return presentProduct(ctx.db.get('SELECT * FROM products WHERE id = ?', id));
}

/* ---------- Customers ---------- */

export function listCustomers(db) {
  const users = db.all(
    `SELECT u.*, r.name AS rider_name FROM users u LEFT JOIN users r ON r.id = u.rider_id WHERE u.role = 'consumer' ORDER BY u.route_seq, u.id`,
  );
  return users.map((u) => ({
    id: u.id, name: u.name, phone: u.phone, address: u.address, rider_id: u.rider_id, rider_name: u.rider_name, route_seq: u.route_seq,
    balance_paise: balanceOf(db, u.id),
    subscriptions: loadSubscriptions(db, u.id).map((s) => ({
      id: s.id, product_name: s.product_name, unit: s.unit, qty: s.qty, frequency: s.frequency, weekdays: s.weekdays, start_date: s.start_date, end_date: s.end_date,
    })),
  }));
}

/** Manual wallet adjustment. A reason is mandatory and becomes the ledger description. */
export function adjustWallet(ctx, customerId, { type, amountPaise, reason, key, adminName }) {
  const customer = ctx.db.get("SELECT id FROM users WHERE id = ? AND role = 'consumer'", customerId);
  if (!customer) throw notFound('Customer not found.');
  if (!['credit', 'debit'].includes(type)) throw badRequest('Type must be credit or debit.');
  const amount = Number(amountPaise);
  if (!Number.isInteger(amount) || amount <= 0 || amount > 10_000_000) throw badRequest('Amount must be a positive whole number of paise.');
  if (!reason || String(reason).trim().length < 3) throw badRequest('A reason is required for every manual adjustment.', 'REASON_REQUIRED');
  const res = postTxn(ctx, {
    userId: customerId, amount: type === 'credit' ? amount : -amount, type: type === 'credit' ? 'admin_credit' : 'admin_debit',
    key: `admin-adjust:${key || `${customerId}:${ctx.now()}:${Math.random()}`}`,
    description: `${type === 'credit' ? 'Credit' : 'Debit'} by admin: ${String(reason).trim()}`, meta: { by: adminName || 'admin' },
  });
  return { duplicate: res.duplicate, balance_paise: balanceOf(ctx.db, customerId) };
}

/* ---------- Riders & routes ---------- */

export function listRiders(db) {
  return db.all("SELECT id, name, phone, active FROM users WHERE role = 'rider' ORDER BY id").map((r) => ({
    ...r,
    customers: db.get('SELECT COUNT(*) AS n FROM users WHERE rider_id = ?', r.id).n,
  }));
}

export function createRider(ctx, { name, phone }) {
  if (!name || String(name).trim().length < 2) throw badRequest('Rider name is required.');
  if (!/^\d{10}$/.test(String(phone || ''))) throw badRequest('Phone must be 10 digits.');
  if (ctx.db.get('SELECT 1 FROM users WHERE phone = ?', phone)) throw conflict('That phone number is already registered.');
  const res = ctx.db.run("INSERT INTO users (phone, role, name, created_at) VALUES (?, 'rider', ?, ?)", phone, String(name).trim(), ctx.now());
  return { id: Number(res.lastInsertRowid), name: String(name).trim(), phone };
}

/**
 * Puts customers on a rider's route, in the given order (position = route_seq). Pending deliveries for
 * today and later follow immediately; finished ones keep the rider who actually did them.
 */
export function assignRoute(ctx, riderId, customerIds) {
  const { db } = ctx;
  const rider = db.get("SELECT id FROM users WHERE id = ? AND role = 'rider'", riderId);
  if (!rider) throw notFound('Rider not found.');
  if (!Array.isArray(customerIds)) throw badRequest('customer_ids must be a list.');
  const today = istDate(ctx.now());
  db.tx(() => {
    customerIds.forEach((raw, index) => {
      const id = Number(raw);
      if (!db.get("SELECT 1 FROM users WHERE id = ? AND role = 'consumer'", id)) throw badRequest(`Customer ${raw} does not exist.`);
      db.run('UPDATE users SET rider_id = ?, route_seq = ? WHERE id = ?', riderId, index + 1, id);
      db.run("UPDATE deliveries SET rider_id = ?, seq = ? WHERE user_id = ? AND date >= ? AND status = 'pending'", riderId, index + 1, id, today);
    });
  });
}

export function unassignCustomer(ctx, customerId) {
  const today = istDate(ctx.now());
  ctx.db.tx(() => {
    ctx.db.run('UPDATE users SET rider_id = NULL, route_seq = 0 WHERE id = ?', customerId);
    ctx.db.run("UPDATE deliveries SET rider_id = NULL WHERE user_id = ? AND date >= ? AND status = 'pending'", customerId, today);
  });
}

/* ---------- Today's status & reports ---------- */

export function todayStatus(ctx, date) {
  const { db } = ctx;
  sweepLockout(ctx);
  materializeDueDates(ctx);
  const rows = db.all(
    `SELECT COALESCE(d.rider_id, 0) AS rider_id, COALESCE(r.name, 'Unassigned') AS rider_name,
            SUM(CASE WHEN d.status = 'delivered' THEN 1 ELSE 0 END) AS delivered,
            SUM(CASE WHEN d.status = 'pending' THEN 1 ELSE 0 END) AS pending,
            SUM(CASE WHEN d.status = 'not_delivered' THEN 1 ELSE 0 END) AS not_delivered,
            SUM(CASE WHEN d.flagged_late = 1 THEN 1 ELSE 0 END) AS late_synced,
            COUNT(*) AS total
       FROM deliveries d LEFT JOIN users r ON r.id = d.rider_id WHERE d.date = ? GROUP BY d.rider_id ORDER BY rider_name`,
    date,
  );
  const totals = rows.reduce((t, r) => ({ delivered: t.delivered + r.delivered, pending: t.pending + r.pending, not_delivered: t.not_delivered + r.not_delivered, total: t.total + r.total }), { delivered: 0, pending: 0, not_delivered: 0, total: 0 });
  return { date, routes: rows, totals };
}

/** Daily revenue (net of offers, delivered only) and not-delivered rate. */
export function reports(db, from, to) {
  const byDate = new Map(
    db.all(
      `SELECT date, COUNT(*) AS total,
              SUM(CASE WHEN status = 'delivered' THEN 1 ELSE 0 END) AS delivered,
              SUM(CASE WHEN status = 'not_delivered' THEN 1 ELSE 0 END) AS not_delivered,
              SUM(CASE WHEN status = 'delivered' THEN amount_paise ELSE 0 END) AS gross,
              SUM(CASE WHEN status = 'delivered' THEN discount_paise ELSE 0 END) AS discount
         FROM deliveries WHERE date BETWEEN ? AND ? GROUP BY date`,
      from, to,
    ).map((r) => [r.date, r]),
  );
  const days = eachDate(from, to).map((date) => {
    const r = byDate.get(date);
    const finished = r ? r.delivered + r.not_delivered : 0;
    return {
      date,
      total: r?.total ?? 0,
      delivered: r?.delivered ?? 0,
      not_delivered: r?.not_delivered ?? 0,
      revenue_paise: r ? r.gross - r.discount : 0,
      discount_paise: r?.discount ?? 0,
      not_delivered_rate: finished > 0 ? r.not_delivered / finished : 0,
    };
  });
  const sum = (k) => days.reduce((s, d) => s + d[k], 0);
  const finished = sum('delivered') + sum('not_delivered');
  return { from, to, days, totals: { revenue_paise: sum('revenue_paise'), discount_paise: sum('discount_paise'), delivered: sum('delivered'), not_delivered: sum('not_delivered'), not_delivered_rate: finished > 0 ? sum('not_delivered') / finished : 0 } };
}

export function defaultReportRange(ctx) {
  const today = istDate(ctx.now());
  return { from: addDays(today, -6), to: today };
}

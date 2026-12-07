import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { createContext } from '../src/app.js';
import { createClock } from '../src/clock.js';
import { loadConfig } from '../src/config.js';
import { Db } from '../src/db.js';
import { istInstant } from '../src/time.js';
import { postTxn } from '../src/services/wallet.js';

export const D = '2026-03-10'; // an arbitrary "today" used across the tests

/** A fresh in-memory world: 2 products, 1 rider, 2 customers on the rider's route. */
export function makeWorld(extraConfig = {}) {
  const config = { ...loadConfig({}), uploadsDir: fs.mkdtempSync(path.join(os.tmpdir(), 'dairy-')), ...extraConfig };
  const clock = createClock();
  const db = new Db(':memory:');
  const ctx = createContext({ config, db, clock });
  const at = (date, hhmm) => clock.setTo(istInstant(date, hhmm));
  at(D, '12:00');

  const product = (name, unit, price, category, returnable = 0) =>
    Number(db.run('INSERT INTO products (name, unit, price_paise, category, returnable, active, created_at) VALUES (?, ?, ?, ?, ?, 1, ?)', name, unit, price, category, returnable, ctx.now()).lastInsertRowid);
  const milk = product('Cow Milk', '500 ml', 6000, 'milk', 1);
  const curd = product('Curd', '400 g', 4500, 'dairy');

  const user = (phone, role, name, extra = {}) =>
    Number(db.run(
      'INSERT INTO users (phone, role, name, address, address_key, rider_id, route_seq, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      phone, role, name, extra.address ?? null, extra.address ? extra.address.toLowerCase().replace(/[^a-z0-9]/g, '') : null, extra.rider_id ?? null, extra.route_seq ?? 0, ctx.now(),
    ).lastInsertRowid);
  const admin = user('9999999999', 'admin', 'Admin');
  const rider = user('9100000001', 'rider', 'Ravi');
  const rider2 = user('9100000002', 'rider', 'Suresh');
  const alice = user('9000000001', 'consumer', 'Alice', { address: '1 Park Road, Indiranagar', rider_id: rider, route_seq: 1 });
  const bob = user('9000000002', 'consumer', 'Bob', { address: '2 Lake View, HSR Layout', rider_id: rider, route_seq: 2 });

  const fund = (userId, paise, key = `fund:${userId}:${Math.random()}`) =>
    postTxn(ctx, { userId, amount: paise, type: 'recharge', key, description: 'test funding' });
  const subscribe = (userId, productId, qty, start, frequency = 'daily', weekdays = []) =>
    Number(db.run(
      "INSERT INTO subscriptions (user_id, product_id, qty, frequency, weekdays, start_date, status, created_at) VALUES (?, ?, ?, ?, ?, ?, 'active', ?)",
      userId, productId, qty, frequency, JSON.stringify(weekdays), start, ctx.now(),
    ).lastInsertRowid);
  const offer = (o) =>
    Number(db.run(
      `INSERT INTO offers (name, description, type, value, min_amount_paise, category, new_customers_only, start_date, end_date, usage_limit_per_customer, active, created_at)
       VALUES (?, '', ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)`,
      o.name ?? 'Offer', o.type, o.value, o.min_amount_paise ?? 0, o.category ?? null, o.new_customers_only ? 1 : 0, o.start_date ?? '2026-01-01', o.end_date ?? '2026-12-31', o.limit ?? 1, ctx.now(),
    ).lastInsertRowid);
  const balance = (userId) => db.get('SELECT COALESCE(SUM(amount_paise),0) AS b FROM wallet_txns WHERE user_id = ?', userId).b;
  return { ctx, db, clock, at, ids: { milk, curd, admin, rider, rider2, alice, bob }, fund, subscribe, offer, balance };
}

export const gps = (ctx) => ({ type: 'gps', lat: 12.97, lng: 77.64, gps_ms: ctx.now() });

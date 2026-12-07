import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';

/**
 * Thin wrapper over node:sqlite (built into Node, so there is no native module to compile).
 * Money is always stored as integer paise. Dates are IST "YYYY-MM-DD" strings; instants are epoch ms.
 */
export class Db {
  constructor(file) {
    if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
    this.raw = new DatabaseSync(file);
    this.cache = new Map();
    this.depth = 0;
    if (file !== ':memory:') this.raw.exec('PRAGMA journal_mode = WAL;');
    this.raw.exec('PRAGMA foreign_keys = ON;');
    this.raw.exec(SCHEMA);
  }

  prep(sql) {
    let st = this.cache.get(sql);
    if (!st) {
      st = this.raw.prepare(sql);
      this.cache.set(sql, st);
    }
    return st;
  }

  get(sql, ...params) {
    return this.prep(sql).get(...clean(params));
  }

  all(sql, ...params) {
    return this.prep(sql).all(...clean(params));
  }

  run(sql, ...params) {
    return this.prep(sql).run(...clean(params));
  }

  /** Runs `fn` atomically. Nested calls join the outer transaction. */
  tx(fn) {
    if (this.depth > 0) return fn();
    this.raw.exec('BEGIN IMMEDIATE');
    this.depth = 1;
    try {
      const result = fn();
      this.raw.exec('COMMIT');
      return result;
    } catch (err) {
      this.raw.exec('ROLLBACK');
      throw err;
    } finally {
      this.depth = 0;
    }
  }

  close() {
    this.raw.close();
  }
}

function clean(params) {
  return params.map((p) => (p === undefined ? null : typeof p === 'boolean' ? Number(p) : p));
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);

CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  phone TEXT NOT NULL UNIQUE,
  role TEXT NOT NULL CHECK (role IN ('consumer','rider','admin')),
  name TEXT,
  address TEXT,
  address_key TEXT,
  lat REAL, lng REAL,
  instructions TEXT,
  rider_id INTEGER REFERENCES users(id),
  route_seq INTEGER NOT NULL DEFAULT 0,
  active INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS products (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  unit TEXT NOT NULL,
  price_paise INTEGER NOT NULL CHECK (price_paise >= 0),
  category TEXT NOT NULL DEFAULT 'dairy',
  returnable INTEGER NOT NULL DEFAULT 0,
  active INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS subscriptions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id),
  product_id INTEGER NOT NULL REFERENCES products(id),
  qty INTEGER NOT NULL CHECK (qty > 0),
  frequency TEXT NOT NULL CHECK (frequency IN ('daily','alternate','weekdays')),
  weekdays TEXT NOT NULL DEFAULT '[]',
  start_date TEXT NOT NULL,
  end_date TEXT,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','cancelled')),
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_subs_user ON subscriptions(user_id);

CREATE TABLE IF NOT EXISTS sub_qty_changes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  subscription_id INTEGER NOT NULL REFERENCES subscriptions(id),
  effective_from TEXT NOT NULL,
  qty INTEGER NOT NULL CHECK (qty > 0),
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS sub_skips (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  subscription_id INTEGER NOT NULL REFERENCES subscriptions(id),
  date TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  UNIQUE (subscription_id, date)
);

CREATE TABLE IF NOT EXISTS sub_pauses (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  subscription_id INTEGER NOT NULL REFERENCES subscriptions(id),
  from_date TEXT NOT NULL,
  to_date TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS addons (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id),
  product_id INTEGER NOT NULL REFERENCES products(id),
  qty INTEGER NOT NULL CHECK (qty > 0),
  date TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_addons_date ON addons(date, user_id);

-- One row per customer per day: the *locked* order. Created when the cutoff passes (or lazily afterwards).
CREATE TABLE IF NOT EXISTS deliveries (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id),
  date TEXT NOT NULL,
  rider_id INTEGER REFERENCES users(id),
  seq INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','delivered','not_delivered')),
  reason TEXT,
  completed_at INTEGER,
  completed_by TEXT,
  actual_at INTEGER,
  proof_json TEXT,
  flagged_late INTEGER NOT NULL DEFAULT 0,
  empties_collected INTEGER NOT NULL DEFAULT 0,
  amount_paise INTEGER NOT NULL DEFAULT 0,
  discount_paise INTEGER NOT NULL DEFAULT 0,
  payment_failed INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  UNIQUE (user_id, date)
);
CREATE INDEX IF NOT EXISTS idx_deliveries_date ON deliveries(date, rider_id);

CREATE TABLE IF NOT EXISTS delivery_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  delivery_id INTEGER NOT NULL REFERENCES deliveries(id),
  product_id INTEGER NOT NULL REFERENCES products(id),
  name TEXT NOT NULL,
  unit TEXT NOT NULL,
  qty INTEGER NOT NULL,
  unit_price_paise INTEGER NOT NULL,
  category TEXT NOT NULL,
  returnable INTEGER NOT NULL DEFAULT 0,
  source TEXT NOT NULL DEFAULT 'subscription'
);
CREATE INDEX IF NOT EXISTS idx_items_delivery ON delivery_items(delivery_id);

-- Append-only wallet ledger. The balance is the sum of amount_paise. idempotency_key is UNIQUE, which is
-- what guarantees a retried delivery, webhook or offline sync can never post the same money twice.
CREATE TABLE IF NOT EXISTS wallet_txns (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id),
  type TEXT NOT NULL,
  amount_paise INTEGER NOT NULL,
  balance_after_paise INTEGER NOT NULL,
  description TEXT NOT NULL,
  idempotency_key TEXT NOT NULL UNIQUE,
  ref_type TEXT, ref_id TEXT,
  meta TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_txn_user ON wallet_txns(user_id, id);

CREATE TABLE IF NOT EXISTS offers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  type TEXT NOT NULL CHECK (type IN ('recharge_bonus','intro_price','percent_off')),
  value INTEGER NOT NULL,
  min_amount_paise INTEGER NOT NULL DEFAULT 0,
  category TEXT,
  new_customers_only INTEGER NOT NULL DEFAULT 0,
  start_date TEXT NOT NULL,
  end_date TEXT NOT NULL,
  usage_limit_per_customer INTEGER NOT NULL DEFAULT 1,
  active INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS offer_redemptions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  offer_id INTEGER NOT NULL REFERENCES offers(id),
  user_id INTEGER NOT NULL REFERENCES users(id),
  ref_type TEXT NOT NULL,
  ref_id TEXT NOT NULL,
  discount_paise INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  UNIQUE (offer_id, ref_type, ref_id)
);
CREATE INDEX IF NOT EXISTS idx_redemptions_user ON offer_redemptions(user_id, offer_id);

CREATE TABLE IF NOT EXISTS payments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id),
  razorpay_order_id TEXT NOT NULL UNIQUE,
  razorpay_payment_id TEXT UNIQUE,
  amount_paise INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'created' CHECK (status IN ('created','paid','failed')),
  mode TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  paid_at INTEGER
);

CREATE TABLE IF NOT EXISTS rewards_earned (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id),
  milestone INTEGER NOT NULL,
  reward_paise INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  UNIQUE (user_id, milestone)
);

CREATE TABLE IF NOT EXISTS notifications (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id),
  type TEXT NOT NULL,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  read_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_notif_user ON notifications(user_id, id);

CREATE TABLE IF NOT EXISTS complaints (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id),
  delivery_date TEXT,
  type TEXT NOT NULL CHECK (type IN ('spoilt','leaked','missed','other')),
  note TEXT,
  photo_path TEXT,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','resolved')),
  resolution_note TEXT,
  refund_paise INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  resolved_at INTEGER
);

-- Rider actions already processed. A retried offline sync finds its client_action_id here and gets the
-- original answer back instead of being applied again.
CREATE TABLE IF NOT EXISTS client_actions (
  client_action_id TEXT PRIMARY KEY,
  actor_id INTEGER NOT NULL,
  response_json TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
`;

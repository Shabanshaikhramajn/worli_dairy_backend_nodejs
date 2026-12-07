import { badRequest } from '../errors.js';

export function balanceOf(db, userId) {
  return db.get('SELECT COALESCE(SUM(amount_paise), 0) AS b FROM wallet_txns WHERE user_id = ?', userId).b;
}

/**
 * Posts one line to the wallet ledger. `amount` is signed paise (credit > 0, debit < 0).
 * `key` is the idempotency key: posting the same key again is a harmless no-op that returns the original
 * line with duplicate = true. This is the single choke point that makes double charging impossible.
 */
export function postTxn(ctx, { userId, amount, type, description, key, refType = null, refId = null, meta = null }) {
  if (!Number.isInteger(amount) || amount === 0) throw badRequest('Wallet amount must be a non-zero whole number of paise.');
  if (!key) throw new Error('postTxn requires an idempotency key');
  const { db } = ctx;
  return db.tx(() => {
    const existing = db.get('SELECT * FROM wallet_txns WHERE idempotency_key = ?', key);
    if (existing) return { txn: existing, duplicate: true };
    const balanceAfter = balanceOf(db, userId) + amount;
    const res = db.run(
      `INSERT INTO wallet_txns (user_id, type, amount_paise, balance_after_paise, description, idempotency_key, ref_type, ref_id, meta, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      userId, type, amount, balanceAfter, description, key, refType, refId, meta ? JSON.stringify(meta) : null, ctx.now(),
    );
    return { txn: db.get('SELECT * FROM wallet_txns WHERE id = ?', res.lastInsertRowid), duplicate: false };
  });
}

export function listTxns(db, userId, { limit = 50, beforeId = null } = {}) {
  const rows = beforeId
    ? db.all('SELECT * FROM wallet_txns WHERE user_id = ? AND id < ? ORDER BY id DESC LIMIT ?', userId, beforeId, limit)
    : db.all('SELECT * FROM wallet_txns WHERE user_id = ? ORDER BY id DESC LIMIT ?', userId, limit);
  return rows.map(presentTxn);
}

export function presentTxn(t) {
  return {
    id: t.id,
    type: t.type,
    amount_paise: t.amount_paise,
    balance_after_paise: t.balance_after_paise,
    description: t.description,
    meta: t.meta ? JSON.parse(t.meta) : null,
    created_at: t.created_at,
  };
}

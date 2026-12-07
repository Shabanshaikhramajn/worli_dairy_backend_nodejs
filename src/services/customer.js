import { addDays, eachDate, istDate, istInstant, monthRange } from '../time.js';
import { NOT_DELIVERED_REASONS } from '../domain/constants.js';
import { badRequest } from '../errors.js';
import { bottlesDue } from './delivery.js';
import { deliveryItems, linesFor, loadSubscriptions, materializeDueDates, subscriptionOn, subscriptionState } from './orders.js';
import { badgesFor, streakFor } from './rewards.js';
import { getSettings } from './settings.js';
import { editWindow } from './subscriptions.js';
import { balanceOf, presentTxn } from './wallet.js';

const gross = (lines) => lines.reduce((s, l) => s + l.qty * l.unit_price_paise, 0);

/** Warns when the wallet covers fewer than `low_balance_days` upcoming delivery days. */
export function walletStatus(ctx, userId) {
  const { db } = ctx;
  const settings = getSettings(db);
  const balance = balanceOf(db, userId);
  const today = istDate(ctx.now());
  const costs = [];
  for (let d = addDays(today, 1), i = 0; i < 30 && costs.length < 14; i += 1, d = addDays(d, 1)) {
    const lines = linesFor(db, userId, d);
    if (lines.length) costs.push(gross(lines));
  }
  let remaining = balance;
  let covered = 0;
  for (const c of costs) {
    if (remaining >= c) {
      remaining -= c;
      covered += 1;
    } else break;
  }
  const hasUpcoming = costs.length > 0;
  const warning = hasUpcoming && covered < settings.lowBalanceDays;
  const needed = costs.slice(0, settings.lowBalanceDays).reduce((s, c) => s + c, 0);
  return {
    balance_paise: balance,
    days_covered: covered,
    low_balance_days: settings.lowBalanceDays,
    warning,
    topup_suggestion_paise: warning ? Math.max(0, needed - balance) : 0,
    message: warning
      ? `Your balance covers only ${covered} upcoming ${covered === 1 ? 'delivery' : 'deliveries'}. Recharge so deliveries are not interrupted.`
      : null,
  };
}

export function profileSummary(ctx, user) {
  const { db } = ctx;
  materializeDueDates(ctx);
  const streak = streakFor(db, user.id);
  return {
    id: user.id,
    phone: user.phone,
    name: user.name,
    address: user.address,
    lat: user.lat,
    lng: user.lng,
    instructions: user.instructions,
    edit_window: editWindow(ctx),
    wallet: walletStatus(ctx, user.id),
    streak,
    badges: badgesFor(db, user.id, streak),
    bottles_due: bottlesDue(db, user.id),
    unread_notifications: db.get('SELECT COUNT(*) AS n FROM notifications WHERE user_id = ? AND read_at IS NULL', user.id).n,
  };
}

export function calendar(ctx, userId, month) {
  const { db } = ctx;
  const range = monthRange(month);
  if (!range) throw badRequest('Month must look like 2026-12.');
  materializeDueDates(ctx);
  const today = istDate(ctx.now());
  const subs = loadSubscriptions(db, userId).map((s) => ({ sub: s, state: subscriptionState(db, s) }));
  const rows = new Map(db.all('SELECT * FROM deliveries WHERE user_id = ? AND date BETWEEN ? AND ?', userId, range.from, range.to).map((d) => [d.date, d]));
  return eachDate(range.from, range.to).map((date) => {
    const row = rows.get(date);
    if (row) {
      const items = deliveryItems(db, row.id).map((i) => ({ name: i.name, qty: i.qty }));
      const status = row.status === 'pending' ? 'scheduled' : row.status;
      return {
        date, status, items,
        reason_label: row.reason ? NOT_DELIVERED_REASONS[row.reason] : null,
        amount_paise: row.status === 'delivered' ? row.amount_paise - row.discount_paise : 0,
        discount_paise: row.discount_paise,
      };
    }
    const skipped = subs.some(({ sub, state }) => ['skipped', 'paused'].includes(subscriptionOn(db, sub, date, state).why));
    if (date >= today) {
      const lines = linesFor(db, userId, date);
      if (lines.length) return { date, status: 'scheduled', items: lines.map((l) => ({ name: l.name, qty: l.qty })), amount_paise: 0, discount_paise: 0 };
    }
    return { date, status: skipped ? 'skipped' : 'none', items: [], amount_paise: 0, discount_paise: 0 };
  });
}

export function statement(ctx, userId, month) {
  const { db } = ctx;
  const range = monthRange(month);
  if (!range) throw badRequest('Month must look like 2026-12.');
  const startMs = istInstant(range.from, '00:00');
  const endMs = istInstant(addDays(range.to, 1), '00:00');
  const opening = db.get('SELECT COALESCE(SUM(amount_paise), 0) AS b FROM wallet_txns WHERE user_id = ? AND created_at < ?', userId, startMs).b;
  const txns = db.all('SELECT * FROM wallet_txns WHERE user_id = ? AND created_at >= ? AND created_at < ? ORDER BY id', userId, startMs, endMs);
  const sum = (types, sign) => txns.filter((t) => types.includes(t.type) && Math.sign(t.amount_paise) === sign).reduce((s, t) => s + t.amount_paise, 0);
  const deliveriesPaise = -sum(['delivery'], -1);
  const offerSavings = sum(['offer'], 1);
  return {
    month,
    opening_balance_paise: opening,
    closing_balance_paise: opening + txns.reduce((s, t) => s + t.amount_paise, 0),
    recharged_paise: sum(['recharge'], 1),
    bonus_and_rewards_paise: sum(['bonus', 'reward'], 1),
    offer_savings_paise: offerSavings,
    refunds_paise: sum(['refund'], 1),
    deliveries_paise: deliveriesPaise,
    net_spend_paise: deliveriesPaise - offerSavings,
    delivered_days: db.get("SELECT COUNT(*) AS n FROM deliveries WHERE user_id = ? AND status = 'delivered' AND date BETWEEN ? AND ?", userId, range.from, range.to).n,
    transactions: txns.map(presentTxn),
  };
}

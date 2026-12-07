import { MILESTONES } from '../domain/constants.js';
import { computeStreak } from '../domain/streak.js';
import { notify } from './notifications.js';
import { postTxn } from './wallet.js';

/** Streak is always computed on the server from delivery history — the app only displays it. */
export function streakFor(db, userId) {
  const records = db.all(
    "SELECT date, status, payment_failed FROM deliveries WHERE user_id = ? AND status != 'pending' ORDER BY date DESC LIMIT 400",
    userId,
  );
  return computeStreak(records);
}

export function badgesFor(db, userId, streak) {
  const earned = new Map(db.all('SELECT milestone, reward_paise, created_at FROM rewards_earned WHERE user_id = ?', userId).map((r) => [r.milestone, r]));
  return MILESTONES.map((m) => ({
    days: m.days,
    label: m.label,
    reward_paise: m.rewardPaise,
    earned: earned.has(m.days),
    earned_at: earned.get(m.days)?.created_at ?? null,
    remaining_days: Math.max(0, m.days - streak),
  }));
}

/**
 * Called after every successful delivery. Each milestone pays out at most once per customer for life:
 * rewards_earned has UNIQUE(user_id, milestone) and the wallet credit uses a fixed idempotency key.
 */
export function evaluateMilestones(ctx, userId) {
  const { db } = ctx;
  const streak = streakFor(db, userId);
  const granted = [];
  for (const m of MILESTONES) {
    if (streak < m.days) continue;
    const res = db.run('INSERT OR IGNORE INTO rewards_earned (user_id, milestone, reward_paise, created_at) VALUES (?, ?, ?, ?)', userId, m.days, m.rewardPaise, ctx.now());
    if (res.changes === 0) continue;
    postTxn(ctx, {
      userId, amount: m.rewardPaise, type: 'reward', key: `milestone:${userId}:${m.days}`,
      description: `Reward: ${m.label} 🎉`, refType: 'milestone', refId: String(m.days),
    });
    notify(ctx, userId, { type: 'reward', title: `${m.label} reached!`, body: `We added ₹${m.rewardPaise / 100} to your wallet.` });
    granted.push(m);
  }
  return { streak, granted };
}

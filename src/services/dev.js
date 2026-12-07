import { materialize } from './orders.js';

/**
 * Demo helper (admin + DEV_TOOLS only): rewinds one day to "nothing delivered yet" so reviewers can walk a
 * route at any real time of day. It deletes that day's delivery rows together with the wallet lines and
 * offer redemptions they created, then re-materializes the locked order from the subscriptions.
 */
export function resetDay(ctx, date) {
  const { db } = ctx;
  return db.tx(() => {
    const ids = db.all('SELECT id FROM deliveries WHERE date = ?', date).map((d) => d.id);
    for (const id of ids) {
      db.run('DELETE FROM wallet_txns WHERE idempotency_key IN (?, ?)', `delivery:${id}`, `delivery-offer:${id}`);
      db.run("DELETE FROM offer_redemptions WHERE ref_type = 'delivery' AND ref_id = ?", String(id));
      db.run('DELETE FROM delivery_items WHERE delivery_id = ?', id);
      db.run('DELETE FROM deliveries WHERE id = ?', id);
    }
    // Rider actions recorded for those stops must not be replayed as "duplicates" on the fresh day.
    db.run("DELETE FROM client_actions WHERE response_json LIKE '%\"delivery_id\":%' AND created_at >= ?", ctx.now() - 36 * 3600_000);
    return { removed: ids.length, created: materialize(ctx, date) };
  });
}

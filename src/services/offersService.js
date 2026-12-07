import { deliveryDiscount, isEligible, pickBest, rechargeBonus } from '../domain/offers.js';
import { badRequest, notFound } from '../errors.js';
import { isValidDate, istDate } from '../time.js';

export function listOffers(db) {
  return db.all('SELECT * FROM offers ORDER BY id DESC');
}

export function usedCount(db, userId, offerId) {
  return db.get('SELECT COUNT(*) AS n FROM offer_redemptions WHERE user_id = ? AND offer_id = ?', userId, offerId).n;
}

/** Has someone else living at the same address already claimed this offer? (multi-account abuse check) */
function addressAlreadyClaimed(db, userId, offerId) {
  const user = db.get('SELECT address_key FROM users WHERE id = ?', userId);
  if (!user?.address_key) return false;
  return Boolean(
    db.get(
      `SELECT 1 FROM offer_redemptions r JOIN users u ON u.id = r.user_id
        WHERE r.offer_id = ? AND u.address_key = ? AND u.id != ? LIMIT 1`,
      offerId, user.address_key, userId,
    ),
  );
}

/** A customer is "new" for a delivery offer while every delivery they have had so far used that offer. */
function isNewForDeliveryOffer(db, userId, offerId, date) {
  // Only deliveries on earlier dates count: the delivery being priced right now must not make the customer "old".
  const delivered = db.get("SELECT COUNT(*) AS n FROM deliveries WHERE user_id = ? AND status = 'delivered' AND date < ?", userId, date).n;
  return delivered - usedCount(db, userId, offerId) <= 0;
}

function isNewForRechargeOffer(db, userId) {
  return db.get("SELECT COUNT(*) AS n FROM payments WHERE user_id = ? AND status = 'paid'", userId).n === 0;
}

/** Best offer for the lines of a delivery on `date`: {offer, discount} or null. */
export function bestDeliveryOffer(ctx, userId, date, lines) {
  const { db } = ctx;
  const candidates = [];
  for (const offer of db.all("SELECT * FROM offers WHERE type IN ('intro_price','percent_off')")) {
    const facts = {
      date,
      usedCount: usedCount(db, userId, offer.id),
      isNewCustomer: isNewForDeliveryOffer(db, userId, offer.id, date),
      addressAlreadyClaimed: addressAlreadyClaimed(db, userId, offer.id),
    };
    if (!isEligible(offer, facts)) continue;
    candidates.push({ offer, discount: deliveryDiscount(offer, lines) });
  }
  return pickBest(candidates);
}

/** Quote shown *before* the customer pays: which offer applies to a recharge of `amountPaise`. */
export function quoteRecharge(ctx, userId, amountPaise) {
  const { db } = ctx;
  const date = istDate(ctx.now());
  const all = [];
  for (const offer of db.all("SELECT * FROM offers WHERE type = 'recharge_bonus' AND active = 1")) {
    const facts = {
      date,
      usedCount: usedCount(db, userId, offer.id),
      isNewCustomer: isNewForRechargeOffer(db, userId),
      addressAlreadyClaimed: addressAlreadyClaimed(db, userId, offer.id),
    };
    const eligible = isEligible(offer, facts);
    const bonus = eligible ? rechargeBonus(offer, amountPaise) : 0;
    all.push({ offer, bonus, eligible, shortfall_paise: eligible && bonus === 0 ? offer.min_amount_paise - amountPaise : 0 });
  }
  const best = pickBest(all.map((a) => ({ offer: a.offer, discount: a.bonus })));
  return { amount_paise: amountPaise, best, all };
}

export function recordRedemption(ctx, { offerId, userId, refType, refId, discountPaise }) {
  ctx.db.run(
    `INSERT OR IGNORE INTO offer_redemptions (offer_id, user_id, ref_type, ref_id, discount_paise, created_at) VALUES (?, ?, ?, ?, ?, ?)`,
    offerId, userId, refType, String(refId), discountPaise, ctx.now(),
  );
}

/** Offers a customer can see in the app, with their own remaining uses. */
export function offersForCustomer(ctx, userId) {
  const { db } = ctx;
  const date = istDate(ctx.now());
  return db
    .all('SELECT * FROM offers WHERE active = 1 AND start_date <= ? AND end_date >= ? ORDER BY id DESC', date, date)
    .map((o) => {
      const used = usedCount(db, userId, o.id);
      const newOk = !o.new_customers_only || (o.type === 'recharge_bonus' ? isNewForRechargeOffer(db, userId) : isNewForDeliveryOffer(db, userId, o.id, date));
      return { ...presentOffer(o), uses_left: Math.max(0, o.usage_limit_per_customer - used), eligible: used < o.usage_limit_per_customer && newOk && !addressAlreadyClaimed(db, userId, o.id) };
    });
}

export function presentOffer(o) {
  return {
    id: o.id, name: o.name, description: o.description, type: o.type, value: o.value,
    min_amount_paise: o.min_amount_paise, category: o.category, new_customers_only: Boolean(o.new_customers_only),
    start_date: o.start_date, end_date: o.end_date, usage_limit_per_customer: o.usage_limit_per_customer, active: Boolean(o.active),
  };
}

function validateOffer(input) {
  const types = ['recharge_bonus', 'intro_price', 'percent_off'];
  if (!input.name || String(input.name).trim().length < 2) throw badRequest('Offer name is required.');
  if (!types.includes(input.type)) throw badRequest('Unknown offer type.');
  const value = Number(input.value);
  if (!Number.isInteger(value) || value < 0) throw badRequest('Offer value must be a whole number.');
  if (input.type === 'percent_off' && (value < 1 || value > 100)) throw badRequest('Percent must be between 1 and 100.');
  if (!isValidDate(input.start_date) || !isValidDate(input.end_date)) throw badRequest('Start and end dates must be YYYY-MM-DD.');
  if (input.end_date < input.start_date) throw badRequest('End date must not be before the start date.');
  const limit = Number(input.usage_limit_per_customer);
  if (!Number.isInteger(limit) || limit < 1) throw badRequest('Usage limit per customer must be at least 1.');
  return {
    name: String(input.name).trim(),
    description: String(input.description || ''),
    type: input.type,
    value,
    min_amount_paise: Number(input.min_amount_paise || 0),
    category: input.category || null,
    new_customers_only: input.new_customers_only ? 1 : 0,
    start_date: input.start_date,
    end_date: input.end_date,
    usage_limit_per_customer: limit,
    active: input.active === false ? 0 : 1,
  };
}

export function createOffer(ctx, input) {
  const o = validateOffer(input);
  const res = ctx.db.run(
    `INSERT INTO offers (name, description, type, value, min_amount_paise, category, new_customers_only, start_date, end_date, usage_limit_per_customer, active, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    o.name, o.description, o.type, o.value, o.min_amount_paise, o.category, o.new_customers_only, o.start_date, o.end_date, o.usage_limit_per_customer, o.active, ctx.now(),
  );
  return ctx.db.get('SELECT * FROM offers WHERE id = ?', res.lastInsertRowid);
}

export function updateOffer(ctx, id, patch) {
  const existing = ctx.db.get('SELECT * FROM offers WHERE id = ?', id);
  if (!existing) throw notFound('Offer not found.');
  const merged = { ...existing, ...patch, active: patch.active === undefined ? Boolean(existing.active) : patch.active };
  merged.new_customers_only = patch.new_customers_only === undefined ? Boolean(existing.new_customers_only) : patch.new_customers_only;
  const o = validateOffer(merged);
  ctx.db.run(
    `UPDATE offers SET name=?, description=?, type=?, value=?, min_amount_paise=?, category=?, new_customers_only=?, start_date=?, end_date=?, usage_limit_per_customer=?, active=? WHERE id=?`,
    o.name, o.description, o.type, o.value, o.min_amount_paise, o.category, o.new_customers_only, o.start_date, o.end_date, o.usage_limit_per_customer, o.active, id,
  );
  return ctx.db.get('SELECT * FROM offers WHERE id = ?', id);
}

export function offerStats(db) {
  return db.all(
    `SELECT o.*, COUNT(DISTINCT r.user_id) AS customers, COUNT(r.id) AS redemptions, COALESCE(SUM(r.discount_paise), 0) AS total_discount_paise
       FROM offers o LEFT JOIN offer_redemptions r ON r.offer_id = o.id GROUP BY o.id ORDER BY o.id DESC`,
  ).map((o) => ({ ...presentOffer(o), customers: o.customers, redemptions: o.redemptions, total_discount_paise: o.total_discount_paise }));
}

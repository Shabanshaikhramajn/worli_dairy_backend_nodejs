/**
 * Pure offer maths. No database access here — services gather the facts (usage counts, whether the customer
 * is new, whether the address was already used) and these functions decide. That keeps the rules testable.
 *
 * Offer types
 *  - recharge_bonus : `value` paise of bonus credit when a recharge is at least `min_amount_paise`.
 *  - intro_price    : matching products cost `value` paise per unit (e.g. ₹1 milk) for the customer's first
 *                     `usage_limit_per_customer` deliveries.
 *  - percent_off    : `value` percent off matching products on a delivery.
 * Only the single best offer applies to one recharge or one delivery (offers never stack).
 */

export function inWindow(offer, date) {
  return Boolean(offer.active) && date >= offer.start_date && date <= offer.end_date;
}

export function isEligible(offer, facts) {
  if (!inWindow(offer, facts.date)) return false;
  if (facts.usedCount >= offer.usage_limit_per_customer) return false;
  if (offer.new_customers_only && !facts.isNewCustomer) return false;
  if (facts.addressAlreadyClaimed) return false; // blocks multi-account abuse from the same home
  return true;
}

function matches(offer, line) {
  return !offer.category || offer.category === line.category;
}

/** Discount (paise) an offer gives on delivery lines [{qty, unit_price_paise, category}]. */
export function deliveryDiscount(offer, lines) {
  let discount = 0;
  for (const line of lines) {
    if (!matches(offer, line)) continue;
    if (offer.type === 'intro_price') {
      discount += Math.max(0, line.unit_price_paise - offer.value) * line.qty;
    } else if (offer.type === 'percent_off') {
      discount += Math.floor((line.unit_price_paise * line.qty * offer.value) / 100);
    }
  }
  return discount;
}

/** Bonus (paise) a recharge_bonus offer gives for a recharge of `amountPaise`. */
export function rechargeBonus(offer, amountPaise) {
  if (offer.type !== 'recharge_bonus') return 0;
  return amountPaise >= offer.min_amount_paise ? offer.value : 0;
}

/** Picks the offer with the largest saving. `candidates` = [{offer, discount}] with discount > 0. */
export function pickBest(candidates) {
  let best = null;
  for (const c of candidates) {
    if (c.discount > 0 && (!best || c.discount > best.discount)) best = c;
  }
  return best;
}

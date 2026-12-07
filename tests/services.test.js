import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { addDays } from '../src/time.js';
import { completeDelivery, issueTimeAnchor, processRiderActions, riderRoute, sweepLockout } from '../src/services/delivery.js';
import { demandFor, materialize } from '../src/services/orders.js';
import { createRechargeOrder, creditPaidOrder, handleWebhook, mockPay, verifyAndCredit } from '../src/services/payments.js';
import { evaluateMilestones, streakFor } from '../src/services/rewards.js';
import { addOneTime, changeQuantity, createSubscription, pauseRange, skipDay } from '../src/services/subscriptions.js';
import { adjustWallet } from '../src/services/admin.js';
import { postTxn } from '../src/services/wallet.js';
import { D, gps, makeWorld } from './helpers.js';

const D1 = addDays(D, 1);
const D2 = addDays(D, 2);

function deliverAll(w, date, hhmm, riderId = w.ids.rider) {
  w.at(date, hhmm);
  materialize(w.ctx, date);
  const stops = w.db.all("SELECT id FROM deliveries WHERE date = ? AND rider_id = ? AND status = 'pending' ORDER BY seq", date, riderId);
  return stops.map((s) => completeDelivery(w.ctx, { deliveryId: s.id, riderId, outcome: 'delivered', proof: gps(w.ctx) }));
}

/* ---------- Wallet ---------- */

test('wallet: the same idempotency key never posts twice', () => {
  const w = makeWorld();
  const first = postTxn(w.ctx, { userId: w.ids.alice, amount: 5000, type: 'recharge', key: 'k1', description: 'x' });
  const again = postTxn(w.ctx, { userId: w.ids.alice, amount: 5000, type: 'recharge', key: 'k1', description: 'x' });
  assert.equal(first.duplicate, false);
  assert.equal(again.duplicate, true);
  assert.equal(w.balance(w.ids.alice), 5000);
  assert.throws(() => postTxn(w.ctx, { userId: w.ids.alice, amount: 0, type: 'x', key: 'k2', description: 'x' }));
  assert.throws(() => postTxn(w.ctx, { userId: w.ids.alice, amount: 12.5, type: 'x', key: 'k3', description: 'x' }));
});

test('wallet: marking a delivery twice charges once and posts one line', () => {
  const w = makeWorld();
  w.fund(w.ids.alice, 100_000);
  w.subscribe(w.ids.alice, w.ids.milk, 2, D1);
  const [first] = deliverAll(w, D1, '06:00');
  assert.equal(first.applied, true);
  assert.equal(w.balance(w.ids.alice), 100_000 - 2 * 6000);

  const stop = w.db.get('SELECT id FROM deliveries WHERE user_id = ? AND date = ?', w.ids.alice, D1);
  const second = completeDelivery(w.ctx, { deliveryId: stop.id, riderId: w.ids.rider, outcome: 'delivered', proof: gps(w.ctx) });
  assert.equal(second.duplicate, true);
  assert.equal(w.balance(w.ids.alice), 100_000 - 2 * 6000);
  assert.equal(w.db.get("SELECT COUNT(*) AS n FROM wallet_txns WHERE type = 'delivery'").n, 1);
});

test('wallet: a customer who cannot pay still gets milk, flagged as a failed payment that ends the streak', () => {
  const w = makeWorld();
  w.fund(w.ids.alice, 3000); // less than one ₹60 pack
  w.subscribe(w.ids.alice, w.ids.milk, 1, D1);
  deliverAll(w, D1, '06:00');
  const row = w.db.get('SELECT * FROM deliveries WHERE user_id = ? AND date = ?', w.ids.alice, D1);
  assert.equal(row.status, 'delivered');
  assert.equal(row.payment_failed, 1);
  assert.equal(w.balance(w.ids.alice), 3000 - 6000);
  assert.equal(streakFor(w.db, w.ids.alice), 0);
});

test('wallet: admin adjustments need a reason and are idempotent per key', () => {
  const w = makeWorld();
  assert.throws(() => adjustWallet(w.ctx, w.ids.alice, { type: 'credit', amountPaise: 1000, reason: '' }), /reason/i);
  adjustWallet(w.ctx, w.ids.alice, { type: 'credit', amountPaise: 1000, reason: 'Goodwill', key: 'abc' });
  const again = adjustWallet(w.ctx, w.ids.alice, { type: 'credit', amountPaise: 1000, reason: 'Goodwill', key: 'abc' });
  assert.equal(again.duplicate, true);
  assert.equal(w.balance(w.ids.alice), 1000);
  adjustWallet(w.ctx, w.ids.alice, { type: 'debit', amountPaise: 400, reason: 'Correction', key: 'def' });
  assert.equal(w.balance(w.ids.alice), 600);
});

/* ---------- One source of truth: skips, cutoff, route, demand ---------- */

test('skipping tomorrow before cutoff drops the stop from the route and the quantity from the demand sheet', () => {
  const w = makeWorld();
  const aliceSub = w.subscribe(w.ids.alice, w.ids.milk, 2, D);
  w.subscribe(w.ids.bob, w.ids.milk, 1, D);
  w.at(D, '19:00');
  assert.equal(demandFor(w.ctx, D1).rows[0].qty, 3);
  assert.equal(demandFor(w.ctx, D1).locked, false);

  skipDay(w.ctx, w.ids.alice, aliceSub, D1);
  assert.equal(demandFor(w.ctx, D1).rows[0].qty, 1);

  w.at(D1, '05:00');
  const route = riderRoute(w.ctx, w.ids.rider, D1);
  assert.equal(route.stops.length, 1);
  assert.equal(route.stops[0].customer.name, 'Bob');
  assert.equal(route.load_summary[0].qty, 1);
});

test('after the cutoff changes for tomorrow are refused, the demand sheet is frozen, and changes apply from the day after', () => {
  const w = makeWorld();
  const aliceSub = w.subscribe(w.ids.alice, w.ids.milk, 2, D);
  w.at(D, '20:05'); // 5 minutes after cutoff

  assert.throws(() => skipDay(w.ctx, w.ids.alice, aliceSub, D1), (e) => e.code === 'ORDER_LOCKED' && e.extra.earliest_editable_date === D2);
  assert.throws(() => addOneTime(w.ctx, w.ids.alice, { product_id: w.ids.curd, qty: 1, date: D1 }), (e) => e.code === 'ORDER_LOCKED');

  const demand = demandFor(w.ctx, D1);
  assert.equal(demand.locked, true);
  assert.equal(demand.rows[0].qty, 2);

  // Quantity change and pause are accepted but start from the day after tomorrow, and say so.
  const qty = changeQuantity(w.ctx, w.ids.alice, aliceSub, 5);
  assert.equal(qty.applied_from, D2);
  assert.match(qty.message, /locked/i);
  const pause = pauseRange(w.ctx, w.ids.alice, aliceSub, D1, addDays(D, 5));
  assert.equal(pause.applied_from, D2);
  assert.equal(pause.adjusted, true);

  // Tomorrow is still delivered, with the old quantity.
  assert.equal(demandFor(w.ctx, D1).rows[0].qty, 2);
  assert.equal(demandFor(w.ctx, D2).rows.length, 0); // paused from D2
});

test('a new subscription created after the cutoff starts the day after tomorrow', () => {
  const w = makeWorld();
  w.db.run("UPDATE users SET address = '1 Park Road', name = 'Alice' WHERE id = ?", w.ids.alice);
  w.at(D, '20:30');
  const r = createSubscription(w.ctx, w.ids.alice, { product_id: w.ids.milk, qty: 1, frequency: 'daily', start_date: D1 });
  assert.equal(r.start_date, D2);
  assert.equal(r.adjusted, true);
  w.at(D, '10:00');
  const r2 = createSubscription(w.ctx, w.ids.alice, { product_id: w.ids.milk, qty: 1, frequency: 'weekdays', weekdays: [1, 2], start_date: D1 });
  assert.equal(r2.start_date, D1);
});

test('a one-time add-on for tomorrow creates a stop even without a subscription', () => {
  const w = makeWorld();
  w.at(D, '18:00');
  addOneTime(w.ctx, w.ids.bob, { product_id: w.ids.curd, qty: 1 });
  assert.equal(demandFor(w.ctx, D1).rows[0].name, 'Curd');
  w.at(D1, '05:00');
  assert.equal(riderRoute(w.ctx, w.ids.rider, D1).stops.length, 1);
});

/* ---------- Rider lockout and offline sync ---------- */

test('7:00 AM lockout: open stops become "missed delivery window", nobody is charged, riders cannot mark Delivered', () => {
  const w = makeWorld();
  w.fund(w.ids.alice, 50_000);
  w.subscribe(w.ids.alice, w.ids.milk, 1, D1);
  w.at(D1, '06:59');
  materialize(w.ctx, D1);
  const stop = w.db.get('SELECT id FROM deliveries WHERE date = ?', D1);

  w.at(D1, '07:00');
  assert.equal(sweepLockout(w.ctx), 1);
  const row = w.db.get('SELECT * FROM deliveries WHERE id = ?', stop.id);
  assert.equal(row.status, 'not_delivered');
  assert.equal(row.reason, 'missed_window');
  assert.equal(w.balance(w.ids.alice), 50_000);
  assert.equal(w.db.get("SELECT COUNT(*) AS n FROM notifications WHERE user_id = ? AND type = 'not_delivered'", w.ids.alice).n, 1);

  const attempt = completeDelivery(w.ctx, { deliveryId: stop.id, riderId: w.ids.rider, outcome: 'delivered', proof: gps(w.ctx) });
  assert.equal(attempt.rejected, true);
  assert.equal(attempt.code, 'MISSED_WINDOW');
  assert.equal(w.balance(w.ids.alice), 50_000);
});

test('lockout is enforced by the server clock: a rider hitting the API at 07:00 is refused even if their phone says 06:00', () => {
  const w = makeWorld();
  w.subscribe(w.ids.alice, w.ids.milk, 1, D1);
  w.at(D1, '05:00');
  materialize(w.ctx, D1);
  const stop = w.db.get('SELECT id FROM deliveries WHERE date = ?', D1);
  w.at(D1, '07:00');
  const [res] = processRiderActions(w.ctx, w.ids.rider, [{
    client_action_id: 'a1', delivery_id: stop.id, outcome: 'delivered', proof: gps(w.ctx),
    device_ms: Date.now(), anchor_token: 'not-a-real-token', elapsed_ms: 0, anchor_device_ms: Date.now(),
  }]);
  assert.equal(res.status, 'rejected');
  assert.equal(res.code, 'MISSED_WINDOW');
});

test('offline delivery at 6:55 synced at 7:20 is accepted via the signed anchor, charged once, and a replay changes nothing', () => {
  const w = makeWorld();
  w.fund(w.ids.alice, 50_000);
  w.subscribe(w.ids.alice, w.ids.milk, 1, D1);
  w.at(D1, '06:00');
  materialize(w.ctx, D1);
  const stop = w.db.get('SELECT id FROM deliveries WHERE date = ?', D1);
  const anchor = issueTimeAnchor(w.ctx, w.ids.rider); // rider's last sync, 06:00
  const anchorDeviceMs = 5_000_000;

  // Rider goes offline, delivers at 06:55 (monotonic 55 min later), phone syncs at 07:20.
  const actionAt = w.ctx.now() + 55 * 60_000;
  w.at(D1, '07:20');
  const action = {
    client_action_id: 'offline-1', delivery_id: stop.id, outcome: 'delivered',
    proof: { type: 'gps', lat: 12.9, lng: 77.6, gps_ms: actionAt }, anchor_token: anchor,
    anchor_device_ms: anchorDeviceMs, device_ms: anchorDeviceMs + 55 * 60_000, elapsed_ms: 55 * 60_000,
  };
  sweepLockout(w.ctx); // the 07:00 sweep has already marked it missed
  assert.equal(w.db.get('SELECT status FROM deliveries WHERE id = ?', stop.id).status, 'not_delivered');

  const [first] = processRiderActions(w.ctx, w.ids.rider, [action]);
  assert.equal(first.status, 'applied');
  const row = w.db.get('SELECT * FROM deliveries WHERE id = ?', stop.id);
  assert.equal(row.status, 'delivered');
  assert.equal(row.flagged_late, 1);
  assert.equal(w.balance(w.ids.alice), 50_000 - 6000);

  const [replay] = processRiderActions(w.ctx, w.ids.rider, [action]);
  assert.equal(replay.status, 'duplicate');
  assert.equal(w.balance(w.ids.alice), 50_000 - 6000);
  assert.equal(w.db.get("SELECT COUNT(*) AS n FROM wallet_txns WHERE type = 'delivery'").n, 1);
});

test('offline claim is refused when the phone clock was wound back or the time lands after the lockout', () => {
  const w = makeWorld();
  w.subscribe(w.ids.alice, w.ids.milk, 1, D1);
  w.subscribe(w.ids.bob, w.ids.milk, 1, D1);
  w.at(D1, '06:00');
  materialize(w.ctx, D1);
  const [s1, s2] = w.db.all('SELECT id FROM deliveries WHERE date = ? ORDER BY seq', D1);
  const anchor = issueTimeAnchor(w.ctx, w.ids.rider);
  w.at(D1, '07:20');
  const base = { outcome: 'delivered', anchor_token: anchor, anchor_device_ms: 1_000, proof: gps(w.ctx) };

  const [wound] = processRiderActions(w.ctx, w.ids.rider, [{ ...base, client_action_id: 'w1', delivery_id: s1.id, elapsed_ms: 55 * 60_000, device_ms: 1_000 - 3600_000 }]);
  assert.equal(wound.status, 'rejected');
  const [late] = processRiderActions(w.ctx, w.ids.rider, [{ ...base, client_action_id: 'w2', delivery_id: s2.id, elapsed_ms: 80 * 60_000, device_ms: 1_000 + 80 * 60_000 }]);
  assert.equal(late.status, 'rejected');
  assert.equal(w.db.get("SELECT COUNT(*) AS n FROM wallet_txns WHERE type = 'delivery'").n, 0);
});

test('a rider can only touch their own stops, and delivered needs proof', () => {
  const w = makeWorld();
  w.subscribe(w.ids.alice, w.ids.milk, 1, D1);
  w.at(D1, '05:00');
  materialize(w.ctx, D1);
  const stop = w.db.get('SELECT id FROM deliveries WHERE date = ?', D1);
  assert.throws(() => completeDelivery(w.ctx, { deliveryId: stop.id, riderId: w.ids.rider2, outcome: 'delivered', proof: gps(w.ctx) }), (e) => e.status === 403);
  assert.throws(() => completeDelivery(w.ctx, { deliveryId: stop.id, riderId: w.ids.rider, outcome: 'delivered' }), (e) => e.code === 'PROOF_REQUIRED');
  assert.throws(() => completeDelivery(w.ctx, { deliveryId: stop.id, riderId: w.ids.rider, outcome: 'not_delivered', reason: 'bored' }), /reason/i);
  const nd = completeDelivery(w.ctx, { deliveryId: stop.id, riderId: w.ids.rider, outcome: 'not_delivered', reason: 'gate_locked' });
  assert.equal(nd.delivery.status, 'not_delivered');
  assert.equal(w.balance(w.ids.alice), 0); // not delivered: not charged
});

/* ---------- Offers ---------- */

test('offers: intro price limited per customer, best single offer, and savings appear as their own wallet line', () => {
  const w = makeWorld();
  w.fund(w.ids.alice, 100_000);
  const intro = w.offer({ type: 'intro_price', value: 100, category: 'milk', new_customers_only: true, limit: 2 });
  w.subscribe(w.ids.alice, w.ids.milk, 1, D1);

  deliverAll(w, D1, '06:00');
  deliverAll(w, D2, '06:00');
  deliverAll(w, addDays(D, 3), '06:00');
  const rows = w.db.all('SELECT date, amount_paise, discount_paise FROM deliveries WHERE user_id = ? ORDER BY date', w.ids.alice);
  assert.deepEqual(rows.map((r) => r.discount_paise), [5900, 5900, 0]); // third delivery: limit of 2 reached
  assert.equal(w.balance(w.ids.alice), 100_000 - 100 - 100 - 6000);
  assert.equal(w.db.get("SELECT COUNT(*) AS n FROM wallet_txns WHERE type = 'offer'").n, 2);
  assert.equal(w.db.get('SELECT COUNT(*) AS n FROM offer_redemptions WHERE offer_id = ?', intro).n, 2);
});

test('offers: a second account at the same address cannot claim a new-customer offer again', () => {
  const w = makeWorld();
  w.offer({ type: 'intro_price', value: 100, category: 'milk', new_customers_only: true, limit: 7 });
  const carol = Number(w.db.run("INSERT INTO users (phone, role, name, address, address_key, rider_id, route_seq, created_at) VALUES ('9000000003', 'consumer', 'Carol', '1 PARK ROAD indiranagar', '1parkroadindiranagar', ?, 3, ?)", w.ids.rider, w.ctx.now()).lastInsertRowid);
  w.fund(w.ids.alice, 50_000);
  w.fund(carol, 50_000);
  w.subscribe(w.ids.alice, w.ids.milk, 1, D1);
  w.subscribe(carol, w.ids.milk, 1, D1);
  deliverAll(w, D1, '06:00');
  const disc = (id) => w.db.get('SELECT discount_paise AS d FROM deliveries WHERE user_id = ? AND date = ?', id, D1).d;
  assert.equal(disc(w.ids.alice), 5900);
  assert.equal(disc(carol), 0);
});

test('offers: an offer that is switched off or expired gives nothing', () => {
  const w = makeWorld();
  w.fund(w.ids.alice, 50_000);
  const id = w.offer({ type: 'percent_off', value: 50, category: 'milk', limit: 5 });
  w.subscribe(w.ids.alice, w.ids.milk, 1, D1);
  w.db.run('UPDATE offers SET active = 0 WHERE id = ?', id);
  deliverAll(w, D1, '06:00');
  assert.equal(w.db.get('SELECT discount_paise AS d FROM deliveries WHERE date = ?', D1).d, 0);
});

/* ---------- Payments ---------- */

test('payments: verify credits once however often it is called, and rejects a bad signature', async () => {
  const w = makeWorld();
  const user = w.db.get('SELECT * FROM users WHERE id = ?', w.ids.alice);
  const order = await createRechargeOrder(w.ctx, user, 50_000);
  assert.equal(order.mode, 'mock');
  const pay = mockPay(w.ctx, user, order.order_id);
  const args = { orderId: pay.razorpay_order_id, paymentId: pay.razorpay_payment_id, signature: pay.razorpay_signature };

  assert.throws(() => verifyAndCredit(w.ctx, user, { ...args, signature: 'deadbeef' }), (e) => e.code === 'BAD_SIGNATURE');
  assert.equal(w.balance(w.ids.alice), 0);
  const first = verifyAndCredit(w.ctx, user, args);
  const second = verifyAndCredit(w.ctx, user, args);
  assert.equal(first.credited, true);
  assert.equal(second.duplicate, true);
  assert.equal(w.balance(w.ids.alice), 50_000);
  // The same payment cannot be replayed against a different order.
  const order2 = await createRechargeOrder(w.ctx, user, 20_000);
  assert.throws(() => creditPaidOrder(w.ctx, { orderId: order2.order_id, paymentId: args.paymentId }));
  assert.equal(w.balance(w.ids.alice), 50_000);
});

test('payments: the recharge bonus is decided on the server, shown in the quote, and limited per customer', async () => {
  const w = makeWorld();
  w.offer({ type: 'recharge_bonus', value: 10_000, min_amount_paise: 200_000, limit: 1 });
  const user = w.db.get('SELECT * FROM users WHERE id = ?', w.ids.alice);

  const small = await createRechargeOrder(w.ctx, user, 150_000);
  assert.equal(small.bonus_paise, 0);
  const big = await createRechargeOrder(w.ctx, user, 200_000);
  assert.equal(big.bonus_paise, 10_000); // visible before paying

  const pay = mockPay(w.ctx, user, big.order_id);
  verifyAndCredit(w.ctx, user, { orderId: big.order_id, paymentId: pay.razorpay_payment_id, signature: pay.razorpay_signature });
  assert.equal(w.balance(w.ids.alice), 210_000);
  assert.equal(w.db.get("SELECT COUNT(*) AS n FROM wallet_txns WHERE type = 'bonus'").n, 1);

  const second = await createRechargeOrder(w.ctx, user, 200_000);
  assert.equal(second.bonus_paise, 0); // limit of 1 per customer used up
  const pay2 = mockPay(w.ctx, user, second.order_id);
  verifyAndCredit(w.ctx, user, { orderId: second.order_id, paymentId: pay2.razorpay_payment_id, signature: pay2.razorpay_signature });
  assert.equal(w.balance(w.ids.alice), 410_000);
});

test('payments: webhook verifies its signature and a repeated webhook never credits twice', async () => {
  const w = makeWorld({ razorpay: { keyId: '', keySecret: '', webhookSecret: 'whsec', mockSecret: 'mock-gateway-secret' } });
  const user = w.db.get('SELECT * FROM users WHERE id = ?', w.ids.alice);
  const order = await createRechargeOrder(w.ctx, user, 30_000);
  const body = JSON.stringify({ event: 'payment.captured', payload: { payment: { entity: { id: 'pay_wh_1', order_id: order.order_id, amount: 30_000 } } } });
  const sig = crypto.createHmac('sha256', 'whsec').update(body).digest('hex');

  assert.throws(() => handleWebhook(w.ctx, body, 'bad'), (e) => e.code === 'BAD_SIGNATURE');
  assert.equal(handleWebhook(w.ctx, body, sig).credited, true);
  assert.equal(handleWebhook(w.ctx, body, sig).credited, false);
  assert.equal(w.balance(w.ids.alice), 30_000);

  // Webhook then the app's own verify call (and the other way round) still credit once.
  const pay = { orderId: order.order_id, paymentId: 'pay_wh_1', signature: crypto.createHmac('sha256', 'mock-gateway-secret').update(`${order.order_id}|pay_wh_1`).digest('hex') };
  assert.equal(verifyAndCredit(w.ctx, user, pay).duplicate, true);
  assert.equal(w.balance(w.ids.alice), 30_000);

  const wrongAmount = JSON.stringify({ event: 'payment.captured', payload: { payment: { entity: { id: 'pay_wh_2', order_id: order.order_id, amount: 1 } } } });
  assert.throws(() => handleWebhook(w.ctx, wrongAmount, crypto.createHmac('sha256', 'whsec').update(wrongAmount).digest('hex')));
});

/* ---------- Streaks and milestone rewards ---------- */

test('streak milestones: reaching 7 days pays the reward once, never twice', () => {
  const w = makeWorld();
  w.fund(w.ids.alice, 500_000);
  w.subscribe(w.ids.alice, w.ids.milk, 1, D1);
  for (let i = 1; i <= 7; i += 1) deliverAll(w, addDays(D, i), '06:00');
  assert.equal(streakFor(w.db, w.ids.alice), 7);
  const rewards = () => w.db.all("SELECT * FROM wallet_txns WHERE type = 'reward'");
  assert.equal(rewards().length, 1);
  assert.equal(rewards()[0].amount_paise, 2000);

  evaluateMilestones(w.ctx, w.ids.alice);
  evaluateMilestones(w.ctx, w.ids.alice);
  assert.equal(rewards().length, 1);
  deliverAll(w, addDays(D, 8), '06:00');
  assert.equal(rewards().length, 1);
});

test('a vacation pause freezes the streak instead of breaking it', () => {
  const w = makeWorld();
  w.fund(w.ids.alice, 500_000);
  const sub = w.subscribe(w.ids.alice, w.ids.milk, 1, D1);
  for (let i = 1; i <= 3; i += 1) deliverAll(w, addDays(D, i), '06:00');
  w.at(D, '10:00');
  // A pause over days 4 and 5 (applied the way a customer would, before the cutoff).
  w.db.run('INSERT INTO sub_pauses (subscription_id, from_date, to_date, created_at) VALUES (?, ?, ?, ?)', sub, addDays(D, 4), addDays(D, 5), w.ctx.now());
  for (let i = 4; i <= 5; i += 1) {
    w.at(addDays(D, i), '05:00');
    materialize(w.ctx, addDays(D, i));
  }
  assert.equal(w.db.get('SELECT COUNT(*) AS n FROM deliveries WHERE date IN (?, ?)', addDays(D, 4), addDays(D, 5)).n, 0);
  assert.equal(streakFor(w.db, w.ids.alice), 3); // frozen, not reset
  for (let i = 6; i <= 9; i += 1) deliverAll(w, addDays(D, i), '06:00');
  assert.equal(streakFor(w.db, w.ids.alice), 7); // pause days neither counted nor penalised
});

import { Router } from 'express';
import { razorpayMode } from '../config.js';
import { badRequest, notFound } from '../errors.js';
import { requireRole, wrap } from '../http.js';
import { istDate } from '../time.js';
import { createComplaint, listComplaintsFor } from '../services/complaints.js';
import { calendar, profileSummary, statement, walletStatus } from '../services/customer.js';
import { listNotifications, markAllRead } from '../services/notifications.js';
import { offersForCustomer, quoteRecharge } from '../services/offersService.js';
import { createRechargeOrder, mockPay, verifyAndCredit } from '../services/payments.js';
import { presentProduct } from '../services/admin.js';
import { badgesFor, streakFor } from '../services/rewards.js';
import {
  addOneTime, cancelSubscription, changeQuantity, createSubscription, editWindow, listSubscriptions,
  pauseRange, removeAddon, removePause, skipDay, unskipDay, upcomingAddons,
} from '../services/subscriptions.js';
import { listTxns } from '../services/wallet.js';

const normalizeAddress = (a) => String(a || '').toLowerCase().replace(/[^a-z0-9]/g, '');

export function consumerRoutes(ctx) {
  const r = Router();
  const { db } = ctx;
  r.use(requireRole(ctx, 'consumer'));

  r.get('/me', (req, res) => res.json(profileSummary(ctx, req.user)));

  r.put('/me', (req, res) => {
    const { name, address, lat, lng, instructions } = req.body || {};
    if (!name || String(name).trim().length < 2 || String(name).length > 60) throw badRequest('Please enter your name.');
    if (!address || String(address).trim().length < 6 || String(address).length > 200) throw badRequest('Please enter your full delivery address.');
    const latN = lat === undefined || lat === null || lat === '' ? null : Number(lat);
    const lngN = lng === undefined || lng === null || lng === '' ? null : Number(lng);
    if ((latN !== null && !Number.isFinite(latN)) || (lngN !== null && !Number.isFinite(lngN))) throw badRequest('Location is not valid.');
    db.run(
      'UPDATE users SET name = ?, address = ?, address_key = ?, lat = ?, lng = ?, instructions = ? WHERE id = ?',
      String(name).trim(), String(address).trim(), normalizeAddress(address), latN, lngN, String(instructions || '').slice(0, 200), req.user.id,
    );
    res.json(profileSummary(ctx, db.get('SELECT * FROM users WHERE id = ?', req.user.id)));
  });

  r.get('/products', (_req, res) => {
    res.json({ products: db.all('SELECT * FROM products WHERE active = 1 ORDER BY category, name').map(presentProduct) });
  });

  /* Subscriptions */
  r.get('/subscriptions', (req, res) => {
    res.json({
      edit_window: editWindow(ctx),
      subscriptions: listSubscriptions(ctx, req.user.id),
      addons: upcomingAddons(db, req.user.id, istDate(ctx.now())),
    });
  });
  r.post('/subscriptions', (req, res) => res.status(201).json(createSubscription(ctx, req.user.id, req.body || {})));
  r.patch('/subscriptions/:id/quantity', (req, res) => res.json(changeQuantity(ctx, req.user.id, Number(req.params.id), req.body?.qty)));
  r.post('/subscriptions/:id/skip', (req, res) => res.json(skipDay(ctx, req.user.id, Number(req.params.id), req.body?.date)));
  r.delete('/subscriptions/:id/skip/:date', (req, res) => res.json(unskipDay(ctx, req.user.id, Number(req.params.id), req.params.date)));
  r.post('/subscriptions/:id/pause', (req, res) => res.status(201).json(pauseRange(ctx, req.user.id, Number(req.params.id), req.body?.from, req.body?.to)));
  r.delete('/subscriptions/:id/pause/:pauseId', (req, res) => res.json(removePause(ctx, req.user.id, Number(req.params.id), Number(req.params.pauseId))));
  r.delete('/subscriptions/:id', (req, res) => res.json(cancelSubscription(ctx, req.user.id, Number(req.params.id))));

  /* One-time add-ons */
  r.post('/addons', (req, res) => res.status(201).json(addOneTime(ctx, req.user.id, req.body || {})));
  r.delete('/addons/:id', (req, res) => {
    removeAddon(ctx, req.user.id, Number(req.params.id));
    res.json({ ok: true });
  });

  /* Wallet */
  r.get('/wallet', (req, res) => {
    const beforeId = req.query.before ? Number(req.query.before) : null;
    res.json({ ...walletStatus(ctx, req.user.id), transactions: listTxns(db, req.user.id, { limit: 50, beforeId }) });
  });

  // Shows the saving *before* the customer pays.
  r.post('/wallet/recharge/quote', (req, res) => {
    const amount = Number(req.body?.amount_paise);
    if (!Number.isInteger(amount) || amount <= 0) throw badRequest('Enter an amount.');
    const q = quoteRecharge(ctx, req.user.id, amount);
    res.json({
      amount_paise: amount,
      bonus_paise: q.best ? q.best.discount : 0,
      offer_name: q.best ? q.best.offer.name : null,
      total_credit_paise: amount + (q.best ? q.best.discount : 0),
      other_offers: q.all.filter((a) => !q.best || a.offer.id !== q.best.offer.id).map((a) => ({ name: a.offer.name, eligible: a.eligible, shortfall_paise: a.shortfall_paise, bonus_paise: a.offer.value })),
    });
  });
  r.post('/wallet/recharge/order', wrap(async (req, res) => {
    res.status(201).json(await createRechargeOrder(ctx, req.user, Number(req.body?.amount_paise)));
  }));
  r.post('/wallet/recharge/verify', (req, res) => {
    const b = req.body || {};
    const result = verifyAndCredit(ctx, req.user, { orderId: b.razorpay_order_id, paymentId: b.razorpay_payment_id, signature: b.razorpay_signature });
    res.json({ credited: result.credited, duplicate: result.duplicate, bonus_paise: result.bonus_paise ?? 0, ...walletStatus(ctx, req.user.id) });
  });
  r.post('/wallet/recharge/mock-pay', (req, res) => {
    const orderId = String(req.body?.razorpay_order_id || '');
    if (!db.get('SELECT 1 FROM payments WHERE razorpay_order_id = ? AND user_id = ?', orderId, req.user.id)) throw notFound('Unknown payment order.');
    res.json(mockPay(ctx, req.user, orderId));
  });
  r.get('/payments/mode', (_req, res) => res.json({ mode: razorpayMode(ctx.config) }));

  /* Calendar, statement, offers, rewards */
  r.get('/calendar', (req, res) => res.json({ month: req.query.month, days: calendar(ctx, req.user.id, String(req.query.month || istDate(ctx.now()).slice(0, 7))) }));
  r.get('/statement', (req, res) => res.json(statement(ctx, req.user.id, String(req.query.month || istDate(ctx.now()).slice(0, 7)))));
  r.get('/offers', (req, res) => res.json({ offers: offersForCustomer(ctx, req.user.id) }));
  r.get('/rewards', (req, res) => {
    const streak = streakFor(db, req.user.id);
    res.json({ streak, badges: badgesFor(db, req.user.id, streak) });
  });

  /* Notifications and complaints */
  r.get('/notifications', (req, res) => res.json({ notifications: listNotifications(db, req.user.id) }));
  r.post('/notifications/read', (req, res) => {
    markAllRead(ctx, req.user.id);
    res.json({ ok: true });
  });
  r.post('/complaints', (req, res) => res.status(201).json(createComplaint(ctx, req.user.id, req.body || {})));
  r.get('/complaints', (req, res) => {
    res.json({ complaints: listComplaintsFor(db, req.user.id).map((c) => ({ ...c, photo_url: c.photo_path ? `/uploads/${c.photo_path}` : null })) });
  });

  return r;
}

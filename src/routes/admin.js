import { Router } from 'express';
import { badRequest } from '../errors.js';
import { requireRole } from '../http.js';
import { addDays, formatIstDateTime, isValidDate, istDate, istInstant, isValidTime } from '../time.js';
import { earliestEditableDate } from '../domain/cutoff.js';
import {
  adjustWallet, assignRoute, createProduct, createRider, defaultReportRange, listCustomers, listProducts, listRiders,
  reports, todayStatus, unassignCustomer, updateProduct,
} from '../services/admin.js';
import { listComplaintQueue, resolveComplaint } from '../services/complaints.js';
import { leaderboard, sweepLockout } from '../services/delivery.js';
import { createOffer, listOffers, offerStats, updateOffer } from '../services/offersService.js';
import { demandFor, materializeDueDates } from '../services/orders.js';
import { resetDay } from '../services/dev.js';
import { getSettings, updateSettings } from '../services/settings.js';

export function adminRoutes(ctx) {
  const r = Router();
  const { db } = ctx;
  r.use(requireRole(ctx, 'admin'));

  const dateParam = (value, fallback) => {
    const d = value ? String(value) : fallback;
    if (!isValidDate(d)) throw badRequest('Date must be YYYY-MM-DD.');
    return d;
  };

  /* Products */
  r.get('/products', (_req, res) => res.json({ products: listProducts(db) }));
  r.post('/products', (req, res) => res.status(201).json(createProduct(ctx, req.body || {})));
  r.patch('/products/:id', (req, res) => res.json(updateProduct(ctx, Number(req.params.id), req.body || {})));

  /* Customers */
  r.get('/customers', (_req, res) => res.json({ customers: listCustomers(db) }));
  r.post('/customers/:id/wallet', (req, res) => {
    const b = req.body || {};
    res.json(adjustWallet(ctx, Number(req.params.id), { type: b.type, amountPaise: b.amount_paise, reason: b.reason, key: b.key, adminName: req.user.name }));
  });
  r.post('/customers/:id/unassign', (req, res) => {
    unassignCustomer(ctx, Number(req.params.id));
    res.json({ ok: true });
  });

  /* Riders */
  r.get('/riders', (_req, res) => res.json({ riders: listRiders(db) }));
  r.post('/riders', (req, res) => res.status(201).json(createRider(ctx, req.body || {})));
  r.put('/riders/:id/route', (req, res) => {
    assignRoute(ctx, Number(req.params.id), req.body?.customer_ids);
    res.json({ ok: true });
  });
  r.get('/leaderboard', (_req, res) => res.json({ riders: leaderboard(ctx) }));

  /* Demand sheet (live before the cutoff, frozen after) */
  r.get('/demand', (req, res) => {
    materializeDueDates(ctx);
    const date = dateParam(req.query.date, addDays(istDate(ctx.now()), 1));
    const demand = demandFor(ctx, date);
    if (req.query.format === 'csv') {
      const lines = ['Product,Unit,Quantity', ...demand.rows.map((x) => `"${x.name.replace(/"/g, '""')}","${x.unit}",${x.qty}`)];
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="demand-${date}.csv"`);
      return res.send(`${lines.join('\n')}\n`);
    }
    return res.json(demand);
  });

  /* Today's delivery status */
  r.get('/status', (req, res) => res.json(todayStatus(ctx, dateParam(req.query.date, istDate(ctx.now())))));

  /* Offers */
  r.get('/offers', (_req, res) => res.json({ offers: offerStats(db) }));
  r.post('/offers', (req, res) => res.status(201).json(createOffer(ctx, req.body || {})));
  r.patch('/offers/:id', (req, res) => res.json(updateOffer(ctx, Number(req.params.id), req.body || {})));

  /* Complaints */
  r.get('/complaints', (req, res) => {
    res.json({ complaints: listComplaintQueue(db, req.query.status ? String(req.query.status) : null).map((c) => ({ ...c, photo_url: c.photo_path ? `/uploads/${c.photo_path}` : null })) });
  });
  r.post('/complaints/:id/resolve', (req, res) => {
    const c = resolveComplaint(ctx, Number(req.params.id), { note: req.body?.note, refundPaise: req.body?.refund_paise });
    res.json(c);
  });

  /* Reports */
  r.get('/reports', (req, res) => {
    const def = defaultReportRange(ctx);
    const from = dateParam(req.query.from, def.from);
    const to = dateParam(req.query.to, def.to);
    if (to < from || (new Date(to) - new Date(from)) / 86_400_000 > 92) throw badRequest('Pick a range of up to 92 days.');
    res.json(reports(db, from, to));
  });

  /* Settings */
  r.get('/settings', (_req, res) => res.json({ ...getSettings(db), earliest_editable_date: earliestEditableDate(ctx.now(), getSettings(db).cutoffTime) }));
  r.put('/settings', (req, res) => {
    const b = req.body || {};
    if (b.cutoffTime !== undefined && !isValidTime(b.cutoffTime)) throw badRequest('Cutoff time must look like 20:00.');
    res.json(updateSettings(db, b));
  });

  /* Time machine for demos (only when DEV_TOOLS is on) */
  r.get('/dev/clock', (_req, res) => {
    res.json({ enabled: ctx.config.devTools, now: ctx.now(), now_ist: formatIstDateTime(ctx.now()), shifted: ctx.clock.isShifted() });
  });
  r.post('/dev/clock', (req, res) => {
    if (!ctx.config.devTools) throw badRequest('Dev tools are switched off on this server.', 'DEV_TOOLS_OFF');
    const b = req.body || {};
    if (b.reset) ctx.clock.reset();
    else {
      if (!isValidDate(b.ist_date) || !isValidTime(b.ist_time)) throw badRequest('Send ist_date (YYYY-MM-DD) and ist_time (HH:MM), or reset: true.');
      ctx.clock.setTo(istInstant(b.ist_date, b.ist_time));
    }
    sweepLockout(ctx);
    materializeDueDates(ctx);
    res.json({ now: ctx.now(), now_ist: formatIstDateTime(ctx.now()), shifted: ctx.clock.isShifted() });
  });

  r.post('/dev/reset-day', (req, res) => {
    if (!ctx.config.devTools) throw badRequest('Dev tools are switched off on this server.', 'DEV_TOOLS_OFF');
    const date = dateParam(req.body?.date, istDate(ctx.now()));
    res.json(resetDay(ctx, date));
  });

  return r;
}

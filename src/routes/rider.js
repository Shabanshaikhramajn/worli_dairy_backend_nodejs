import { Router } from 'express';
import { badRequest } from '../errors.js';
import { requireRole } from '../http.js';
import { istDate } from '../time.js';
import { issueTimeAnchor, leaderboard, processRiderActions, reorderRoute, riderRoute, sweepLockout } from '../services/delivery.js';

export function riderRoutes(ctx) {
  const r = Router();
  r.use(requireRole(ctx, 'rider'));

  r.get('/route', (req, res) => {
    const date = req.query.date ? String(req.query.date) : istDate(ctx.now());
    res.json(riderRoute(ctx, req.user.id, date));
  });

  // Lightweight "what time is it" call: refreshes the signed time anchor without loading the whole route.
  r.get('/ping', (req, res) => {
    sweepLockout(ctx);
    res.json({ server_time: ctx.now(), time_anchor: issueTimeAnchor(ctx, req.user.id) });
  });

  r.post('/sync', (req, res) => {
    const actions = req.body?.actions;
    if (!Array.isArray(actions) || actions.length > 200) throw badRequest('Send up to 200 actions.');
    sweepLockout(ctx);
    const results = processRiderActions(ctx, req.user.id, actions);
    res.json({ results, server_time: ctx.now(), time_anchor: issueTimeAnchor(ctx, req.user.id) });
  });

  r.post('/route/order', (req, res) => {
    const date = req.body?.date ? String(req.body.date) : istDate(ctx.now());
    reorderRoute(ctx, req.user.id, date, req.body?.delivery_ids);
    res.json(riderRoute(ctx, req.user.id, date));
  });

  r.get('/leaderboard', (req, res) => {
    const rows = leaderboard(ctx);
    res.json({ riders: rows, me: rows.find((x) => x.rider_id === req.user.id) || null });
  });

  return r;
}

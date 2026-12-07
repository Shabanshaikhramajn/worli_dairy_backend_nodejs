import fs from 'node:fs';
import path from 'node:path';
import cors from 'cors';
import express from 'express';
import { loadConfig, razorpayMode } from './config.js';
import { createClock } from './clock.js';
import { Db } from './db.js';
import { errorHandler } from './http.js';
import { adminRoutes } from './routes/admin.js';
import { authRoutes } from './routes/auth.js';
import { consumerRoutes } from './routes/consumer.js';
import { riderRoutes } from './routes/rider.js';
import { handleWebhook } from './services/payments.js';
import { sweepLockout } from './services/delivery.js';
import { materializeDueDates } from './services/orders.js';
import { formatIstDateTime } from './time.js';

export function createContext({ config = loadConfig(), db = new Db(config.dbPath), clock = createClock() } = {}) {
  return { config, db, clock, now: () => clock.now() };
}

export function createApp(ctx) {
  const app = express();
  app.disable('x-powered-by');
  app.use(cors());

  // The webhook needs the exact raw bytes to check Razorpay's signature, so it is mounted before the JSON parser.
  app.post('/api/payments/webhook', express.raw({ type: '*/*', limit: '1mb' }), (req, res, next) => {
    try {
      res.json(handleWebhook(ctx, req.body.toString('utf8'), req.headers['x-razorpay-signature']));
    } catch (err) {
      next(err);
    }
  });

  app.use(express.json({ limit: '2mb' }));

  app.get('/api/health', (_req, res) => {
    res.json({ ok: true, now: ctx.now(), now_ist: formatIstDateTime(ctx.now()), clock_shifted: ctx.clock.isShifted(), payments: razorpayMode(ctx.config) });
  });
  app.use('/api/auth', authRoutes(ctx));
  app.use('/api/consumer', consumerRoutes(ctx));
  app.use('/api/rider', riderRoutes(ctx));
  app.use('/api/admin', adminRoutes(ctx));
  app.use('/api', (_req, res) => res.status(404).json({ error: { code: 'NOT_FOUND', message: 'No such endpoint.' } }));

  app.use('/uploads', express.static(ctx.config.uploadsDir));

  // The React admin panel is served by this same server when it has been built (one hosted service).
  const dist = ctx.config.adminDist;
  if (fs.existsSync(path.join(dist, 'index.html'))) {
    app.use('/admin', express.static(dist));
    app.get('/admin/*', (_req, res) => res.sendFile(path.join(dist, 'index.html')));
    app.get('/', (_req, res) => res.redirect('/admin/'));
  }

  app.use(errorHandler);
  return app;
}

/** Background housekeeping. Requests also do this lazily, so correctness never depends on the timer. */
export function startHousekeeping(ctx, everyMs = 20_000) {
  const tick = () => {
    try {
      sweepLockout(ctx);
      materializeDueDates(ctx);
    } catch (err) {
      console.error('housekeeping failed', err);
    }
  };
  tick();
  const timer = setInterval(tick, everyMs);
  timer.unref();
  return () => clearInterval(timer);
}

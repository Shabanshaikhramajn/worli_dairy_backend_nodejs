import jwt from 'jsonwebtoken';
import { RIDER_REASONS, NOT_DELIVERED_REASONS } from '../domain/constants.js';
import { decideDeliveryAttempt, lockoutInstant } from '../domain/lockout.js';
import { badRequest, forbidden, HttpError, notFound } from '../errors.js';
import { addDays, eachDate, istDate, istInstant } from '../time.js';
import { notify } from './notifications.js';
import { bestDeliveryOffer, recordRedemption } from './offersService.js';
import { deliveryItems, grossOf, materializeDueDates } from './orders.js';
import { evaluateMilestones } from './rewards.js';
import { getSettings } from './settings.js';
import { saveBase64Image } from './uploads.js';
import { balanceOf, postTxn } from './wallet.js';

/* ---------- Time anchors (see domain/lockout.js for how they are used) ---------- */

export function issueTimeAnchor(ctx, riderId) {
  return jwt.sign({ k: 'anchor', rid: riderId, st: ctx.now() }, ctx.config.jwtSecret, { noTimestamp: true });
}

function readTimeAnchor(ctx, token, riderId) {
  if (!token) return null;
  try {
    const p = jwt.verify(token, ctx.config.jwtSecret);
    return p.k === 'anchor' && p.rid === riderId ? p.st : null;
  } catch {
    return null;
  }
}

/* ---------- The 7 AM lockout ---------- */

function markMissedWindow(ctx, delivery) {
  const { db } = ctx;
  db.run(
    "UPDATE deliveries SET status = 'not_delivered', reason = 'missed_window', completed_at = ?, completed_by = 'system' WHERE id = ? AND status = 'pending'",
    ctx.now(), delivery.id,
  );
  notify(ctx, delivery.user_id, {
    type: 'not_delivered',
    title: "We couldn't deliver today",
    body: `Your ${delivery.date} delivery missed its morning window. You have not been charged.`,
  });
}

/**
 * After the lockout every stop that is still open becomes Not delivered ("missed delivery window") and
 * nobody is charged. Runs on a timer *and* at the start of every route/sync/admin request, so the answer is
 * right the instant anyone looks, even if the timer has not fired yet.
 */
export function sweepLockout(ctx) {
  const { db } = ctx;
  const settings = getSettings(db);
  const now = ctx.now();
  const open = db.all("SELECT id, user_id, date FROM deliveries WHERE status = 'pending' AND date <= ?", istDate(now));
  let swept = 0;
  db.tx(() => {
    for (const d of open) {
      if (lockoutInstant(d.date, settings.lockoutTime) <= now) {
        markMissedWindow(ctx, d);
        swept += 1;
      }
    }
  });
  return swept;
}

/* ---------- Completing a stop ---------- */

function presentDelivery(db, d) {
  return {
    id: d.id,
    date: d.date,
    status: d.status,
    reason: d.reason,
    reason_label: d.reason ? NOT_DELIVERED_REASONS[d.reason] ?? d.reason : null,
    amount_paise: d.amount_paise,
    discount_paise: d.discount_paise,
    flagged_late: Boolean(d.flagged_late),
    completed_at: d.completed_at,
    items: deliveryItems(db, d.id),
  };
}

function chargeDelivery(ctx, delivery) {
  const { db } = ctx;
  const items = deliveryItems(db, delivery.id);
  const gross = grossOf(items);
  const best = bestDeliveryOffer(ctx, delivery.user_id, delivery.date, items);
  const discount = best ? best.discount : 0;
  const net = gross - discount;
  const balanceBefore = balanceOf(db, delivery.user_id);
  const summary = items.map((i) => `${i.name} ×${i.qty}`).join(', ');
  if (gross > 0) {
    postTxn(ctx, {
      userId: delivery.user_id, amount: -gross, type: 'delivery', key: `delivery:${delivery.id}`,
      description: `Delivery ${delivery.date}: ${summary}`, refType: 'delivery', refId: String(delivery.id),
    });
  }
  if (best && discount > 0) {
    postTxn(ctx, {
      userId: delivery.user_id, amount: discount, type: 'offer', key: `delivery-offer:${delivery.id}`,
      description: `Offer: ${best.offer.name}`, refType: 'offer', refId: String(best.offer.id), meta: { offer_id: best.offer.id },
    });
    recordRedemption(ctx, { offerId: best.offer.id, userId: delivery.user_id, refType: 'delivery', refId: delivery.id, discountPaise: discount });
  }
  // A customer whose wallet could not cover the delivery still gets their milk, but it counts as a failed payment.
  const paymentFailed = balanceBefore < net ? 1 : 0;
  db.run('UPDATE deliveries SET amount_paise = ?, discount_paise = ?, payment_failed = ? WHERE id = ?', gross, discount, paymentFailed, delivery.id);
  return { gross, discount, net, paymentFailed };
}

function buildProof(ctx, proof) {
  if (!proof) return null;
  const out = { type: proof.type || (proof.photo_b64 ? 'photo' : 'gps') };
  if (Number.isFinite(proof.lat) && Number.isFinite(proof.lng)) {
    out.lat = proof.lat;
    out.lng = proof.lng;
  }
  if (Number.isFinite(proof.gps_ms)) out.gps_ms = proof.gps_ms;
  if (proof.photo_b64) out.photo = saveBase64Image(ctx, 'proofs', proof.photo_b64);
  return out.photo || (out.lat !== undefined && out.gps_ms !== undefined) ? out : null;
}

function readClaim(ctx, riderId, raw, proof) {
  if (!raw) return null;
  const anchorServerMs = readTimeAnchor(ctx, raw.anchor_token, riderId);
  if (anchorServerMs === null) return null;
  return {
    anchorServerMs,
    elapsedMs: Number(raw.elapsed_ms),
    deviceMs: Number(raw.device_ms),
    anchorDeviceMs: Number(raw.anchor_device_ms),
    gpsMs: proof && Number.isFinite(proof.gps_ms) ? proof.gps_ms : undefined,
  };
}

/**
 * Marks one stop Delivered / Not delivered. Safe to call twice with the same outcome: the second call
 * changes nothing and never charges again (the wallet key `delivery:<id>` is unique).
 * Returns {applied, duplicate, rejected, code, message, delivery} — a rejection is a normal result, not an
 * exception, so the "missed window" sweep it triggers is committed.
 */
export function completeDelivery(ctx, { deliveryId, riderId, outcome, reason, proof, empties = 0, claim: rawClaim }) {
  const { db } = ctx;
  const settings = getSettings(db);
  const now = ctx.now();

  if (!['delivered', 'not_delivered'].includes(outcome)) throw badRequest('Outcome must be delivered or not_delivered.');
  if (outcome === 'not_delivered' && !RIDER_REASONS.includes(reason)) throw badRequest('Pick a reason for not delivering.');

  const existing = db.get('SELECT * FROM deliveries WHERE id = ?', deliveryId);
  if (!existing) throw notFound('Stop not found.');
  if (existing.rider_id !== riderId) throw forbidden('This stop is on another rider’s route.');
  if (existing.date > istDate(now)) throw new HttpError(409, 'FUTURE_STOP', 'This stop is for a future day.');

  if (existing.status === outcome) {
    return { applied: false, duplicate: true, delivery: presentDelivery(db, existing) };
  }

  const sweptBySystem = existing.status === 'not_delivered' && existing.completed_by === 'system';
  if (existing.status !== 'pending' && !(sweptBySystem && outcome === 'delivered')) {
    return { applied: false, rejected: true, code: 'ALREADY_MARKED', message: 'This stop was already marked.', delivery: presentDelivery(db, existing) };
  }

  const builtProof = outcome === 'delivered' ? buildProof(ctx, proof) : null;
  if (outcome === 'delivered' && !builtProof) {
    throw badRequest('Proof of delivery needed: a photo, or GPS location with its time.', 'PROOF_REQUIRED');
  }

  const decision = decideDeliveryAttempt({
    nowMs: now,
    lockoutAtMs: lockoutInstant(existing.date, settings.lockoutTime),
    graceMs: settings.graceMs,
    claim: readClaim(ctx, riderId, rawClaim, proof),
  });

  if (!decision.accept) {
    sweepLockout(ctx);
    const fresh = db.get('SELECT * FROM deliveries WHERE id = ?', deliveryId);
    return { applied: false, rejected: true, code: 'MISSED_WINDOW', message: decision.detail, delivery: presentDelivery(db, fresh) };
  }

  return db.tx(() => {
    const actualAt = decision.late ? decision.estimatedMs : now;
    db.run(
      `UPDATE deliveries SET status = ?, reason = ?, completed_at = ?, completed_by = 'rider', actual_at = ?, proof_json = ?,
              flagged_late = ?, empties_collected = ? WHERE id = ?`,
      outcome, outcome === 'not_delivered' ? reason : null, now, actualAt, builtProof ? JSON.stringify(builtProof) : null,
      decision.late ? 1 : 0, Math.max(0, Math.floor(Number(empties) || 0)), deliveryId,
    );
    const updated = db.get('SELECT * FROM deliveries WHERE id = ?', deliveryId);
    if (outcome === 'delivered') {
      const bill = chargeDelivery(ctx, updated);
      evaluateMilestones(ctx, updated.user_id);
      notify(ctx, updated.user_id, {
        type: 'delivered', title: 'Delivered ✅',
        body: bill.discount > 0 ? `Your milk is at your door. You saved ₹${bill.discount / 100} with an offer.` : 'Your milk is at your door.',
      });
    } else {
      notify(ctx, updated.user_id, {
        type: 'not_delivered', title: 'Delivery not completed',
        body: `${NOT_DELIVERED_REASONS[reason]}. You have not been charged for today.`,
      });
    }
    return { applied: true, late: Boolean(decision.late), delivery: presentDelivery(db, db.get('SELECT * FROM deliveries WHERE id = ?', deliveryId)) };
  });
}

/**
 * Applies a batch of queued rider actions in order. Each action carries a client_action_id; one that has
 * been seen before returns its original result (status "duplicate") and changes nothing.
 */
export function processRiderActions(ctx, riderId, actions) {
  const { db } = ctx;
  const results = [];
  for (const a of actions) {
    const id = typeof a?.client_action_id === 'string' ? a.client_action_id : '';
    if (!id) {
      results.push({ client_action_id: id, status: 'rejected', code: 'BAD_REQUEST', message: 'client_action_id is required.' });
      continue;
    }
    const prev = db.get('SELECT response_json FROM client_actions WHERE client_action_id = ?', id);
    if (prev) {
      results.push({ ...JSON.parse(prev.response_json), status: 'duplicate' });
      continue;
    }
    let response;
    try {
      const r = completeDelivery(ctx, {
        deliveryId: Number(a.delivery_id),
        riderId,
        outcome: a.outcome,
        reason: a.reason,
        proof: a.proof,
        empties: a.empties_collected,
        claim: { anchor_token: a.anchor_token, elapsed_ms: a.elapsed_ms, device_ms: a.device_ms, anchor_device_ms: a.anchor_device_ms },
      });
      response = {
        client_action_id: id,
        status: r.rejected ? 'rejected' : r.duplicate ? 'duplicate' : 'applied',
        code: r.code, message: r.message, delivery_id: r.delivery.id, delivery_status: r.delivery.status, reason: r.delivery.reason,
      };
    } catch (err) {
      if (!(err instanceof HttpError)) throw err;
      response = { client_action_id: id, status: 'rejected', code: err.code, message: err.message, delivery_id: Number(a.delivery_id) || null };
    }
    db.run('INSERT OR IGNORE INTO client_actions (client_action_id, actor_id, response_json, created_at) VALUES (?, ?, ?, ?)', id, riderId, JSON.stringify(response), ctx.now());
    results.push(response);
  }
  return results;
}

/* ---------- Rider route ---------- */

export function bottlesDue(db, userId) {
  const out = db.get(
    `SELECT COALESCE(SUM(i.qty), 0) AS n FROM delivery_items i JOIN deliveries d ON d.id = i.delivery_id
      WHERE d.user_id = ? AND d.status = 'delivered' AND i.returnable = 1`,
    userId,
  ).n;
  const back = db.get("SELECT COALESCE(SUM(empties_collected), 0) AS n FROM deliveries WHERE user_id = ? AND status = 'delivered'", userId).n;
  return Math.max(0, out - back);
}

export function riderRoute(ctx, riderId, date) {
  const { db } = ctx;
  sweepLockout(ctx);
  materializeDueDates(ctx);
  const settings = getSettings(db);
  const rows = db.all(
    `SELECT d.*, u.name AS customer_name, u.address, u.lat, u.lng, u.instructions, u.phone
       FROM deliveries d JOIN users u ON u.id = d.user_id
      WHERE d.rider_id = ? AND d.date = ? ORDER BY d.seq, d.id`,
    riderId, date,
  );
  const stops = rows.map((d) => ({
    delivery_id: d.id,
    seq: d.seq,
    status: d.status,
    reason: d.reason,
    reason_label: d.reason ? NOT_DELIVERED_REASONS[d.reason] ?? d.reason : null,
    customer: { name: d.customer_name, address: d.address, lat: d.lat, lng: d.lng, phone: d.phone },
    instructions: d.instructions,
    items: deliveryItems(db, d.id),
    empties_due: bottlesDue(db, d.user_id),
    empties_collected: d.empties_collected,
  }));
  const totals = new Map();
  for (const s of stops) {
    if (s.status === 'not_delivered') continue;
    for (const i of s.items) {
      const t = totals.get(i.product_id) || { product_id: i.product_id, name: i.name, unit: i.unit, qty: 0 };
      t.qty += i.qty;
      totals.set(i.product_id, t);
    }
  }
  const done = stops.filter((s) => s.status !== 'pending').length;
  return {
    server_time: ctx.now(),
    time_anchor: issueTimeAnchor(ctx, riderId),
    date,
    lockout_at: lockoutInstant(date, settings.lockoutTime),
    lockout_time: settings.lockoutTime,
    load_summary: [...totals.values()].sort((a, b) => a.name.localeCompare(b.name)),
    progress: { total: stops.length, done, delivered: stops.filter((s) => s.status === 'delivered').length },
    stops,
  };
}

/** Lets a rider re-order their pending stops; the new order also becomes the default for future days. */
export function reorderRoute(ctx, riderId, date, orderedIds) {
  const { db } = ctx;
  if (!Array.isArray(orderedIds) || orderedIds.length === 0) throw badRequest('Send the stops in their new order.');
  db.tx(() => {
    const mine = db.all("SELECT id, user_id FROM deliveries WHERE rider_id = ? AND date = ? AND status = 'pending'", riderId, date);
    const byId = new Map(mine.map((d) => [d.id, d]));
    orderedIds.forEach((raw, index) => {
      const d = byId.get(Number(raw));
      if (!d) throw badRequest('Only your own pending stops can be re-ordered.');
      db.run('UPDATE deliveries SET seq = ? WHERE id = ?', index + 1, d.id);
      db.run('UPDATE users SET route_seq = ? WHERE id = ?', index + 1, d.user_id);
    });
  });
}

/**
 * Rider leaderboard: a route is "early" when every stop was handled and the last one finished at least
 * 15 minutes before the lockout. Streak = consecutive early days, newest first.
 */
export function leaderboard(ctx, days = 14) {
  const { db } = ctx;
  const settings = getSettings(db);
  const today = istDate(ctx.now());
  const dates = eachDate(addDays(today, -days), addDays(today, -1)).reverse(); // yesterday first
  const riders = db.all("SELECT id, name FROM users WHERE role = 'rider' AND active = 1 ORDER BY id");
  const buffer = 15 * 60_000;
  return riders
    .map((r) => {
      let streak = 0;
      let streakOpen = true;
      let early = 0;
      for (const date of dates) {
        const agg = db.get(
          `SELECT COUNT(*) AS total, SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END) AS open,
                  SUM(CASE WHEN completed_by = 'system' THEN 1 ELSE 0 END) AS swept, MAX(COALESCE(actual_at, completed_at)) AS last_at
             FROM deliveries WHERE rider_id = ? AND date = ?`,
          r.id, date,
        );
        if (!agg.total) continue;
        const isEarly = !agg.open && !agg.swept && agg.last_at !== null && agg.last_at <= istInstant(date, settings.lockoutTime) - buffer;
        if (isEarly) early += 1;
        if (streakOpen) {
          if (isEarly) streak += 1;
          else streakOpen = false;
        }
      }
      return { rider_id: r.id, name: r.name, streak, early_days: early, window_days: days };
    })
    .sort((a, b) => b.streak - a.streak || b.early_days - a.early_days);
}

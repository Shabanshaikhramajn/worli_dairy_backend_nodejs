import crypto from 'node:crypto';
import { razorpayMode } from '../config.js';
import { badRequest, conflict, HttpError, notFound } from '../errors.js';
import { notify } from './notifications.js';
import { quoteRecharge, recordRedemption } from './offersService.js';
import { postTxn } from './wallet.js';

/**
 * Wallet recharges.
 *   1. The app asks us to create an order — we call Razorpay from the server (the key secret never leaves it).
 *   2. The app opens Razorpay Checkout with the order id and gets back payment id + signature.
 *   3. The app sends those to /verify. We recompute the signature on the server and only then credit the wallet.
 *   4. Razorpay also calls our webhook. Both paths funnel into creditPaidOrder, which is idempotent.
 * With no Razorpay keys configured a clearly-labelled mock gateway stands in so the whole flow is demoable.
 */

const hmac = (secret, text) => crypto.createHmac('sha256', secret).update(text).digest('hex');

function safeEqual(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

function signingSecret(ctx) {
  return razorpayMode(ctx.config) === 'razorpay' ? ctx.config.razorpay.keySecret : ctx.config.razorpay.mockSecret;
}

export function verifyCheckoutSignature(ctx, orderId, paymentId, signature) {
  if (!orderId || !paymentId || !signature) return false;
  return safeEqual(hmac(signingSecret(ctx), `${orderId}|${paymentId}`), signature);
}

export async function createRechargeOrder(ctx, user, amountPaise) {
  const { limits } = ctx.config;
  if (!Number.isInteger(amountPaise) || amountPaise < limits.minRechargePaise || amountPaise > limits.maxRechargePaise) {
    throw badRequest(`Recharge between ₹${limits.minRechargePaise / 100} and ₹${limits.maxRechargePaise / 100}.`);
  }
  const mode = razorpayMode(ctx.config);
  let orderId;
  if (mode === 'razorpay') {
    const { keyId, keySecret } = ctx.config.razorpay;
    const res = await fetch('https://api.razorpay.com/v1/orders', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Basic ${Buffer.from(`${keyId}:${keySecret}`).toString('base64')}` },
      body: JSON.stringify({ amount: amountPaise, currency: 'INR', receipt: `wallet-${user.id}-${ctx.now()}`, notes: { user_id: String(user.id) } }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok || !body.id) throw new HttpError(502, 'GATEWAY_ERROR', body?.error?.description || 'Payment gateway error. Try again.');
    orderId = body.id;
  } else {
    orderId = `order_mock_${crypto.randomBytes(8).toString('hex')}`;
  }
  ctx.db.run(
    'INSERT INTO payments (user_id, razorpay_order_id, amount_paise, status, mode, created_at) VALUES (?, ?, ?, ?, ?, ?)',
    user.id, orderId, amountPaise, 'created', mode, ctx.now(),
  );
  const quote = quoteRecharge(ctx, user.id, amountPaise);
  return {
    mode,
    order_id: orderId,
    amount_paise: amountPaise,
    currency: 'INR',
    key_id: mode === 'razorpay' ? ctx.config.razorpay.keyId : null,
    bonus_paise: quote.best ? quote.best.discount : 0,
    offer_name: quote.best ? quote.best.offer.name : null,
  };
}

/**
 * Credits the wallet for a paid Razorpay order — at most once, however many times it is called
 * (client verify, webhook, retries). The payment row is flipped to paid and the wallet lines are posted in
 * one transaction, and both the payment id and the wallet keys are unique.
 */
export function creditPaidOrder(ctx, { orderId, paymentId, amountPaise }) {
  const { db } = ctx;
  return db.tx(() => {
    const payment = db.get('SELECT * FROM payments WHERE razorpay_order_id = ?', orderId);
    if (!payment) throw notFound('Unknown payment order.');
    if (amountPaise !== undefined && amountPaise !== payment.amount_paise) throw badRequest('Paid amount does not match the order.', 'AMOUNT_MISMATCH');
    if (payment.status === 'paid') {
      if (payment.razorpay_payment_id !== paymentId) throw conflict('This order was already paid with a different payment.');
      return { credited: false, duplicate: true, payment };
    }
    const other = db.get('SELECT 1 FROM payments WHERE razorpay_payment_id = ?', paymentId);
    if (other) throw conflict('That payment id was already used.');

    db.run("UPDATE payments SET status = 'paid', razorpay_payment_id = ?, paid_at = ? WHERE id = ?", paymentId, ctx.now(), payment.id);
    postTxn(ctx, {
      userId: payment.user_id, amount: payment.amount_paise, type: 'recharge', key: `recharge:${paymentId}`,
      description: `Wallet recharge via Razorpay${payment.mode === 'mock' ? ' (test)' : ''}`, refType: 'payment', refId: String(payment.id),
    });
    // Offer is decided now, on the server, from the stored order amount — never from anything the app sent.
    const quote = quoteRecharge(ctx, payment.user_id, payment.amount_paise);
    let bonus = 0;
    if (quote.best) {
      bonus = quote.best.discount;
      postTxn(ctx, {
        userId: payment.user_id, amount: bonus, type: 'bonus', key: `recharge-bonus:${paymentId}`,
        description: `Offer: ${quote.best.offer.name}`, refType: 'offer', refId: String(quote.best.offer.id), meta: { offer_id: quote.best.offer.id },
      });
      recordRedemption(ctx, { offerId: quote.best.offer.id, userId: payment.user_id, refType: 'recharge', refId: payment.id, discountPaise: bonus });
    }
    notify(ctx, payment.user_id, {
      type: 'recharge', title: 'Wallet recharged',
      body: `₹${payment.amount_paise / 100} added${bonus ? ` plus ₹${bonus / 100} bonus` : ''}.`,
    });
    return { credited: true, duplicate: false, bonus_paise: bonus, payment: db.get('SELECT * FROM payments WHERE id = ?', payment.id) };
  });
}

export function verifyAndCredit(ctx, user, { orderId, paymentId, signature }) {
  const payment = ctx.db.get('SELECT * FROM payments WHERE razorpay_order_id = ? AND user_id = ?', orderId, user.id);
  if (!payment) throw notFound('Unknown payment order.');
  if (!verifyCheckoutSignature(ctx, orderId, paymentId, signature)) {
    throw new HttpError(400, 'BAD_SIGNATURE', 'Payment signature could not be verified. You have not been charged by us.');
  }
  return creditPaidOrder(ctx, { orderId, paymentId });
}

/** Mock gateway "pay" button: only exists in mock mode. It signs exactly like Razorpay would. */
export function mockPay(ctx, user, orderId) {
  if (razorpayMode(ctx.config) !== 'mock') throw new HttpError(404, 'NOT_FOUND', 'Not found.');
  const paymentId = `pay_mock_${crypto.randomBytes(8).toString('hex')}`;
  const signature = hmac(ctx.config.razorpay.mockSecret, `${orderId}|${paymentId}`);
  return { razorpay_order_id: orderId, razorpay_payment_id: paymentId, razorpay_signature: signature };
}

/** Razorpay webhook: the signature is HMAC-SHA256 of the *raw* request body with the webhook secret. */
export function handleWebhook(ctx, rawBody, signature) {
  const secret = ctx.config.razorpay.webhookSecret;
  if (!secret) throw new HttpError(404, 'NOT_FOUND', 'Webhook is not configured.');
  if (!signature || !safeEqual(hmac(secret, rawBody), signature)) throw new HttpError(400, 'BAD_SIGNATURE', 'Invalid webhook signature.');
  const event = JSON.parse(rawBody);
  if (event.event !== 'payment.captured' && event.event !== 'order.paid') return { ignored: true };
  const payment = event.payload?.payment?.entity;
  if (!payment?.order_id || !payment?.id) return { ignored: true };
  const result = creditPaidOrder(ctx, { orderId: payment.order_id, paymentId: payment.id, amountPaise: payment.amount });
  return { ignored: false, credited: result.credited };
}

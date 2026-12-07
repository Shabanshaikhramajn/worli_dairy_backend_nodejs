import { badRequest, conflict, notFound } from '../errors.js';
import { isValidDate } from '../time.js';
import { notify } from './notifications.js';
import { saveBase64Image } from './uploads.js';
import { postTxn } from './wallet.js';

export function createComplaint(ctx, userId, input) {
  if (!['spoilt', 'leaked', 'missed', 'other'].includes(input.type)) throw badRequest('Choose a complaint type.');
  if (input.delivery_date && !isValidDate(input.delivery_date)) throw badRequest('Delivery date must be YYYY-MM-DD.');
  const photo = input.photo_b64 ? saveBase64Image(ctx, 'complaints', input.photo_b64) : null;
  const res = ctx.db.run(
    'INSERT INTO complaints (user_id, delivery_date, type, note, photo_path, created_at) VALUES (?, ?, ?, ?, ?, ?)',
    userId, input.delivery_date || null, input.type, String(input.note || '').slice(0, 500), photo, ctx.now(),
  );
  return { id: Number(res.lastInsertRowid) };
}

export function listComplaintsFor(db, userId) {
  return db.all('SELECT id, delivery_date, type, note, photo_path, status, resolution_note, refund_paise, created_at FROM complaints WHERE user_id = ? ORDER BY id DESC', userId);
}

export function listComplaintQueue(db, status) {
  return db.all(
    `SELECT c.*, u.name AS customer_name, u.phone FROM complaints c JOIN users u ON u.id = c.user_id
      WHERE (? IS NULL OR c.status = ?) ORDER BY c.status = 'resolved', c.id DESC LIMIT 200`,
    status || null, status || null,
  );
}

export function resolveComplaint(ctx, id, { note, refundPaise }) {
  const { db } = ctx;
  const refund = Number(refundPaise || 0);
  if (!Number.isInteger(refund) || refund < 0 || refund > 500_000) throw badRequest('Refund must be a whole number of paise up to ₹5,000.');
  return db.tx(() => {
    const c = db.get('SELECT * FROM complaints WHERE id = ?', id);
    if (!c) throw notFound('Complaint not found.');
    if (c.status === 'resolved') throw conflict('This complaint is already resolved.');
    db.run("UPDATE complaints SET status = 'resolved', resolution_note = ?, refund_paise = ?, resolved_at = ? WHERE id = ?", String(note || '').slice(0, 500), refund, ctx.now(), id);
    if (refund > 0) {
      postTxn(ctx, { userId: c.user_id, amount: refund, type: 'refund', key: `complaint-refund:${id}`, description: `Refund for complaint #${id}`, refType: 'complaint', refId: String(id) });
    }
    notify(ctx, c.user_id, { type: 'complaint', title: 'Your complaint was resolved', body: refund ? `₹${refund / 100} was added to your wallet.` : note || 'Thanks for letting us know.' });
    return db.get('SELECT * FROM complaints WHERE id = ?', id);
  });
}

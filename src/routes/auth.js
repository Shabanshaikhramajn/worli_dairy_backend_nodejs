import { Router } from 'express';
import { badRequest, unauthorized } from '../errors.js';
import { signToken, wrap } from '../http.js';

export function authRoutes(ctx) {
  const r = Router();

  // The OTP is a fixed mock (see README). Nothing is sent anywhere.
  r.post('/request-otp', (req, res) => {
    const phone = String(req.body?.phone || '');
    if (!/^\d{10}$/.test(phone)) throw badRequest('Enter a 10-digit phone number.');
    res.json({ sent: true, mock: true, hint: `Mock OTP: ${ctx.config.mockOtp}` });
  });

  r.post('/login', wrap(async (req, res) => {
    const phone = String(req.body?.phone || '');
    const otp = String(req.body?.otp || '');
    if (!/^\d{10}$/.test(phone)) throw badRequest('Enter a 10-digit phone number.');
    if (otp !== ctx.config.mockOtp) throw unauthorized('That OTP is not correct.');
    let user = ctx.db.get('SELECT * FROM users WHERE phone = ?', phone);
    if (!user) {
      // Unknown numbers become new customers. Riders and admins can only be created by an admin / the seed.
      const created = ctx.db.run("INSERT INTO users (phone, role, created_at) VALUES (?, 'consumer', ?)", phone, ctx.now());
      user = ctx.db.get('SELECT * FROM users WHERE id = ?', created.lastInsertRowid);
    }
    if (!user.active) throw unauthorized('This account is switched off. Please contact the dairy.');
    res.json({ token: signToken(ctx, user), user: { id: user.id, role: user.role, name: user.name, phone: user.phone } });
  }));

  return r;
}

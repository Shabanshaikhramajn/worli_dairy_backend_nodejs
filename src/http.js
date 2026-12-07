import jwt from 'jsonwebtoken';
import { forbidden, unauthorized } from './errors.js';

export const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

export function signToken(ctx, user) {
  return jwt.sign({ uid: user.id, role: user.role }, ctx.config.jwtSecret, { expiresIn: '30d' });
}

/** Requires a valid token whose user has one of `roles`. The role always comes from the database, not the token. */
export function requireRole(ctx, ...roles) {
  return (req, _res, next) => {
    const header = req.headers.authorization || '';
    const token = header.startsWith('Bearer ') ? header.slice(7) : null;
    if (!token) return next(unauthorized());
    let payload;
    try {
      payload = jwt.verify(token, ctx.config.jwtSecret);
    } catch {
      return next(unauthorized());
    }
    const user = payload.uid ? ctx.db.get('SELECT * FROM users WHERE id = ? AND active = 1', payload.uid) : null;
    if (!user) return next(unauthorized());
    if (!roles.includes(user.role)) return next(forbidden('This account cannot use that part of the app.'));
    req.user = user;
    return next();
  };
}

export function errorHandler(err, _req, res, _next) {
  if (err && err.status && err.code) {
    return res.status(err.status).json({ error: { code: err.code, message: err.message, ...err.extra } });
  }
  if (err?.type === 'entity.too.large') return res.status(413).json({ error: { code: 'TOO_LARGE', message: 'That upload is too large.' } });
  if (err instanceof SyntaxError && 'body' in err) return res.status(400).json({ error: { code: 'BAD_JSON', message: 'Request body is not valid JSON.' } });
  console.error(err);
  return res.status(500).json({ error: { code: 'SERVER_ERROR', message: 'Something went wrong on our side.' } });
}

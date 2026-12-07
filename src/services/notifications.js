export function notify(ctx, userId, { type, title, body }) {
  ctx.db.run('INSERT INTO notifications (user_id, type, title, body, created_at) VALUES (?, ?, ?, ?, ?)', userId, type, title, body, ctx.now());
}

export function listNotifications(db, userId, limit = 50) {
  return db.all('SELECT id, type, title, body, created_at, read_at FROM notifications WHERE user_id = ? ORDER BY id DESC LIMIT ?', userId, limit);
}

export function markAllRead(ctx, userId) {
  ctx.db.run('UPDATE notifications SET read_at = ? WHERE user_id = ? AND read_at IS NULL', ctx.now(), userId);
}

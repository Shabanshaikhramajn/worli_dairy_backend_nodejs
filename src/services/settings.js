import { DEFAULT_SETTINGS } from '../domain/constants.js';
import { badRequest } from '../errors.js';
import { isValidTime } from '../time.js';

export function getSettings(db) {
  const stored = Object.fromEntries(db.all('SELECT key, value FROM settings').map((r) => [r.key, r.value]));
  const raw = { ...DEFAULT_SETTINGS, ...stored };
  return {
    cutoffTime: raw.cutoff_time,
    lockoutTime: raw.lockout_time,
    graceMs: Number(raw.late_sync_grace_minutes) * 60_000,
    lateSyncGraceMinutes: Number(raw.late_sync_grace_minutes),
    lowBalanceDays: Number(raw.low_balance_days),
  };
}

export function updateSettings(db, patch) {
  const next = {};
  if (patch.cutoffTime !== undefined) {
    if (!isValidTime(patch.cutoffTime)) throw badRequest('Cutoff time must look like 20:00.');
    next.cutoff_time = patch.cutoffTime;
  }
  if (patch.lockoutTime !== undefined) {
    if (!isValidTime(patch.lockoutTime)) throw badRequest('Lockout time must look like 07:00.');
    next.lockout_time = patch.lockoutTime;
  }
  if (patch.lateSyncGraceMinutes !== undefined) {
    const n = Number(patch.lateSyncGraceMinutes);
    if (!Number.isInteger(n) || n < 0 || n > 720) throw badRequest('Grace must be 0–720 minutes.');
    next.late_sync_grace_minutes = String(n);
  }
  db.tx(() => {
    for (const [k, v] of Object.entries(next)) {
      db.run('INSERT INTO settings(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', k, v);
    }
  });
  return getSettings(db);
}

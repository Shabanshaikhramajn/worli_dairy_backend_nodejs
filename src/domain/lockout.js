import { istInstant } from '../time.js';

const CLOCK_TOLERANCE_MS = 2 * 60_000; // wall-clock vs. monotonic drift we forgive
const GPS_TOLERANCE_MS = 5 * 60_000; // GPS fix time vs. estimated action time

export function lockoutInstant(date, lockoutTime) {
  return istInstant(date, lockoutTime);
}

/**
 * Decides whether a rider's "I delivered / could not deliver" may be accepted.
 *
 * Online (server clock is before the lockout): always accepted. The phone's clock is irrelevant.
 *
 * After the lockout the only way in is an action that was recorded offline *before* the lockout. We never
 * read the phone's wall clock on its own. The phone must present a server-signed time anchor (the server's
 * clock at the rider's last successful sync — it cannot be forged or moved earlier) plus how many
 * monotonic milliseconds passed since. Monotonic time cannot be changed by editing the phone's clock.
 *   estimatedActionTime = anchorServerTime + elapsedSinceAnchor
 * The claim is rejected if:
 *   - there is no valid anchor,
 *   - the estimate falls at or after the lockout,
 *   - the estimate is in the future (it cannot be later than now),
 *   - the phone's wall clock moved differently from its monotonic counter since the anchor
 *     (that means the clock was changed),
 *   - a GPS fix time (satellite time, independent of the phone's clock) disagrees with the estimate,
 *   - or the sync arrives later than the grace window after the lockout.
 */
export function decideDeliveryAttempt({ nowMs, lockoutAtMs, graceMs, claim }) {
  if (nowMs < lockoutAtMs) return { accept: true, late: false };
  if (!claim || !Number.isFinite(claim.anchorServerMs)) {
    return { accept: false, reason: 'missed_window', detail: 'The 7 AM delivery window has closed.' };
  }
  if (nowMs - lockoutAtMs > graceMs) {
    return { accept: false, reason: 'missed_window', detail: 'Synced too long after the delivery window closed.' };
  }
  const estimated = claim.anchorServerMs + claim.elapsedMs;
  if (!Number.isFinite(estimated) || claim.elapsedMs < 0) {
    return { accept: false, reason: 'missed_window', detail: 'Invalid offline timing data.' };
  }
  if (estimated > nowMs + CLOCK_TOLERANCE_MS) {
    return { accept: false, reason: 'missed_window', detail: 'Offline timing is in the future.' };
  }
  if (Number.isFinite(claim.deviceMs) && Number.isFinite(claim.anchorDeviceMs)) {
    const wallElapsed = claim.deviceMs - claim.anchorDeviceMs;
    if (Math.abs(wallElapsed - claim.elapsedMs) > CLOCK_TOLERANCE_MS) {
      return { accept: false, reason: 'missed_window', detail: 'Phone clock changed after the last sync.' };
    }
  }
  if (estimated >= lockoutAtMs) {
    return { accept: false, reason: 'missed_window', detail: 'Recorded after the delivery window closed.' };
  }
  if (Number.isFinite(claim.gpsMs) && Math.abs(claim.gpsMs - estimated) > GPS_TOLERANCE_MS) {
    return { accept: false, reason: 'missed_window', detail: 'GPS time does not match the recorded time.' };
  }
  return { accept: true, late: true, estimatedMs: estimated };
}

// Every date in the system is an IST calendar date ("YYYY-MM-DD") and every instant is epoch milliseconds.
// India has no daylight saving, so IST is a fixed +05:30 offset — no timezone database needed, and the
// device's own time zone is never consulted.
const IST_OFFSET_MS = 330 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

const pad = (n) => String(n).padStart(2, '0');

/** Calendar parts of an instant, as seen in IST. */
export function istParts(ms) {
  const d = new Date(ms + IST_OFFSET_MS);
  return {
    year: d.getUTCFullYear(),
    month: d.getUTCMonth() + 1,
    day: d.getUTCDate(),
    hour: d.getUTCHours(),
    minute: d.getUTCMinutes(),
    weekday: d.getUTCDay(), // 0 = Sunday
  };
}

/** The IST calendar date of an instant. */
export function istDate(ms) {
  const p = istParts(ms);
  return `${p.year}-${pad(p.month)}-${pad(p.day)}`;
}

export function isValidDate(s) {
  if (typeof s !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const [y, m, d] = s.split('-').map(Number);
  const t = new Date(Date.UTC(y, m - 1, d));
  return t.getUTCFullYear() === y && t.getUTCMonth() === m - 1 && t.getUTCDate() === d;
}

export function isValidTime(s) {
  return typeof s === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(s);
}

function dateToUtcMs(dateStr) {
  const [y, m, d] = dateStr.split('-').map(Number);
  return Date.UTC(y, m - 1, d);
}

/** The instant at which `HH:MM` on IST calendar date `dateStr` occurs. */
export function istInstant(dateStr, hhmm) {
  const [hh, mm] = hhmm.split(':').map(Number);
  return dateToUtcMs(dateStr) + (hh * 60 + mm) * 60_000 - IST_OFFSET_MS;
}

export function addDays(dateStr, n) {
  return istDate(dateToUtcMs(dateStr) + n * DAY_MS + IST_OFFSET_MS);
}

export function diffDays(fromDate, toDate) {
  return Math.round((dateToUtcMs(toDate) - dateToUtcMs(fromDate)) / DAY_MS);
}

export function dayOfWeek(dateStr) {
  return new Date(dateToUtcMs(dateStr)).getUTCDay();
}

export function monthRange(monthStr) {
  if (!/^\d{4}-\d{2}$/.test(monthStr)) return null;
  const from = `${monthStr}-01`;
  if (!isValidDate(from)) return null;
  const [y, m] = monthStr.split('-').map(Number);
  const next = m === 12 ? `${y + 1}-01-01` : `${y}-${pad(m + 1)}-01`;
  return { from, to: addDays(next, -1) };
}

export function eachDate(from, to) {
  const out = [];
  for (let d = from; d <= to; d = addDays(d, 1)) out.push(d);
  return out;
}

export function formatIstDateTime(ms) {
  const p = istParts(ms);
  return `${p.year}-${pad(p.month)}-${pad(p.day)} ${pad(p.hour)}:${pad(p.minute)} IST`;
}

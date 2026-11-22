// Time helpers. Everything is stored in UTC; local times are computed with
// Intl, which applies the IANA zone's DST rules automatically.

export const nowIso = (d = new Date()) => d.toISOString();

const fmtCache = new Map();
function fmt(tz) {
  if (!fmtCache.has(tz)) {
    fmtCache.set(tz, new Intl.DateTimeFormat('en-US', {
      timeZone: tz, hourCycle: 'h23', weekday: 'short',
      year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
    }));
  }
  return fmtCache.get(tz);
}

const DOW = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

/** Local calendar parts of `date` in time zone `tz`. */
export function localParts(date, tz) {
  const p = {};
  for (const { type, value } of fmt(tz).formatToParts(date)) p[type] = value;
  return {
    y: +p.year, m: +p.month, d: +p.day, h: +p.hour % 24, mi: +p.minute,
    dow: DOW[p.weekday], date: `${p.year}-${p.month}-${p.day}`,
    minutes: (+p.hour % 24) * 60 + +p.minute,
  };
}

export function isValidTimeZone(tz) {
  try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); return true; } catch { return false; }
}

/** "HH:MM" -> minutes after midnight. */
export function hhmmToMin(s, fallback = 0) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(s || ''));
  if (!m) return fallback;
  return Math.min(23, +m[1]) * 60 + Math.min(59, +m[2]);
}

/** Is local time inside [start, end) where the window may wrap midnight. */
export function inWindow(minutes, startHHMM, endHHMM) {
  const s = hhmmToMin(startHHMM), e = hhmmToMin(endHHMM);
  if (s === e) return false;
  return s < e ? minutes >= s && minutes < e : minutes >= s || minutes < e;
}

export function formatLocal(iso, tz) {
  if (!iso) return '—';
  return new Intl.DateTimeFormat('en-US', {
    timeZone: tz, weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZoneName: 'short',
  }).format(new Date(iso));
}

export const minutesSince = (iso, now = Date.now()) => (iso ? (now - Date.parse(iso)) / 60000 : Infinity);

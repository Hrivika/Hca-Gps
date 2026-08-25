'use strict';
/**
 * Days, in the business's own time zone.
 *
 * Everything is stored in UTC, which is right. But "today's deliveries" and
 * "yesterday's idle time" have to mean what they mean to the person reading
 * them, or a shift that runs past the UTC midnight gets sliced in half and the
 * figures look wrong for no visible reason.
 *
 * Set the zone under Team & setup, or with the TZ_NAME environment variable.
 */
const { settings } = require('./db');

const FALLBACK = 'UTC';

function zone() {
  const configured = process.env.TZ_NAME || settings().timezone || FALLBACK;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: configured });
    return configured;
  } catch {
    return FALLBACK;
  }
}

const PARTS = {
  hour12: false,
  year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', second: '2-digit'
};

function partsIn(tz, at) {
  const formatted = new Intl.DateTimeFormat('en-US', { timeZone: tz, ...PARTS }).formatToParts(at);
  const out = {};
  for (const part of formatted) {
    if (part.type !== 'literal') out[part.type] = part.value;
  }
  // Midnight comes back as hour 24 in some locales.
  if (out.hour === '24') out.hour = '00';
  return out;
}

/** How far ahead of UTC the zone is, in milliseconds, at that moment. */
function offsetMs(tz, at) {
  const p = partsIn(tz, at);
  return Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second) - at.getTime();
}

/** The calendar date in the business's zone, as YYYY-MM-DD. */
function localDate(at = new Date()) {
  const p = partsIn(zone(), at);
  return `${p.year}-${p.month}-${p.day}`;
}

const sqlStamp = (ms) => new Date(ms).toISOString().replace('T', ' ').slice(0, 19);

/**
 * The UTC window covering one local day, ready to compare against stored
 * timestamps.
 */
function dayBounds(dateStr) {
  const tz = zone();
  const [y, m, d] = String(dateStr).split('-').map(Number);
  if (!y || !m || !d) {
    const today = localDate();
    if (today !== dateStr) return dayBounds(today);
  }

  const wallClock = Date.UTC(y, m - 1, d, 0, 0, 0);
  // Two passes settles the case where the offset changes on that very day.
  let start = wallClock - offsetMs(tz, new Date(wallClock));
  start = wallClock - offsetMs(tz, new Date(start));

  const nextDay = Date.UTC(y, m - 1, d + 1, 0, 0, 0);
  let end = nextDay - offsetMs(tz, new Date(nextDay));
  end = nextDay - offsetMs(tz, new Date(end));

  return [sqlStamp(start), sqlStamp(end - 1000)];
}

module.exports = { zone, localDate, dayBounds, offsetMs };

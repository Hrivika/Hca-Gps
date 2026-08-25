'use strict';
/**
 * Turns raw pings and stops into the numbers a manager can act on:
 * how long someone was actually working, how long they were parked
 * somewhere they had no reason to be, and what got delivered.
 */
const { all, get } = require('./db');
const { secondsBetween, iso } = require('./tracking');
const { dayBounds, localDate } = require('./time');

/** Seconds of shift worked on `date`, clipped to that day. */
function shiftSeconds(staffId, date) {
  const [from, to] = dayBounds(date);
  const shifts = all(
    `SELECT * FROM shifts WHERE staff_id = ? AND started_at <= ? AND (ended_at IS NULL OR ended_at >= ?)`,
    staffId, to, from
  );
  let seconds = 0, distance = 0, first = null, last = null;
  for (const s of shifts) {
    const start = s.started_at < from ? from : s.started_at;
    const endRaw = s.ended_at || iso();
    const end = endRaw > to ? to : endRaw;
    if (end > start) seconds += secondsBetween(start, end);
    distance += s.distance_m;
    if (!first || s.started_at < first) first = s.started_at;
    if (!last || endRaw > last) last = endRaw;
  }
  return { seconds: Math.round(seconds), distance_m: distance, shifts: shifts.length, first_seen: first, last_seen: last };
}

/**
 * One staff member, one day. `unexplained_seconds` is the headline figure:
 * time parked somewhere that is neither a customer, a depot, nor a declared
 * break.
 */
function scorecard(staffId, date) {
  const [from, to] = dayBounds(date);
  const staff = get('SELECT id, code, name, phone, vehicle FROM staff WHERE id = ?', staffId);
  if (!staff) return null;

  const shift = shiftSeconds(staffId, date);

  const buckets = { customer: 0, depot: 0, break: 0, unexplained: 0 };
  for (const row of all(
    `SELECT kind, SUM(CASE WHEN ended_at IS NULL
                           THEN CAST((julianday('now') - julianday(started_at)) * 86400 AS INTEGER)
                           ELSE seconds END) AS secs
     FROM stops WHERE staff_id = ? AND started_at BETWEEN ? AND ? GROUP BY kind`,
    staffId, from, to
  )) buckets[row.kind] = Math.round(row.secs || 0);

  const stopped = buckets.customer + buckets.depot + buckets.break + buckets.unexplained;
  const driving = Math.max(0, shift.seconds - stopped);
  const workable = Math.max(0, shift.seconds - buckets.break);
  const productive = driving + buckets.customer + buckets.depot;

  const tasks = all(
    `SELECT status, due_by, completed_at, started_at FROM tasks
     WHERE staff_id = ?
       AND ((completed_at BETWEEN ? AND ?) OR (completed_at IS NULL AND created_at BETWEEN ? AND ?))`,
    staffId, from, to, from, to
  );
  const delivered = tasks.filter((t) => t.status === 'delivered').length;
  const failed = tasks.filter((t) => t.status === 'failed').length;
  const onTime = tasks.filter((t) => t.status === 'delivered' && t.due_by && t.completed_at && t.completed_at <= t.due_by).length;
  const withDue = tasks.filter((t) => t.status === 'delivered' && t.due_by).length;

  const longStops = all(
    `SELECT id, lat, lng, started_at, ended_at, seconds, kind FROM stops
     WHERE staff_id = ? AND started_at BETWEEN ? AND ? AND kind = 'unexplained' AND seconds >= 600
     ORDER BY seconds DESC LIMIT 20`,
    staffId, from, to
  );

  return {
    date,
    staff,
    shift_seconds: shift.seconds,
    shifts: shift.shifts,
    first_seen: shift.first_seen,
    last_seen: shift.last_seen,
    distance_km: +(shift.distance_m / 1000).toFixed(2),
    driving_seconds: driving,
    customer_seconds: buckets.customer,
    depot_seconds: buckets.depot,
    break_seconds: buckets.break,
    unexplained_seconds: buckets.unexplained,
    productive_seconds: productive,
    productivity_pct: workable ? Math.min(100, Math.round((productive / workable) * 100)) : 0,
    delivered,
    failed,
    on_time_pct: withDue ? Math.round((onTime / withDue) * 100) : null,
    avg_minutes_per_delivery: delivered ? Math.round(productive / delivered / 60) : null,
    alerts: get(
      `SELECT COUNT(*) n FROM alerts WHERE staff_id = ? AND created_at BETWEEN ? AND ?`,
      staffId, from, to).n,
    long_unexplained_stops: longStops.map((s) => ({
      ...s,
      minutes: Math.round(s.seconds / 60),
      map_url: `https://www.google.com/maps?q=${s.lat},${s.lng}`
    }))
  };
}

/** Scorecards for every active staff member on a date, worst offenders first. */
function dayBoard(date) {
  return all('SELECT id FROM staff WHERE active = 1')
    .map((r) => scorecard(r.id, date))
    .filter((s) => s && (s.shift_seconds > 0 || s.delivered > 0))
    .sort((a, b) => b.unexplained_seconds - a.unexplained_seconds);
}

/** Aggregate a date range for one staff member (or all of them). */
function range(staffId, fromDate, toDate) {
  const days = [];
  for (let d = new Date(fromDate + 'T00:00:00Z'); d <= new Date(toDate + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + 1)) {
    days.push(d.toISOString().slice(0, 10));
  }
  const ids = staffId ? [Number(staffId)] : all('SELECT id FROM staff WHERE active = 1').map((r) => r.id);
  const rows = [];
  for (const id of ids) {
    for (const day of days) {
      const card = scorecard(id, day);
      if (card && (card.shift_seconds > 0 || card.delivered > 0)) rows.push(card);
    }
  }
  const totals = rows.reduce((acc, r) => {
    acc.shift_seconds += r.shift_seconds;
    acc.driving_seconds += r.driving_seconds;
    acc.customer_seconds += r.customer_seconds;
    acc.depot_seconds += r.depot_seconds;
    acc.break_seconds += r.break_seconds;
    acc.unexplained_seconds += r.unexplained_seconds;
    acc.distance_km += r.distance_km;
    acc.delivered += r.delivered;
    acc.failed += r.failed;
    return acc;
  }, {
    shift_seconds: 0, driving_seconds: 0, customer_seconds: 0, depot_seconds: 0,
    break_seconds: 0, unexplained_seconds: 0, distance_km: 0, delivered: 0, failed: 0
  });
  totals.distance_km = +totals.distance_km.toFixed(2);
  const workable = Math.max(0, totals.shift_seconds - totals.break_seconds);
  totals.productivity_pct = workable
    ? Math.min(100, Math.round(((totals.driving_seconds + totals.customer_seconds + totals.depot_seconds) / workable) * 100))
    : 0;
  return { from: fromDate, to: toDate, rows, totals };
}

/** Breadcrumb trail + stops for route replay. */
function trail(staffId, date) {
  const [from, to] = dayBounds(date);
  const points = all(
    `SELECT recorded_at, lat, lng, speed_kmh, accuracy_m, is_moving, battery, suspect
     FROM pings WHERE staff_id = ? AND recorded_at BETWEEN ? AND ? ORDER BY recorded_at`,
    staffId, from, to
  );
  const stops = all(
    `SELECT s.*, t.customer, t.reference, g.name AS geofence_name
     FROM stops s
     LEFT JOIN tasks t ON t.id = s.task_id
     LEFT JOIN geofences g ON g.id = s.geofence_id
     WHERE s.staff_id = ? AND s.started_at BETWEEN ? AND ? ORDER BY s.started_at`,
    staffId, from, to
  );
  const deliveries = all(
    `SELECT id, reference, customer, address, lat, lng, completed_lat, completed_lng, status,
            completed_at, distance_from_customer_m, receiver_name, failure_reason
     FROM tasks WHERE staff_id = ? AND completed_at BETWEEN ? AND ? ORDER BY completed_at`,
    staffId, from, to
  );
  return { staff: get('SELECT id, code, name FROM staff WHERE id = ?', staffId), date, points, stops, deliveries };
}

const CSV_COLUMNS = [
  ['date', (r) => r.date],
  ['staff_code', (r) => r.staff.code],
  ['staff_name', (r) => r.staff.name],
  ['first_seen', (r) => r.first_seen || ''],
  ['last_seen', (r) => r.last_seen || ''],
  ['shift_hours', (r) => (r.shift_seconds / 3600).toFixed(2)],
  ['driving_hours', (r) => (r.driving_seconds / 3600).toFixed(2)],
  ['at_customer_hours', (r) => (r.customer_seconds / 3600).toFixed(2)],
  ['at_depot_hours', (r) => (r.depot_seconds / 3600).toFixed(2)],
  ['break_hours', (r) => (r.break_seconds / 3600).toFixed(2)],
  ['unexplained_hours', (r) => (r.unexplained_seconds / 3600).toFixed(2)],
  ['productivity_pct', (r) => r.productivity_pct],
  ['distance_km', (r) => r.distance_km],
  ['delivered', (r) => r.delivered],
  ['failed', (r) => r.failed],
  ['on_time_pct', (r) => (r.on_time_pct === null ? '' : r.on_time_pct)],
  ['alerts', (r) => r.alerts]
];

function toCsv(rows) {
  const escape = (v) => {
    const s = String(v ?? '');
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const lines = [CSV_COLUMNS.map((c) => c[0]).join(',')];
  for (const r of rows) lines.push(CSV_COLUMNS.map((c) => escape(c[1](r))).join(','));
  return lines.join('\n');
}

module.exports = { scorecard, dayBoard, range, trail, toCsv, shiftSeconds };

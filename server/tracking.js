'use strict';
/**
 * The tracking engine.
 *
 * Every GPS ping is run through here. It answers the two questions the
 * business actually cares about:
 *
 *   1. Where is this person right now?
 *   2. Is this stop part of the job, or is it time being wasted?
 *
 * A "stop" is a cluster of pings that stay inside `stop_radius_m` of an
 * anchor point. Each stop is classified:
 *
 *   customer    - parked at (or very near) an assigned delivery address
 *   depot       - inside a depot/warehouse geofence
 *   break       - the staff member declared a break in the app
 *   unexplained - none of the above; this is the one managers care about
 *
 * An unexplained stop longer than `idle_alert_min` raises an alert.
 */
const { all, get, run, settings } = require('./db');
const geo = require('./geo');
const { publish } = require('./sse');

const iso = (d = new Date()) => d.toISOString().replace('T', ' ').slice(0, 19);
const secondsBetween = (a, b) => Math.max(0, (Date.parse(b + 'Z') - Date.parse(a + 'Z')) / 1000);

/**
 * Device clocks lie, but past timestamps are usually genuine: a van that
 * loses signal for half an hour flushes a queue of real, older points when it
 * reconnects, and rewriting those to "now" would destroy the trail. So we
 * accept the past up to a day back, and only distrust clocks that run ahead
 * or are obviously junk.
 */
const MAX_BACKDATE_MS = 24 * 60 * 60 * 1000;
const MAX_FUTURE_MS = 2 * 60 * 1000;

function normaliseTimestamp(recordedAt) {
  const now = Date.now();
  const t = recordedAt ? Date.parse(recordedAt) : NaN;
  if (!Number.isFinite(t)) return iso(new Date(now));
  if (t > now + MAX_FUTURE_MS) return iso(new Date(now));
  if (t < now - MAX_BACKDATE_MS) return iso(new Date(now));
  return iso(new Date(t));
}

/* ------------------------------------------------------------------ *
 * Alerts
 * ------------------------------------------------------------------ */
function raiseAlert({ staffId, type, severity = 'warn', message, lat, lng, refId = null, at = null, dedupeKey = null }) {
  const res = run(
    `INSERT INTO alerts (staff_id, type, severity, message, lat, lng, ref_id, created_at, dedupe_key)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    staffId, type, severity, message, lat ?? null, lng ?? null, refId, at || iso(), dedupeKey
  );
  const alert = get('SELECT a.*, s.name AS staff_name FROM alerts a LEFT JOIN staff s ON s.id = a.staff_id WHERE a.id = ?',
    res.lastInsertRowid);
  publish('alert', alert);
  return alert;
}

/** True when the same condition was already reported inside the window. */
const alertedFor = (staffId, dedupeKey, hours) =>
  !!get(`SELECT 1 FROM alerts WHERE staff_id = ? AND dedupe_key = ?
         AND created_at > datetime('now', ?) LIMIT 1`, staffId, dedupeKey, `-${hours} hours`);

/** True when an alert of this type already exists for this stop/task. */
const alertExists = (staffId, type, refId) =>
  !!get('SELECT 1 FROM alerts WHERE staff_id = ? AND type = ? AND ref_id IS ? LIMIT 1', staffId, type, refId);

/** Throttle repeat alerts that have no natural reference id (speeding, offline). */
const alertedRecently = (staffId, type, minutes) =>
  !!get(`SELECT 1 FROM alerts WHERE staff_id = ? AND type = ?
         AND created_at > datetime('now', ?) LIMIT 1`, staffId, type, `-${minutes} minutes`);

/* ------------------------------------------------------------------ *
 * Stop classification
 * ------------------------------------------------------------------ */
function classifyStop(staffId, lat, lng, shift, cfg) {
  if (shift && shift.on_break) return { kind: 'break', task_id: null, geofence_id: null };

  // Nearest open (or recently completed) delivery for this staff member.
  const tasks = all(
    `SELECT id, customer, lat, lng FROM tasks
     WHERE staff_id = ? AND lat IS NOT NULL
       AND (status IN ('assigned','started','arrived')
            OR (status IN ('delivered','failed') AND completed_at > datetime('now','-2 hours')))`,
    staffId
  );
  let best = null;
  for (const t of tasks) {
    const d = geo.distance(lat, lng, t.lat, t.lng);
    if (d <= cfg.task_stop_radius_m && (!best || d < best.d)) best = { d, task: t };
  }
  if (best) return { kind: 'customer', task_id: best.task.id, geofence_id: null };

  for (const f of all('SELECT * FROM geofences')) {
    if (geo.within(lat, lng, f.lat, f.lng, f.radius_m)) {
      return { kind: f.kind === 'restricted' ? 'unexplained' : 'depot', task_id: null, geofence_id: f.id };
    }
  }
  return { kind: 'unexplained', task_id: null, geofence_id: null };
}

const openStop = (shiftId) =>
  get('SELECT * FROM stops WHERE shift_id = ? AND ended_at IS NULL ORDER BY id DESC LIMIT 1', shiftId);

function closeStop(stop, endedAt, cfg = settings()) {
  const seconds = Math.round(secondsBetween(stop.started_at, endedAt));
  // A pause at a traffic light or a slow crawl through a junction is not a
  // stop. Dropping these keeps "time parked" an honest number.
  if (seconds < cfg.min_stop_seconds && stop.kind !== 'break') {
    run('DELETE FROM stops WHERE id = ?', stop.id);
    return null;
  }
  run('UPDATE stops SET ended_at = ?, seconds = ? WHERE id = ?', endedAt, seconds, stop.id);
  return { ...stop, ended_at: endedAt, seconds };
}

/**
 * Update an in-progress stop and fire the idle alert the moment it crosses the
 * threshold. Also re-classifies: a driver who parks and *then* starts the
 * delivery in the app should have that stop counted as customer time.
 */
function touchStop(stop, atIso, staffId, shift, cfg) {
  const seconds = Math.round(secondsBetween(stop.started_at, atIso));
  let kind = stop.kind, taskId = stop.task_id, fenceId = stop.geofence_id;

  if (kind === 'unexplained' || kind === 'break') {
    const c = classifyStop(staffId, stop.lat, stop.lng, shift, cfg);
    if (c.kind !== 'unexplained' || kind === 'break') {
      ({ kind, task_id: taskId, geofence_id: fenceId } = c);
    }
  }
  run('UPDATE stops SET seconds = ?, kind = ?, task_id = ?, geofence_id = ? WHERE id = ?',
    seconds, kind, taskId, fenceId, stop.id);

  if (kind === 'unexplained' && seconds >= cfg.idle_alert_min * 60 && !alertExists(staffId, 'idle', stop.id)) {
    const staff = get('SELECT name FROM staff WHERE id = ?', staffId);
    raiseAlert({
      staffId, type: 'idle', severity: seconds >= cfg.idle_alert_min * 120 ? 'high' : 'warn',
      message: `${staff ? staff.name : 'Staff'} has been stopped for ${Math.round(seconds / 60)} min at a location that is not a customer or depot`,
      lat: stop.lat, lng: stop.lng, refId: stop.id, at: atIso
    });
  }
  return { ...stop, seconds, kind, task_id: taskId, geofence_id: fenceId };
}

/* ------------------------------------------------------------------ *
 * Breaks
 *
 * A declared break has to cut the current stop in two. Without the split, a
 * driver who parks at a customer and then goes for lunch has the whole period
 * counted as customer time — and a driver who declares a break after sitting
 * somewhere for an hour would have that hour excused retrospectively.
 * ------------------------------------------------------------------ */
function stopAnchor(staffId, shift) {
  const stop = openStop(shift.id);
  if (stop) return { lat: stop.lat, lng: stop.lng };
  const last = get('SELECT lat, lng FROM pings WHERE staff_id = ? ORDER BY recorded_at DESC, id DESC LIMIT 1', staffId);
  return last ? { lat: last.lat, lng: last.lng } : null;
}

function beginBreak(staffId, shift, at = iso()) {
  const cfg = settings();
  const anchor = stopAnchor(staffId, shift);
  const current = openStop(shift.id);
  if (current) closeStop(current, at, cfg);
  if (!anchor) return null;
  const r = run(
    `INSERT INTO stops (staff_id, shift_id, lat, lng, started_at, kind) VALUES (?, ?, ?, ?, ?, 'break')`,
    staffId, shift.id, anchor.lat, anchor.lng, at
  );
  return get('SELECT * FROM stops WHERE id = ?', r.lastInsertRowid);
}

function endBreak(staffId, shift, at = iso()) {
  const cfg = settings();
  const current = openStop(shift.id);
  const anchor = stopAnchor(staffId, shift);
  if (current) closeStop(current, at, cfg);
  if (!anchor) return null;
  // Still parked, so a fresh stop starts here — classified on its own merits.
  const fresh = { ...shift, on_break: 0 };
  const c = classifyStop(staffId, anchor.lat, anchor.lng, fresh, cfg);
  const r = run(
    `INSERT INTO stops (staff_id, shift_id, lat, lng, started_at, kind, task_id, geofence_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    staffId, shift.id, anchor.lat, anchor.lng, at, c.kind, c.task_id, c.geofence_id
  );
  return get('SELECT * FROM stops WHERE id = ?', r.lastInsertRowid);
}

/* ------------------------------------------------------------------ *
 * Geofence transitions
 * ------------------------------------------------------------------ */
function checkGeofences(staffId, prev, lat, lng, at = null) {
  if (!prev) return;
  for (const f of all("SELECT * FROM geofences WHERE alert_on != 'none'")) {
    const wasIn = geo.within(prev.lat, prev.lng, f.lat, f.lng, f.radius_m);
    const isIn = geo.within(lat, lng, f.lat, f.lng, f.radius_m);
    if (wasIn === isIn) continue;
    const event = isIn ? 'enter' : 'exit';
    if (f.alert_on !== 'both' && f.alert_on !== event) continue;
    // A fix that wobbles across the boundary must not fire twice.
    if (get(`SELECT 1 FROM alerts WHERE staff_id = ? AND type = 'geofence' AND ref_id = ?
             AND created_at > datetime(?, '-3 minutes') LIMIT 1`, staffId, f.id, at || iso())) continue;
    const staff = get('SELECT name FROM staff WHERE id = ?', staffId);
    raiseAlert({
      staffId, type: 'geofence',
      severity: f.kind === 'restricted' && isIn ? 'high' : 'info',
      message: `${staff ? staff.name : 'Staff'} ${isIn ? 'entered' : 'left'} ${f.name}`,
      lat, lng, refId: f.id, at
    });
  }
}

/* ------------------------------------------------------------------ *
 * Ingest
 * ------------------------------------------------------------------ */
/**
 * Store one GPS ping and update every derived figure that hangs off it.
 * Returns a compact live-state object (also broadcast to dashboards).
 */
function ingest(staffId, ping, opts = {}) {
  const cfg = settings();
  const at = normaliseTimestamp(ping.recorded_at || ping.timestamp);
  const lat = Number(ping.lat), lng = Number(ping.lng);
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) {
    throw Object.assign(new Error('Invalid coordinates'), { status: 400 });
  }

  const shift = get('SELECT * FROM shifts WHERE staff_id = ? AND ended_at IS NULL ORDER BY id DESC LIMIT 1', staffId);
  // The predecessor must be the previous point *in time*. A van flushing its
  // offline queue posts points that are older than ones already stored, and
  // measuring against a newer fix would invent kilometres that were never driven.
  const prev = get(
    'SELECT * FROM pings WHERE staff_id = ? AND recorded_at <= ? ORDER BY recorded_at DESC, id DESC LIMIT 1',
    staffId, at
  );

  const accuracy = Number.isFinite(Number(ping.accuracy_m)) ? Number(ping.accuracy_m) : null;
  const accurate = accuracy === null || accuracy <= cfg.max_accuracy_m;

  let delta = 0, gapSeconds = 0, implied = 0, suspect = null;
  if (prev) {
    delta = geo.distance(prev.lat, prev.lng, lat, lng);
    gapSeconds = secondsBetween(prev.recorded_at, at);
    implied = geo.impliedSpeed(delta, gapSeconds);
    // Timestamps have one-second resolution, so a spoofed fix can arrive in the
    // same second as the last real one. Nobody covers half a kilometre in no
    // time at all, so treat that as impossible too rather than dividing by zero.
    if (delta > 500 && (gapSeconds <= 0 || implied > cfg.teleport_kmh)) suspect = 'teleport';
  }

  // Device-reported speed is more reliable than one derived from two fixes.
  const reported = Number.isFinite(Number(ping.speed_kmh)) ? Number(ping.speed_kmh) : null;
  const speed = suspect ? 0 : (reported !== null ? reported : Math.min(implied, cfg.teleport_kmh));
  // Android tells us outright when another app produced the fix.
  const mocked = ping.mock === true || ping.mock === 1;
  if (mocked) suspect = 'mock';

  const counts = accurate && !suspect && delta >= cfg.min_move_m;
  const isMoving = counts && speed >= cfg.moving_speed_kmh;
  const distance = counts ? delta : 0;

  const res = run(
    `INSERT INTO pings (staff_id, shift_id, recorded_at, lat, lng, accuracy_m, speed_kmh, heading,
                        altitude, battery, is_moving, distance_m, suspect)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    staffId, shift ? shift.id : null, at, lat, lng, accuracy, speed,
    Number.isFinite(Number(ping.heading)) ? Number(ping.heading) : null,
    Number.isFinite(Number(ping.altitude)) ? Number(ping.altitude) : null,
    Number.isFinite(Number(ping.battery)) ? Math.round(Number(ping.battery)) : null,
    isMoving ? 1 : 0, distance, suspect
  );

  const staff = get('SELECT name FROM staff WHERE id = ?', staffId);
  const who = staff ? staff.name : 'Staff';

  if (mocked) {
    raiseAlert({
      staffId, type: 'mock_location', severity: 'high',
      message: `${who}: the phone reported a location produced by a fake-GPS app`,
      lat, lng, refId: res.lastInsertRowid, at
    });
  }

  if (suspect) {
    raiseAlert({
      staffId, type: 'teleport', severity: 'high',
      message: `${who}: location jumped ${(delta / 1000).toFixed(1)} km in ${Math.round(gapSeconds)}s (${Math.round(implied)} km/h). Possible fake GPS app.`,
      lat, lng, refId: res.lastInsertRowid, at
    });
  }

  let stop = null;
  if (shift) {
    if (distance > 0) run('UPDATE shifts SET distance_m = distance_m + ? WHERE id = ?', distance, shift.id);

    if (prev && gapSeconds > cfg.gap_alert_min * 60 && !alertedRecently(staffId, 'gap', cfg.gap_alert_min)) {
      raiseAlert({
        staffId, type: 'gap', severity: 'warn',
        message: `${who}: no location for ${Math.round(gapSeconds / 60)} min during shift (app closed, GPS off or no signal)`,
        lat, lng, at
      });
    }

    if (speed > cfg.speed_limit_kmh && !suspect && !alertedRecently(staffId, 'speeding', 5)) {
      raiseAlert({
        staffId, type: 'speeding', severity: 'warn',
        message: `${who} driving at ${Math.round(speed)} km/h`, lat, lng, at
      });
    }

    checkGeofences(staffId, prev, lat, lng, at);

    // --- stop machine -------------------------------------------------
    stop = openStop(shift.id);
    if (stop) {
      if (geo.distance(lat, lng, stop.lat, stop.lng) <= cfg.stop_radius_m) {
        stop = touchStop(stop, at, staffId, shift, cfg);
      } else {
        closeStop(stop, prev ? prev.recorded_at : at, cfg);
        stop = null;
      }
    }
    if (!stop && !isMoving && accurate) {
      const c = classifyStop(staffId, lat, lng, shift, cfg);
      const ins = run(
        `INSERT INTO stops (staff_id, shift_id, lat, lng, started_at, kind, task_id, geofence_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        staffId, shift.id, lat, lng, at, c.kind, c.task_id, c.geofence_id
      );
      stop = get('SELECT * FROM stops WHERE id = ?', ins.lastInsertRowid);
    }
  }

  const state = liveState(staffId);
  if (!opts.silent) publish('position', state);
  return state;
}

/* ------------------------------------------------------------------ *
 * Live state
 * ------------------------------------------------------------------ */
/**
 * One row of the dashboard: where the person is, what they are doing and how
 * long they have been doing it.
 */
function liveState(staffId) {
  const cfg = settings();
  const staff = get('SELECT id, code, name, phone, vehicle FROM staff WHERE id = ?', staffId);
  if (!staff) return null;
  const shift = get('SELECT * FROM shifts WHERE staff_id = ? AND ended_at IS NULL ORDER BY id DESC LIMIT 1', staffId);
  const last = get('SELECT * FROM pings WHERE staff_id = ? ORDER BY recorded_at DESC, id DESC LIMIT 1', staffId);
  const stop = shift ? openStop(shift.id) : null;
  const task = get(
    `SELECT id, reference, customer, address, lat, lng, status FROM tasks
     WHERE staff_id = ? AND status IN ('started','arrived') ORDER BY sequence LIMIT 1`, staffId);

  const ageSeconds = last ? secondsBetween(last.recorded_at, iso()) : null;
  let status = 'off_duty';
  if (shift) {
    if (shift.on_break) status = 'break';
    else if (!last || ageSeconds > cfg.offline_after_min * 60) status = 'offline';
    else if (stop) status = stop.kind === 'customer' ? 'at_customer'
      : stop.kind === 'depot' ? 'at_depot'
        : stop.seconds >= cfg.idle_alert_min * 60 ? 'idle_long' : 'stopped';
    else status = 'moving';
  }

  const device = require('./devices').forStaff(staffId);

  // A short tail behind each marker: it shows direction of travel at a glance,
  // and lets the dashboard draw movement smoothly instead of jumping.
  const recent = shift
    ? all(`SELECT lat, lng, recorded_at FROM pings
           WHERE shift_id = ? AND recorded_at > datetime('now', '-20 minutes')
           ORDER BY recorded_at DESC LIMIT 12`, shift.id).reverse()
    : [];

  const [dayFrom, dayTo] = require('./time').dayBounds(require('./time').localDate());
  const done = get(
    `SELECT COUNT(*) n FROM tasks WHERE staff_id = ? AND status = 'delivered'
     AND completed_at BETWEEN ? AND ?`,
    staffId, dayFrom, dayTo).n;
  const pending = get(
    `SELECT COUNT(*) n FROM tasks WHERE staff_id = ? AND status IN ('assigned','started','arrived')`, staffId).n;

  return {
    staff_id: staff.id,
    code: staff.code,
    name: staff.name,
    phone: staff.phone,
    vehicle: staff.vehicle,
    status,
    on_shift: !!shift,
    shift_id: shift ? shift.id : null,
    shift_started_at: shift ? shift.started_at : null,
    distance_km: shift ? +(shift.distance_m / 1000).toFixed(2) : 0,
    lat: last ? last.lat : null,
    lng: last ? last.lng : null,
    accuracy_m: last ? last.accuracy_m : null,
    speed_kmh: last ? Math.round(last.speed_kmh || 0) : 0,
    heading: last ? last.heading : null,
    battery: last ? last.battery : null,
    last_seen: last ? last.recorded_at : null,
    seconds_since_ping: ageSeconds === null ? null : Math.round(ageSeconds),
    recent_track: recent.map((p) => [p.lat, p.lng]),
    stop_kind: stop ? stop.kind : null,
    stopped_seconds: stop ? Math.round(secondsBetween(stop.started_at, iso())) : 0,
    current_task: task || null,
    delivered_today: done,
    pending_tasks: pending,
    device: device
      ? {
        platform: device.platform,
        model: [device.manufacturer, device.model].filter(Boolean).join(' '),
        app_version: device.app_version,
        background_permission: !!device.background_permission,
        battery_unrestricted: !!device.battery_unrestricted,
        queued: device.queued,
        reported_at: device.reported_at,
        healthy: device.healthy,
        problems: device.problems
      }
      : null
  };
}

/** Live state for every active staff member, on-shift first. */
function liveBoard() {
  return all('SELECT id FROM staff WHERE active = 1 ORDER BY name')
    .map((r) => liveState(r.id))
    .filter(Boolean)
    .sort((a, b) => (b.on_shift - a.on_shift) || a.name.localeCompare(b.name));
}

/* ------------------------------------------------------------------ *
 * Background sweeper
 *
 * Pings drive most of the engine, but two things must happen when pings
 * *stop* arriving: marking someone offline, and firing the idle alert for a
 * driver who has parked and whose phone has gone quiet.
 * ------------------------------------------------------------------ */
function sweep() {
  const cfg = settings();
  for (const shift of all('SELECT * FROM shifts WHERE ended_at IS NULL')) {
    const staff = get('SELECT * FROM staff WHERE id = ?', shift.staff_id);
    if (!staff) continue;
    const last = get('SELECT * FROM pings WHERE shift_id = ? ORDER BY recorded_at DESC, id DESC LIMIT 1', shift.id);
    const age = last ? secondsBetween(last.recorded_at, iso()) : secondsBetween(shift.started_at, iso());

    if (age > cfg.offline_after_min * 60 && !alertedRecently(shift.staff_id, 'offline', 30)) {
      raiseAlert({
        staffId: shift.staff_id, type: 'offline', severity: 'warn',
        message: `${staff.name} has not reported a location for ${Math.round(age / 60)} min while on shift`,
        lat: last ? last.lat : null, lng: last ? last.lng : null
      });
    }

    const stop = openStop(shift.id);
    if (stop && !shift.on_break) touchStop(stop, iso(), shift.staff_id, shift, cfg);
  }
  publish('board', liveBoard());
}

let timer = null;
function startSweeper(intervalMs = 60000) {
  if (timer) clearInterval(timer);
  timer = setInterval(() => { try { sweep(); } catch (e) { console.error('[sweep]', e.message); } }, intervalMs);
  timer.unref?.();
  return timer;
}

module.exports = {
  ingest, liveState, liveBoard, sweep, startSweeper, raiseAlert, alertedFor,
  classifyStop, closeStop, openStop, beginBreak, endBreak, iso, secondsBetween
};

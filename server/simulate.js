'use strict';
/**
 * Generates a believable day of field work so the dashboard, reports and
 * route replay have something real to show before a single phone is set up.
 *
 *   node server/simulate.js            replay today up to this minute
 *   node server/simulate.js --live     …then keep the vans moving live
 *   node server/simulate.js --clear    remove today's simulated tracking data
 *
 * The three drivers deliberately behave differently, because the point of the
 * system is to tell them apart:
 *
 *   Ravi    works steadily            -> high productivity, no alerts
 *   Imran   parks for ~50 min         -> unexplained stop, idle alert raised
 *   Suresh  takes a declared break    -> break time, correctly NOT an alert
 */
const { all, get, run } = require('./db');
const tracking = require('./tracking');
const deliveries = require('./deliveries');
const geo = require('./geo');

const flags = process.argv.slice(2);
const LIVE = flags.includes('--live');
const CLEAR_ONLY = flags.includes('--clear');

const MOVING_PING_SEC = 20;
const IDLE_PING_SEC = 60;
const today = new Date().toISOString().slice(0, 10);
const stamp = (ms) => new Date(ms).toISOString().replace('T', ' ').slice(0, 19);
const jitter = (m) => (Math.random() - 0.5) * 2 * m;

/* ----------------------------- housekeeping ----------------------------- */
function clearToday() {
  const ids = all('SELECT id FROM staff').map((r) => r.id);
  if (!ids.length) return;
  const list = ids.join(',');
  run(`DELETE FROM pings  WHERE staff_id IN (${list}) AND date(recorded_at) = ?`, today);
  run(`DELETE FROM stops  WHERE staff_id IN (${list}) AND date(started_at)  = ?`, today);
  run(`DELETE FROM shifts WHERE staff_id IN (${list}) AND date(started_at)  = ?`, today);
  run(`DELETE FROM alerts WHERE staff_id IN (${list}) AND date(created_at)  = ?`, today);
  run(`DELETE FROM task_events WHERE date(at) = ?`, today);
  run(`UPDATE tasks SET status = CASE WHEN staff_id IS NULL THEN 'pending' ELSE 'assigned' END,
       started_at = NULL, arrived_at = NULL, completed_at = NULL, completed_lat = NULL,
       completed_lng = NULL, distance_from_customer_m = NULL, receiver_name = NULL,
       failure_reason = NULL, proof_photo = NULL
       WHERE date(created_at) = ?`, today);
  console.log("Cleared today's simulated tracking data.");
}

/* ------------------------------ the driver ------------------------------ */
class Van {
  /**
   * With `emit: false` the van walks the same route without touching the
   * database, which is how the plan's true duration is measured before the
   * real run is anchored to end exactly now.
   */
  constructor(staff, depot, startMs, { emit = true } = {}) {
    this.staff = staff;
    this.pos = { lat: depot.lat + jitter(0.0003), lng: depot.lng + jitter(0.0003) };
    this.t = startMs;
    this.battery = 100;
    this.emit = emit;
    this.overran = false;
    if (!emit) return;
    const r = run('INSERT INTO shifts (staff_id, started_at, start_lat, start_lng) VALUES (?, ?, ?, ?)',
      staff.id, stamp(startMs), this.pos.lat, this.pos.lng);
    this.shiftId = r.lastInsertRowid;
  }

  ping(speedKmh, heading) {
    if (!this.emit) return;
    // Writing a point in the future would be clamped to now by the ingest
    // layer, collapsing the trail. Stop instead.
    if (this.t > Date.now()) { this.overran = true; return; }
    this.battery = Math.max(18, this.battery - 0.02);
    tracking.ingest(this.staff.id, {
      recorded_at: stamp(this.t),
      lat: this.pos.lat,
      lng: this.pos.lng,
      accuracy_m: 6 + Math.abs(jitter(8)),
      speed_kmh: Math.max(0, speedKmh),
      heading: heading ?? null,
      battery: Math.round(this.battery)
    }, { silent: !LIVE });
  }

  /** Drive to a point, emitting a ping every 20 s along the way. */
  driveTo(dest, speedKmh = 28) {
    const total = geo.distance(this.pos.lat, this.pos.lng, dest.lat, dest.lng);
    if (total < 30) { this.pos = { ...dest }; return; }
    const heading = geo.bearing(this.pos.lat, this.pos.lng, dest.lat, dest.lng);
    const seconds = total / (speedKmh / 3.6);
    const steps = Math.max(2, Math.ceil(seconds / MOVING_PING_SEC));
    const origin = { ...this.pos };

    for (let i = 1; i <= steps; i++) {
      const f = i / steps;
      // Real roads bend; nudge the line sideways so the replay is not a ruler.
      const along = geo.offset(origin.lat, origin.lng, total * f, heading);
      const bend = Math.sin(f * Math.PI) * 120;
      const p = geo.offset(along.lat, along.lng, bend, (heading + 90) % 360);
      this.pos = { lat: p.lat + jitter(0.00004), lng: p.lng + jitter(0.00004) };
      this.t += MOVING_PING_SEC * 1000;
      // Traffic: every so often the van crawls.
      this.ping(Math.random() < 0.12 ? 3 + Math.random() * 5 : speedKmh + jitter(9), heading);
    }
    this.pos = { ...dest };
  }

  /** Sit still for N minutes, pinging once a minute like a parked phone. */
  wait(minutes) {
    const steps = Math.max(1, Math.round((minutes * 60) / IDLE_PING_SEC));
    for (let i = 0; i < steps; i++) {
      this.t += IDLE_PING_SEC * 1000;
      const p = { lat: this.pos.lat + jitter(0.00006), lng: this.pos.lng + jitter(0.00006) };
      const keep = this.pos;
      this.pos = p;
      this.ping(0, null);
      this.pos = keep;
    }
  }

  takeBreak(minutes) {
    if (!this.emit) { this.wait(minutes); return; }
    const shift = () => get('SELECT * FROM shifts WHERE id = ?', this.shiftId);
    run('UPDATE shifts SET on_break = 1, break_since = ? WHERE id = ?', stamp(this.t), this.shiftId);
    tracking.beginBreak(this.staff.id, shift(), stamp(this.t));
    this.wait(minutes);
    run('UPDATE shifts SET on_break = 0, break_since = NULL, break_seconds = break_seconds + ? WHERE id = ?',
      Math.round(minutes * 60), this.shiftId);
    tracking.endBreak(this.staff.id, shift(), stamp(this.t));
  }

  task(task, status, extra = {}) {
    if (!this.emit) return;
    deliveries.updateStatus({
      staffId: this.staff.id,
      task: get('SELECT * FROM tasks WHERE id = ?', task.id),
      status,
      lat: this.pos.lat,
      lng: this.pos.lng,
      at: stamp(this.t),
      quiet: !LIVE,
      ...extra
    });
  }
}

/* -------------------------------- plans --------------------------------- */
/**
 * Each plan is a list of steps. Durations are added up first so the day can be
 * anchored to finish exactly now — the vans are mid-round when you open the map.
 */
function buildPlans(staffList, depot) {
  const tasksFor = (id) => all(
    `SELECT * FROM tasks WHERE staff_id = ? AND date(created_at) = ? ORDER BY sequence, id`, id, today);

  const plans = [];
  staffList.forEach((staff, index) => {
    const jobs = tasksFor(staff.id);
    if (!jobs.length) return;
    const steps = [{ type: 'wait', minutes: 8 + index * 2, label: 'loading at depot' }];

    jobs.forEach((job, j) => {
      if (job.lat === null) return;
      steps.push({ type: 'start', task: job });
      steps.push({ type: 'drive', to: { lat: job.lat, lng: job.lng }, speed: 24 + Math.random() * 14 });
      steps.push({ type: 'arrive', task: job });
      steps.push({ type: 'wait', minutes: 7 + Math.random() * 6, label: 'unloading' });
      steps.push({ type: 'deliver', task: job });

      // The behaviour that makes the difference visible.
      if (index === 1 && j === 0) {
        const detour = geo.offset(job.lat, job.lng, 1900, 40 + Math.random() * 200);
        steps.push({ type: 'drive', to: detour, speed: 26 });
        steps.push({ type: 'wait', minutes: 52, label: 'parked — nothing scheduled here' });
      }
      if (index === 2 && j === 0) {
        steps.push({ type: 'break', minutes: 35, label: 'declared lunch break' });
      }
    });

    steps.push({ type: 'drive', to: depot, speed: 30 });
    plans.push({ staff, steps });
  });
  return plans;
}

function runSteps(van, steps) {
  for (const step of steps) {
    if (van.overran) break;
    switch (step.type) {
      case 'wait': van.wait(step.minutes); break;
      case 'break': van.takeBreak(step.minutes); break;
      case 'drive': van.driveTo(step.to, step.speed); break;
      case 'start': van.task(step.task, 'started'); break;
      case 'arrive': van.task(step.task, 'arrived'); break;
      case 'deliver': van.task(step.task, 'delivered', { receiverName: 'Store manager' }); break;
    }
  }
}

/** Walk the plan without writing anything, to learn how long it really takes. */
function planDurationMs(plan, depot) {
  const probe = new Van(plan.staff, depot, 0, { emit: false });
  runSteps(probe, plan.steps);
  return probe.t;
}

/* --------------------------------- run ---------------------------------- */
function main() {
  clearToday();
  if (CLEAR_ONLY) return;

  const depotRow = get("SELECT * FROM geofences WHERE kind = 'depot' ORDER BY id LIMIT 1");
  if (!depotRow) { console.error('No depot geofence found. Run:  npm run seed'); process.exit(1); }
  const depot = { lat: depotRow.lat, lng: depotRow.lng };

  const staffList = all('SELECT * FROM staff WHERE active = 1 ORDER BY id').slice(0, 3);
  if (!staffList.length) { console.error('No staff found. Run:  npm run seed -- --demo'); process.exit(1); }

  const plans = buildPlans(staffList, depot);
  if (!plans.length) {
    console.error('No deliveries assigned for today. Run:  node server/seed.js --demo');
    process.exit(1);
  }

  for (const plan of plans) {
    // Anchor each round so it finishes at this minute: the vans are mid-shift
    // when the dashboard is opened.
    const duration = planDurationMs(plan, depot);
    const van = new Van(plan.staff, depot, Date.now() - duration);
    runSteps(van, plan.steps);

    const card = require('./reports').scorecard(plan.staff.id, today);
    console.log(
      `${plan.staff.name.padEnd(16)} ` +
      `${(card.shift_seconds / 3600).toFixed(1)}h on shift  ` +
      `${card.distance_km.toFixed(1)} km  ` +
      `${card.delivered} delivered  ` +
      `${Math.round(card.unexplained_seconds / 60)} min unexplained  ` +
      `${card.productivity_pct}% productive`
    );
    plan.van = van;
  }

  const alerts = all("SELECT type, message FROM alerts WHERE date(created_at) = ? ORDER BY id", today);
  console.log(`\n${alerts.length} alert(s) raised:`);
  for (const a of alerts) console.log(`  [${a.type}] ${a.message}`);

  if (!LIVE) {
    console.log('\nOpen the dashboard to see the result. Add --live to keep the vans moving.');
    return;
  }

  console.log('\nLive mode: vans keep moving. Ctrl-C to stop.\n');
  const heading = new Map();
  setInterval(() => {
    for (const plan of plans) {
      const van = plan.van;
      if (!van) continue;
      let h = heading.get(van) ?? Math.random() * 360;
      h = (h + jitter(25) + 360) % 360;
      heading.set(van, h);
      const next = geo.offset(van.pos.lat, van.pos.lng, 90 + Math.random() * 90, h);
      van.pos = next;
      van.t = Date.now();
      van.ping(28 + jitter(10), h);
    }
  }, 5000);
}

main();

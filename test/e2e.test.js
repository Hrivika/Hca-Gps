'use strict';
/**
 * End-to-end tests against the real HTTP API.
 *
 *   npm test
 *
 * Everything runs against a throwaway database, so it is safe to run at any
 * time — it never touches the live data in data/.
 */
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const { test, before, after, describe } = require('node:test');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hca-test-'));
process.env.DATA_DIR = tmp;
process.env.DB_FILE = path.join(tmp, 'test.db');
process.env.UPLOAD_DIR = path.join(tmp, 'uploads');

const server = require('../server/index.js');
const { run, get, all, setSetting } = require('../server/db');
const auth = require('../server/auth');
const geo = require('../server/geo');

let base;
let managerCookie = '';
let staffToken = '';
let staffId;

const DEPOT = { lat: 28.6139, lng: 77.2090 };
const iso = (msAgo = 0) => new Date(Date.now() - msAgo).toISOString();

async function call(method, url, { body, token, cookie } = {}) {
  const headers = {};
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (token) headers.Authorization = `Bearer ${token}`;
  if (cookie) headers.Cookie = cookie;
  const res = await fetch(base + url, {
    method, headers, body: body === undefined ? undefined : JSON.stringify(body)
  });
  const text = await res.text();
  let data = null;
  try { data = JSON.parse(text); } catch { data = text; }
  return { status: res.status, data, headers: res.headers };
}

const asManager = (method, url, body) => call(method, url, { body, cookie: managerCookie });
const asStaff = (method, url, body) => call(method, url, { body, token: staffToken });

before(async () => {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}`;

  run('INSERT INTO managers (name, email, password_hash, role) VALUES (?, ?, ?, ?)',
    'Test Manager', 'boss@test.local', auth.hashPassword('secret123'), 'owner');
  run('INSERT INTO staff (code, name, phone, pin_hash) VALUES (?, ?, ?, ?)',
    'T01', 'Test Driver', '+91 90000 12345', auth.hashPassword('4321'));
  staffId = get("SELECT id FROM staff WHERE code = 'T01'").id;
  run('INSERT INTO geofences (name, kind, lat, lng, radius_m, alert_on) VALUES (?, ?, ?, ?, ?, ?)',
    'Test Depot', 'depot', DEPOT.lat, DEPOT.lng, 200, 'both');

  // Deterministic thresholds.
  setSetting('idle_alert_min', 5);
  setSetting('min_stop_seconds', 120);
  setSetting('offline_after_min', 5);
});

after(() => {
  server.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

/* ------------------------------------------------------------------ */
describe('authentication', () => {
  test('manager signs in and receives a session cookie', async () => {
    const res = await call('POST', '/api/auth/manager/login',
      { body: { email: 'boss@test.local', password: 'secret123' } });
    assert.equal(res.status, 200);
    assert.equal(res.data.manager.email, 'boss@test.local');
    managerCookie = res.headers.getSetCookie()[0].split(';')[0];
    assert.match(managerCookie, /^hca_session=/);
  });

  test('a wrong password is refused', async () => {
    const res = await call('POST', '/api/auth/manager/login',
      { body: { email: 'boss@test.local', password: 'wrong' } });
    assert.equal(res.status, 401);
  });

  test('staff signs in with code and PIN', async () => {
    const res = await call('POST', '/api/auth/staff/login', { body: { code: 'T01', pin: '4321' } });
    assert.equal(res.status, 200);
    staffToken = res.data.token;
    assert.ok(staffToken);
  });

  test('a wrong PIN is refused', async () => {
    const res = await call('POST', '/api/auth/staff/login', { body: { code: 'T01', pin: '0000' } });
    assert.equal(res.status, 401);
  });

  test('staff cannot reach manager endpoints', async () => {
    assert.equal((await asStaff('GET', '/api/admin/board')).status, 401);
    assert.equal((await asStaff('GET', '/api/reports/day')).status, 401);
  });

  test('an unauthenticated request is refused', async () => {
    assert.equal((await call('POST', '/api/track', { body: { lat: 1, lng: 1 } })).status, 401);
  });
});

/* ------------------------------------------------------------------ */
describe('shifts and location tracking', () => {
  test('location is rejected before the shift starts', async () => {
    const res = await asStaff('POST', '/api/track', { lat: DEPOT.lat, lng: DEPOT.lng });
    // Accepted and stored, but attached to no shift — so it never counts as work.
    assert.equal(res.status, 200);
    assert.equal(get('SELECT COUNT(*) n FROM pings WHERE shift_id IS NULL AND staff_id = ?', staffId).n, 1);
  });

  test('starting a shift opens exactly one shift', async () => {
    const res = await asStaff('POST', '/api/staff/shift/start', DEPOT);
    assert.equal(res.status, 201);
    // The tests below post points from earlier in the day, so the shift has to
    // have begun before them — as it always does in real use. The API will not
    // backdate a shift, so this is done straight in the database.
    run("UPDATE shifts SET started_at = datetime('now', '-45 minutes') WHERE id = ?", res.data.shift.id);
    const again = await asStaff('POST', '/api/staff/shift/start', DEPOT);
    assert.equal(again.data.already, true);
    assert.equal(get('SELECT COUNT(*) n FROM shifts WHERE staff_id = ? AND ended_at IS NULL', staffId).n, 1);
  });

  test('a batch of points is accepted and the distance is measured', async () => {
    // A 2 km run north-east, one point every 30 seconds.
    const pings = [];
    for (let i = 0; i < 12; i++) {
      const p = geo.offset(DEPOT.lat, DEPOT.lng, i * 180, 45);
      pings.push({
        recorded_at: iso((40 - i) * 30000),
        lat: p.lat, lng: p.lng, accuracy_m: 8, speed_kmh: 26, battery: 90
      });
    }
    const res = await asStaff('POST', '/api/track', { pings });
    assert.equal(res.status, 200);
    assert.equal(res.data.accepted, 12);

    const shift = get('SELECT * FROM shifts WHERE staff_id = ? AND ended_at IS NULL', staffId);
    // ~1.98 km travelled; allow for the jitter filter.
    assert.ok(shift.distance_m > 1500 && shift.distance_m < 2200,
      `expected roughly 2 km, measured ${Math.round(shift.distance_m)} m`);
  });

  test('an out-of-order flush does not invent distance (offline queue)', async () => {
    const before = get('SELECT distance_m FROM shifts WHERE staff_id = ? AND ended_at IS NULL', staffId).distance_m;
    // A point recorded in the middle of the earlier run, arriving late because
    // the van had no signal at the time. It sits ~90 m from its true neighbour,
    // but ~1.3 km from the newest stored fix. Measuring against the wrong one
    // would invent that whole kilometre.
    const middle = geo.offset(DEPOT.lat, DEPOT.lng, 6.5 * 180, 45);
    await asStaff('POST', '/api/track', {
      pings: [{ recorded_at: iso((40 - 6.5) * 30000), lat: middle.lat, lng: middle.lng, accuracy_m: 9, speed_kmh: 24 }]
    });
    const after = get('SELECT distance_m FROM shifts WHERE staff_id = ? AND ended_at IS NULL', staffId).distance_m;
    assert.ok(after - before < 400,
      `a late point added ${Math.round(after - before)} m — it must be measured against its own predecessor in time`);
  });

  test('an impossible jump is flagged as a fake location', async () => {
    const far = geo.offset(DEPOT.lat, DEPOT.lng, 60000, 90); // 60 km away, seconds later
    await asStaff('POST', '/api/track', {
      pings: [{ recorded_at: iso(0), lat: far.lat, lng: far.lng, accuracy_m: 5, speed_kmh: 30 }]
    });
    const alert = get("SELECT * FROM alerts WHERE staff_id = ? AND type = 'teleport'", staffId);
    assert.ok(alert, 'expected a teleport alert');
    assert.equal(get('SELECT suspect FROM pings WHERE staff_id = ? ORDER BY id DESC LIMIT 1', staffId).suspect, 'teleport');
  });
});

/* ------------------------------------------------------------------ */
describe('telling work apart from time-passing', () => {
  test('a brief pause at a junction is not recorded as a stop', async () => {
    const spot = geo.offset(DEPOT.lat, DEPOT.lng, 3000, 200);
    for (const secondsAgo of [300, 280, 260]) {
      await asStaff('POST', '/api/track', {
        pings: [{ recorded_at: iso(secondsAgo * 1000), lat: spot.lat, lng: spot.lng, accuracy_m: 7, speed_kmh: 0 }]
      });
    }
    // Driving on closes the stop, at which point a 40-second pause should be
    // thrown away rather than counted against the driver.
    const away = geo.offset(DEPOT.lat, DEPOT.lng, 3600, 200);
    await asStaff('POST', '/api/track', {
      pings: [{ recorded_at: iso(240 * 1000), lat: away.lat, lng: away.lng, accuracy_m: 7, speed_kmh: 30 }]
    });

    const nearJunction = all('SELECT lat, lng, seconds FROM stops WHERE staff_id = ?', staffId)
      .filter((st) => geo.distance(st.lat, st.lng, spot.lat, spot.lng) < 200);
    assert.equal(nearJunction.length, 0, 'a 40-second pause must not be stored as a stop');
  });

  test('a long stop with no delivery nearby raises an idle alert', async () => {
    const idleSpot = geo.offset(DEPOT.lat, DEPOT.lng, 5000, 120);
    for (let minutesAgo = 30; minutesAgo >= 8; minutesAgo -= 2) {
      await asStaff('POST', '/api/track', {
        pings: [{
          recorded_at: iso(minutesAgo * 60000),
          lat: idleSpot.lat + (Math.random() - 0.5) * 0.00008,
          lng: idleSpot.lng + (Math.random() - 0.5) * 0.00008,
          accuracy_m: 9, speed_kmh: 0
        }]
      });
    }
    const stop = get("SELECT * FROM stops WHERE staff_id = ? AND kind = 'unexplained' ORDER BY id DESC LIMIT 1", staffId);
    assert.ok(stop, 'expected an unexplained stop');
    assert.ok(stop.seconds > 15 * 60, `stop lasted only ${stop.seconds}s`);

    const alert = get("SELECT * FROM alerts WHERE staff_id = ? AND type = 'idle' ORDER BY id DESC LIMIT 1", staffId);
    assert.ok(alert, 'expected an idle alert');
    assert.match(alert.message, /stopped for \d+ min/);
  });

  test('a declared break is counted as a break, not as idling', async () => {
    // The driver has been idling; the seconds already on the clock must survive.
    const idling = get("SELECT * FROM stops WHERE staff_id = ? AND kind = 'unexplained' ORDER BY id DESC LIMIT 1", staffId);
    assert.ok(idling, 'the idle stop from the previous test should still be open');

    assert.equal((await asStaff('POST', '/api/staff/break', { on: true })).status, 200);

    const breakStop = get("SELECT * FROM stops WHERE staff_id = ? AND kind = 'break' ORDER BY id DESC LIMIT 1", staffId);
    assert.ok(breakStop, 'starting a break must open a break stop');
    assert.equal(breakStop.ended_at, null);

    // Declaring a break must not excuse the idling that came before it: the
    // earlier stop is closed and keeps its time, rather than being relabelled.
    const closed = get('SELECT * FROM stops WHERE id = ?', idling.id);
    assert.equal(closed.kind, 'unexplained');
    assert.ok(closed.seconds >= 15 * 60, `earlier idle time was lost (${closed.seconds}s)`);
    assert.equal(get("SELECT COUNT(*) n FROM stops WHERE staff_id = ? AND kind = 'unexplained' AND ended_at IS NULL", staffId).n, 0);

    await asStaff('POST', '/api/staff/break', { on: false });
    assert.equal(get('SELECT on_break FROM shifts WHERE staff_id = ? AND ended_at IS NULL', staffId).on_break, 0);

    // Still parked in the same place afterwards, so a fresh stop starts from
    // the end of the break — never before it.
    const resumed = get("SELECT * FROM stops WHERE staff_id = ? ORDER BY id DESC LIMIT 1", staffId);
    assert.ok(resumed.started_at >= breakStop.started_at,
      'time after a break must not be backdated over the break');
  });

  test('time at the depot counts as work', async () => {
    for (const minutesAgo of [7, 5, 3]) {
      await asStaff('POST', '/api/track', {
        pings: [{ recorded_at: iso(minutesAgo * 60000), lat: DEPOT.lat, lng: DEPOT.lng, accuracy_m: 6, speed_kmh: 0 }]
      });
    }
    const stop = get("SELECT * FROM stops WHERE staff_id = ? ORDER BY id DESC LIMIT 1", staffId);
    assert.equal(stop.kind, 'depot');
  });
});

/* ------------------------------------------------------------------ */
describe('deliveries', () => {
  let taskId;

  test('a manager creates and assigns a delivery', async () => {
    const at = geo.offset(DEPOT.lat, DEPOT.lng, 4000, 300);
    const res = await asManager('POST', '/api/tasks', {
      customer: 'Test Hardware', address: '1 Test Road', reference: 'INV-9001',
      lat: at.lat, lng: at.lng, amount: 5000, staff_id: staffId
    });
    assert.equal(res.status, 201);
    assert.equal(res.data.task.status, 'assigned');
    taskId = res.data.task.id;
  });

  test('the driver sees it in their day', async () => {
    const res = await asStaff('GET', '/api/staff/me/day');
    assert.equal(res.status, 200);
    assert.ok(res.data.tasks.some((t) => t.id === taskId));
  });

  test('a driver cannot touch a delivery that is not theirs', async () => {
    const other = await asManager('POST', '/api/tasks', { customer: 'Someone Else' });
    const res = await asStaff('POST', `/api/staff/tasks/${other.data.task.id}/status`, { status: 'started' });
    assert.equal(res.status, 404);
  });

  test('marking it delivered at the customer records proof and no alert', async () => {
    const task = get('SELECT * FROM tasks WHERE id = ?', taskId);
    const atDoor = geo.offset(task.lat, task.lng, 30, 10);
    const res = await asStaff('POST', `/api/staff/tasks/${taskId}/status`, {
      status: 'delivered', lat: atDoor.lat, lng: atDoor.lng, receiver_name: 'Shop owner'
    });
    assert.equal(res.status, 200);
    assert.equal(res.data.task.status, 'delivered');
    assert.equal(res.data.task.receiver_name, 'Shop owner');
    assert.ok(res.data.task.distance_from_customer_m < 100);
    assert.equal(get("SELECT COUNT(*) n FROM alerts WHERE type = 'far_completion' AND ref_id = ?", taskId).n, 0);
  });

  test('marking one delivered from far away raises an alert', async () => {
    const at = geo.offset(DEPOT.lat, DEPOT.lng, 6000, 90);
    const created = await asManager('POST', '/api/tasks',
      { customer: 'Far Customer', lat: at.lat, lng: at.lng, staff_id: staffId });
    const far = geo.offset(at.lat, at.lng, 4000, 180);

    const res = await asStaff('POST', `/api/staff/tasks/${created.data.task.id}/status`, {
      status: 'delivered', lat: far.lat, lng: far.lng, receiver_name: 'Someone'
    });
    assert.equal(res.status, 200);
    assert.ok(res.data.task.distance_from_customer_m > 3500);
    const alert = get("SELECT * FROM alerts WHERE type = 'far_completion' AND ref_id = ?", created.data.task.id);
    assert.ok(alert, 'expected a far-completion alert');
    assert.match(alert.message, /km away/);
  });

  test('a failed delivery tells the manager why', async () => {
    const created = await asManager('POST', '/api/tasks', { customer: 'Closed Shop', staff_id: staffId });
    await asStaff('POST', `/api/staff/tasks/${created.data.task.id}/status`, {
      status: 'failed', failure_reason: 'Shop closed'
    });
    const alert = get("SELECT * FROM alerts WHERE type = 'failed_delivery' AND ref_id = ?", created.data.task.id);
    assert.ok(alert);
    assert.match(alert.message, /Shop closed/);
  });
});

/* ------------------------------------------------------------------ */
describe('reporting', () => {
  test('the live board describes the driver', async () => {
    const res = await asManager('GET', '/api/admin/board');
    assert.equal(res.status, 200);
    const me = res.data.board.find((s) => s.staff_id === staffId);
    assert.ok(me);
    assert.equal(me.on_shift, true);
    assert.ok(me.delivered_today >= 1);
    assert.ok(['moving', 'stopped', 'idle_long', 'at_customer', 'at_depot', 'offline', 'break'].includes(me.status));
  });

  test('the scorecard adds up to the shift', async () => {
    const today = new Date().toISOString().slice(0, 10);
    const res = await asManager('GET', `/api/reports/staff/${staffId}?date=${today}`);
    assert.equal(res.status, 200);
    const c = res.data;
    const parts = c.driving_seconds + c.customer_seconds + c.depot_seconds + c.break_seconds + c.unexplained_seconds;
    assert.ok(Math.abs(parts - c.shift_seconds) <= 2,
      `the buckets (${parts}s) should account for the whole shift (${c.shift_seconds}s)`);
    assert.ok(c.unexplained_seconds > 0, 'the idle period should be reported');
    assert.ok(c.productivity_pct >= 0 && c.productivity_pct <= 100);
  });

  test('the trail can be replayed', async () => {
    const today = new Date().toISOString().slice(0, 10);
    const res = await asManager('GET', `/api/reports/trail/${staffId}?date=${today}`);
    assert.equal(res.status, 200);
    assert.ok(res.data.points.length > 10);
    assert.ok(res.data.stops.length >= 1);
    const times = res.data.points.map((p) => p.recorded_at);
    assert.deepEqual(times, [...times].sort(), 'the trail must come back in time order');
  });

  test('the CSV export carries the headline figures', async () => {
    const today = new Date().toISOString().slice(0, 10);
    const res = await call('GET', `/api/reports/range.csv?from=${today}&to=${today}`, { cookie: managerCookie });
    assert.equal(res.status, 200);
    assert.match(res.data, /staff_name,.*unexplained_hours/);
    assert.match(res.data, /Test Driver/);
  });

  test('tracking rules can be changed from the dashboard', async () => {
    const res = await asManager('PUT', '/api/admin/settings', { idle_alert_min: 20 });
    assert.equal(res.status, 200);
    assert.equal(res.data.settings.idle_alert_min, 20);
    await asManager('PUT', '/api/admin/settings', { idle_alert_min: 5 });
  });
});

/* ------------------------------------------------------------------ */
describe('background tracking from the app', () => {
  const healthy = {
    platform: 'android', manufacturer: 'Samsung', model: 'SM-A155F', osVersion: '14',
    sdkInt: 34, appVersion: '1.0.0', locationPermission: true, backgroundPermission: true,
    notificationsPermission: true, locationServicesOn: true, batteryUnrestricted: true,
    needsAutostartSetup: false, serviceRunning: true, queued: 0, lastError: ''
  };

  test('a correctly set up phone reports clean and raises nothing', async () => {
    const res = await asStaff('POST', '/api/staff/device', healthy);
    assert.equal(res.status, 200);
    assert.equal(res.data.device.healthy, true);
    assert.deepEqual(res.data.device.problems, []);
    assert.equal(get("SELECT COUNT(*) n FROM alerts WHERE staff_id = ? AND type = 'device'", staffId).n, 0);
  });

  test('a phone that will stop reporting in a pocket raises an alert', async () => {
    const res = await asStaff('POST', '/api/staff/device',
      { ...healthy, backgroundPermission: false, batteryUnrestricted: false, manufacturer: 'Xiaomi', needsAutostartSetup: true });
    assert.equal(res.status, 200);
    assert.equal(res.data.device.healthy, false);

    const keys = res.data.device.problems.map((p) => p.key);
    assert.ok(keys.includes('background_permission'), 'should flag background location');
    assert.ok(keys.includes('battery'), 'should flag battery restriction');
    assert.ok(keys.includes('autostart'), 'should flag autostart on a Xiaomi phone');

    const alert = get("SELECT * FROM alerts WHERE staff_id = ? AND type = 'device' ORDER BY id DESC LIMIT 1", staffId);
    assert.ok(alert, 'expected a device alert');
    assert.equal(alert.severity, 'high');
    assert.match(alert.message, /only shared while the app is open/i);
  });

  test('the same fault is not re-alerted all day, even as other faults shift', async () => {
    const before = get("SELECT COUNT(*) n FROM alerts WHERE staff_id = ? AND type = 'device'", staffId).n;
    // Same leading fault, different secondary faults and a different handset.
    await asStaff('POST', '/api/staff/device', { ...healthy, backgroundPermission: false });
    await asStaff('POST', '/api/staff/device',
      { ...healthy, backgroundPermission: false, batteryUnrestricted: false, notificationsPermission: false });
    const after = get("SELECT COUNT(*) n FROM alerts WHERE staff_id = ? AND type = 'device'", staffId).n;
    assert.equal(after, before, 'a phone already reported must not fill the alert feed');
  });

  test('the dashboard shows the phone next to the driver', async () => {
    const res = await asManager('GET', '/api/admin/board');
    const me = res.data.board.find((s) => s.staff_id === staffId);
    assert.ok(me.device, 'the live board should carry the device');
    assert.equal(me.device.healthy, false);
    assert.equal(me.device.background_permission, false);
    assert.match(me.device.model, /Samsung|Xiaomi/);
  });

  test('a fix the phone knows is fake is caught and flagged', async () => {
    const spot = geo.offset(DEPOT.lat, DEPOT.lng, 2500, 70);
    await asStaff('POST', '/api/track', {
      pings: [{ recorded_at: iso(0), lat: spot.lat, lng: spot.lng, accuracy_m: 4, speed_kmh: 30, mock: true }]
    });
    const ping = get('SELECT * FROM pings WHERE staff_id = ? ORDER BY id DESC LIMIT 1', staffId);
    assert.equal(ping.suspect, 'mock');
    assert.equal(ping.distance_m, 0, 'a faked fix must not count towards distance');

    const alert = get("SELECT * FROM alerts WHERE staff_id = ? AND type = 'mock_location' ORDER BY id DESC LIMIT 1", staffId);
    assert.ok(alert, 'expected a fake-GPS alert');
    assert.equal(alert.severity, 'high');
  });

  test('the app origin is allowed through CORS, others are not', async () => {
    const allowed = await fetch(base + '/api/track', {
      method: 'OPTIONS',
      headers: { Origin: 'https://localhost', 'Access-Control-Request-Method': 'POST' }
    });
    assert.equal(allowed.status, 204);
    assert.equal(allowed.headers.get('access-control-allow-origin'), 'https://localhost');
    // Never with cookies: staff calls carry a bearer token instead.
    assert.equal(allowed.headers.get('access-control-allow-credentials'), null);

    const blocked = await fetch(base + '/api/track', {
      method: 'OPTIONS',
      headers: { Origin: 'https://evil.example', 'Access-Control-Request-Method': 'POST' }
    });
    assert.equal(blocked.status, 403);
    assert.equal(blocked.headers.get('access-control-allow-origin'), null);
  });
});

/* ------------------------------------------------------------------ */
describe('the working day follows the business, not UTC', () => {
  const time = require('../server/time');
  const reports = require('../server/reports');
  let nightId;

  before(() => {
    run('INSERT INTO staff (code, name, pin_hash) VALUES (?, ?, ?)',
      'T02', 'Night Driver', auth.hashPassword('4321'));
    nightId = get("SELECT id FROM staff WHERE code = 'T02'").id;
  });

  test('a day is bounded by the local clock, not the UTC one', () => {
    setSetting('timezone', 'Asia/Kolkata');
    const [from, to] = time.dayBounds('2026-03-10');
    // India is 5h30m ahead, so its day starts at 18:30 UTC the evening before.
    assert.equal(from, '2026-03-09 18:30:00');
    assert.equal(to, '2026-03-10 18:29:59');

    setSetting('timezone', 'UTC');
    assert.deepEqual(time.dayBounds('2026-03-10'), ['2026-03-10 00:00:00', '2026-03-10 23:59:59']);
  });

  test('an unknown zone is refused rather than silently shifting every date', async () => {
    const res = await asManager('PUT', '/api/admin/settings', { timezone: 'Mars/Olympus' });
    assert.equal(res.status, 400);
    assert.match(res.data.error, /not a time zone/);
  });

  test('a shift that crosses UTC midnight is counted once, in full', () => {
    setSetting('timezone', 'Asia/Kolkata');
    const today = time.localDate();
    const [from] = time.dayBounds(today);

    // Four hours starting an hour into the local day — which, for India,
    // straddles UTC midnight.
    const start = new Date(Date.parse(from + 'Z') + 60 * 60 * 1000);
    const end = new Date(start.getTime() + 4 * 60 * 60 * 1000);
    const stamp = (d) => d.toISOString().replace('T', ' ').slice(0, 19);
    run('INSERT INTO shifts (staff_id, started_at, ended_at, distance_m) VALUES (?, ?, ?, ?)',
      nightId, stamp(start), stamp(end), 42000);

    const card = reports.scorecard(nightId, today);
    assert.ok(Math.abs(card.shift_seconds - 4 * 3600) < 60,
      `the whole shift should count once (got ${(card.shift_seconds / 3600).toFixed(2)}h)`);
    assert.equal(card.distance_km, 42);

    // Under UTC the same shift is sliced at midnight and reads as much shorter.
    setSetting('timezone', 'UTC');
    const utcCard = reports.scorecard(nightId, time.localDate());
    assert.ok(utcCard.shift_seconds < card.shift_seconds,
      'this is the behaviour the setting exists to correct');

    setSetting('timezone', 'UTC');
  });
});

/* ------------------------------------------------------------------ */
describe('sending updates to phones in the field', () => {
  let webVersion;

  test('the app is told which version it should be running', async () => {
    const res = await asStaff('GET', '/api/app/manifest?web=wnothing&code=1');
    assert.equal(res.status, 200);
    assert.match(res.data.web.version, /^w[0-9a-f]{11}$/);
    assert.equal(res.data.web.update, true, 'a phone on an old bundle needs the new one');
    assert.match(res.data.web.sha256, /^[0-9a-f]{64}$/);
    webVersion = res.data.web.version;
  });

  test('a phone already up to date is told to do nothing', async () => {
    const res = await asStaff('GET', `/api/app/manifest?web=${webVersion}&code=1`);
    assert.equal(res.data.web.update, false);
  });

  test('a freshly installed phone is not made to re-download what it shipped with', async () => {
    // The APK carries a stamped version; reporting it must count as current.
    const webbundle = require('../server/webbundle');
    const builtIn = webbundle.files('').find((f) => f.name === 'server-config.js').data.toString();
    const stamped = /HCA_WEB_VERSION = "([^"]+)"/.exec(builtIn)[1];
    const res = await asStaff('GET', `/api/app/manifest?web=${stamped}&code=1`);
    assert.equal(res.data.web.update, false,
      'a new install already has the current bundle inside it');
  });

  test('the bundle downloads and matches the checksum it advertised', async () => {
    const res = await fetch(base + '/api/app/web.zip', { headers: { Authorization: `Bearer ${staffToken}` } });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('x-bundle-version'), webVersion);

    const body = Buffer.from(await res.arrayBuffer());
    const digest = require('node:crypto').createHash('sha256').update(body).digest('hex');
    assert.equal(digest, res.headers.get('x-bundle-sha256'), 'the delivered bytes must match the checksum');
    assert.equal(body.subarray(0, 2).toString(), 'PK', 'should be a zip archive');
    assert.ok(body.length > 5000);
  });

  test('the version changes when the app changes, and only then', async () => {
    const webbundle = require('../server/webbundle');
    const before = webbundle.currentVersion();
    assert.equal(webbundle.currentVersion(), before, 'the same files must give the same version');

    // A version that moved with the file order or the server address would
    // make every phone download the bundle it already has, over and over.
    assert.equal(webbundle.version(webbundle.files('').reverse()), before,
      'the version must not depend on the order of the files');
    assert.equal(webbundle.version(webbundle.files('https://elsewhere.example')), before,
      'the version must not depend on which server it is built for');

    const stamped = webbundle.files('').find((f) => f.name === 'server-config.js').data.toString();
    assert.ok(stamped.includes(`"${before}"`),
      'the bundle must carry its own version, so a phone knows what it is running');

    const staffJs = path.join(__dirname, '..', 'public', 'staff', 'staff.js');
    const original = fs.readFileSync(staffJs);
    try {
      fs.writeFileSync(staffJs, Buffer.concat([original, Buffer.from('\n// a change\n')]));
      assert.notEqual(webbundle.currentVersion(), before, 'changing the app must publish a new version');
    } finally {
      fs.writeFileSync(staffJs, original);
    }
    assert.equal(webbundle.currentVersion(), before, 'reverting must restore the old version');
  });

  test('the running version of every phone is visible to the manager', async () => {
    const res = await asManager('GET', '/api/admin/releases');
    assert.equal(res.status, 200);
    const mine = res.data.rollout.phones.find((p) => p.id === staffId);
    assert.ok(mine, 'the driver should appear in the rollout');
    assert.equal(mine.web_version, webVersion);
    assert.equal(mine.web_current, true);
  });

  test('a new build is published and offered to older phones', async () => {
    // A minimal file that passes the "is this actually an APK" check.
    const fakeApk = Buffer.concat([Buffer.from('PK\x03\x04'), Buffer.alloc(4000, 7)]);
    const upload = await fetch(
      base + '/api/admin/releases?versionCode=2&versionName=1.1.0&notes=' + encodeURIComponent('Faster location updates'),
      { method: 'POST', headers: { Cookie: managerCookie, 'Content-Type': 'application/octet-stream' }, body: fakeApk }
    );
    assert.equal(upload.status, 201);
    const release = (await upload.json()).release;
    assert.equal(release.version_code, 2);
    assert.equal(release.version_name, '1.1.0');

    const onOld = await asStaff('GET', '/api/app/manifest?web=' + webVersion + '&code=1');
    assert.equal(onOld.data.apk.update, true, 'a phone on version 1 should be offered version 2');
    assert.equal(onOld.data.apk.notes, 'Faster location updates');
    assert.equal(onOld.data.apk.mandatory, false);

    const onNew = await asStaff('GET', '/api/app/manifest?web=' + webVersion + '&code=2');
    assert.equal(onNew.data.apk.update, false, 'a phone already on version 2 should not be prompted');

    const download = await fetch(base + onOld.data.apk.url, { headers: { Authorization: `Bearer ${staffToken}` } });
    assert.equal(download.status, 200);
    const bytes = Buffer.from(await download.arrayBuffer());
    assert.equal(require('node:crypto').createHash('sha256').update(bytes).digest('hex'), release.sha256);
  });

  test('a build can be made mandatory, and withdrawn', async () => {
    const list = await asManager('GET', '/api/admin/releases');
    const release = list.data.releases[0];

    await asManager('PATCH', `/api/admin/releases/${release.id}`, { mandatory: true });
    let manifest = await asStaff('GET', '/api/app/manifest?code=1');
    assert.equal(manifest.data.apk.mandatory, true);

    // Withdrawing a bad build must stop it being offered at all.
    await asManager('PATCH', `/api/admin/releases/${release.id}`, { enabled: false });
    manifest = await asStaff('GET', '/api/app/manifest?code=1');
    assert.equal(manifest.data.apk, null, 'a withdrawn build must not be offered');

    await asManager('PATCH', `/api/admin/releases/${release.id}`, { enabled: true, mandatory: false });
  });

  test('something that is not an APK is refused', async () => {
    const res = await fetch(base + '/api/admin/releases?versionCode=9&versionName=9.0',
      { method: 'POST', headers: { Cookie: managerCookie }, body: Buffer.from('this is not an apk') });
    assert.equal(res.status, 400);
  });

  test('updates are not served to anyone who is not signed in', async () => {
    assert.equal((await call('GET', '/api/app/manifest')).status, 401);
    assert.equal((await call('GET', '/api/app/web.zip')).status, 401);
    assert.equal((await call('GET', '/api/admin/releases')).status, 401);
    assert.equal((await asStaff('GET', '/api/admin/releases')).status, 401);
  });
});

/* ------------------------------------------------------------------ */
describe('ending the day', () => {
  test('ending the shift closes the open stop and stops tracking', async () => {
    const res = await asStaff('POST', '/api/staff/shift/end', DEPOT);
    assert.equal(res.status, 200);
    assert.ok(res.data.shift.ended_at);
    assert.equal(get('SELECT COUNT(*) n FROM stops WHERE staff_id = ? AND ended_at IS NULL', staffId).n, 0);
    assert.equal(get('SELECT COUNT(*) n FROM shifts WHERE staff_id = ? AND ended_at IS NULL', staffId).n, 0);
  });

  test('the driver shows as off duty', async () => {
    const res = await asManager('GET', '/api/admin/board');
    assert.equal(res.data.board.find((s) => s.staff_id === staffId).status, 'off_duty');
  });

  test('signing out invalidates the token', async () => {
    await asStaff('POST', '/api/auth/logout');
    assert.equal((await asStaff('GET', '/api/staff/me/day')).status, 401);
  });
});

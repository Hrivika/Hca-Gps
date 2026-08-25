'use strict';
const { all, get, run, settings, setSetting } = require('../db');
const config = require('../config');
const auth = require('../auth');
const { json, readBody } = require('../http');
const tracking = require('../tracking');
const { publish } = require('../sse');

module.exports = (router) => {
  /* ----------------------------- live ------------------------------ */
  router.get('/api/admin/board', async (req, res) => {
    if (!auth.requireManager(req, res)) return;
    json(res, 200, { board: tracking.liveBoard(), server_time: tracking.iso() });
  });

  router.get('/api/admin/staff/:id/state', async (req, res) => {
    if (!auth.requireManager(req, res)) return;
    const state = tracking.liveState(Number(req.params.id));
    if (!state) return json(res, 404, { error: 'Staff not found' });
    json(res, 200, state);
  });

  /* ---------------------------- staff CRUD -------------------------- */
  router.get('/api/admin/staff', async (req, res) => {
    if (!auth.requireManager(req, res)) return;
    json(res, 200, {
      staff: all(`SELECT id, code, name, phone, vehicle, active, created_at FROM staff ORDER BY active DESC, name`)
    });
  });

  router.post('/api/admin/staff', async (req, res) => {
    if (!auth.requireManager(req, res)) return;
    const b = await readBody(req);
    const code = String(b.code || '').trim();
    const name = String(b.name || '').trim();
    const pin = String(b.pin || '').trim();
    if (!code || !name || pin.length < 4) {
      return json(res, 400, { error: 'Staff code, name and a PIN of at least 4 digits are required' });
    }
    if (get('SELECT 1 FROM staff WHERE lower(code) = lower(?)', code)) {
      return json(res, 409, { error: `Staff code ${code} is already in use` });
    }
    const r = run('INSERT INTO staff (code, name, phone, vehicle, pin_hash) VALUES (?, ?, ?, ?, ?)',
      code, name, b.phone || null, b.vehicle || null, auth.hashPassword(pin));
    json(res, 201, { ok: true, staff: get('SELECT id, code, name, phone, vehicle, active FROM staff WHERE id = ?', r.lastInsertRowid) });
  });

  router.patch('/api/admin/staff/:id', async (req, res) => {
    if (!auth.requireManager(req, res)) return;
    const b = await readBody(req);
    const id = Number(req.params.id);
    const staff = get('SELECT * FROM staff WHERE id = ?', id);
    if (!staff) return json(res, 404, { error: 'Staff not found' });

    const sets = [], vals = [];
    for (const f of ['name', 'phone', 'vehicle']) {
      if (b[f] !== undefined) { sets.push(`${f} = ?`); vals.push(b[f]); }
    }
    if (b.active !== undefined) { sets.push('active = ?'); vals.push(b.active ? 1 : 0); }
    if (b.pin) {
      if (String(b.pin).trim().length < 4) return json(res, 400, { error: 'PIN must be at least 4 digits' });
      sets.push('pin_hash = ?'); vals.push(auth.hashPassword(String(b.pin).trim()));
    }
    if (!sets.length) return json(res, 400, { error: 'Nothing to update' });
    vals.push(id);
    run(`UPDATE staff SET ${sets.join(', ')} WHERE id = ?`, ...vals);
    json(res, 200, { ok: true, staff: get('SELECT id, code, name, phone, vehicle, active FROM staff WHERE id = ?', id) });
  });

  /** A driver who forgets to clock off would otherwise look "offline" all night. */
  router.post('/api/admin/staff/:id/end-shift', async (req, res) => {
    if (!auth.requireManager(req, res)) return;
    const id = Number(req.params.id);
    const shift = get('SELECT * FROM shifts WHERE staff_id = ? AND ended_at IS NULL ORDER BY id DESC LIMIT 1', id);
    if (!shift) return json(res, 400, { error: 'That staff member is not on shift' });
    const stop = tracking.openStop(shift.id);
    if (stop) tracking.closeStop(stop, tracking.iso());
    run('UPDATE shifts SET ended_at = ?, on_break = 0, break_since = NULL WHERE id = ?', tracking.iso(), shift.id);
    publish('board', tracking.liveBoard());
    json(res, 200, { ok: true });
  });

  /* ----------------------------- alerts ---------------------------- */
  router.get('/api/admin/alerts', async (req, res) => {
    if (!auth.requireManager(req, res)) return;
    const limit = Math.min(500, Number(req.query.limit) || 100);
    const rows = req.query.unseen === '1'
      ? all(`SELECT a.*, s.name AS staff_name FROM alerts a LEFT JOIN staff s ON s.id = a.staff_id
             WHERE a.seen_at IS NULL ORDER BY a.created_at DESC LIMIT ?`, limit)
      : all(`SELECT a.*, s.name AS staff_name FROM alerts a LEFT JOIN staff s ON s.id = a.staff_id
             ORDER BY a.created_at DESC LIMIT ?`, limit);
    json(res, 200, { alerts: rows, unseen: get('SELECT COUNT(*) n FROM alerts WHERE seen_at IS NULL').n });
  });

  router.post('/api/admin/alerts/seen', async (req, res) => {
    if (!auth.requireManager(req, res)) return;
    const { ids } = await readBody(req);
    if (Array.isArray(ids) && ids.length) {
      const list = ids.map(Number).filter(Number.isFinite);
      if (list.length) {
        run(`UPDATE alerts SET seen_at = datetime('now') WHERE id IN (${list.map(() => '?').join(',')})`, ...list);
      }
    } else {
      run("UPDATE alerts SET seen_at = datetime('now') WHERE seen_at IS NULL");
    }
    json(res, 200, { ok: true, unseen: get('SELECT COUNT(*) n FROM alerts WHERE seen_at IS NULL').n });
  });

  /* --------------------------- geofences --------------------------- */
  router.get('/api/admin/geofences', async (req, res) => {
    if (!auth.requireManager(req, res)) return;
    json(res, 200, { geofences: all('SELECT * FROM geofences ORDER BY name') });
  });

  router.post('/api/admin/geofences', async (req, res) => {
    if (!auth.requireManager(req, res)) return;
    const b = await readBody(req);
    if (!b.name || !Number.isFinite(Number(b.lat)) || !Number.isFinite(Number(b.lng))) {
      return json(res, 400, { error: 'Name and a location are required' });
    }
    const r = run('INSERT INTO geofences (name, kind, lat, lng, radius_m, alert_on) VALUES (?, ?, ?, ?, ?, ?)',
      String(b.name).trim(), b.kind || 'depot', Number(b.lat), Number(b.lng),
      Number(b.radius_m) || 150, b.alert_on || 'none');
    json(res, 201, { ok: true, geofence: get('SELECT * FROM geofences WHERE id = ?', r.lastInsertRowid) });
  });

  router.delete('/api/admin/geofences/:id', async (req, res) => {
    if (!auth.requireManager(req, res)) return;
    run('DELETE FROM geofences WHERE id = ?', Number(req.params.id));
    json(res, 200, { ok: true });
  });

  /* --------------------------- settings ---------------------------- */
  router.get('/api/admin/settings', async (req, res) => {
    if (!auth.requireManager(req, res)) return;
    const current = settings();
    delete current.__secret;
    json(res, 200, { settings: current, defaults: config.defaults });
  });

  router.put('/api/admin/settings', async (req, res) => {
    if (!auth.requireManager(req, res)) return;
    const b = await readBody(req);
    const allowed = Object.keys(config.defaults);
    const applied = {};
    for (const [k, v] of Object.entries(b)) {
      if (!allowed.includes(k)) continue;

      if (k === 'timezone') {
        // Only a zone the system actually knows, or every date would shift.
        try {
          new Intl.DateTimeFormat('en-US', { timeZone: String(v) });
        } catch {
          return json(res, 400, { error: `${v} is not a time zone this server knows` });
        }
        setSetting(k, String(v));
        applied[k] = String(v);
        continue;
      }

      const n = Number(v);
      if (!Number.isFinite(n) || n < 0) continue;
      setSetting(k, n);
      applied[k] = n;
    }
    json(res, 200, { ok: true, applied, settings: settings() });
  });
};

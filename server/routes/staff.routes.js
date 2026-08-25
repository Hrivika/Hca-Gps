'use strict';
/** Endpoints the staff mobile app calls. */
const fs = require('node:fs');
const path = require('node:path');
const { all, get, run, settings } = require('../db');
const config = require('../config');
const { requireStaff } = require('../auth');
const { json, readBody } = require('../http');
const tracking = require('../tracking');
const deliveries = require('../deliveries');
const devices = require('../devices');
const { publish } = require('../sse');

const iso = tracking.iso;

/** Store a base64 data-URL photo on disk and return its public path. */
function savePhoto(dataUrl, taskId) {
  const m = /^data:image\/(png|jpe?g|webp);base64,(.+)$/i.exec(String(dataUrl || ''));
  if (!m) return null;
  const ext = m[1].toLowerCase() === 'png' ? 'png' : m[1].toLowerCase() === 'webp' ? 'webp' : 'jpg';
  const name = `pod-${taskId}-${Date.now()}.${ext}`;
  fs.writeFileSync(path.join(config.uploadDir, name), Buffer.from(m[2], 'base64'));
  return `/uploads/${name}`;
}

module.exports = (router) => {
  /* ------------------------------ shift ---------------------------- */
  router.post('/api/staff/shift/start', async (req, res) => {
    const user = requireStaff(req, res); if (!user) return;
    const body = await readBody(req);
    const open = get('SELECT * FROM shifts WHERE staff_id = ? AND ended_at IS NULL ORDER BY id DESC LIMIT 1', user.id);
    if (open) return json(res, 200, { ok: true, shift: open, already: true });

    const r = run(
      'INSERT INTO shifts (staff_id, started_at, start_lat, start_lng) VALUES (?, ?, ?, ?)',
      user.id, iso(), body.lat ?? null, body.lng ?? null
    );
    const shift = get('SELECT * FROM shifts WHERE id = ?', r.lastInsertRowid);
    publish('board', tracking.liveBoard());
    json(res, 201, { ok: true, shift });
  });

  router.post('/api/staff/shift/end', async (req, res) => {
    const user = requireStaff(req, res); if (!user) return;
    const body = await readBody(req);
    const shift = get('SELECT * FROM shifts WHERE staff_id = ? AND ended_at IS NULL ORDER BY id DESC LIMIT 1', user.id);
    if (!shift) return json(res, 400, { error: 'No shift in progress' });

    const stop = tracking.openStop(shift.id);
    if (stop) tracking.closeStop(stop, iso());

    let breakSeconds = shift.break_seconds;
    if (shift.on_break && shift.break_since) breakSeconds += Math.round(tracking.secondsBetween(shift.break_since, iso()));

    run('UPDATE shifts SET ended_at = ?, end_lat = ?, end_lng = ?, on_break = 0, break_since = NULL, break_seconds = ? WHERE id = ?',
      iso(), body.lat ?? null, body.lng ?? null, breakSeconds, shift.id);

    publish('board', tracking.liveBoard());
    json(res, 200, { ok: true, shift: get('SELECT * FROM shifts WHERE id = ?', shift.id) });
  });

  router.post('/api/staff/break', async (req, res) => {
    const user = requireStaff(req, res); if (!user) return;
    const { on } = await readBody(req);
    const shift = get('SELECT * FROM shifts WHERE staff_id = ? AND ended_at IS NULL ORDER BY id DESC LIMIT 1', user.id);
    if (!shift) return json(res, 400, { error: 'Start your shift first' });

    const now = iso();
    if (on) {
      if (shift.on_break) return json(res, 200, { ok: true, shift, already: true });
      run('UPDATE shifts SET on_break = 1, break_since = ? WHERE id = ?', now, shift.id);
      tracking.beginBreak(user.id, shift, now);
    } else {
      const extra = shift.break_since ? Math.round(tracking.secondsBetween(shift.break_since, now)) : 0;
      run('UPDATE shifts SET on_break = 0, break_since = NULL, break_seconds = break_seconds + ? WHERE id = ?', extra, shift.id);
      tracking.endBreak(user.id, shift, now);
    }
    publish('board', tracking.liveBoard());
    json(res, 200, { ok: true, shift: get('SELECT * FROM shifts WHERE id = ?', shift.id) });
  });

  /* ------------------------------ my day --------------------------- */
  router.get('/api/staff/me/day', async (req, res) => {
    const user = requireStaff(req, res); if (!user) return;
    const shift = get('SELECT * FROM shifts WHERE staff_id = ? AND ended_at IS NULL ORDER BY id DESC LIMIT 1', user.id);
    const tasks = all(
      `SELECT id, reference, customer, phone, address, lat, lng, notes, amount, sequence, status,
              due_by, started_at, arrived_at, completed_at
       FROM tasks
       WHERE staff_id = ?
         AND (status IN ('assigned','started','arrived')
              OR completed_at BETWEEN ? AND ?)
       ORDER BY CASE status WHEN 'started' THEN 0 WHEN 'arrived' THEN 0 WHEN 'assigned' THEN 1 ELSE 2 END,
                sequence, id`,
      user.id, ...require('../time').dayBounds(require('../time').localDate())
    );
    json(res, 200, {
      staff: user.staff,
      shift,
      state: tracking.liveState(user.id),
      tasks,
      settings: { ping_seconds_moving: 15, ping_seconds_idle: 60, ...settings() }
    });
  });

  /* --------------------------- device health ----------------------- */
  /** The app reports how the phone is set up, so problems surface early. */
  router.post('/api/staff/device', async (req, res) => {
    const user = requireStaff(req, res); if (!user) return;
    const report = await readBody(req);
    const device = devices.record(user.id, report || {});
    publish('board', tracking.liveBoard());
    json(res, 200, { ok: true, device });
  });

  /* --------------------------- task actions ------------------------ */
  router.post('/api/staff/tasks/:id/status', async (req, res) => {
    const user = requireStaff(req, res); if (!user) return;
    const body = await readBody(req);
    const task = get('SELECT * FROM tasks WHERE id = ? AND staff_id = ?', Number(req.params.id), user.id);
    if (!task) return json(res, 404, { error: 'Delivery not found or not assigned to you' });
    if (!deliveries.VALID.includes(String(body.status || ''))) return json(res, 400, { error: 'Unknown status' });

    const updated = deliveries.updateStatus({
      staffId: user.id,
      task,
      status: String(body.status),
      lat: Number.isFinite(Number(body.lat)) ? Number(body.lat) : null,
      lng: Number.isFinite(Number(body.lng)) ? Number(body.lng) : null,
      receiverName: body.receiver_name || null,
      failureReason: body.failure_reason || null,
      photoPath: body.photo ? savePhoto(body.photo, task.id) : null,
      signature: body.signature || null
    });
    json(res, 200, { ok: true, task: updated });
  });
};

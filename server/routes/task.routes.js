'use strict';
/** Delivery jobs: creation, assignment and progress, from the manager side. */
const { all, get, run } = require('../db');
const { requireManager, requireAny } = require('../auth');
const { json, readBody } = require('../http');
const tracking = require('../tracking');
const { publish } = require('../sse');

const SELECT = `SELECT t.*, s.name AS staff_name, s.code AS staff_code
                FROM tasks t LEFT JOIN staff s ON s.id = t.staff_id`;

module.exports = (router) => {
  router.get('/api/tasks', async (req, res) => {
    if (!requireManager(req, res)) return;
    const where = [], args = [];
    if (req.query.date) { where.push("date(t.created_at) = ? OR date(t.completed_at) = ?"); args.push(req.query.date, req.query.date); }
    if (req.query.staff_id) { where.push('t.staff_id = ?'); args.push(Number(req.query.staff_id)); }
    if (req.query.status) { where.push('t.status = ?'); args.push(req.query.status); }
    if (req.query.open === '1') where.push("t.status IN ('pending','assigned','started','arrived')");
    const sql = `${SELECT} ${where.length ? 'WHERE ' + where.map((w) => `(${w})`).join(' AND ') : ''}
                 ORDER BY t.status = 'pending' DESC, t.sequence, t.id DESC LIMIT 500`;
    json(res, 200, { tasks: all(sql, ...args) });
  });

  router.get('/api/tasks/:id', async (req, res) => {
    const user = requireAny(req, res); if (!user) return;
    const task = get(`${SELECT} WHERE t.id = ?`, Number(req.params.id));
    if (!task) return json(res, 404, { error: 'Delivery not found' });
    if (user.kind === 'staff' && task.staff_id !== user.id) return json(res, 403, { error: 'Not your delivery' });
    json(res, 200, { task, events: all('SELECT * FROM task_events WHERE task_id = ? ORDER BY at', task.id) });
  });

  router.post('/api/tasks', async (req, res) => {
    if (!requireManager(req, res)) return;
    const b = await readBody(req);
    if (!String(b.customer || '').trim()) return json(res, 400, { error: 'Customer name is required' });

    const staffId = b.staff_id ? Number(b.staff_id) : null;
    const sequence = Number.isFinite(Number(b.sequence)) ? Number(b.sequence)
      : (get('SELECT COALESCE(MAX(sequence), 0) + 1 AS n FROM tasks WHERE staff_id IS ?', staffId).n || 1);

    const r = run(
      `INSERT INTO tasks (reference, customer, phone, address, lat, lng, notes, amount, staff_id, sequence, status, due_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      b.reference || null, String(b.customer).trim(), b.phone || null, b.address || null,
      Number.isFinite(Number(b.lat)) ? Number(b.lat) : null,
      Number.isFinite(Number(b.lng)) ? Number(b.lng) : null,
      b.notes || null, Number.isFinite(Number(b.amount)) ? Number(b.amount) : null,
      staffId, sequence, staffId ? 'assigned' : 'pending', b.due_by || null
    );
    const task = get(`${SELECT} WHERE t.id = ?`, r.lastInsertRowid);
    run('INSERT INTO task_events (task_id, status, detail) VALUES (?, ?, ?)', task.id, task.status, 'created');
    publish('task', task);
    json(res, 201, { ok: true, task });
  });

  router.patch('/api/tasks/:id', async (req, res) => {
    if (!requireManager(req, res)) return;
    const b = await readBody(req);
    const id = Number(req.params.id);
    const task = get('SELECT * FROM tasks WHERE id = ?', id);
    if (!task) return json(res, 404, { error: 'Delivery not found' });

    const sets = [], vals = [];
    for (const f of ['reference', 'customer', 'phone', 'address', 'notes', 'due_by']) {
      if (b[f] !== undefined) { sets.push(`${f} = ?`); vals.push(b[f]); }
    }
    for (const f of ['lat', 'lng', 'amount', 'sequence']) {
      if (b[f] !== undefined) { sets.push(`${f} = ?`); vals.push(Number.isFinite(Number(b[f])) ? Number(b[f]) : null); }
    }
    if (b.staff_id !== undefined) {
      const staffId = b.staff_id === null || b.staff_id === '' ? null : Number(b.staff_id);
      sets.push('staff_id = ?'); vals.push(staffId);
      if (['pending', 'assigned'].includes(task.status)) { sets.push('status = ?'); vals.push(staffId ? 'assigned' : 'pending'); }
    }
    if (b.status !== undefined && ['pending', 'assigned', 'started', 'arrived', 'delivered', 'failed'].includes(b.status)) {
      sets.push('status = ?'); vals.push(b.status);
    }
    if (!sets.length) return json(res, 400, { error: 'Nothing to update' });

    vals.push(id);
    run(`UPDATE tasks SET ${sets.join(', ')} WHERE id = ?`, ...vals);
    const updated = get(`${SELECT} WHERE t.id = ?`, id);
    run('INSERT INTO task_events (task_id, status, detail) VALUES (?, ?, ?)', id, updated.status, 'updated by manager');
    publish('task', updated);
    publish('board', tracking.liveBoard());
    json(res, 200, { ok: true, task: updated });
  });

  /** Hand a batch of jobs to one driver in one go — the usual morning routine. */
  router.post('/api/tasks/assign', async (req, res) => {
    if (!requireManager(req, res)) return;
    const b = await readBody(req);
    const ids = (Array.isArray(b.ids) ? b.ids : []).map(Number).filter(Number.isFinite);
    const staffId = b.staff_id ? Number(b.staff_id) : null;
    if (!ids.length) return json(res, 400, { error: 'Select at least one delivery' });
    if (staffId && !get('SELECT 1 FROM staff WHERE id = ? AND active = 1', staffId)) {
      return json(res, 400, { error: 'Unknown staff member' });
    }
    let seq = get('SELECT COALESCE(MAX(sequence), 0) AS n FROM tasks WHERE staff_id IS ?', staffId).n || 0;
    for (const id of ids) {
      seq += 1;
      run(`UPDATE tasks SET staff_id = ?, sequence = ?, status = ? WHERE id = ? AND status IN ('pending','assigned')`,
        staffId, seq, staffId ? 'assigned' : 'pending', id);
    }
    publish('board', tracking.liveBoard());
    json(res, 200, { ok: true, assigned: ids.length, tasks: all(`${SELECT} WHERE t.id IN (${ids.map(() => '?').join(',')})`, ...ids) });
  });

  router.delete('/api/tasks/:id', async (req, res) => {
    if (!requireManager(req, res)) return;
    const task = get('SELECT * FROM tasks WHERE id = ?', Number(req.params.id));
    if (!task) return json(res, 404, { error: 'Delivery not found' });
    if (['delivered', 'failed'].includes(task.status)) {
      return json(res, 400, { error: 'Completed deliveries are kept as a record and cannot be deleted' });
    }
    run('DELETE FROM tasks WHERE id = ?', task.id);
    json(res, 200, { ok: true });
  });
};

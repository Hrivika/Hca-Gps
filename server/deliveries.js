'use strict';
/**
 * Completing a delivery is the one operation that both the staff app and the
 * simulator perform, and it carries the checks a manager relies on (was it
 * marked done at the customer's address? was it late?). It lives here so
 * there is exactly one implementation.
 */
const { get, run, settings } = require('./db');
const geo = require('./geo');
const tracking = require('./tracking');
const { publish } = require('./sse');

const VALID = ['started', 'arrived', 'delivered', 'failed'];

/**
 * @param {object} o
 * @param {number} o.staffId      who is reporting
 * @param {object} o.task         the task row
 * @param {string} o.status       started | arrived | delivered | failed
 * @param {number|null} o.lat     where the report was made from
 * @param {number|null} o.lng
 * @param {string} [o.at]         timestamp (defaults to now)
 */
function updateStatus({ staffId, task, status, lat = null, lng = null, at = null,
  receiverName = null, failureReason = null, photoPath = null, signature = null, quiet = false }) {
  if (!VALID.includes(status)) throw Object.assign(new Error('Unknown status'), { status: 400 });

  const cfg = settings();
  const now = at || tracking.iso();
  const staff = get('SELECT id, name FROM staff WHERE id = ?', staffId);
  const who = staff ? staff.name : 'Staff';
  const sets = [], vals = [];
  const set = (sql, v) => { sets.push(sql); vals.push(v); };

  set('status = ?', status);
  if (status === 'started') set('started_at = ?', now);
  if (status === 'arrived') set('arrived_at = ?', now);

  if (status === 'delivered' || status === 'failed') {
    set('completed_at = ?', now);
    set('completed_lat = ?', lat);
    set('completed_lng = ?', lng);

    if (status === 'delivered') {
      set('receiver_name = ?', receiverName ? String(receiverName).slice(0, 120) : null);
      if (photoPath) set('proof_photo = ?', photoPath);
      if (signature) set('signature = ?', String(signature).slice(0, 250000));
    } else {
      set('failure_reason = ?', failureReason ? String(failureReason).slice(0, 300) : 'Not specified');
    }

    // Was the job reported from where the job actually is?
    if (lat !== null && lng !== null && task.lat !== null && task.lng !== null) {
      const away = geo.distance(lat, lng, task.lat, task.lng);
      set('distance_from_customer_m = ?', Math.round(away));
      if (away > Math.max(500, cfg.task_stop_radius_m * 3)) {
        tracking.raiseAlert({
          staffId, type: 'far_completion', severity: 'high',
          message: `${who} marked "${task.customer}" as ${status} from ${(away / 1000).toFixed(1)} km away from the delivery address`,
          lat, lng, refId: task.id, at: now
        });
      }
    }

    if (status === 'failed') {
      tracking.raiseAlert({
        staffId, type: 'failed_delivery', severity: 'warn',
        message: `${who} could not deliver to ${task.customer}: ${failureReason || 'no reason given'}`,
        lat, lng, refId: task.id, at: now
      });
    }
    if (status === 'delivered' && task.due_by && now > task.due_by) {
      tracking.raiseAlert({
        staffId, type: 'late', severity: 'warn',
        message: `${task.customer} delivered late (due ${task.due_by})`,
        lat, lng, refId: task.id, at: now
      });
    }
  }

  vals.push(task.id);
  run(`UPDATE tasks SET ${sets.join(', ')} WHERE id = ?`, ...vals);
  run('INSERT INTO task_events (task_id, status, at, lat, lng, by_staff, detail) VALUES (?, ?, ?, ?, ?, ?, ?)',
    task.id, status, now, lat, lng, staffId, failureReason || receiverName || null);

  // Parking outside a customer's door only counts as work once we know the
  // delivery is under way, so re-run the classifier on any open stop.
  const shift = get('SELECT * FROM shifts WHERE staff_id = ? AND ended_at IS NULL ORDER BY id DESC LIMIT 1', staffId);
  if (shift) {
    const stop = tracking.openStop(shift.id);
    if (stop && stop.kind === 'unexplained') {
      const c = tracking.classifyStop(staffId, stop.lat, stop.lng, shift, cfg);
      if (c.kind !== 'unexplained') {
        run('UPDATE stops SET kind = ?, task_id = ?, geofence_id = ? WHERE id = ?', c.kind, c.task_id, c.geofence_id, stop.id);
      }
    }
  }

  const updated = get('SELECT * FROM tasks WHERE id = ?', task.id);
  if (!quiet) {
    publish('task', updated);
    publish('board', tracking.liveBoard());
  }
  return updated;
}

module.exports = { updateStatus, VALID };

'use strict';
const path = require('node:path');

const root = path.join(__dirname, '..');

/**
 * Everything tunable lives here. The tracking thresholds are also stored in the
 * `settings` table so a manager can change them from the dashboard without a
 * redeploy; these are the defaults used to seed that table.
 */
module.exports = {
  port: Number(process.env.PORT || 3000),
  host: process.env.HOST || '0.0.0.0',
  root,
  publicDir: path.join(root, 'public'),
  dataDir: process.env.DATA_DIR || path.join(root, 'data'),
  uploadDir: process.env.UPLOAD_DIR || path.join(root, 'data', 'uploads'),
  releaseDir: process.env.RELEASE_DIR || path.join(root, 'data', 'releases'),
  // Used when an update bundle needs to tell a phone where this server lives.
  publicUrl: process.env.PUBLIC_URL || '',
  dbFile: process.env.DB_FILE || path.join(root, 'data', 'hca-gps.db'),

  // Secret for signing session tokens. Generated + persisted on first boot if unset.
  sessionSecret: process.env.SESSION_SECRET || null,
  sessionDays: 30,

  defaults: {
    // Which clock "today" follows. Anything the system knows, e.g. Asia/Kolkata.
    timezone: process.env.TZ_NAME || 'UTC',

    // --- Movement / stop detection -------------------------------------
    // A staff member is "stopped" while their pings stay inside this radius.
    stop_radius_m: 60,
    // Below this speed we do not treat the person as driving.
    moving_speed_kmh: 6,
    // GPS jitter guard: distance deltas smaller than this are discarded.
    min_move_m: 15,
    // Pings less accurate than this are stored but excluded from distance maths.
    max_accuracy_m: 100,
    // Waiting at a traffic light is not a stop. Anything shorter than this is
    // discarded so the idle figures mean something.
    min_stop_seconds: 120,

    // --- The "is he working or wasting time" thresholds ------------------
    // An unexplained stop longer than this raises an alert.
    idle_alert_min: 12,
    // How close to a customer a stop must be to count as a delivery stop.
    task_stop_radius_m: 150,
    // No ping for this long during a shift = staff considered offline.
    offline_after_min: 5,
    // A tracking gap longer than this during a shift raises an alert
    // (app killed, GPS switched off, phone in flight mode).
    gap_alert_min: 10,

    // --- Fraud / data-quality guards -------------------------------------
    // Implied speed above this between two pings is physically implausible.
    teleport_kmh: 180,
    // Vehicle speed alert.
    speed_limit_kmh: 80
  }
};

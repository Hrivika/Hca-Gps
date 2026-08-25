'use strict';
/**
 * Background tracking fails quietly. A driver switches location to "only while
 * using the app", or a battery manager puts the app to sleep, and the map keeps
 * showing the last position as though nothing is wrong.
 *
 * The app reports how the phone is configured, and anything that will stop it
 * reporting is raised as an alert while there is still time to fix it.
 */
const { get, run } = require('./db');
const tracking = require('./tracking');

const bool = (v) => (v === true || v === 1 || v === '1' ? 1 : 0);

/**
 * Problems in the order they matter, each with wording a manager can act on
 * and a driver can follow.
 */
function problems(device) {
  if (!device) return [];
  const out = [];

  if (!device.location_permission) {
    out.push({
      key: 'location_permission', severity: 'high',
      title: 'Location permission is off',
      fix: 'Open the app and allow location access.'
    });
  } else if (!device.background_permission) {
    out.push({
      key: 'background_permission', severity: 'high',
      title: 'Location is only shared while the app is open',
      fix: 'Phone Settings → Apps → HCA Delivery → Permissions → Location → "Allow all the time".'
    });
  }

  if (!device.location_services) {
    out.push({
      key: 'location_services', severity: 'high',
      title: 'Location is switched off on the phone',
      fix: 'Turn on Location in the phone’s quick settings.'
    });
  }

  if (!device.battery_unrestricted) {
    out.push({
      key: 'battery', severity: 'warn',
      title: 'Battery saver may stop tracking',
      fix: 'Open the app and tap "Fix" on the battery warning, then choose Allow.'
    });
  }

  if (device.needs_autostart && !device.battery_unrestricted) {
    out.push({
      key: 'autostart', severity: 'warn',
      title: `${device.manufacturer || 'This phone'} needs autostart enabled`,
      fix: 'Security app → Autostart (or Startup manager) → switch HCA Delivery on.'
    });
  }

  if (!device.notifications_permission) {
    out.push({
      key: 'notifications', severity: 'info',
      title: 'The tracking notification is hidden',
      fix: 'Allow notifications so the driver can see when tracking is on.'
    });
  }

  if (device.last_error) {
    out.push({
      key: 'error', severity: 'warn',
      title: device.last_error,
      fix: 'Open the app on the phone to see the details.'
    });
  }

  return out;
}

/** Store a report from a phone and alert on anything that will break tracking. */
function record(staffId, report) {
  const row = {
    platform: report.platform || 'android',
    manufacturer: report.manufacturer || null,
    model: report.model || null,
    os_version: report.osVersion || null,
    sdk_int: Number.isFinite(Number(report.sdkInt)) ? Number(report.sdkInt) : null,
    app_version: report.appVersion || null,
    location_permission: bool(report.locationPermission),
    background_permission: bool(report.backgroundPermission),
    notifications_permission: bool(report.notificationsPermission),
    location_services: bool(report.locationServicesOn),
    battery_unrestricted: bool(report.batteryUnrestricted),
    needs_autostart: bool(report.needsAutostartSetup),
    service_running: bool(report.serviceRunning),
    queued: Number.isFinite(Number(report.queued)) ? Number(report.queued) : 0,
    last_error: report.lastError || null,
    web_version: report.webVersion || null,
    version_code: Number.isFinite(Number(report.versionCode)) ? Number(report.versionCode) : null
  };

  run(
    `INSERT INTO devices (staff_id, platform, manufacturer, model, os_version, sdk_int, app_version,
        location_permission, background_permission, notifications_permission, location_services,
        battery_unrestricted, needs_autostart, service_running, queued, last_error,
        web_version, version_code, reported_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
     ON CONFLICT(staff_id) DO UPDATE SET
        platform = excluded.platform, manufacturer = excluded.manufacturer, model = excluded.model,
        os_version = excluded.os_version, sdk_int = excluded.sdk_int, app_version = excluded.app_version,
        location_permission = excluded.location_permission,
        background_permission = excluded.background_permission,
        notifications_permission = excluded.notifications_permission,
        location_services = excluded.location_services,
        battery_unrestricted = excluded.battery_unrestricted,
        needs_autostart = excluded.needs_autostart,
        service_running = excluded.service_running, queued = excluded.queued,
        last_error = excluded.last_error,
        web_version = COALESCE(excluded.web_version, devices.web_version),
        version_code = COALESCE(excluded.version_code, devices.version_code),
        reported_at = datetime('now')`,
    staffId, row.platform, row.manufacturer, row.model, row.os_version, row.sdk_int, row.app_version,
    row.location_permission, row.background_permission, row.notifications_permission, row.location_services,
    row.battery_unrestricted, row.needs_autostart, row.service_running, row.queued, row.last_error,
    row.web_version, row.version_code
  );

  const device = forStaff(staffId);
  const staff = get('SELECT name FROM staff WHERE id = ?', staffId);
  const who = staff ? staff.name : 'A driver';

  // One alert per phone rather than one per fault: a manager wants to know a
  // phone needs attention, not to have the feed filled by a single handset.
  // The same set of faults is only reported twice a day.
  const actionable = problems(device).filter((p) => p.severity !== 'info');
  if (actionable.length) {
    const severity = actionable.some((p) => p.severity === 'high') ? 'high' : 'warn';
    const message = `${who}'s phone: ${actionable.map((p) => p.title).join('; ')}. ${actionable[0].fix}`;
    // Keyed on the leading fault, so a phone whose faults shift slightly is
    // not reported again and again.
    const dedupeKey = `device:${actionable[0].key}`;
    if (!tracking.alertedFor(staffId, dedupeKey, 12)) {
      tracking.raiseAlert({ staffId, type: 'device', severity, message, dedupeKey });
    }
  }

  return device;
}

function forStaff(staffId) {
  const device = get('SELECT * FROM devices WHERE staff_id = ?', staffId);
  if (!device) return null;
  const list = problems(device);
  return {
    ...device,
    problems: list,
    healthy: list.filter((p) => p.severity !== 'info').length === 0
  };
}

module.exports = { record, forStaff, problems };

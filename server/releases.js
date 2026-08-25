'use strict';
/**
 * Shipping new versions to phones that were given the app as an APK file.
 *
 * There are two kinds of update, and they behave differently on purpose:
 *
 *   web  — the staff app's screens and logic. Versioned by content hash, so
 *          deploying this server publishes it. Phones fetch it in the
 *          background and switch over at the next launch, with no prompt and
 *          nothing to install.
 *
 *   apk  — a new native build, needed only when the tracking service or a
 *          permission changes. Android always asks the driver before it
 *          installs, so these are announced in the app rather than silent.
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const config = require('./config');
const { all, get, run } = require('./db');
const webbundle = require('./webbundle');

/** Where this server can be reached, for baking into an update bundle. */
function publicUrl(req) {
  if (config.publicUrl) return config.publicUrl.replace(/\/+$/, '');
  if (!req) return '';
  const proto = (req.headers['x-forwarded-proto'] || '').split(',')[0].trim()
    || (req.socket && req.socket.encrypted ? 'https' : 'http');
  const host = (req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim();
  return host ? `${proto}://${host}` : '';
}

const latestApk = () =>
  get(`SELECT * FROM releases WHERE kind = 'apk' AND enabled = 1 ORDER BY version_code DESC LIMIT 1`);

/**
 * What the app asks for on launch and every so often afterwards.
 * `installed` is what the phone is running, so the reply can say plainly
 * whether anything needs doing.
 */
function manifest(req, installed = {}) {
  const url = publicUrl(req);
  const web = webbundle.bundle(url);
  const apk = latestApk();
  const runningCode = Number(installed.versionCode) || 0;

  return {
    web: {
      version: web.version,
      sha256: web.sha256,
      size: web.size,
      url: '/api/app/web.zip',
      // A phone already on this version has nothing to do.
      update: installed.webVersion !== web.version
    },
    apk: apk
      ? {
        id: apk.id,
        version_code: apk.version_code,
        version_name: apk.version_name,
        sha256: apk.sha256,
        size: apk.size,
        notes: apk.notes || '',
        mandatory: !!apk.mandatory,
        url: `/api/app/apk/${apk.id}`,
        update: runningCode > 0 && apk.version_code > runningCode
      }
      : null,
    server_time: new Date().toISOString()
  };
}

/** Store an uploaded APK. The file is already on disk; this records it. */
function publishApk({ tempPath, versionCode, versionName, notes = '', mandatory = false }) {
  const code = Number(versionCode);
  if (!Number.isInteger(code) || code < 1) {
    fs.rmSync(tempPath, { force: true });
    throw Object.assign(new Error('A whole-number version code is required'), { status: 400 });
  }
  if (!versionName) {
    fs.rmSync(tempPath, { force: true });
    throw Object.assign(new Error('A version name is required'), { status: 400 });
  }

  const data = fs.readFileSync(tempPath);
  if (data.length < 1000 || data.subarray(0, 2).toString() !== 'PK') {
    fs.rmSync(tempPath, { force: true });
    throw Object.assign(new Error('That file is not an APK'), { status: 400 });
  }

  const sha256 = crypto.createHash('sha256').update(data).digest('hex');
  const filename = `hca-${code}-${sha256.slice(0, 8)}.apk`;
  const target = path.join(config.releaseDir, filename);
  fs.renameSync(tempPath, target);

  const existing = get(`SELECT * FROM releases WHERE kind = 'apk' AND version_code = ?`, code);
  if (existing) {
    // Re-uploading the same version replaces it rather than being refused:
    // rebuilding after a small fix is normal before a release goes out.
    const old = path.join(config.releaseDir, existing.filename);
    if (old !== target) fs.rmSync(old, { force: true });
    run(`UPDATE releases SET version_name = ?, filename = ?, sha256 = ?, size = ?, notes = ?,
         mandatory = ?, enabled = 1, uploaded_at = datetime('now') WHERE id = ?`,
      versionName, filename, sha256, data.length, notes, mandatory ? 1 : 0, existing.id);
    return get('SELECT * FROM releases WHERE id = ?', existing.id);
  }

  const res = run(
    `INSERT INTO releases (kind, version_code, version_name, filename, sha256, size, notes, mandatory)
     VALUES ('apk', ?, ?, ?, ?, ?, ?, ?)`,
    code, versionName, filename, sha256, data.length, notes, mandatory ? 1 : 0
  );
  return get('SELECT * FROM releases WHERE id = ?', res.lastInsertRowid);
}

function apkPath(id) {
  const release = get(`SELECT * FROM releases WHERE id = ? AND kind = 'apk'`, Number(id));
  if (!release) return null;
  const file = path.join(config.releaseDir, release.filename);
  return fs.existsSync(file) ? { release, file } : null;
}

function list() {
  return all(`SELECT * FROM releases WHERE kind = 'apk' ORDER BY version_code DESC`);
}

function remove(id) {
  const release = get(`SELECT * FROM releases WHERE id = ?`, Number(id));
  if (!release) return false;
  fs.rmSync(path.join(config.releaseDir, release.filename), { force: true });
  run('DELETE FROM releases WHERE id = ?', release.id);
  return true;
}

/** Which version every phone is on, for the dashboard. */
function rollout() {
  const web = webbundle.currentVersion();
  const apk = latestApk();
  const phones = all(
    `SELECT s.id, s.name, s.code, d.web_version, d.version_code, d.app_version, d.reported_at
     FROM staff s LEFT JOIN devices d ON d.staff_id = s.id
     WHERE s.active = 1 ORDER BY s.name`
  ).map((row) => ({
    ...row,
    web_current: row.web_version === web,
    apk_current: !apk || (row.version_code || 0) >= apk.version_code,
    seen: !!row.reported_at
  }));

  return {
    web_version: web,
    latest_apk: apk || null,
    phones,
    web_up_to_date: phones.filter((p) => p.seen && p.web_current).length,
    apk_up_to_date: phones.filter((p) => p.seen && p.apk_current).length,
    reporting: phones.filter((p) => p.seen).length
  };
}

module.exports = { manifest, publishApk, apkPath, list, remove, rollout, publicUrl, latestApk };

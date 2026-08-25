'use strict';
/** Delivering new versions of the app to phones already in the field. */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const config = require('../config');
const { get, run } = require('../db');
const { requireStaff, requireManager } = require('../auth');
const { json, readToFile } = require('../http');
const releases = require('../releases');
const webbundle = require('../webbundle');

module.exports = (router) => {
  /* ----------------------------- the app ---------------------------- */
  /** Asked on launch and periodically: is there anything newer? */
  router.get('/api/app/manifest', async (req, res) => {
    const user = requireStaff(req, res); if (!user) return;

    // Remember what this phone is running, so the dashboard can show a rollout.
    if (req.query.web || req.query.code) {
      run(`INSERT INTO devices (staff_id, web_version, version_code)
           VALUES (?, ?, ?)
           ON CONFLICT(staff_id) DO UPDATE SET
             web_version = excluded.web_version, version_code = excluded.version_code`,
        user.id, req.query.web || null,
        Number.isFinite(Number(req.query.code)) ? Number(req.query.code) : null);
    }

    json(res, 200, releases.manifest(req, {
      webVersion: req.query.web || '',
      versionCode: req.query.code || 0
    }));
  });

  /** The web bundle itself. */
  router.get('/api/app/web.zip', async (req, res) => {
    const user = requireStaff(req, res); if (!user) return;
    const bundle = webbundle.bundle(releases.publicUrl(req));
    res.writeHead(200, {
      'Content-Type': 'application/zip',
      'Content-Length': bundle.size,
      'X-Bundle-Version': bundle.version,
      'X-Bundle-Sha256': bundle.sha256,
      'Cache-Control': 'no-store'
    });
    res.end(bundle.data);
  });

  router.get('/api/app/apk/:id', async (req, res) => {
    const user = requireStaff(req, res); if (!user) return;
    const found = releases.apkPath(req.params.id);
    if (!found) return json(res, 404, { error: 'That build is no longer available' });
    res.writeHead(200, {
      'Content-Type': 'application/vnd.android.package-archive',
      'Content-Length': found.release.size,
      'X-Apk-Sha256': found.release.sha256,
      'Content-Disposition': `attachment; filename="${found.release.filename}"`
    });
    fs.createReadStream(found.file).pipe(res);
  });

  /* ---------------------------- managing ---------------------------- */
  router.get('/api/admin/releases', async (req, res) => {
    if (!requireManager(req, res)) return;
    json(res, 200, { releases: releases.list(), rollout: releases.rollout() });
  });

  /**
   * Upload a build. The APK is sent as the raw body rather than as JSON,
   * because base64 would inflate a 12 MB file by a third for no reason.
   */
  router.post('/api/admin/releases', async (req, res) => {
    if (!requireManager(req, res)) return;
    const temp = path.join(config.releaseDir, `.upload-${crypto.randomBytes(6).toString('hex')}`);
    await readToFile(req, temp);
    const published = releases.publishApk({
      tempPath: temp,
      versionCode: req.query.versionCode,
      versionName: req.query.versionName,
      notes: req.query.notes || '',
      mandatory: req.query.mandatory === '1'
    });
    json(res, 201, { ok: true, release: published });
  });

  router.patch('/api/admin/releases/:id', async (req, res) => {
    if (!requireManager(req, res)) return;
    const release = get('SELECT * FROM releases WHERE id = ?', Number(req.params.id));
    if (!release) return json(res, 404, { error: 'Build not found' });

    const body = await require('../http').readBody(req);
    const sets = [], vals = [];
    if (body.mandatory !== undefined) { sets.push('mandatory = ?'); vals.push(body.mandatory ? 1 : 0); }
    if (body.enabled !== undefined) { sets.push('enabled = ?'); vals.push(body.enabled ? 1 : 0); }
    if (body.notes !== undefined) { sets.push('notes = ?'); vals.push(String(body.notes).slice(0, 500)); }
    if (!sets.length) return json(res, 400, { error: 'Nothing to update' });

    vals.push(release.id);
    run(`UPDATE releases SET ${sets.join(', ')} WHERE id = ?`, ...vals);
    json(res, 200, { ok: true, release: get('SELECT * FROM releases WHERE id = ?', release.id) });
  });

  router.delete('/api/admin/releases/:id', async (req, res) => {
    if (!requireManager(req, res)) return;
    json(res, 200, { ok: releases.remove(req.params.id) });
  });
};

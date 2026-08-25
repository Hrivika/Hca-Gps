'use strict';
/**
 * The staff app's web layer, packaged for delivery to phones.
 *
 * The APK build and the over-the-air bundle are produced by the same function
 * on purpose: if they were assembled separately, an update could quietly change
 * behaviour compared with the version that shipped.
 *
 * The version is a hash of the contents, so deploying the server publishes a
 * new version by itself — there is no number to remember to bump.
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const config = require('./config');
const { zip } = require('./zip');

const SOURCE_DIRS = ['staff', 'shared'];
const EXCLUDE = new Set(['sw.js', 'manifest.webmanifest']);

const sha256 = (buffer) => crypto.createHash('sha256').update(buffer).digest('hex');

function walk(dir, prefix, out) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const full = path.join(dir, entry.name);
    const name = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) walk(full, name, out);
    else if (!EXCLUDE.has(entry.name)) out.push({ name, data: fs.readFileSync(full) });
  }
  return out;
}

/**
 * Every file that goes to the phone.
 *
 * @param {string} serverUrl address baked in as the fallback, used when the
 *        phone has not been told one yet.
 */
function files(serverUrl = '') {
  const entries = [];
  for (const dir of SOURCE_DIRS) {
    const full = path.join(config.publicDir, dir);
    if (fs.existsSync(full)) walk(full, dir, entries);
  }

  // The app shell has to load the generated config before the API helper, and
  // the browser-only service worker and web manifest are left out.
  const shell = entries.find((e) => e.name === 'staff/index.html');
  if (shell) {
    shell.data = Buffer.from(
      shell.data.toString('utf8')
        .replace('<script src="/shared/api.js"></script>',
          '<script src="/server-config.js"></script>\n<script src="/shared/api.js"></script>')
        .replace(/\s*<link rel="manifest"[^>]*>/, ''),
      'utf8'
    );
  }

  // Capacitor loads index.html from the root of whichever bundle is active.
  entries.push({
    name: 'index.html',
    data: Buffer.from(
      '<!doctype html><meta charset="utf-8"><title>HCA Delivery</title>' +
      "<script>location.replace('/staff/index.html');</script>", 'utf8')
  });

  // The version is stamped into the bundle so a phone can tell what it is
  // already running — including the copy that shipped inside the APK, which
  // would otherwise be downloaded again on first launch for no reason.
  const stamped = version(entries);
  entries.push({
    name: 'server-config.js',
    data: Buffer.from(
      '/* Generated — do not edit. */\n' +
      `window.HCA_API_BASE = ${JSON.stringify(serverUrl || '')};\n` +
      `window.HCA_WEB_VERSION = ${JSON.stringify(stamped)};\n` +
      'window.HCA_NATIVE = true;\n', 'utf8')
  });

  return entries.sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * A short, stable identifier for this exact set of files. The baked-in server
 * address is deliberately left out: two businesses running the same code are
 * running the same version.
 */
function version(entries) {
  const list = (entries || files(''))
    .filter((entry) => entry.name !== 'server-config.js')
    // Sorted here rather than relying on the caller: the same files must give
    // the same version whatever order they arrive in.
    .sort((a, b) => a.name.localeCompare(b.name));

  const digest = crypto.createHash('sha256');
  for (const entry of list) {
    digest.update(entry.name).update('\0').update(sha256(entry.data)).update('\0');
  }
  return 'w' + digest.digest('hex').slice(0, 11);
}

let cache = null;

/** The bundle, built at most once per version and server address. */
function bundle(serverUrl = '') {
  const entries = files(serverUrl);
  const id = version(entries);
  if (cache && cache.version === id && cache.serverUrl === serverUrl) return cache;

  const data = zip(entries);
  cache = {
    version: id,
    serverUrl,
    data,
    sha256: sha256(data),
    size: data.length,
    files: entries.length,
    builtAt: new Date().toISOString()
  };
  return cache;
}

/** Cheap enough to call on every manifest request. */
const currentVersion = () => version();

module.exports = { files, version, bundle, currentVersion, sha256 };

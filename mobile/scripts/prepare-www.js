'use strict';
/**
 * Copies the staff web app into the Capacitor bundle.
 *
 * The file list comes from the server's own bundler, so the copy inside the
 * APK is byte-for-byte what an over-the-air update would deliver. Assembling
 * them separately would mean the first update could quietly change behaviour.
 *
 * The server address is baked in at build time:
 *
 *   HCA_SERVER_URL=https://gps.yourcompany.com npm run apk
 *
 * If it is left unset, the app asks the driver for it on first launch.
 */
const fs = require('node:fs');
const path = require('node:path');
const webbundle = require('../../server/webbundle');

const www = path.join(__dirname, '..', 'www');
const SERVER_URL = process.env.HCA_SERVER_URL || '';

fs.rmSync(www, { recursive: true, force: true });
fs.mkdirSync(www, { recursive: true });

const entries = webbundle.files(SERVER_URL);
for (const entry of entries) {
  const target = path.join(www, entry.name);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, entry.data);
}

console.log(
  `www/ prepared — version ${webbundle.version(entries)}, ${entries.length} files` +
  (SERVER_URL ? `, server ${SERVER_URL}` : ', server address will be asked on first launch')
);

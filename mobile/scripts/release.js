'use strict';
/**
 * Builds a signed release APK and publishes it to the server, so it reaches
 * drivers' phones without anybody being sent a file.
 *
 *   HCA_SERVER_URL=https://gps.yourcompany.com \
 *   HCA_ADMIN_EMAIL=manager@hca.local \
 *   HCA_ADMIN_PASSWORD=... \
 *   npm run publish -- --bump --notes "Faster location updates"
 *
 * Flags:
 *   --bump              raise the version code by one before building
 *   --notes "..."       what changed; drivers see this
 *   --mandatory         require every phone to install it
 *   --skip-build        publish the APK that is already built
 *
 * Only needed when the tracking service or a permission changes. Everyday
 * changes to the screens go out on their own when the server is deployed.
 */
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const mobile = path.join(__dirname, '..');
const gradleFile = path.join(mobile, 'android', 'app', 'build.gradle');

const args = process.argv.slice(2);
const flag = (name) => args.includes(`--${name}`);
const value = (name) => {
  const at = args.indexOf(`--${name}`);
  return at >= 0 && args[at + 1] ? args[at + 1] : '';
};

const server = (process.env.HCA_SERVER_URL || '').replace(/\/+$/, '');
const email = process.env.HCA_ADMIN_EMAIL || '';
const password = process.env.HCA_ADMIN_PASSWORD || '';

function fail(message) {
  console.error(`\n  ${message}\n`);
  process.exit(1);
}

/* --------------------------- version handling --------------------------- */
function readVersions() {
  const text = fs.readFileSync(gradleFile, 'utf8');
  const code = /versionCode\s+(\d+)/.exec(text);
  const name = /versionName\s+"([^"]+)"/.exec(text);
  if (!code || !name) fail('Could not read versionCode/versionName from build.gradle');
  return { code: Number(code[1]), name: name[1], text };
}

function bumpVersion() {
  const { code, name, text } = readVersions();
  const nextCode = code + 1;
  // 1.2.3 -> 1.2.4, so the name always moves with the code.
  const parts = name.split('.');
  parts[parts.length - 1] = String(Number(parts[parts.length - 1] || 0) + 1);
  const nextName = parts.join('.');

  fs.writeFileSync(gradleFile, text
    .replace(/versionCode\s+\d+/, `versionCode ${nextCode}`)
    .replace(/versionName\s+"[^"]+"/, `versionName "${nextName}"`));
  console.log(`  version ${name} (${code}) → ${nextName} (${nextCode})`);
  return { code: nextCode, name: nextName };
}

/* -------------------------------- publish -------------------------------- */
async function publish(apkPath, version) {
  if (!server || !email || !password) {
    console.log(`\n  Built: ${apkPath}`);
    console.log('  Set HCA_SERVER_URL, HCA_ADMIN_EMAIL and HCA_ADMIN_PASSWORD to publish it,');
    console.log('  or upload it from the dashboard under Team & setup → App updates.\n');
    return;
  }

  const login = await fetch(`${server}/api/auth/manager/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password })
  });
  if (!login.ok) fail(`Could not sign in to ${server}: ${login.status}`);
  const cookie = login.headers.getSetCookie()[0].split(';')[0];

  const query = new URLSearchParams({
    versionCode: String(version.code),
    versionName: version.name,
    notes: value('notes'),
    mandatory: flag('mandatory') ? '1' : '0'
  });

  console.log(`  uploading ${(fs.statSync(apkPath).size / 1048576).toFixed(1)} MB to ${server}…`);
  const res = await fetch(`${server}/api/admin/releases?${query}`, {
    method: 'POST',
    headers: { Cookie: cookie, 'Content-Type': 'application/octet-stream' },
    body: fs.readFileSync(apkPath)
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) fail(`Upload refused: ${body.error || res.status}`);

  console.log(`\n  Published ${body.release.version_name} (code ${body.release.version_code}).`);
  console.log(flag('mandatory')
    ? '  Every phone will be asked to install it the next time the app is opened.\n'
    : '  Phones will offer it to drivers the next time the app is opened.\n');
}

/* ---------------------------------- run ---------------------------------- */
(async () => {
  const version = flag('bump') ? bumpVersion() : readVersions();

  const apk = path.join(mobile, 'android', 'app', 'build', 'outputs', 'apk', 'release', 'app-release.apk');
  if (!flag('skip-build')) {
    console.log('  preparing the web layer…');
    execFileSync(process.execPath, [path.join(__dirname, 'prepare-www.js')], { stdio: 'inherit' });

    console.log('  building…');
    execFileSync('npx', ['cap', 'sync', 'android'], { cwd: mobile, stdio: 'inherit' });
    execFileSync(path.join(mobile, 'android', 'gradlew'), ['assembleRelease'], {
      cwd: path.join(mobile, 'android'), stdio: 'inherit'
    });
  }

  if (!fs.existsSync(apk)) {
    fail('No release APK found. Set up signing first — see mobile/README.md.');
  }
  await publish(apk, version);
})().catch((err) => fail(err.message));

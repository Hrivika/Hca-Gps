'use strict';
/**
 * Checks the Android project before you spend time on a build: that the pieces
 * background tracking depends on are all present and wired to each other.
 *
 *   npm run verify
 *
 * It does not replace a compile — run `npm run apk:debug` for that — but it
 * catches the wiring mistakes that produce an app which installs and then
 * quietly fails to track.
 */
const fs = require('node:fs');
const path = require('node:path');

const mobile = path.join(__dirname, '..');
const android = path.join(mobile, 'android');
const main = path.join(android, 'app', 'src', 'main');
const javaDir = path.join(main, 'java', 'com', 'hrivika', 'hcagps');

const problems = [];
const notes = [];
const ok = [];

const check = (condition, message, hint) => {
  if (condition) ok.push(message);
  else problems.push(hint ? `${message}\n     → ${hint}` : message);
};

const read = (file) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '');

/* ---------------------------- project layout ---------------------------- */
check(fs.existsSync(path.join(mobile, 'capacitor.config.json')),
  'capacitor.config.json is present', 'Run: npx cap init');
check(fs.existsSync(android), 'the Android project exists', 'Run: npx cap add android');
check(fs.existsSync(path.join(android, 'gradlew')), 'the Gradle wrapper is present');

const config = JSON.parse(read(path.join(mobile, 'capacitor.config.json')) || '{}');
check(!!config.appId, `application id is set (${config.appId || 'missing'})`);
check(config.webDir === 'www', 'webDir points at www');

/* ------------------------------ web bundle ------------------------------ */
const www = path.join(mobile, 'www');
check(fs.existsSync(path.join(www, 'staff', 'index.html')),
  'the staff app has been copied into www', 'Run: node scripts/prepare-www.js');
check(fs.existsSync(path.join(www, 'server-config.js')),
  'the generated server config is present', 'Run: node scripts/prepare-www.js');

const staffPage = read(path.join(www, 'staff', 'index.html'));
if (staffPage) {
  check(staffPage.includes('/server-config.js'),
    'the app shell loads the server config before the API helper');
  check(!staffPage.includes('rel="manifest"'),
    'the browser web-app manifest has been stripped from the app build');
}

const serverConfig = read(path.join(www, 'server-config.js'));
const baked = /window\.HCA_API_BASE = "([^"]*)"/.exec(serverConfig);
if (baked && baked[1]) {
  ok.push(`server address baked in: ${baked[1]}`);
  if (baked[1].startsWith('http://')) {
    problems.push('the baked-in server address is plain HTTP\n     → Android blocks cleartext by default; use HTTPS');
  }
} else {
  notes.push('No server address baked in — drivers will be asked for it on first launch.\n' +
    '   Set one with: HCA_SERVER_URL=https://gps.yourcompany.com npm run apk');
}

/* -------------------------------- sources ------------------------------- */
const required = ['MainActivity.java', 'HcaTrackerPlugin.java', 'TrackingService.java',
  'PointQueue.java', 'Uploader.java', 'Prefs.java', 'BootReceiver.java', 'Watchdog.java',
  'HcaUpdaterPlugin.java', 'Updater.java', 'ApkInstaller.java'];
for (const file of required) {
  check(fs.existsSync(path.join(javaDir, file)), `${file} is present`);
}

const mainActivity = read(path.join(javaDir, 'MainActivity.java'));
check(mainActivity.includes('registerPlugin(HcaTrackerPlugin.class)'),
  'the tracker plugin is registered with the bridge',
  'Without this the app loads but the JS side cannot start tracking');
check(mainActivity.includes('registerPlugin(HcaUpdaterPlugin.class)'),
  'the updater plugin is registered with the bridge',
  'Without this the app can never receive an update');

/* ------------------------------- manifest ------------------------------- */
const manifest = read(path.join(main, 'AndroidManifest.xml'));
const permissions = [
  ['ACCESS_FINE_LOCATION', 'precise location'],
  ['ACCESS_BACKGROUND_LOCATION', 'location while the app is not on screen'],
  ['FOREGROUND_SERVICE', 'the tracking service'],
  ['FOREGROUND_SERVICE_LOCATION', 'the tracking service on Android 14+'],
  ['POST_NOTIFICATIONS', 'the tracking notification on Android 13+'],
  ['RECEIVE_BOOT_COMPLETED', 'resuming a shift after a restart'],
  ['WAKE_LOCK', 'collecting fixes with the screen off'],
  ['REQUEST_IGNORE_BATTERY_OPTIMIZATIONS', 'surviving the battery manager'],
  ['REQUEST_INSTALL_PACKAGES', 'installing a new build over the air']
];
for (const [permission, why] of permissions) {
  check(manifest.includes(`android.permission.${permission}`),
    `${permission} is declared (${why})`);
}

check(manifest.includes('android:foregroundServiceType="location"'),
  'the service is declared as a location foreground service',
  'Android 14 and later refuse to start it without the type');
check(manifest.includes('android:name=".TrackingService"'), 'the tracking service is declared');
check(manifest.includes('android:name=".BootReceiver"'), 'the boot receiver is declared');
check(manifest.includes('android:name=".Watchdog"'), 'the watchdog receiver is declared');
check(manifest.includes('android:stopWithTask="false"'),
  'tracking survives the app being swiped away');
check(fs.existsSync(path.join(main, 'res', 'xml', 'network_security_config.xml')),
  'the network security configuration is present');

const filePaths = read(path.join(main, 'res', 'xml', 'file_paths.xml'));
check(filePaths.includes('cache-path'),
  'the file provider can hand a downloaded build to the installer');

const staffJs = read(path.join(www, 'staff', 'staff.js'));
if (staffJs) {
  check(staffJs.includes('markLaunchOk'),
    'the app confirms a healthy start, so a bad update rolls itself back',
    'Without this every update would be reverted 25 seconds after it applies');
}

/* -------------------------------- report -------------------------------- */
console.log(`\n  ${ok.length} checks passed.`);
for (const note of notes) console.log(`\n  note: ${note}`);

if (problems.length) {
  console.log(`\n  ${problems.length} problem(s):\n`);
  for (const p of problems) console.log(`   ✗ ${p}`);
  console.log('');
  process.exit(1);
}
console.log('\n  The Android project looks ready. Build it with:  npm run apk:debug\n');

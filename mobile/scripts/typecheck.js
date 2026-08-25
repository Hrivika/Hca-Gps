'use strict';
/**
 * Compiles the native code against the real Android framework, without needing
 * the Android SDK installed. See typecheck/README.md.
 */
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');

const mobile = path.join(__dirname, '..');
const cache = path.join(mobile, 'typecheck', '.cache');
const stubs = path.join(mobile, 'typecheck', 'stubs');
const sources = path.join(mobile, 'android', 'app', 'src', 'main', 'java');
const out = path.join(cache, 'classes');

const FRAMEWORK = 'android-all-14-robolectric-10818077.jar';
const FRAMEWORK_URL =
  'https://repo1.maven.org/maven2/org/robolectric/android-all/14-robolectric-10818077/' + FRAMEWORK;

function fail(message) {
  console.error(`\n  ${message}\n`);
  process.exit(1);
}

/* ------------------------------------------------------------------ *
 * The stubs stand in for Capacitor. If Capacitor's own source no longer
 * declares what they claim, this check would be passing on a fiction.
 * ------------------------------------------------------------------ */
function checkStubsMatchCapacitor() {
  const capacitor = path.join(mobile, 'node_modules', '@capacitor', 'android',
    'capacitor', 'src', 'main', 'java', 'com', 'getcapacitor');
  if (!fs.existsSync(capacitor)) {
    console.log('  note: @capacitor/android is not installed, so the stubs were not cross-checked');
    return;
  }

  const expected = [
    ['Plugin.java', /public Context getContext\(/, 'Plugin.getContext()'],
    ['Plugin.java', /public Bridge getBridge\(/, 'Plugin.getBridge()'],
    ['Plugin.java', /requestPermissionForAlias\(\s*@NonNull String alias,\s*@NonNull PluginCall call,\s*@NonNull String callbackName/,
      'Plugin.requestPermissionForAlias(String, PluginCall, String)'],
    ['PluginCall.java', /public void resolve\(JSObject data\)/, 'PluginCall.resolve(JSObject)'],
    ['PluginCall.java', /public String getString\(String name, @Nullable String defaultValue\)/,
      'PluginCall.getString(String, String)'],
    ['PluginCall.java', /public Boolean getBoolean\(String name, @Nullable Boolean defaultValue\)/,
      'PluginCall.getBoolean(String, Boolean)'],
    ['Bridge.java', /public void setServerBasePath\(String path\)/, 'Bridge.setServerBasePath(String)'],
    ['Bridge.java', /public void setServerAssetPath\(String path\)/, 'Bridge.setServerAssetPath(String)'],
    ['Bridge.java', /DEFAULT_WEB_ASSET_DIR = "public"/, 'Bridge.DEFAULT_WEB_ASSET_DIR'],
    ['BridgeActivity.java', /public void registerPlugin\(Class<\? extends Plugin> plugin\)/,
      'BridgeActivity.registerPlugin(Class)'],
    ['JSObject.java', /public class JSObject extends JSONObject/, 'JSObject extends JSONObject']
  ];

  const missing = [];
  for (const [file, pattern, label] of expected) {
    const full = path.join(capacitor, file);
    const text = fs.existsSync(full) ? fs.readFileSync(full, 'utf8').replace(/\s+/g, ' ') : '';
    if (!pattern.test(text) && !pattern.test(fs.existsSync(full) ? fs.readFileSync(full, 'utf8') : '')) {
      missing.push(label);
    }
  }
  if (missing.length) {
    fail('Capacitor has changed and the stubs are out of date:\n     ' + missing.join('\n     ') +
      '\n\n  Update mobile/typecheck/stubs to match, or this check proves nothing.');
  }
  console.log(`  stubs match the installed Capacitor (${expected.length} signatures checked)`);
}

/* ------------------------------------------------------------------ */
function framework() {
  const jar = path.join(cache, FRAMEWORK);
  if (fs.existsSync(jar)) return jar;

  fs.mkdirSync(cache, { recursive: true });
  console.log('  fetching the Android framework classes (137 MB, once)…');
  const curl = spawnSync('curl', ['-sSL', '--max-time', '600', '-o', jar, FRAMEWORK_URL], { stdio: 'inherit' });
  if (curl.status !== 0 || !fs.existsSync(jar) || fs.statSync(jar).size < 1000000) {
    fs.rmSync(jar, { force: true });
    fail('Could not download the framework classes. Check the network, or just run: npm run apk:debug');
  }
  return jar;
}

function javaFiles(dir) {
  const found = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) found.push(...javaFiles(full));
    else if (entry.name.endsWith('.java')) found.push(full);
  }
  return found;
}

/* ---------------------------------- run ---------------------------------- */
checkStubsMatchCapacitor();

const jar = framework();
fs.rmSync(out, { recursive: true, force: true });
fs.mkdirSync(out, { recursive: true });

const files = [...javaFiles(stubs), ...javaFiles(sources)];
console.log(`  compiling ${javaFiles(sources).length} source files…`);

const result = spawnSync('javac',
  ['-nowarn', '-proc:none', '--release', '17', '-cp', jar, '-d', out, ...files],
  { encoding: 'utf8' });

const output = (result.stderr || '').split('\n')
  .filter((line) => line && !line.startsWith('Picked up JAVA_TOOL_OPTIONS'))
  .join('\n');

if (result.status !== 0) {
  console.error('\n' + output);
  fail('The native code does not compile.');
}

if (output.trim()) console.log('\n' + output.trim());
console.log(`\n  The native code compiles cleanly against Android 14.`);
console.log('  Resources, the manifest merge and Gradle are only proven by: npm run apk:debug\n');

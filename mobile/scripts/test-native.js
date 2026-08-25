'use strict';
/**
 * Runs the native logic that protects a fleet from a bad release, on a plain
 * JVM — no Android SDK, no device, no emulator.
 *
 *   npm run test:native
 *
 * It compiles the two Android-free classes together with a test that drives
 * them, and feeds them a bundle the server has actually produced, so the
 * archive the phone would unpack is the archive being unpacked here.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const mobile = path.join(__dirname, '..');
const sources = path.join(mobile, 'android', 'app', 'src', 'main', 'java', 'com', 'hrivika', 'hcagps');
const testSource = path.join(mobile, 'typecheck', 'test', 'NativeLogicTest.java');

const webbundle = require('../../server/webbundle');
const { zip } = require('../../server/zip');

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'hca-native-'));

try {
  // A real bundle, exactly as a phone would be served it.
  const bundle = webbundle.bundle('https://gps.example.com');
  const bundlePath = path.join(work, 'bundle.zip');
  fs.writeFileSync(bundlePath, bundle.data);
  console.log(`  bundle ${bundle.version}: ${bundle.files} files, ${(bundle.size / 1024).toFixed(1)} KB`);

  // And one that tries to write outside the folder it is unpacked into.
  const malicious = path.join(work, 'malicious.zip');
  fs.writeFileSync(malicious, zip([
    { name: 'index.html', data: Buffer.from('<p>looks fine</p>') },
    { name: '../escaped.txt', data: Buffer.from('this must never be written') }
  ]));

  const out = path.join(work, 'classes');
  fs.mkdirSync(out, { recursive: true });

  const compile = spawnSync('javac', [
    '-nowarn', '-proc:none', '--release', '17', '-d', out,
    path.join(sources, 'BundleDecision.java'),
    path.join(sources, 'Archive.java'),
    testSource
  ], { encoding: 'utf8' });

  if (compile.status !== 0) {
    console.error(compile.stderr);
    process.exit(1);
  }

  const run = spawnSync('java', ['-cp', out, 'com.hrivika.hcagps.NativeLogicTest',
    work, bundlePath, malicious], { encoding: 'utf8' });

  process.stdout.write((run.stdout || '').replace(/^Picked up JAVA_TOOL_OPTIONS.*\n/gm, ''));
  if (run.stderr) process.stderr.write(run.stderr.replace(/^Picked up JAVA_TOOL_OPTIONS.*\n/gm, ''));
  process.exit(run.status === 0 ? 0 : 1);
} finally {
  fs.rmSync(work, { recursive: true, force: true });
}

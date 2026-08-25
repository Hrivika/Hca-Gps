# HCA Delivery — Android app

The browser version of the staff app can only report a location while it is
open on screen. This is the same app packaged for Android, with a background
service that keeps reporting **with the screen off and the phone in a pocket**.

Everything else — the login, the delivery list, proof of delivery — is the same
code as `public/staff`. Only the tracking changes.

---

## How it works

```
 ┌──────────────────────────────┐
 │  MainActivity  (the UI)      │   the staff web app, loaded from the APK
 │    └ HcaTrackerPlugin        │   start / stop / permissions / diagnostics
 └──────────────┬───────────────┘
                │  hands over the server address and the driver's token
 ┌──────────────▼───────────────┐
 │  TrackingService             │   foreground service, notification showing
 │    ├ LocationManager         │   GPS + network fixes, 15 s moving / 60 s still
 │    ├ PointQueue (SQLite)     │   every fix written to disk immediately
 │    └ Uploader                │   posts batches to /api/track, retries with backoff
 └──────────────────────────────┘
        ▲                    ▲
        │                    │
   BootReceiver          Watchdog
   resumes after a       restarts tracking if a
   phone restart        battery manager kills it
```

The service does **not** depend on the WebView. Android routinely destroys an
app's user interface to reclaim memory; when that happens here the service, the
queue and the uploads carry on, and the driver sees the day intact when they
next open the app.

Points are deleted only once the server confirms them, so an hour with no
signal, a flat battery, or a force-stop costs nothing but a delay.

---

## Building the APK

You need, on your own machine (not needed by drivers):

- **JDK 21** — `java -version` should say 21
- **Android SDK**, either through Android Studio or the command-line tools,
  with platform 36 and current build-tools
- `ANDROID_HOME` (or `ANDROID_SDK_ROOT`) pointing at the SDK

Then:

```bash
cd mobile
npm install

# Three checks before spending time on a build, none of which need the SDK:
npm run verify        # permissions, service, receivers and plugins are wired up
npm run typecheck     # the Java compiles against the real Android framework
npm run test:native   # the rollback and unpacking logic actually runs

# Bake in your server address and build
HCA_SERVER_URL=https://gps.yourcompany.com npm run apk:debug
```

`npm run typecheck` compiles the native code against the real Android
framework in about five seconds, on any machine with a JDK — see
[typecheck/README.md](typecheck/README.md). It catches wrong signatures and
type errors long before Gradle would.

`npm run test:native` goes further and **runs** the two pieces that decide
whether a fleet survives a bad release: the logic that picks which version to
launch (including every rollback path), and the unpacking of a bundle the
server has actually produced, read by `java.util.zip` — the same reader that
runs on the phone. Both classes are deliberately free of Android types so this
is the real code being executed, not a stand-in for it.

Resources, the manifest merge and Gradle configuration are only proven by a
real build.

The APK lands at:

```
mobile/android/app/build/outputs/apk/debug/app-debug.apk
```

That one installs and runs immediately, which makes it the right build for
testing on your own phone.

### A release build

A debug APK is fine for a handful of phones, but a release build is smaller,
faster and properly signed. Create a signing key once and keep it safe — an app
signed with a different key cannot update one already on a driver's phone:

```bash
cd mobile/android
keytool -genkey -v -keystore hca-release.jks -keyalg RSA \
        -keysize 2048 -validity 10000 -alias hca

cp keystore.properties.example keystore.properties   # then fill it in
cd ..
HCA_SERVER_URL=https://gps.yourcompany.com npm run apk
```

Output: `mobile/android/app/build/outputs/apk/release/app-release.apk`.

If you leave `HCA_SERVER_URL` unset, the app asks each driver for the server
address the first time they sign in. Baking it in is one less thing to get
wrong on a busy morning.

---

## Getting it onto drivers' phones

**Install it directly.** Put the APK on a web page or send it over WhatsApp,
and have the driver allow "install unknown apps" once. For an internal fleet
app this is the normal route, and it avoids the Play Store entirely.

**Or publish privately on the Play Store.** Be aware before you start: Google
treats background location as a sensitive permission. You must complete a
declaration explaining why the app needs it, and record a short video showing
the in-app flow. Review can take a week or more. A fleet-tracking app is an
accepted use, but the paperwork is real. Internal (organisation-only) delivery
is the appropriate track.

The server must be reachable over **HTTPS** — Android blocks plain HTTP by
default. To test against a machine on your own network before you have a
certificate, uncomment the block in
`android/app/src/main/res/xml/network_security_config.xml`, then remove it
again before handing the app to anyone.

---

## Sending updates without collecting the phones

Once a driver has the APK, you can change the app without ever touching their
phone again. There are two kinds of update, and they behave differently for a
good reason.

### Screens and logic — automatic

Nearly every change is in the web layer: the delivery flow, the wording, a new
field, a fix. Those go out **on their own**:

```bash
# from the repo root, on your server
git pull && npm start        # or however you deploy
```

That is the whole procedure. The bundle is versioned by a hash of its contents,
so deploying publishes it. Each phone checks on launch and every half hour,
downloads it in the background, and switches over at the next launch or when a
shift ends — **never mid-delivery**, because reloading the app while somebody
is capturing proof of delivery would lose their work.

A driver who wants it sooner sees an **Apply** button when no shift is running.

**If a bad version goes out, the phones fix themselves.** A freshly downloaded
bundle is on probation: it has 25 seconds to report that it started properly.
If it does not — a syntax error, a crash on boot — the phone throws it away,
goes back to the version that worked, and never accepts that version again. You
do not have to reach a driver who is 40 km away to unbrick their phone.

The dashboard shows which phones are on which version, under
**Team & setup → App updates**.

### A new native build — offered, not forced

Only needed when the tracking service, a permission or a plugin changes. Android
will not install an APK without the driver tapping to confirm, so these are
announced in the app instead:

```bash
cd mobile
HCA_SERVER_URL=https://gps.yourcompany.com \
HCA_ADMIN_EMAIL=manager@hca.local \
HCA_ADMIN_PASSWORD=... \
npm run publish -- --bump --notes "Faster location updates"
```

That raises the version, builds the signed APK, and publishes it to the server.
Drivers see an **Update** card with your note the next time they open the app.
Add `--mandatory` to make it a blocking screen instead — use that sparingly.

You can also upload a build by hand from the dashboard, and there you can mark
one as required, **withdraw** one you regret, or delete it.

Two things to know:

- The **version code must go up by one** each time or phones will not see the
  build as newer. `--bump` handles it.
- The phone needs "install unknown apps" allowed for HCA Delivery. It asks the
  first time, and the app sends the driver to the right screen.

### What travels over the wire

Updates are served from your own server, over HTTPS, only to a signed-in
driver, and every download is checked against a SHA-256 the server published
before the transfer. An update never comes from anywhere else.

---

## What the driver sees

On first launch the app asks for the server address (unless it was baked in)
and their staff code and PIN. After that, a checklist appears and stays until
tracking will genuinely survive a locked screen:

1. **Allow location** — the ordinary permission dialogue.
2. **Allow location all the time** — on Android 11 and later Android will not
   grant this from a dialogue, so the app opens the right Settings page. The
   driver taps Location → "Allow all the time".
3. **Stop battery saver sleeping the app** — one tap, then Allow.
4. **Autostart** (Xiaomi, Oppo, Vivo, Realme and similar) — the app opens the
   manufacturer's own screen, since these phones ignore the Android setting.

Starting a shift with only foreground permission is possible but warns clearly
that location will stop when the screen goes off. A persistent notification
shows while a shift is running: Android requires it, and it is the honest
signal to the driver that tracking is on. It disappears when the shift ends.

Each phone reports its configuration to the server, so the manager sees
**"Imran's phone: location is only shared while the app is open"** on the
dashboard, with the fix, rather than discovering a blank trail that evening.

---

## Phones that kill background apps

This is the practical problem, not Android itself. Several manufacturers ship
battery managers that stop background apps regardless of permissions. The app
defends itself — foreground service, wake lock, watchdog alarm, restart after
boot — but on these phones one manual setting is still needed:

| Make | Where to look |
|---|---|
| Xiaomi / Redmi / Poco | Security → Permissions → **Autostart** → enable. Then Settings → Apps → HCA Delivery → **Battery saver → No restrictions** |
| Oppo / Realme | Settings → Battery → **App battery management** → HCA Delivery → Allow background activity |
| Vivo / iQOO | Settings → Battery → **Background power consumption management** → allow HCA Delivery |
| OnePlus | Settings → Battery → Battery optimisation → HCA Delivery → **Don't optimise** |
| Samsung | Settings → Apps → HCA Delivery → Battery → **Unrestricted** |
| Huawei / Honor | Settings → Apps → HCA Delivery → **App launch → Manage manually**, all three switches on |

The app opens the right screen for most of these when the driver taps the
autostart step, and the dashboard flags any phone where it has not been done.
[dontkillmyapp.com](https://dontkillmyapp.com) keeps an up-to-date list if a
model behaves differently.

---

## Battery

Roughly 4–8% an hour with the screen off while driving, which is normal for
continuous GPS. It is much less than running Google Maps. Two things keep it in
hand: the app slows to one fix a minute when the vehicle is stationary, and
tracking only runs between "Start shift" and "End shift".

Give drivers a windscreen charger anyway. Every fleet does.

---

## Troubleshooting

**"The notification is showing but nothing appears on the map."**
The phone has no internet, or the server address is wrong. Points are being
saved — the notification says how many are waiting. They upload as soon as
there is signal.

**"Tracking stops after a while."**
Almost always the manufacturer's battery manager. Work through the table above,
and check the driver's phone on the dashboard.

**"It says signed out."**
The driver's session expired or a manager reset their PIN. Signing in again
resumes tracking, and no queued points are lost.

**Watching what the service is doing**, with the phone plugged in:

```bash
adb logcat -s HcaTracking HcaUploader HcaWatchdog HcaBoot
```

---

## iOS

Not built here. The same architecture works — `CLLocationManager` with
`allowsBackgroundLocationUpdates`, the Background Modes capability, and
`NSLocationAlwaysAndWhenInUseUsageDescription` — and the server API needs no
changes, since the app posts the same batches to `/api/track`. Adding it means
writing the Swift equivalent of `TrackingService` plus `npx cap add ios`.

Android first is usually the right call for a delivery fleet, but say if you
need iPhones covered and it can follow.

---

## Files

```
scripts/prepare-www.js     copies the staff app in and bakes the server address
scripts/verify.js          pre-build checks (npm run verify)
scripts/typecheck.js       compiles the Java without the Android SDK
scripts/test-native.js     runs the rollback and unpacking logic on a JVM
scripts/release.js         builds and publishes a new build (npm run publish)
android/app/src/main/
  AndroidManifest.xml      permissions, service and receivers
  java/com/hrivika/hcagps/
    MainActivity.java      loads the web app, registers the plugin
    HcaTrackerPlugin.java  the JS bridge: start, stop, permissions, diagnostics
    TrackingService.java   the foreground service that does the tracking
    PointQueue.java        SQLite queue that survives process death
    Updater.java           downloads, verifies and applies web updates
    BundleDecision.java    which version to launch, and when to roll back
    Archive.java           unpacking, refusing anything that escapes the folder
    ApkInstaller.java      fetching and handing a build to the installer
    Uploader.java          batching, retries and backoff
    Prefs.java             session and tracking state
    BootReceiver.java      resumes a shift after a restart
    Watchdog.java          restarts tracking if the phone kills it
```

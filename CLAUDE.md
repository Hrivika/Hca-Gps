# HCA GPS — notes for Claude

Live tracking, delivery proof and productivity reporting for delivery staff.
Two apps over one server: a manager dashboard (`/admin`) and a staff app
(`/staff`), the latter also packaged as an Android app in `mobile/`.

Read `README.md` for what it does and `mobile/README.md` for the Android side.

## Running it

```bash
npm run seed -- --demo   # manager, 3 drivers, a depot, sample deliveries
npm run simulate         # a believable day of field work, ending now
npm start                # http://localhost:3000/admin
npm test                 # 48 end-to-end tests against the real HTTP API
```

Demo sign-in: `manager@hca.local` / `hca12345`; drivers `D01`/`1111` etc.
`npm run simulate` deliberately makes one driver idle for ~50 minutes, because
spotting that is the point of the product.

## Conventions

- **No runtime dependencies.** The server uses only Node built-ins —
  `node:http`, `node:sqlite`, `node:crypto`. Leaflet is vendored in
  `public/vendor`. Adding a dependency needs a real reason.
- **Plain JS, no build step** on both the server and the browser apps.
- Timestamps are stored UTC as `YYYY-MM-DD HH:MM:SS`. Never compare dates with
  `date(...)` in SQL — use `time.js`, which cuts days on the business's own
  clock. Getting this wrong silently halves people's shifts.
- Comments explain *why*, not what. Match the surrounding density.
- Wording in the interface is plain English aimed at a driver in a van or an
  owner who is not technical. No jargon, no exclamation marks.

## Layout

```
server/tracking.js     the engine: stops, idle classification, alerts
server/deliveries.js   completing a delivery (shared with the simulator)
server/reports.js      scorecards, trails, CSV
server/releases.js     publishing new versions to phones in the field
server/webbundle.js    packaging the app; APK and OTA come from here
server/time.js         days in the business's time zone
mobile/                the Android app: background tracking + OTA updates
```

## The Android app

Tracking runs in a **foreground service that does not depend on the WebView**,
so it survives the interface being killed. `BundleDecision` and `Archive` are
kept free of Android types on purpose, so the rollback logic can be executed
in a test.

Checks that need no Android SDK, all currently passing:

```bash
cd mobile
npm run verify        # 39 wiring checks (permissions, service, receivers)
npm run typecheck     # compiles against the real Android framework
npm run test:native   # 18 checks; runs the rollback and unpacking logic
```

The real build:

```bash
HCA_SERVER_URL=https://gps.yourcompany.com npm run apk:debug
```

## State, as of the last commit

Everything is written, and everything that can be verified without a phone has
been. What has **never** run: the APK itself. It was developed in a cloud
container whose egress policy blocks `dl.google.com`, so the Android SDK was
unreachable and no build was possible there. That restriction does not apply on
a normal machine.

Still unproven, and only provable on a device: the permission flow, the
manufacturers' battery managers, applying an over-the-air update, and
installing an APK. Expect small fixes on the first real build.

When debugging on a device: `adb logcat -s HcaTracking HcaUploader HcaUpdater HcaWatchdog`

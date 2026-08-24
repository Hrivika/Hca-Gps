# HCA GPS — staff delivery tracking

Live location, delivery proof and honest productivity figures for a team of
delivery staff.

It answers the two questions that are hard to answer once your people leave the
warehouse:

1. **Where is everyone right now?** — a live map, updating every few seconds,
   showing who is driving, who is at a customer, and who has stopped.
2. **Is this person working, or passing time?** — every stop is classified. A
   stop at a customer's address, at your depot, or during a declared break is
   work. Anything else is *unexplained*, and when it runs long you get an alert
   with the time, the duration and a link to the exact spot on the map.

There are two apps and one server:

| | Who uses it | Where |
|---|---|---|
| **Staff app** | Delivery staff, on their own phone | `/staff` |
| **Dashboard** | Owner / operations manager | `/admin` |

---

## Quick start

Node.js 22.5 or newer is the only requirement. There are **no dependencies to
install** — the server uses Node's built-in HTTP server and SQLite.

```bash
git clone <this repo>
cd Hca-Gps

npm run seed -- --demo     # creates a manager, 3 staff, a depot and sample jobs
npm start                  # http://localhost:3000
```

Then, to see it working with a day of realistic movement already loaded:

```bash
npm run simulate           # replays a full working day for the three drivers
npm run simulate -- --live #   …and keeps the vans moving on the map
```

Open **http://localhost:3000/admin** and sign in:

```
manager@hca.local  /  hca12345
```

The demo staff sign in at **/staff** with code `D01`, `D02` or `D03` and PIN
`1111`, `2222`, `3333`.

> Change the manager password before anyone else can reach the server. Set
> `ADMIN_EMAIL` and `ADMIN_PASSWORD` before the first `npm run seed`, or add a
> new staff member and edit the manager row directly.

Run the test suite at any time — it uses a throwaway database and never touches
your data:

```bash
npm test
```

---

## How a day works

**The driver** opens the app, taps **Start shift**, and the phone begins sharing
its location. The day's deliveries are listed in order. For each one they tap
*Start*, *Navigate* (which hands off to Google Maps), *I have arrived*, and
finally *Mark delivered* — capturing the receiver's name and a photo. If it
cannot be delivered they pick a reason, which reaches the manager immediately.
**Take a break** pauses the productivity clock honestly. **End shift** stops
location sharing completely.

**The manager** watches the live map. Each driver is a coloured dot:

| Colour | Meaning |
|---|---|
| green | driving |
| blue | stopped at an assigned customer |
| purple | at the depot, or on a declared break |
| amber | stopped somewhere else |
| **red, pulsing** | stopped too long with no delivery nearby |
| grey | no location received recently |

Clicking a driver shows their speed, battery, current delivery, distance so far,
and a breakdown of the day: driving, at customers, at the depot, on break, and
unexplained. Long unexplained stops are listed with a link to the map.

---

## What counts as work

This is the heart of the system, so it is worth being precise.

A **stop** begins when the phone stays inside a small radius (default 60 m) and
ends when it leaves. Stops shorter than two minutes are discarded — waiting at a
traffic light is not idling. Every stop is then classified:

| Kind | When | Counts as work |
|---|---|---|
| `customer` | within 150 m of an assigned delivery address | yes |
| `depot` | inside a depot or zone you have drawn | yes |
| `break` | the driver declared a break in the app | excluded from both sides |
| `unexplained` | none of the above | **no** |

Productivity is `(driving + at customers + at depot) ÷ (shift − break)`.

A driver who parks outside a customer's shop and *then* taps "start delivery"
still gets that time credited — the stop is re-classified when the delivery
begins. A driver who idles for an hour and *then* declares a break does **not**
get that hour excused: declaring a break closes the current stop and starts a
new one, so the earlier time stays on the record.

### Alerts

| Alert | Raised when |
|---|---|
| **Idle** | an unexplained stop passes the threshold (default 12 min) |
| **No signal** | no location for 5 minutes during a shift |
| **Tracking gap** | a hole longer than 10 minutes — app closed, GPS off, or no coverage |
| **Delivered from far away** | a job marked done more than 500 m from the customer's address |
| **Fake GPS** | a jump between fixes that no vehicle could make (default 180 km/h) |
| **Speeding** | above your chosen limit |
| **Left / entered a zone** | crossing a depot or restricted-area boundary |
| **Not delivered** | a failed delivery, with the driver's reason |
| **Late** | delivered after the promised time |

Every threshold is editable under **Team & setup → Tracking rules**; nothing is
hard-coded.

---

## Setting it up for your own business

1. **Add your depot.** *Team & setup → Add zone*. Right-click your warehouse in
   Google Maps to copy its coordinates. Time spent inside it then counts as work
   instead of idling.
2. **Add your staff.** Each gets a short code (their login) and a PIN. Give them
   the address of the server and tell them to add it to their home screen — it
   installs like an app.
3. **Add deliveries** under *Deliveries*, or `POST /api/tasks` from whatever
   system already holds your orders. Coordinates are optional, but without them
   the system cannot confirm a delivery happened at the customer's door.
4. **Tune the rules** once you have a week of real data. Twelve minutes is a
   sensible starting point for an idle alert in a city; raise it if your drivers
   queue at busy markets.

---

## Deploying it

Any small VPS will do; the whole thing is one Node process and one SQLite file.

```bash
PORT=8080 SESSION_SECRET="$(openssl rand -hex 32)" npm start
```

**HTTPS is not optional.** Browsers refuse to share location over plain HTTP
(except on `localhost`), so the staff app simply will not work without a
certificate. Put Caddy or nginx in front:

```
gps.yourcompany.com {
    reverse_proxy localhost:8080
}
```

Caddy obtains a certificate automatically. Keep `data/hca-gps.db` backed up —
it holds everything.

| Variable | Default | Purpose |
|---|---|---|
| `PORT` | `3000` | port to listen on |
| `HOST` | `0.0.0.0` | interface to bind |
| `DB_FILE` | `data/hca-gps.db` | database location |
| `DATA_DIR` / `UPLOAD_DIR` | `data/`, `data/uploads/` | where photos are stored |
| `SESSION_SECRET` | generated and stored on first run | signs login tokens |
| `ADMIN_EMAIL` / `ADMIN_PASSWORD` | `manager@hca.local` / `hca12345` | first manager account |
| `DEMO_LAT` / `DEMO_LNG` / `DEMO_DEPOT` | Delhi | where the demo data is centred |

The dashboard draws maps with OpenStreetMap tiles, so the manager's browser
needs internet access. To use your own tile server, run
`localStorage.setItem('hca_tiles', 'https://your-tiles/{z}/{x}/{y}.png')` in the
browser console.

---

## The one thing to know before you rely on it

**A web app can only report location while it is open on screen.** When the
phone is locked or the driver switches to WhatsApp, the browser suspends GPS
and points stop arriving. The app does what it can — it holds a screen wake
lock during a shift, queues points while there is no signal and sends them when
coverage returns, and raises a *tracking gap* alert so a manager can see the
hole rather than being quietly misled.

In practice this works if drivers keep the phone in a windscreen cradle with the
app open, which most already do for navigation. If you need location while the
phone is in a pocket, that requires a native Android/iOS app; the server and its
API here are already built for it, so only the phone app would need replacing.

Two smaller points, in the same spirit of not overselling:

- Consumer GPS is accurate to roughly 5–20 m in the open and much worse between
  tall buildings. The thresholds allow for this, but a single fix is never proof
  of anything on its own.
- A determined person can install a fake-GPS app. The impossible-jump check
  catches the careless use of one; it is a deterrent, not a guarantee.

---

## Tracking people, fairly

Location is recorded **only between "Start shift" and "End shift"** — never at
night, never at weekends, never after the van is back. That is a deliberate
design decision, and it is worth telling your staff plainly:

- tell them what is collected and when, in writing, before you switch it on;
- show them the **Take a break** button and honour it — a system that punishes
  lunch gets sabotaged within a fortnight;
- let them see their own figures (`/api/staff/me/scorecard` is theirs to read);
- use the alerts to ask a question, not to accuse. "You were parked at Okhla for
  50 minutes — everything alright?" gets you the truth. An automated deduction
  gets you a driver who leaves his phone in the van.

Employee tracking is regulated in most countries — consent and proportionality
requirements vary. Check what applies where you operate before rollout.

---

## API

Managers authenticate with a cookie, staff with a bearer token. Both come from
the login endpoints.

**Staff**

| | |
|---|---|
| `POST /api/auth/staff/login` | `{code, pin}` → token |
| `POST /api/staff/shift/start` `/end` | begin or end a shift |
| `POST /api/staff/break` | `{on: true\|false}` |
| `POST /api/track` | `{pings: [...]}` — a batch of points |
| `GET /api/staff/me/day` | today's shift, tasks and live state |
| `POST /api/staff/tasks/:id/status` | `started` \| `arrived` \| `delivered` \| `failed` |
| `GET /api/staff/me/scorecard` | the driver's own figures |

**Manager**

| | |
|---|---|
| `GET /api/admin/board` | live state for everyone |
| `GET /api/stream` | server-sent events: positions, alerts, task changes |
| `GET /api/admin/alerts` | recent alerts |
| `GET/POST/PATCH /api/tasks` | deliveries |
| `POST /api/tasks/assign` | hand a batch of jobs to one driver |
| `GET /api/admin/staff` … | staff, geofences, tracking rules |
| `GET /api/reports/day?date=` | every driver's scorecard for a day |
| `GET /api/reports/staff/:id?date=` | one driver's scorecard |
| `GET /api/reports/trail/:id?date=` | breadcrumb trail for route replay |
| `GET /api/reports/range.csv?from=&to=` | CSV export |

---

## Layout

```
server/
  index.js        HTTP server and routing
  tracking.js     the engine: stops, idle classification, alerts
  deliveries.js   completing a delivery (shared by the app and the simulator)
  reports.js      scorecards, trails, CSV
  db.js           schema and settings
  geo.js          distance and bearing maths
  simulate.js     generates a believable day of field work
public/
  staff/          the phone app (installable, works offline)
  admin/          the dashboard
test/
  e2e.test.js     29 tests against the real HTTP API
```

Maps use [Leaflet](https://leafletjs.com) (BSD-2-Clause), vendored in
`public/vendor/leaflet`. Nothing else is bundled.

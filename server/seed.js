'use strict';
/**
 * Creates the first manager account, a few staff members and a depot.
 * With --demo it also loads a day of sample deliveries so the dashboard
 * has something to show straight away.
 *
 *   node server/seed.js
 *   node server/seed.js --demo
 */
const { all, get, run } = require('./db');
const auth = require('./auth');
const geo = require('./geo');

const args = process.argv.slice(2);
const demo = args.includes('--demo');
const reset = args.includes('--reset');

// Depot the demo data is built around. Override for your own city.
const BASE = {
  lat: Number(process.env.DEMO_LAT || 28.6139),
  lng: Number(process.env.DEMO_LNG || 77.2090),
  name: process.env.DEMO_DEPOT || 'Main Warehouse'
};

const MANAGER = {
  name: process.env.ADMIN_NAME || 'Operations Manager',
  email: process.env.ADMIN_EMAIL || 'manager@hca.local',
  password: process.env.ADMIN_PASSWORD || 'hca12345'
};

const STAFF = [
  { code: 'D01', name: 'Ravi Kumar', phone: '+91 90000 00001', vehicle: 'Tata Ace — DL1LA 1234', pin: '1111' },
  { code: 'D02', name: 'Imran Shaikh', phone: '+91 90000 00002', vehicle: 'Bolero Pickup — DL1LB 5678', pin: '2222' },
  { code: 'D03', name: 'Suresh Yadav', phone: '+91 90000 00003', vehicle: 'Bike — DL3SC 9012', pin: '3333' }
];

const CUSTOMERS = [
  { customer: 'Sharma Hardware', address: 'Shop 14, Karol Bagh Market', phone: '+91 98100 11111', bearing: 35, km: 3.2, amount: 18400 },
  { customer: 'Gupta Sanitary Store', address: 'Plot 8, Naraina Industrial Area', phone: '+91 98100 22222', bearing: 250, km: 5.8, amount: 42750 },
  { customer: 'New Delhi Plumbing Co', address: '221, Chandni Chowk', phone: '+91 98100 33333', bearing: 15, km: 4.1, amount: 9600 },
  { customer: 'Verma Traders', address: 'B-42, Okhla Phase 2', phone: '+91 98100 44444', bearing: 160, km: 9.4, amount: 63200 },
  { customer: 'Singh Pipes & Fittings', address: '5, Mayapuri Industrial Area', phone: '+91 98100 55555', bearing: 265, km: 7.7, amount: 27500 },
  { customer: 'Al Noor Building Material', address: 'Jamia Nagar Main Road', phone: '+91 98100 66666', bearing: 145, km: 11.2, amount: 88900 },
  { customer: 'Kapoor Hardware Mart', address: 'Rohini Sector 7', phone: '+91 98100 77777', bearing: 330, km: 13.6, amount: 15300 },
  { customer: 'Metro Construction Supply', address: 'Dwarka Sector 21', phone: '+91 98100 88888', bearing: 235, km: 16.1, amount: 121000 }
];

if (reset) {
  for (const t of ['task_events', 'tasks', 'stops', 'pings', 'shifts', 'alerts', 'sessions', 'geofences', 'staff', 'managers']) {
    run(`DELETE FROM ${t}`);
  }
  console.log('Cleared existing data.');
}

/* ------------------------------- time zone ------------------------------ */
// Reports mean "today" in the business's own clock, not UTC.
const { setSetting, get: getRow } = require('./db');
const zone = process.env.TZ_NAME || 'Asia/Kolkata';
if (!getRow("SELECT 1 FROM settings WHERE key = 'timezone' AND value != 'UTC'")) {
  setSetting('timezone', zone);
  console.log(`Working day set to ${zone} — change it under Team & setup.`);
}

/* -------------------------------- manager ------------------------------- */
let manager = get('SELECT * FROM managers WHERE lower(email) = lower(?)', MANAGER.email);
if (!manager) {
  run('INSERT INTO managers (name, email, password_hash, role) VALUES (?, ?, ?, ?)',
    MANAGER.name, MANAGER.email, auth.hashPassword(MANAGER.password), 'owner');
  manager = get('SELECT * FROM managers WHERE lower(email) = lower(?)', MANAGER.email);
  console.log(`Manager account created: ${MANAGER.email} / ${MANAGER.password}`);
} else {
  console.log(`Manager account already exists: ${MANAGER.email}`);
}

/* --------------------------------- staff -------------------------------- */
for (const s of STAFF) {
  if (get('SELECT 1 FROM staff WHERE code = ?', s.code)) continue;
  run('INSERT INTO staff (code, name, phone, vehicle, pin_hash) VALUES (?, ?, ?, ?, ?)',
    s.code, s.name, s.phone, s.vehicle, auth.hashPassword(s.pin));
  console.log(`Staff created: ${s.code} — ${s.name} (PIN ${s.pin})`);
}

/* ------------------------------- geofence ------------------------------- */
if (!get('SELECT 1 FROM geofences WHERE name = ?', BASE.name)) {
  run('INSERT INTO geofences (name, kind, lat, lng, radius_m, alert_on) VALUES (?, ?, ?, ?, ?, ?)',
    BASE.name, 'depot', BASE.lat, BASE.lng, 200, 'both');
  console.log(`Depot geofence created at ${BASE.lat}, ${BASE.lng}`);
}

/* ------------------------------ demo tasks ------------------------------ */
if (demo) {
  const staff = all('SELECT * FROM staff WHERE active = 1 ORDER BY id');
  const existing = get("SELECT COUNT(*) n FROM tasks WHERE date(created_at) = date('now')").n;
  if (existing) {
    console.log(`${existing} deliveries already loaded for today — skipping demo data.`);
  } else {
    CUSTOMERS.forEach((c, i) => {
      const at = geo.offset(BASE.lat, BASE.lng, c.km * 1000, c.bearing);
      const owner = staff[i % staff.length];
      // Promises spread across the rest of the working day, so the demo shows
      // a round in progress rather than a pile of jobs already overdue.
      const due = new Date(Date.now() + (1 + i * 0.75) * 3600000)
        .toISOString().replace('T', ' ').slice(0, 19);
      run(
        `INSERT INTO tasks (reference, customer, phone, address, lat, lng, amount, staff_id, sequence, status, due_by, notes)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'assigned', ?, ?)`,
        `INV-${1000 + i}`, c.customer, c.phone, c.address, at.lat, at.lng, c.amount,
        owner.id, Math.floor(i / staff.length) + 1, due,
        i % 3 === 0 ? 'Collect payment on delivery' : null
      );
    });
    console.log(`${CUSTOMERS.length} demo deliveries assigned across ${staff.length} staff.`);
  }
}

console.log('\nReady. Start the server with:  npm start');
if (demo) console.log('Then run a simulated delivery round with:  npm run simulate\n');

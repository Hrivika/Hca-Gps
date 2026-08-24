/* ==========================================================================
   HCA GPS — staff app
   Location is only ever collected between "Start shift" and "End shift".
   ========================================================================== */
'use strict';

const QUEUE_KEY = 'hca_queue';
const state = {
  staff: null,
  shift: null,
  tasks: [],
  live: null,
  settings: { moving_speed_kmh: 6 }
};

const $ = (id) => document.getElementById(id);

/* ==========================================================================
   Location tracking
   ========================================================================== */
const Tracker = {
  watchId: null,
  queue: [],
  lastEnqueueAt: 0,
  lastFix: null,
  wakeLock: null,
  flushTimer: null,
  sending: false,

  load() {
    try { this.queue = JSON.parse(localStorage.getItem(QUEUE_KEY) || '[]'); }
    catch { this.queue = []; }
  },

  persist() {
    // Cap the backlog: a phone left offline all day must not fill its storage.
    if (this.queue.length > 2000) this.queue = this.queue.slice(-2000);
    try { localStorage.setItem(QUEUE_KEY, JSON.stringify(this.queue)); } catch { /* full */ }
  },

  async start() {
    if (!('geolocation' in navigator)) {
      setGps('bad', 'This phone cannot share its location');
      return;
    }
    if (this.watchId !== null) return;
    $('gps-bar').hidden = false;
    setGps('warn', 'Getting your location…');

    this.watchId = navigator.geolocation.watchPosition(
      (pos) => this.onFix(pos),
      (err) => this.onError(err),
      { enableHighAccuracy: true, maximumAge: 5000, timeout: 30000 }
    );

    this.flushTimer = setInterval(() => this.flush(), 20000);
    await this.keepScreenAwake();
  },

  stop() {
    if (this.watchId !== null) navigator.geolocation.clearWatch(this.watchId);
    this.watchId = null;
    clearInterval(this.flushTimer);
    this.flushTimer = null;
    this.releaseScreen();
    this.flush();
    $('gps-bar').hidden = true;
  },

  /* The browser suspends GPS when the screen sleeps, so hold a wake lock
     while a shift is running and re-take it when the app comes back. */
  async keepScreenAwake() {
    if (!('wakeLock' in navigator)) return;
    try {
      this.wakeLock = await navigator.wakeLock.request('screen');
      this.wakeLock.addEventListener('release', () => { this.wakeLock = null; });
    } catch { /* denied or unsupported */ }
  },

  releaseScreen() {
    if (this.wakeLock) { this.wakeLock.release().catch(() => {}); this.wakeLock = null; }
  },

  onFix(pos) {
    const c = pos.coords;
    this.lastFix = pos;

    const speedKmh = Number.isFinite(c.speed) && c.speed !== null ? Math.max(0, c.speed * 3.6) : null;
    const moving = speedKmh !== null && speedKmh >= (state.settings.moving_speed_kmh || 6);
    const minGap = moving ? 15000 : 60000;
    const movedFar = this.lastSent
      ? haversine(this.lastSent.lat, this.lastSent.lng, c.latitude, c.longitude) > 25
      : true;

    const now = Date.now();
    if (now - this.lastEnqueueAt < minGap && !movedFar) { this.paint(); return; }
    this.lastEnqueueAt = now;
    this.lastSent = { lat: c.latitude, lng: c.longitude };

    this.queue.push({
      recorded_at: new Date(pos.timestamp || now).toISOString(),
      lat: c.latitude,
      lng: c.longitude,
      accuracy_m: c.accuracy ?? null,
      speed_kmh: speedKmh,
      heading: Number.isFinite(c.heading) ? c.heading : null,
      altitude: Number.isFinite(c.altitude) ? c.altitude : null,
      battery: batteryLevel
    });
    this.persist();
    this.paint();
    if (this.queue.length >= 5) this.flush();
  },

  onError(err) {
    const messages = {
      1: 'Location permission is off. Turn it on in your phone settings.',
      2: 'No GPS signal right now',
      3: 'Location is taking too long'
    };
    setGps(err.code === 1 ? 'bad' : 'warn', messages[err.code] || 'Location unavailable');
  },

  async flush() {
    if (this.sending || !this.queue.length || !navigator.onLine) { this.paint(); return; }
    this.sending = true;
    const batch = this.queue.slice(0, 200);
    try {
      const res = await Api.post('/api/track', { pings: batch });
      this.queue = this.queue.slice(batch.length);
      this.persist();
      if (res && res.state) {
        state.live = res.state;
        renderStatus();
      }
    } catch (err) {
      // 401 means the session is gone; anything else is a network blip and the
      // points stay queued for the next attempt.
      if (err.status === 401) signOut();
    } finally {
      this.sending = false;
      this.paint();
    }
  },

  paint() {
    const fix = this.lastFix;
    const badge = $('queue-badge');
    badge.hidden = this.queue.length === 0;
    badge.textContent = `${this.queue.length} waiting to send`;

    if (!navigator.onLine) { setGps('warn', 'No internet — saving your route on the phone'); return; }
    if (!fix) return;
    const acc = Math.round(fix.coords.accuracy || 0);
    if (acc > 100) setGps('warn', `Weak GPS signal (±${acc} m)`);
    else setGps('', `Location sharing on · ±${acc} m`);
  }
};

function setGps(kind, text) {
  const bar = $('gps-bar');
  bar.className = `gps-bar ${kind}`;
  $('gps-text').textContent = text;
}

function haversine(lat1, lng1, lat2, lng2) {
  const R = 6371000, r = (d) => (d * Math.PI) / 180;
  const dLat = r(lat2 - lat1), dLng = r(lng2 - lng1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(r(lat1)) * Math.cos(r(lat2)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(a)));
}

/* Battery level rides along with each ping so a manager can tell a dead phone
   from a driver who has switched the app off. */
let batteryLevel = null;
if (navigator.getBattery) {
  navigator.getBattery().then((b) => {
    const read = () => { batteryLevel = Math.round(b.level * 100); };
    read();
    b.addEventListener('levelchange', read);
  }).catch(() => {});
}

const currentPosition = () => (Tracker.lastFix
  ? { lat: Tracker.lastFix.coords.latitude, lng: Tracker.lastFix.coords.longitude }
  : {});

/* ==========================================================================
   Session
   ========================================================================== */
async function signIn(event) {
  event.preventDefault();
  const button = event.target.querySelector('button');
  const error = $('login-error');
  button.disabled = true;
  error.hidden = true;
  try {
    const res = await Api.post('/api/auth/staff/login', {
      code: $('code').value.trim(),
      pin: $('pin').value.trim()
    });
    Api.setToken(res.token);
    await boot();
  } catch (err) {
    error.textContent = err.message;
    error.hidden = false;
  } finally {
    button.disabled = false;
  }
}

function signOut() {
  Api.post('/api/auth/logout').catch(() => {});
  Tracker.stop();
  Api.setToken(null);
  state.staff = null;
  $('main').hidden = true;
  $('login').hidden = false;
}

/* ==========================================================================
   Shift
   ========================================================================== */
async function toggleShift() {
  const button = $('shift-btn');
  button.disabled = true;
  try {
    if (state.shift) {
      if (!confirm('End your shift? Location sharing will stop.')) return;
      await Api.post('/api/staff/shift/end', currentPosition());
      Tracker.stop();
      toast('Shift ended. Have a good evening.', 'ok');
    } else {
      await Api.post('/api/staff/shift/start', currentPosition());
      await Tracker.start();
      toast('Shift started — location sharing on', 'ok');
    }
    await refresh();
  } catch (err) {
    toast(err.message, 'err');
  } finally {
    button.disabled = false;
  }
}

async function toggleBreak() {
  try {
    const on = !(state.shift && state.shift.on_break);
    await Api.post('/api/staff/break', { on });
    toast(on ? 'Break started — enjoy' : 'Welcome back', 'ok');
    await refresh();
  } catch (err) {
    toast(err.message, 'err');
  }
}

/* ==========================================================================
   Rendering
   ========================================================================== */
function renderStatus() {
  const live = state.live;
  const status = live ? live.status : 'off_duty';
  $('status-dot').className = `dot s-${status}`;
  $('staff-name').textContent = state.staff ? state.staff.name : '';

  let line = STATUS_LABEL[status] || status;
  if (live && live.stopped_seconds > 120 && ['stopped', 'idle_long', 'at_customer', 'break'].includes(status)) {
    line += ` · ${fmtDuration(live.stopped_seconds)}`;
  }
  $('status-line').textContent = line;
  $('status-line').className = `topbar-sub c-${status}`;

  const shift = state.shift;
  $('shift-btn').textContent = shift ? 'End shift' : 'Start shift';
  $('shift-btn').classList.toggle('btn-primary', !shift);
  $('shift-btn').classList.toggle('btn-danger', !!shift);
  $('break-btn').hidden = !shift;
  $('break-btn').textContent = shift && shift.on_break ? 'End break' : 'Take a break';

  $('shift-time').textContent = shift
    ? `Since ${fmtTime(shift.started_at)}`
    : 'Not started';
  $('stat-km').textContent = live ? live.distance_km.toFixed(1) : '0.0';
  $('stat-done').textContent = live ? live.delivered_today : 0;
}

function renderTasks() {
  const box = $('tasks');
  const open = state.tasks.filter((t) => !['delivered', 'failed'].includes(t.status));
  $('task-count').textContent = `${open.length} left`;

  if (!state.tasks.length) {
    box.innerHTML = '<div class="empty">No deliveries assigned yet.<br>Your manager will send them here.</div>';
    return;
  }

  box.innerHTML = state.tasks.map((t) => {
    const badge = {
      assigned: '<span class="pill">To do</span>',
      started: '<span class="pill" style="color:var(--info)">On the way</span>',
      arrived: '<span class="pill" style="color:var(--info)">Arrived</span>',
      delivered: '<span class="pill" style="color:var(--ok)">✓ Delivered</span>',
      failed: '<span class="pill" style="color:var(--danger)">Not delivered</span>'
    }[t.status] || '';
    return `
      <div class="task t-${t.status}" data-id="${t.id}">
        <div class="task-top">
          <div class="grow">
            <div class="task-customer">${esc(t.customer)}</div>
            <div class="task-address">${esc(t.address || 'No address given')}</div>
          </div>
          ${badge}
        </div>
        <div class="task-meta">
          ${t.reference ? `<span class="pill mono">${esc(t.reference)}</span>` : ''}
          ${t.amount ? `<span class="pill">₹${Number(t.amount).toLocaleString('en-IN')}</span>` : ''}
          ${t.due_by ? `<span class="pill">by ${fmtTime(t.due_by)}</span>` : ''}
        </div>
      </div>`;
  }).join('');

  box.querySelectorAll('.task').forEach((el) => {
    el.addEventListener('click', () => openSheet(Number(el.dataset.id)));
  });
}

/* ==========================================================================
   Delivery sheet
   ========================================================================== */
let sheetTaskId = null;
let capturedPhoto = null;

function openSheet(id) {
  const task = state.tasks.find((t) => t.id === id);
  if (!task) return;
  sheetTaskId = id;
  capturedPhoto = null;

  const done = ['delivered', 'failed'].includes(task.status);
  const mapUrl = task.lat !== null && task.lng !== null
    ? `https://www.google.com/maps/dir/?api=1&destination=${task.lat},${task.lng}`
    : `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(task.address || task.customer)}`;

  $('sheet-body').innerHTML = `
    <h2 id="sheet-customer">${esc(task.customer)}</h2>
    <p class="muted" style="margin:0 0 14px">${esc(task.address || '')}</p>

    ${task.reference ? `<div class="detail"><span>Invoice</span><span class="mono">${esc(task.reference)}</span></div>` : ''}
    ${task.amount ? `<div class="detail"><span>To collect</span><span>₹${Number(task.amount).toLocaleString('en-IN')}</span></div>` : ''}
    ${task.due_by ? `<div class="detail"><span>Due by</span><span>${fmtTime(task.due_by)}</span></div>` : ''}
    ${task.notes ? `<div class="detail"><span>Note</span><span>${esc(task.notes)}</span></div>` : ''}
    ${done ? `<div class="detail"><span>Finished</span><span>${fmtDateTime(task.completed_at)}</span></div>` : ''}

    <div class="sheet-row">
      <a class="btn" href="${mapUrl}" target="_blank" rel="noopener">Navigate</a>
      ${task.phone ? `<a class="btn" href="tel:${esc(task.phone)}">Call</a>` : ''}
    </div>

    ${done ? '' : `
      <div class="sheet-row">
        ${task.status === 'assigned'
          ? '<button class="btn btn-primary" data-act="started">Start this delivery</button>'
          : task.status === 'started'
            ? '<button class="btn btn-primary" data-act="arrived">I have arrived</button>'
            : '<button class="btn btn-primary" data-act="deliver-form">Mark delivered</button>'}
      </div>
      ${task.status === 'arrived' ? '<div class="sheet-row"><button class="btn btn-danger" data-act="fail-form">Could not deliver</button></div>' : ''}
    `}
    <div class="sheet-row"><button class="btn btn-ghost" data-act="close">Close</button></div>
  `;
  wireSheet();
  $('sheet').hidden = false;
}

function deliverForm() {
  const task = state.tasks.find((t) => t.id === sheetTaskId);
  $('sheet-body').innerHTML = `
    <h2>Proof of delivery</h2>
    <p class="muted" style="margin:0 0 16px">${esc(task.customer)}</p>
    <div class="field">
      <label for="receiver">Who received it?</label>
      <input id="receiver" placeholder="Name of the person" autocomplete="off">
    </div>
    <input id="photo-input" type="file" accept="image/*" capture="environment" hidden>
    <button class="photo-btn" data-act="photo">📷 Take a photo of the delivery</button>
    <div id="photo-slot"></div>
    <div class="sheet-row">
      <button class="btn btn-primary" data-act="deliver-confirm">Confirm delivered</button>
    </div>
    <div class="sheet-row"><button class="btn btn-ghost" data-act="back">Back</button></div>
  `;
  wireSheet();
}

function failForm() {
  const task = state.tasks.find((t) => t.id === sheetTaskId);
  const reasons = ['Shop closed', 'Customer not available', 'Customer refused', 'Wrong address', 'Payment not ready', 'Vehicle problem'];
  $('sheet-body').innerHTML = `
    <h2>Could not deliver</h2>
    <p class="muted" style="margin:0 0 16px">${esc(task.customer)}</p>
    <div class="field">
      <label for="reason">Reason</label>
      <select id="reason">${reasons.map((r) => `<option>${r}</option>`).join('')}</select>
    </div>
    <div class="field">
      <label for="reason-note">Anything else? (optional)</label>
      <input id="reason-note" placeholder="Details for your manager" autocomplete="off">
    </div>
    <div class="sheet-row">
      <button class="btn btn-danger" data-act="fail-confirm">Report to manager</button>
    </div>
    <div class="sheet-row"><button class="btn btn-ghost" data-act="back">Back</button></div>
  `;
  wireSheet();
}

function wireSheet() {
  $('sheet-body').querySelectorAll('[data-act]').forEach((el) => {
    el.addEventListener('click', async (e) => {
      const act = el.dataset.act;
      if (act === 'close') return closeSheet();
      if (act === 'back') return openSheet(sheetTaskId);
      if (act === 'deliver-form') return deliverForm();
      if (act === 'fail-form') return failForm();
      if (act === 'photo') { e.preventDefault(); return $('photo-input').click(); }
      if (act === 'deliver-confirm') return submitStatus('delivered', {
        receiver_name: ($('receiver').value || '').trim(),
        photo: capturedPhoto
      });
      if (act === 'fail-confirm') {
        const note = ($('reason-note').value || '').trim();
        return submitStatus('failed', {
          failure_reason: $('reason').value + (note ? ` — ${note}` : '')
        });
      }
      return submitStatus(act);
    });
  });

  const input = $('photo-input');
  if (input) input.addEventListener('change', onPhotoChosen);
}

/** Shrink the picture before sending — vans run on poor mobile data. */
function onPhotoChosen(event) {
  const file = event.target.files && event.target.files[0];
  if (!file) return;
  const reader = new FileReader();
  reader.onload = () => {
    const img = new Image();
    img.onload = () => {
      const max = 1000;
      const scale = Math.min(1, max / Math.max(img.width, img.height));
      const canvas = document.createElement('canvas');
      canvas.width = Math.round(img.width * scale);
      canvas.height = Math.round(img.height * scale);
      canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);
      capturedPhoto = canvas.toDataURL('image/jpeg', 0.7);
      $('photo-slot').innerHTML = `<img class="photo-preview" src="${capturedPhoto}" alt="Delivery photo">`;
    };
    img.src = reader.result;
  };
  reader.readAsDataURL(file);
}

async function submitStatus(status, extra = {}) {
  const buttons = $('sheet-body').querySelectorAll('button');
  buttons.forEach((b) => (b.disabled = true));
  try {
    await Api.post(`/api/staff/tasks/${sheetTaskId}/status`, {
      status, ...currentPosition(), ...extra
    });
    closeSheet();
    toast(
      status === 'delivered' ? 'Delivered — well done'
        : status === 'failed' ? 'Your manager has been told'
          : 'Updated', 'ok'
    );
    await refresh();
  } catch (err) {
    toast(err.message, 'err');
    buttons.forEach((b) => (b.disabled = false));
  }
}

function closeSheet() {
  $('sheet').hidden = true;
  sheetTaskId = null;
  capturedPhoto = null;
}

/* ==========================================================================
   Boot
   ========================================================================== */
async function refresh() {
  const day = await Api.get('/api/staff/me/day');
  state.staff = day.staff;
  state.shift = day.shift;
  state.tasks = day.tasks;
  state.live = day.state;
  if (day.settings) state.settings = day.settings;
  renderStatus();
  renderTasks();

  // A shift left running from earlier (phone restarted, app reopened) must
  // resume tracking without the driver having to think about it.
  if (state.shift && Tracker.watchId === null) await Tracker.start();
  if (!state.shift && Tracker.watchId !== null) Tracker.stop();
}

async function boot() {
  if (!Api.token()) { $('login').hidden = false; return; }
  try {
    await refresh();
    $('login').hidden = true;
    $('main').hidden = false;
    Tracker.load();
    Tracker.paint();
  } catch (err) {
    if (err.status === 401) { Api.setToken(null); $('login').hidden = false; }
    else toast(err.message, 'err');
  }
}

$('login-form').addEventListener('submit', signIn);
$('shift-btn').addEventListener('click', toggleShift);
$('break-btn').addEventListener('click', toggleBreak);
$('logout').addEventListener('click', () => { if (confirm('Sign out?')) signOut(); });
$('sheet').addEventListener('click', (e) => { if (e.target.id === 'sheet') closeSheet(); });

window.addEventListener('online', () => Tracker.flush());
window.addEventListener('offline', () => Tracker.paint());
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible') return;
  if (state.shift) { Tracker.keepScreenAwake(); Tracker.flush(); }
  refresh().catch(() => {});
});

setInterval(() => { if (state.staff) refresh().catch(() => {}); }, 45000);

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('/staff/sw.js').catch(() => {});
}

boot();

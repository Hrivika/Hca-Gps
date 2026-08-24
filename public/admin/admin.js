/* ==========================================================================
   HCA GPS — manager dashboard
   ========================================================================== */
'use strict';

const $ = (id) => document.getElementById(id);
const TILES = localStorage.getItem('hca_tiles') ||
  'https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png';

const app = {
  board: [],
  staff: [],
  selected: null,
  alerts: [],
  map: null,
  markers: new Map(),
  fences: [],
  followSelected: true,
  stream: null
};

/* ==========================================================================
   Session
   ========================================================================== */
async function boot() {
  try {
    const me = await Api.get('/api/auth/me');
    if (me.kind !== 'manager') throw new Error('Manager account required');
    start();
  } catch {
    $('login').hidden = false;
  }
}

$('login-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const err = $('login-error');
  err.hidden = true;
  try {
    await Api.post('/api/auth/manager/login', {
      email: $('email').value.trim(),
      password: $('password').value
    });
    $('login').hidden = true;
    start();
  } catch (ex) {
    err.textContent = ex.message;
    err.hidden = false;
  }
});

$('logout').addEventListener('click', async () => {
  await Api.post('/api/auth/logout').catch(() => {});
  location.reload();
});

function start() {
  $('app').hidden = false;
  initMap();
  connectStream();
  refreshBoard();
  loadAlerts();
  loadStaff();
  const today = new Date().toISOString().slice(0, 10);
  $('report-from').value = today;
  $('report-to').value = today;
  $('replay-date').value = today;
  setInterval(refreshBoard, 30000);
}

/* ==========================================================================
   Live stream
   ========================================================================== */
function connectStream() {
  if (app.stream) app.stream.close();
  const es = new EventSource('/api/stream');
  app.stream = es;

  es.onopen = () => { $('conn').textContent = 'live'; $('conn').className = 'pill ok'; };
  es.onerror = () => { $('conn').textContent = 'reconnecting…'; $('conn').className = 'pill down'; };

  es.addEventListener('board', (e) => {
    app.board = JSON.parse(e.data);
    renderBoard();
  });

  es.addEventListener('position', (e) => {
    const state = JSON.parse(e.data);
    const i = app.board.findIndex((s) => s.staff_id === state.staff_id);
    if (i >= 0) app.board[i] = state; else app.board.push(state);
    renderBoard();
  });

  es.addEventListener('alert', (e) => {
    const alert = JSON.parse(e.data);
    app.alerts.unshift(alert);
    renderAlerts();
    toast(alert.message, alert.severity === 'high' ? 'err' : '');
  });

  es.addEventListener('task', () => {
    if (currentView() === 'deliveries') loadTasks();
  });
}

async function refreshBoard() {
  try {
    const res = await Api.get('/api/admin/board');
    app.board = res.board;
    renderBoard();
  } catch (err) {
    if (err.status === 401) location.reload();
  }
}

/* ==========================================================================
   Map
   ========================================================================== */
function initMap() {
  app.map = L.map('map', { zoomControl: true, attributionControl: true })
    .setView([28.6139, 77.2090], 12);
  L.tileLayer(TILES, {
    maxZoom: 19,
    attribution: '&copy; OpenStreetMap contributors'
  }).addTo(app.map);
  // Overlap spacing is computed in pixels, so it must be recomputed on zoom.
  app.map.on('zoomend', () => renderMarkers());
  loadFences();
}

async function loadFences() {
  try {
    const { geofences } = await Api.get('/api/admin/geofences');
    app.fences = geofences;
    for (const f of geofences) {
      L.circle([f.lat, f.lng], {
        radius: f.radius_m,
        color: f.kind === 'restricted' ? '#f87171' : '#a78bfa',
        weight: 1.5,
        fillOpacity: 0.07
      }).addTo(app.map).bindPopup(`<strong>${esc(f.name)}</strong><br>${esc(f.kind)} · ${f.radius_m} m`);
    }
  } catch { /* not fatal */ }
}

const initials = (name) => name.split(/\s+/).map((w) => w[0]).join('').slice(0, 2).toUpperCase();

/**
 * Several vans parked at the same warehouse land on the same pixel, and a
 * manager would see one dot where there are four. Fan any overlapping markers
 * out into a small ring. The spacing is measured in screen pixels rather than
 * metres, so the drivers stay separated at every zoom level.
 */
function spreadOverlaps(rows) {
  const zoom = app.map.getZoom();
  const SEPARATION_PX = 30;
  const RING_PX = 24;

  const points = rows.map((s) => ({ row: s, pt: app.map.project([s.lat, s.lng], zoom) }));
  const clusters = [];
  for (const p of points) {
    const near = clusters.find((c) => c[0].pt.distanceTo(p.pt) < SEPARATION_PX);
    if (near) near.push(p); else clusters.push([p]);
  }

  const placed = new Map();
  for (const cluster of clusters) {
    if (cluster.length === 1) {
      placed.set(cluster[0].row.staff_id, { lat: cluster[0].row.lat, lng: cluster[0].row.lng });
      continue;
    }
    cluster.forEach((p, i) => {
      const angle = (2 * Math.PI * i) / cluster.length - Math.PI / 2;
      const spread = app.map.unproject(
        L.point(p.pt.x + RING_PX * Math.cos(angle), p.pt.y + RING_PX * Math.sin(angle)), zoom);
      placed.set(p.row.staff_id, { lat: spread.lat, lng: spread.lng });
    });
  }
  return placed;
}

function renderMarkers() {
  if (!app.map) return;
  const seen = new Set();
  const visible = app.board.filter((s) => s.on_shift && s.lat !== null && s.lng !== null);
  const positions = spreadOverlaps(visible);

  for (const s of visible) {
    seen.add(s.staff_id);
    const at = positions.get(s.staff_id);
    const icon = L.divIcon({
      className: '',
      html: `<div class="marker m-${s.status}" title="${esc(s.name)}">${esc(initials(s.name))}</div>`,
      iconSize: [34, 34],
      iconAnchor: [17, 17]
    });

    let marker = app.markers.get(s.staff_id);
    if (marker) {
      marker.setLatLng([at.lat, at.lng]);
      marker.setIcon(icon);
    } else {
      marker = L.marker([at.lat, at.lng], { icon }).addTo(app.map);
      marker.on('click', () => selectStaff(s.staff_id));
      app.markers.set(s.staff_id, marker);
    }
    marker.bindPopup(`
      <strong>${esc(s.name)}</strong><br>
      <span class="c-${s.status}">${STATUS_LABEL[s.status] || s.status}</span>
      ${s.stopped_seconds > 60 ? ` · ${fmtDuration(s.stopped_seconds)}` : ''}<br>
      ${Math.round(s.speed_kmh)} km/h · ${s.distance_km} km today<br>
      <span class="faint">seen ${fmtAgo(s.seconds_since_ping)}</span><br>
      <a href="https://www.google.com/maps?q=${s.lat},${s.lng}" target="_blank" rel="noopener">exact spot</a>`);
  }

  for (const [id, marker] of app.markers) {
    if (!seen.has(id)) { marker.remove(); app.markers.delete(id); }
  }

  if (app.selected && app.followSelected) {
    const marker = app.markers.get(app.selected);
    if (marker) app.map.panTo(marker.getLatLng(), { animate: true });
  } else if (!app.framed && app.markers.size) {
    // First load: frame everyone who is out, rather than a guessed centre.
    app.framed = true;
    const bounds = L.latLngBounds([...app.markers.values()].map((m) => m.getLatLng()));
    app.map.fitBounds(bounds, { padding: [70, 70], maxZoom: 16 });
  }
}

/* ==========================================================================
   Staff list + detail
   ========================================================================== */
function renderBoard() {
  const onShift = app.board.filter((s) => s.on_shift);
  $('on-shift-count').textContent = `${onShift.length} on shift`;

  $('staff-list').innerHTML = app.board.map((s) => {
    const stopped = s.stopped_seconds > 120 && s.status !== 'moving'
      ? ` · ${fmtDuration(s.stopped_seconds)}` : '';
    return `
      <div class="staff-row ${app.selected === s.staff_id ? 'selected' : ''}" data-id="${s.staff_id}">
        <div class="row">
          <span class="dot s-${s.status}"></span>
          <span class="name grow truncate">${esc(s.name)}</span>
          ${s.device && !s.device.healthy
            ? '<span title="This phone will stop reporting — see the driver\'s panel" style="font-size:12px">⚠️</span>' : ''}
          <span class="faint" style="font-size:11.5px">${s.on_shift ? fmtAgo(s.seconds_since_ping) : ''}</span>
        </div>
        <div class="sub c-${s.status}">${STATUS_LABEL[s.status] || s.status}${stopped}</div>
        ${s.on_shift ? `
          <div class="stats">
            <span>${s.distance_km} km</span>
            <span>${s.delivered_today}/${s.delivered_today + s.pending_tasks} done</span>
            ${s.battery !== null ? `<span>${s.battery}% battery</span>` : ''}
          </div>` : ''}
      </div>`;
  }).join('') || '<div class="empty">No staff yet. Add them under Team &amp; setup.</div>';

  $('staff-list').querySelectorAll('.staff-row').forEach((el) => {
    el.addEventListener('click', () => selectStaff(Number(el.dataset.id)));
  });

  renderMarkers();
  if (app.selected) renderDetail();
}

function selectStaff(id) {
  app.selected = app.selected === id ? null : id;
  app.followSelected = true;
  renderBoard();
  if (app.selected) {
    const marker = app.markers.get(app.selected);
    if (marker) app.map.setView(marker.getLatLng(), Math.max(app.map.getZoom(), 15));
  } else {
    $('detail').hidden = true;
  }
}

async function renderDetail() {
  const s = app.board.find((x) => x.staff_id === app.selected);
  const panel = $('detail');
  if (!s) { panel.hidden = true; return; }
  panel.hidden = false;

  let card = null;
  try { card = await Api.get(`/api/reports/staff/${s.staff_id}`); } catch { /* ignore */ }

  panel.innerHTML = `
    <div class="spread">
      <div>
        <h3>${esc(s.name)}</h3>
        <div class="c-${s.status}" style="font-size:13px;margin-top:3px">
          ${STATUS_LABEL[s.status] || s.status}
          ${s.stopped_seconds > 60 ? ` · ${fmtDuration(s.stopped_seconds)}` : ''}
        </div>
      </div>
      <button class="btn btn-ghost" id="detail-close" style="padding:4px 10px">✕</button>
    </div>

    <div class="stack" style="margin-top:16px">
      ${s.phone ? `<a class="btn" href="tel:${esc(s.phone)}">Call ${esc(s.phone)}</a>` : ''}
      ${s.lat !== null ? `<a class="btn" target="_blank" rel="noopener"
        href="https://www.google.com/maps?q=${s.lat},${s.lng}">Open this spot in Maps</a>` : ''}
    </div>

    <div class="detail-list" style="margin-top:16px">
      ${row('Vehicle', esc(s.vehicle || '—'))}
      ${row('Speed', `${Math.round(s.speed_kmh)} km/h`)}
      ${row('Last fix', `${fmtAgo(s.seconds_since_ping)}${s.accuracy_m ? ` · ±${Math.round(s.accuracy_m)} m` : ''}`)}
      ${row('Battery', s.battery === null ? '—' : `${s.battery}%`)}
      ${row('On shift since', s.shift_started_at ? fmtTime(s.shift_started_at) : '—')}
      ${row('Distance today', `${s.distance_km} km`)}
    </div>

    ${deviceBlock(s.device)}

    ${s.current_task ? `
      <h4 style="margin:18px 0 8px;font-size:13px">Current delivery</h4>
      <div class="card" style="padding:12px">
        <strong>${esc(s.current_task.customer)}</strong>
        <div class="muted" style="font-size:12.5px;margin-top:3px">${esc(s.current_task.address || '')}</div>
        <span class="pill" style="margin-top:8px">${esc(s.current_task.status)}</span>
      </div>` : ''}

    ${card ? `
      <h4 style="margin:18px 0 8px;font-size:13px">Today</h4>
      ${timeBar(card)}
      <div class="detail-list" style="margin-top:12px">
        ${row('Delivered', `${card.delivered}${card.failed ? ` · ${card.failed} failed` : ''}`)}
        ${row('Driving', fmtDuration(card.driving_seconds))}
        ${row('At customers', fmtDuration(card.customer_seconds))}
        ${row('At depot', fmtDuration(card.depot_seconds))}
        ${row('Break', fmtDuration(card.break_seconds))}
        ${row('Unexplained', `<span class="${card.unexplained_seconds > 900 ? 'c-idle_long' : ''}">${fmtDuration(card.unexplained_seconds)}</span>`)}
        ${row('Productive', `${card.productivity_pct}%`)}
      </div>
      ${card.long_unexplained_stops.length ? `
        <h4 style="margin:18px 0 8px;font-size:13px">Long stops with no job</h4>
        ${card.long_unexplained_stops.map((st) => `
          <a class="card" style="padding:10px;display:block;margin-bottom:8px;text-decoration:none;color:inherit"
             href="${st.map_url}" target="_blank" rel="noopener">
            <strong class="c-idle_long">${st.minutes} min</strong>
            <span class="faint" style="font-size:12px"> from ${fmtTime(st.started_at)}</span>
            <div class="faint mono" style="font-size:11px;margin-top:3px">
              ${st.lat.toFixed(5)}, ${st.lng.toFixed(5)}</div>
          </a>`).join('')}` : ''}
      ` : ''}

    ${s.on_shift ? `<button class="btn btn-danger btn-block" style="margin-top:16px" id="force-end">
      End this shift</button>` : ''}
  `;

  $('detail-close').addEventListener('click', () => selectStaff(app.selected));
  const force = $('force-end');
  if (force) {
    force.addEventListener('click', async () => {
      if (!confirm(`End ${s.name}'s shift? Use this when someone forgets to clock off.`)) return;
      await Api.post(`/api/admin/staff/${s.staff_id}/end-shift`);
      toast('Shift ended', 'ok');
      refreshBoard();
    });
  }
}

/**
 * A phone set up wrongly stops reporting silently, so it is shown here next to
 * the driver rather than buried in a settings page.
 */
function deviceBlock(device) {
  if (!device) {
    return `<div class="card" style="padding:11px;margin-top:16px">
      <span class="faint" style="font-size:12.5px">
        Using the browser app — location is only shared while the phone is unlocked
        with the app open. Install the Android app for tracking in a pocket.
      </span></div>`;
  }

  const problems = device.problems || [];
  if (!problems.length) {
    return `<div class="detail-list" style="margin-top:16px">
      ${row('Phone', esc(device.model || device.platform || 'unknown'))}
      ${row('App', esc(device.app_version || '—'))}
      ${row('Background tracking', '<span class="c-moving">set up correctly</span>')}
      ${device.queued ? row('Waiting to send', `${device.queued} points`) : ''}
    </div>`;
  }

  return `
    <h4 style="margin:18px 0 8px;font-size:13px">This phone needs attention</h4>
    ${problems.map((p) => `
      <div class="card" style="padding:11px;margin-bottom:8px;border-color:${
        p.severity === 'high' ? '#7f1d1d' : p.severity === 'warn' ? '#78350f' : 'var(--line)'}">
        <strong class="${p.severity === 'high' ? 'c-idle_long' : 'c-stopped'}" style="font-size:13px">
          ${esc(p.title)}</strong>
        <div class="faint" style="font-size:11.5px;margin-top:4px;line-height:1.45">${esc(p.fix)}</div>
      </div>`).join('')}
    <div class="faint" style="font-size:11px;margin-bottom:4px">
      ${esc(device.model || '')} · app ${esc(device.app_version || '—')} ·
      checked ${fmtAgo(device.reported_at ? (Date.now() - Date.parse(device.reported_at + 'Z')) / 1000 : null)}
    </div>`;
}

const row = (k, v) =>
  `<div class="detail" style="display:flex;justify-content:space-between;gap:10px;padding:8px 0;border-bottom:1px solid var(--line);font-size:13px">
     <span class="faint">${k}</span><span style="text-align:right">${v}</span></div>`;

/** Proportional bar of how the day was spent. */
function timeBar(card) {
  const total = Math.max(1, card.shift_seconds);
  const seg = (cls, secs) => secs > 0 ? `<i class="${cls}" style="width:${(secs / total) * 100}%"></i>` : '';
  return `<div class="bar">
    ${seg('b-drive', card.driving_seconds)}
    ${seg('b-customer', card.customer_seconds)}
    ${seg('b-depot', card.depot_seconds)}
    ${seg('b-break', card.break_seconds)}
    ${seg('b-idle', card.unexplained_seconds)}
  </div>`;
}

/* ==========================================================================
   Alerts
   ========================================================================== */
async function loadAlerts() {
  try {
    const res = await Api.get('/api/admin/alerts?limit=120');
    app.alerts = res.alerts;
    renderAlerts();
  } catch { /* ignore */ }
}

function renderAlerts() {
  const unseen = app.alerts.filter((a) => !a.seen_at).length;
  const badge = $('alert-count');
  badge.hidden = unseen === 0;
  badge.textContent = unseen;

  $('alerts-list').innerHTML = app.alerts.map((a) => `
    <div class="alert-item ${a.seen_at ? '' : 'unseen'}">
      <div class="mark ${a.severity}"></div>
      <div class="body">
        <div class="msg">${esc(a.message)}</div>
        <div class="when">${fmtDateTime(a.created_at)} · ${esc(a.type.replace('_', ' '))}
          ${a.lat ? `· <a href="https://www.google.com/maps?q=${a.lat},${a.lng}" target="_blank" rel="noopener">map</a>` : ''}
        </div>
      </div>
    </div>`).join('') || '<div class="empty">Nothing to report. Everyone is where they should be.</div>';
}

$('alerts-btn').addEventListener('click', () => { $('alerts-panel').hidden = !$('alerts-panel').hidden; });
$('alerts-close').addEventListener('click', () => { $('alerts-panel').hidden = true; });
$('alerts-clear').addEventListener('click', async () => {
  await Api.post('/api/admin/alerts/seen', {});
  app.alerts = app.alerts.map((a) => ({ ...a, seen_at: a.seen_at || 'now' }));
  renderAlerts();
});

/* ==========================================================================
   Views
   ========================================================================== */
const currentView = () => document.querySelector('.tab.active').dataset.view;

document.querySelectorAll('.tab').forEach((tab) => {
  tab.addEventListener('click', () => {
    document.querySelectorAll('.tab').forEach((t) => t.classList.remove('active'));
    document.querySelectorAll('.view').forEach((v) => v.classList.remove('active'));
    tab.classList.add('active');
    $(`view-${tab.dataset.view}`).classList.add('active');

    if (tab.dataset.view === 'live') setTimeout(() => app.map.invalidateSize(), 60);
    if (tab.dataset.view === 'deliveries') loadTasks();
    if (tab.dataset.view === 'reports') runReport();
    if (tab.dataset.view === 'setup') { loadStaffAdmin(); loadFenceAdmin(); loadSettings(); }
    if (tab.dataset.view === 'replay') setTimeout(() => replayMap && replayMap.invalidateSize(), 60);
  });
});

/* ==========================================================================
   Deliveries
   ========================================================================== */
async function loadStaff() {
  const res = await Api.get('/api/admin/staff');
  app.staff = res.staff;
  $('replay-staff').innerHTML = app.staff
    .map((s) => `<option value="${s.id}">${esc(s.name)}</option>`).join('');
}

async function loadTasks() {
  const filter = $('task-filter').value;
  const today = new Date().toISOString().slice(0, 10);
  const query = filter === 'open' ? '?open=1'
    : filter === 'all' ? `?date=${today}`
      : `?status=${filter}&date=${today}`;
  const { tasks } = await Api.get(`/api/tasks${query}`);

  $('task-table').innerHTML = tasks.length ? `
    <table>
      <thead><tr>
        <th>Customer</th><th>Reference</th><th>Assigned to</th><th>Status</th>
        <th>Due</th><th class="num">Value</th><th>Proof</th><th></th>
      </tr></thead>
      <tbody>${tasks.map((t) => `
        <tr>
          <td>
            <strong>${esc(t.customer)}</strong>
            <div class="faint" style="font-size:12px">${esc(t.address || '')}</div>
          </td>
          <td class="mono faint">${esc(t.reference || '—')}</td>
          <td>${t.staff_name ? esc(t.staff_name) : '<span class="faint">unassigned</span>'}</td>
          <td>${statusPill(t)}</td>
          <td class="faint">${t.due_by ? fmtTime(t.due_by) : '—'}</td>
          <td class="num">${t.amount ? '₹' + Number(t.amount).toLocaleString('en-IN') : '—'}</td>
          <td>${t.proof_photo
            ? `<a href="${esc(t.proof_photo)}" target="_blank" rel="noopener">photo</a>`
            : '<span class="faint">—</span>'}
            ${t.distance_from_customer_m !== null && t.distance_from_customer_m > 500
              ? `<div class="c-idle_long" style="font-size:11px">${(t.distance_from_customer_m / 1000).toFixed(1)} km away</div>` : ''}
          </td>
          <td><button class="btn btn-ghost" style="padding:4px 10px" data-edit="${t.id}">Edit</button></td>
        </tr>`).join('')}
      </tbody>
    </table>` : '<div class="empty">No deliveries match this filter.</div>';

  $('task-table').querySelectorAll('[data-edit]').forEach((b) => {
    b.addEventListener('click', () => taskModal(tasks.find((t) => t.id === Number(b.dataset.edit))));
  });
}

const statusPill = (t) => {
  const colour = { delivered: 'var(--ok)', failed: 'var(--danger)', started: 'var(--info)', arrived: 'var(--info)' }[t.status];
  return `<span class="pill" ${colour ? `style="color:${colour}"` : ''}>${esc(t.status)}</span>`;
};

$('task-filter').addEventListener('change', loadTasks);
$('new-task').addEventListener('click', () => taskModal(null));

function taskModal(task) {
  const t = task || {};
  openModal(`
    <h3>${task ? 'Edit delivery' : 'New delivery'}</h3>
    <div class="field"><label>Customer</label><input id="f-customer" value="${esc(t.customer || '')}"></div>
    <div class="field"><label>Address</label><input id="f-address" value="${esc(t.address || '')}"></div>
    <div class="row">
      <div class="field grow"><label>Latitude</label><input id="f-lat" value="${t.lat ?? ''}" placeholder="28.6139"></div>
      <div class="field grow"><label>Longitude</label><input id="f-lng" value="${t.lng ?? ''}" placeholder="77.2090"></div>
    </div>
    <p class="faint" style="font-size:11.5px;margin:-6px 0 12px">
      Coordinates let the system confirm the delivery happened at the customer's door.
      Copy them from Google Maps by right-clicking the location.</p>
    <div class="row">
      <div class="field grow"><label>Invoice / reference</label><input id="f-ref" value="${esc(t.reference || '')}"></div>
      <div class="field grow"><label>Phone</label><input id="f-phone" value="${esc(t.phone || '')}"></div>
    </div>
    <div class="row">
      <div class="field grow"><label>Amount to collect</label><input id="f-amount" type="number" value="${t.amount ?? ''}"></div>
      <div class="field grow"><label>Assign to</label>
        <select id="f-staff">
          <option value="">Unassigned</option>
          ${app.staff.filter((s) => s.active).map((s) =>
            `<option value="${s.id}" ${t.staff_id === s.id ? 'selected' : ''}>${esc(s.name)}</option>`).join('')}
        </select>
      </div>
    </div>
    <div class="field"><label>Note for the driver</label><input id="f-notes" value="${esc(t.notes || '')}"></div>
    <div class="modal-actions">
      ${task && !['delivered', 'failed'].includes(task.status)
        ? '<button class="btn btn-danger" id="f-delete">Delete</button>' : ''}
      <button class="btn" id="f-cancel">Cancel</button>
      <button class="btn btn-primary" id="f-save">Save</button>
    </div>
  `);

  $('f-cancel').addEventListener('click', closeModal);
  const del = $('f-delete');
  if (del) del.addEventListener('click', async () => {
    if (!confirm('Delete this delivery?')) return;
    await Api.del(`/api/tasks/${task.id}`);
    closeModal(); loadTasks(); toast('Deleted', 'ok');
  });

  $('f-save').addEventListener('click', async () => {
    const payload = {
      customer: $('f-customer').value.trim(),
      address: $('f-address').value.trim(),
      lat: $('f-lat').value.trim() || null,
      lng: $('f-lng').value.trim() || null,
      reference: $('f-ref').value.trim(),
      phone: $('f-phone').value.trim(),
      amount: $('f-amount').value.trim() || null,
      staff_id: $('f-staff').value || null,
      notes: $('f-notes').value.trim()
    };
    if (!payload.customer) return toast('Customer name is required', 'err');
    try {
      if (task) await Api.patch(`/api/tasks/${task.id}`, payload);
      else await Api.post('/api/tasks', payload);
      closeModal(); loadTasks(); toast('Saved', 'ok');
    } catch (err) { toast(err.message, 'err'); }
  });
}

/* ==========================================================================
   Reports
   ========================================================================== */
async function runReport() {
  const from = $('report-from').value;
  const to = $('report-to').value;
  const data = await Api.get(`/api/reports/range?from=${from}&to=${to}`);

  const t = data.totals;
  $('report-totals').innerHTML = [
    ['Hours on shift', (t.shift_seconds / 3600).toFixed(1)],
    ['Distance', `${t.distance_km.toFixed(0)} km`],
    ['Delivered', t.delivered],
    ['Not delivered', t.failed],
    ['Unexplained idle', fmtDuration(t.unexplained_seconds)],
    ['Productive', `${t.productivity_pct}%`]
  ].map(([k, v]) => `<div class="stat"><div class="k">${k}</div><div class="v">${v}</div></div>`).join('');

  $('report-table').innerHTML = data.rows.length ? `
    <table>
      <thead><tr>
        <th>Date</th><th>Staff</th><th>First seen</th><th>Last seen</th>
        <th>How the day went</th>
        <th class="num">Shift</th><th class="num">Idle</th><th class="num">km</th>
        <th class="num">Done</th><th class="num">Productive</th>
      </tr></thead>
      <tbody>${data.rows.map((r) => `
        <tr>
          <td class="faint">${r.date}</td>
          <td><strong>${esc(r.staff.name)}</strong></td>
          <td class="faint">${fmtTime(r.first_seen)}</td>
          <td class="faint">${fmtTime(r.last_seen)}</td>
          <td style="min-width:150px">${timeBar(r)}</td>
          <td class="num">${(r.shift_seconds / 3600).toFixed(1)}h</td>
          <td class="num ${r.unexplained_seconds > 1800 ? 'c-idle_long' : ''}">
            ${fmtDuration(r.unexplained_seconds)}</td>
          <td class="num">${r.distance_km.toFixed(1)}</td>
          <td class="num">${r.delivered}</td>
          <td class="num"><strong>${r.productivity_pct}%</strong></td>
        </tr>`).join('')}
      </tbody>
    </table>
    <p class="faint" style="font-size:12px;margin-top:14px">
      <span class="c-moving">■</span> driving
      <span class="c-at_customer">■</span> at customers
      <span class="c-at_depot">■</span> at depot
      <span class="c-offline">■</span> break
      <span class="c-idle_long">■</span> stopped with no job nearby
    </p>` : '<div class="empty">Nothing recorded for these dates.</div>';
}

$('report-run').addEventListener('click', runReport);
$('report-csv').addEventListener('click', () => {
  window.location = `/api/reports/range.csv?from=${$('report-from').value}&to=${$('report-to').value}`;
});

/* ==========================================================================
   Route replay
   ========================================================================== */
let replayMap = null, replayLayer = null, replayData = null, replayMarker = null, replayTimer = null;

function ensureReplayMap() {
  if (replayMap) return;
  replayMap = L.map('replay-map').setView([28.6139, 77.2090], 12);
  L.tileLayer(TILES, { maxZoom: 19, attribution: '&copy; OpenStreetMap contributors' }).addTo(replayMap);
  replayLayer = L.layerGroup().addTo(replayMap);
}

$('replay-load').addEventListener('click', async () => {
  ensureReplayMap();
  const id = $('replay-staff').value;
  const date = $('replay-date').value;
  if (!id) return toast('Pick a staff member', 'err');

  replayData = await Api.get(`/api/reports/trail/${id}?date=${date}`);
  replayLayer.clearLayers();
  stopPlayback();

  if (!replayData.points.length) {
    $('replay-summary').innerHTML = '<div class="empty">No location recorded for that day.</div>';
    $('replay-slider').disabled = true;
    $('replay-play').disabled = true;
    return;
  }

  const line = replayData.points.map((p) => [p.lat, p.lng]);
  L.polyline(line, { color: '#2dd4bf', weight: 3, opacity: .85 }).addTo(replayLayer);

  for (const st of replayData.stops) {
    const colour = { customer: '#60a5fa', depot: '#a78bfa', break: '#94a3b8', unexplained: '#f87171' }[st.kind];
    L.circleMarker([st.lat, st.lng], {
      radius: Math.min(22, 6 + Math.sqrt(st.seconds / 12)),
      color: colour, fillColor: colour, fillOpacity: .35, weight: 2
    }).addTo(replayLayer).bindPopup(`
      <strong>${st.kind === 'unexplained' ? 'Stopped — no job here' : esc(st.kind)}</strong><br>
      ${fmtDuration(st.seconds)} from ${fmtTime(st.started_at)}<br>
      ${st.customer ? esc(st.customer) : st.geofence_name ? esc(st.geofence_name) : ''}
      <br><a href="https://www.google.com/maps?q=${st.lat},${st.lng}" target="_blank" rel="noopener">open in maps</a>`);
  }

  for (const d of replayData.deliveries) {
    if (d.completed_lat === null) continue;
    L.marker([d.completed_lat, d.completed_lng], {
      icon: L.divIcon({ className: '', html: `<div class="pin ${d.status === 'delivered' ? 'done' : 'fail'}"></div>`, iconSize: [12, 12] })
    }).addTo(replayLayer).bindPopup(`
      <strong>${esc(d.customer)}</strong><br>${esc(d.status)} at ${fmtTime(d.completed_at)}<br>
      ${d.distance_from_customer_m !== null ? `${d.distance_from_customer_m} m from the address` : ''}`);
  }

  replayMarker = L.marker(line[0], {
    icon: L.divIcon({ className: '', html: '<div class="marker m-moving">▶</div>', iconSize: [34, 34], iconAnchor: [17, 17] })
  }).addTo(replayLayer);

  replayMap.fitBounds(L.latLngBounds(line), { padding: [40, 40] });
  const slider = $('replay-slider');
  slider.max = replayData.points.length - 1;
  slider.value = 0;
  slider.disabled = false;
  $('replay-play').disabled = false;
  seekReplay(0);

  const totals = replayData.stops.reduce((acc, s) => {
    acc[s.kind] = (acc[s.kind] || 0) + s.seconds;
    return acc;
  }, {});
  $('replay-summary').innerHTML = `
    <div class="row" style="gap:22px;flex-wrap:wrap">
      <span><strong>${replayData.points.length}</strong> <span class="faint">location points</span></span>
      <span><strong>${replayData.deliveries.length}</strong> <span class="faint">deliveries</span></span>
      <span class="c-at_customer"><strong>${fmtDuration(totals.customer || 0)}</strong> at customers</span>
      <span class="c-at_depot"><strong>${fmtDuration(totals.depot || 0)}</strong> at depot</span>
      <span class="c-offline"><strong>${fmtDuration(totals.break || 0)}</strong> break</span>
      <span class="c-idle_long"><strong>${fmtDuration(totals.unexplained || 0)}</strong> unexplained</span>
    </div>
    ${replayData.stops.filter((s) => s.kind === 'unexplained' && s.seconds > 600).map((s) => `
      <div class="card" style="padding:9px 12px;margin-top:9px">
        <span class="c-idle_long"><strong>${fmtDuration(s.seconds)}</strong></span>
        <span class="faint"> parked from ${fmtTime(s.started_at)} with no delivery nearby ·
        <a href="https://www.google.com/maps?q=${s.lat},${s.lng}" target="_blank" rel="noopener">see the spot</a></span>
      </div>`).join('')}`;
});

function seekReplay(index) {
  if (!replayData || !replayData.points.length) return;
  const p = replayData.points[index];
  replayMarker.setLatLng([p.lat, p.lng]);
  $('replay-time').textContent = `${fmtTime(p.recorded_at)} · ${Math.round(p.speed_kmh || 0)} km/h`;
}

$('replay-slider').addEventListener('input', (e) => seekReplay(Number(e.target.value)));

$('replay-play').addEventListener('click', () => {
  if (replayTimer) return stopPlayback();
  const slider = $('replay-slider');
  $('replay-play').textContent = '❚❚ Pause';
  replayTimer = setInterval(() => {
    const next = Number(slider.value) + 1;
    if (next > Number(slider.max)) return stopPlayback();
    slider.value = next;
    seekReplay(next);
    if (Number(slider.value) % 8 === 0) replayMap.panTo(replayMarker.getLatLng());
  }, 90);
});

function stopPlayback() {
  clearInterval(replayTimer);
  replayTimer = null;
  $('replay-play').textContent = '▶ Play';
}

/* ==========================================================================
   Setup
   ========================================================================== */
async function loadStaffAdmin() {
  await loadStaff();
  $('staff-admin').innerHTML = `
    <table>
      <thead><tr><th>Code</th><th>Name</th><th>Phone</th><th>Vehicle</th><th></th></tr></thead>
      <tbody>${app.staff.map((s) => `
        <tr style="${s.active ? '' : 'opacity:.5'}">
          <td class="mono">${esc(s.code)}</td>
          <td><strong>${esc(s.name)}</strong>${s.active ? '' : ' <span class="pill">inactive</span>'}</td>
          <td class="faint">${esc(s.phone || '—')}</td>
          <td class="faint">${esc(s.vehicle || '—')}</td>
          <td><button class="btn btn-ghost" style="padding:4px 10px" data-staff="${s.id}">Edit</button></td>
        </tr>`).join('')}
      </tbody>
    </table>`;
  $('staff-admin').querySelectorAll('[data-staff]').forEach((b) => {
    b.addEventListener('click', () => staffModal(app.staff.find((s) => s.id === Number(b.dataset.staff))));
  });
}

$('new-staff').addEventListener('click', () => staffModal(null));

function staffModal(staff) {
  const s = staff || {};
  openModal(`
    <h3>${staff ? 'Edit staff member' : 'Add staff member'}</h3>
    <div class="row">
      <div class="field grow"><label>Staff code (their login)</label>
        <input id="s-code" value="${esc(s.code || '')}" ${staff ? 'disabled' : ''} placeholder="D04"></div>
      <div class="field grow"><label>PIN ${staff ? '(leave blank to keep)' : ''}</label>
        <input id="s-pin" inputmode="numeric" placeholder="4 digits or more"></div>
    </div>
    <div class="field"><label>Full name</label><input id="s-name" value="${esc(s.name || '')}"></div>
    <div class="field"><label>Phone</label><input id="s-phone" value="${esc(s.phone || '')}"></div>
    <div class="field"><label>Vehicle</label><input id="s-vehicle" value="${esc(s.vehicle || '')}"></div>
    ${staff ? `<label class="row" style="margin-top:6px;font-size:13px">
      <input type="checkbox" id="s-active" ${s.active ? 'checked' : ''} style="width:auto"> Active
    </label>` : ''}
    <div class="modal-actions">
      <button class="btn" id="s-cancel">Cancel</button>
      <button class="btn btn-primary" id="s-save">Save</button>
    </div>`);

  $('s-cancel').addEventListener('click', closeModal);
  $('s-save').addEventListener('click', async () => {
    const payload = {
      name: $('s-name').value.trim(),
      phone: $('s-phone').value.trim(),
      vehicle: $('s-vehicle').value.trim()
    };
    if ($('s-pin').value.trim()) payload.pin = $('s-pin').value.trim();
    try {
      if (staff) {
        payload.active = $('s-active').checked;
        await Api.patch(`/api/admin/staff/${staff.id}`, payload);
      } else {
        payload.code = $('s-code').value.trim();
        if (!payload.code || !payload.name || !payload.pin) {
          return toast('Code, name and PIN are all needed', 'err');
        }
        await Api.post('/api/admin/staff', payload);
      }
      closeModal(); loadStaffAdmin(); refreshBoard(); toast('Saved', 'ok');
    } catch (err) { toast(err.message, 'err'); }
  });
}

async function loadFenceAdmin() {
  const { geofences } = await Api.get('/api/admin/geofences');
  app.fences = geofences;
  $('fence-admin').innerHTML = geofences.length ? `
    <table>
      <thead><tr><th>Name</th><th>Type</th><th class="num">Radius</th><th>Alert</th><th></th></tr></thead>
      <tbody>${geofences.map((f) => `
        <tr>
          <td><strong>${esc(f.name)}</strong>
            <div class="faint mono" style="font-size:11px">${f.lat.toFixed(4)}, ${f.lng.toFixed(4)}</div></td>
          <td>${esc(f.kind)}</td>
          <td class="num">${f.radius_m} m</td>
          <td class="faint">${esc(f.alert_on)}</td>
          <td><button class="btn btn-ghost" style="padding:4px 10px" data-fence="${f.id}">Delete</button></td>
        </tr>`).join('')}
      </tbody>
    </table>` : '<div class="empty">No depots defined. Add one so time at the warehouse counts as work.</div>';

  $('fence-admin').querySelectorAll('[data-fence]').forEach((b) => {
    b.addEventListener('click', async () => {
      if (!confirm('Delete this zone?')) return;
      await Api.del(`/api/admin/geofences/${b.dataset.fence}`);
      loadFenceAdmin(); toast('Deleted', 'ok');
    });
  });
}

$('new-fence').addEventListener('click', () => {
  openModal(`
    <h3>Add depot or zone</h3>
    <div class="field"><label>Name</label><input id="g-name" placeholder="Main Warehouse"></div>
    <div class="row">
      <div class="field grow"><label>Latitude</label><input id="g-lat" placeholder="28.6139"></div>
      <div class="field grow"><label>Longitude</label><input id="g-lng" placeholder="77.2090"></div>
    </div>
    <div class="row">
      <div class="field grow"><label>Radius (metres)</label><input id="g-radius" type="number" value="200"></div>
      <div class="field grow"><label>Type</label>
        <select id="g-kind">
          <option value="depot">Depot — time here counts as work</option>
          <option value="zone">Zone — just for reference</option>
          <option value="restricted">Restricted — flag anyone who enters</option>
        </select></div>
    </div>
    <div class="field"><label>Alert when</label>
      <select id="g-alert">
        <option value="none">Never</option>
        <option value="both">Entering or leaving</option>
        <option value="enter">Entering</option>
        <option value="exit">Leaving</option>
      </select></div>
    <div class="modal-actions">
      <button class="btn" id="g-cancel">Cancel</button>
      <button class="btn btn-primary" id="g-save">Save</button>
    </div>`);

  $('g-cancel').addEventListener('click', closeModal);
  $('g-save').addEventListener('click', async () => {
    try {
      await Api.post('/api/admin/geofences', {
        name: $('g-name').value.trim(),
        lat: $('g-lat').value.trim(),
        lng: $('g-lng').value.trim(),
        radius_m: $('g-radius').value,
        kind: $('g-kind').value,
        alert_on: $('g-alert').value
      });
      closeModal(); loadFenceAdmin(); toast('Zone added', 'ok');
    } catch (err) { toast(err.message, 'err'); }
  });
});

const SETTING_LABELS = {
  idle_alert_min: ['Alert when stopped for', 'minutes with no delivery nearby'],
  task_stop_radius_m: ['Count a stop as "at the customer" within', 'metres of the address'],
  offline_after_min: ['Treat as no-signal after', 'minutes without a location'],
  gap_alert_min: ['Alert on a tracking gap longer than', 'minutes'],
  stop_radius_m: ['Consider the vehicle stopped within', 'metres'],
  min_stop_seconds: ['Ignore stops shorter than', 'seconds'],
  moving_speed_kmh: ['Consider the vehicle moving above', 'km/h'],
  speed_limit_kmh: ['Alert on speed above', 'km/h'],
  max_accuracy_m: ['Ignore GPS fixes less accurate than', 'metres'],
  min_move_m: ['Ignore movement smaller than', 'metres'],
  teleport_kmh: ['Flag fake GPS above', 'km/h']
};

async function loadSettings() {
  const { settings } = await Api.get('/api/admin/settings');
  $('settings-form').innerHTML = Object.entries(SETTING_LABELS).map(([key, [before, after]]) => `
    <div class="row" style="margin-bottom:11px">
      <span class="grow" style="font-size:13px">${before}</span>
      <input id="set-${key}" type="number" value="${settings[key]}" style="width:90px;text-align:right">
      <span class="faint" style="font-size:12px;width:190px">${after}</span>
    </div>`).join('') +
    '<button class="btn btn-primary" id="set-save" style="margin-top:10px">Save rules</button>';

  $('set-save').addEventListener('click', async () => {
    const payload = {};
    for (const key of Object.keys(SETTING_LABELS)) payload[key] = Number($(`set-${key}`).value);
    await Api.put('/api/admin/settings', payload);
    toast('Tracking rules updated', 'ok');
  });
}

/* ==========================================================================
   Modal
   ========================================================================== */
function openModal(html) {
  $('modal-body').innerHTML = html;
  $('modal').hidden = false;
}
function closeModal() { $('modal').hidden = true; }
$('modal').addEventListener('click', (e) => { if (e.target.id === 'modal') closeModal(); });
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeModal(); });

boot();

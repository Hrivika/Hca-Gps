/* Shared fetch helper. The staff app carries a bearer token; the dashboard
   relies on its cookie. */
const Api = (() => {
  const tokenKey = 'hca_token';
  const serverKey = 'hca_server';
  const token = () => localStorage.getItem(tokenKey);
  const setToken = (t) => (t ? localStorage.setItem(tokenKey, t) : localStorage.removeItem(tokenKey));

  /**
   * In a browser the app is served by the server itself, so paths stay
   * relative. Inside the Android app the pages come from the APK, so every
   * call needs an absolute address — baked in at build time, or entered by the
   * driver on first launch.
   */
  const base = () => localStorage.getItem(serverKey) || window.HCA_API_BASE || '';
  const setBase = (url) => {
    const clean = String(url || '').trim().replace(/\/+$/, '');
    if (clean) localStorage.setItem(serverKey, clean); else localStorage.removeItem(serverKey);
  };

  async function request(method, path, body) {
    const headers = {};
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const t = token();
    if (t) headers.Authorization = `Bearer ${t}`;

    const res = await fetch(base() + path, {
      method,
      headers,
      credentials: 'same-origin',
      body: body === undefined ? undefined : JSON.stringify(body)
    });

    let data = null;
    const type = res.headers.get('content-type') || '';
    if (type.includes('application/json')) data = await res.json().catch(() => null);

    if (!res.ok) {
      const err = new Error((data && data.error) || `${res.status} ${res.statusText}`);
      err.status = res.status;
      err.data = data;
      throw err;
    }
    return data;
  }

  return {
    token, setToken, base, setBase,
    get: (p) => request('GET', p),
    post: (p, b) => request('POST', p, b ?? {}),
    put: (p, b) => request('PUT', p, b ?? {}),
    patch: (p, b) => request('PATCH', p, b ?? {}),
    del: (p) => request('DELETE', p)
  };
})();

/* ------------------------------- formatting ------------------------------- */
function fmtDuration(seconds) {
  if (seconds === null || seconds === undefined) return '—';
  const s = Math.max(0, Math.round(seconds));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  return `${h}h ${String(m % 60).padStart(2, '0')}m`;
}

function fmtAgo(seconds) {
  if (seconds === null || seconds === undefined) return 'never';
  if (seconds < 45) return 'just now';
  return `${fmtDuration(seconds)} ago`;
}

/** Server timestamps are UTC in 'YYYY-MM-DD HH:MM:SS' form. */
const parseServerTime = (s) => (s ? new Date(s.replace(' ', 'T') + 'Z') : null);

function fmtTime(s) {
  const d = parseServerTime(s);
  return d ? d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '—';
}

function fmtDateTime(s) {
  const d = parseServerTime(s);
  return d ? d.toLocaleString([], { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' }) : '—';
}

const STATUS_LABEL = {
  moving: 'On the move',
  at_customer: 'At customer',
  at_depot: 'At depot',
  stopped: 'Stopped',
  idle_long: 'Idle too long',
  break: 'On break',
  offline: 'No signal',
  off_duty: 'Off duty'
};

function toast(message, kind = '') {
  document.querySelectorAll('.toast').forEach((t) => t.remove());
  const el = document.createElement('div');
  el.className = `toast ${kind}`;
  el.textContent = message;
  document.body.appendChild(el);
  setTimeout(() => el.remove(), kind === 'err' ? 5000 : 2800);
}

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

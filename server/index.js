'use strict';
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const config = require('./config');
const { get } = require('./db');
const auth = require('./auth');
const { json, serveStatic, Router, MIME } = require('./http');
const sse = require('./sse');
const tracking = require('./tracking');

const router = new Router();
require('./routes/auth.routes')(router);
require('./routes/staff.routes')(router);
require('./routes/track.routes')(router);
require('./routes/admin.routes')(router);
require('./routes/task.routes')(router);
require('./routes/report.routes')(router);
require('./routes/app.routes')(router);

/** Live feed for dashboards. */
router.get('/api/stream', async (req, res) => {
  if (!auth.requireManager(req, res)) return;
  sse.subscribe(req, res);
  sse.publish('board', tracking.liveBoard());
});

router.get('/api/health', async (req, res) => {
  json(res, 200, {
    ok: true,
    time: tracking.iso(),
    on_shift: get('SELECT COUNT(*) n FROM shifts WHERE ended_at IS NULL').n,
    dashboards: sse.count()
  });
});

/** Proof-of-delivery photos are only for signed-in eyes. */
router.get('/uploads/:file', async (req, res) => {
  if (!auth.requireAny(req, res)) return;
  const name = path.basename(req.params.file);
  const file = path.join(config.uploadDir, name);
  if (!file.startsWith(config.uploadDir) || !fs.existsSync(file)) return json(res, 404, { error: 'Not found' });
  res.writeHead(200, {
    'Content-Type': MIME[path.extname(name).toLowerCase()] || 'application/octet-stream',
    'Cache-Control': 'private, max-age=86400'
  });
  fs.createReadStream(file).pipe(res);
});

/**
 * The Android app loads its pages from inside the APK, so its requests are
 * cross-origin. Only the app's own WebView origins are allowed, and never with
 * cookies: staff calls carry a bearer token, and the manager dashboard is
 * served from this same origin, so nothing here needs credentialed CORS.
 */
const APP_ORIGINS = new Set([
  'https://localhost',        // Capacitor on Android
  'capacitor://localhost',    // Capacitor on iOS
  'ionic://localhost',
  ...String(process.env.ALLOWED_ORIGINS || '').split(',').map((o) => o.trim()).filter(Boolean)
]);

function applyCors(req, res) {
  const origin = req.headers.origin;
  if (!origin || !APP_ORIGINS.has(origin)) return;
  res.setHeader('Access-Control-Allow-Origin', origin);
  res.setHeader('Vary', 'Origin');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-HCA-Client');
  res.setHeader('Access-Control-Max-Age', '86400');
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  req.query = Object.fromEntries(url.searchParams);
  applyCors(req, res);

  if (req.method === 'OPTIONS') {
    res.writeHead(res.getHeader('Access-Control-Allow-Origin') ? 204 : 403);
    res.end();
    return;
  }

  try {
    const match = router.match(req.method, url.pathname);
    if (match) {
      req.params = match.params;
      await match.handler(req, res);
      return;
    }

    if (req.method === 'GET' || req.method === 'HEAD') {
      if (serveStatic(req, res, url.pathname)) return;
      // Deep links such as /admin/reports fall back to the app shell — but a
      // missing image or script must still 404 rather than receive HTML.
      const wantsHtml = (req.headers.accept || '').includes('text/html');
      const looksLikeFile = /\.[a-z0-9]{2,5}$/i.test(url.pathname);
      if (wantsHtml && !looksLikeFile) {
        for (const [prefix, file] of [['/admin', 'admin/index.html'], ['/staff', 'staff/index.html']]) {
          if (url.pathname === prefix || url.pathname.startsWith(prefix + '/')) {
            if (serveStatic(req, res, '/' + file)) return;
          }
        }
      }
    }
    json(res, 404, { error: `No route for ${req.method} ${url.pathname}` });
  } catch (err) {
    const status = err.status || 500;
    if (status >= 500) console.error(`[error] ${req.method} ${url.pathname}:`, err);
    if (!res.headersSent) json(res, status, { error: err.message || 'Server error' });
    else res.end();
  }
});

server.headersTimeout = 65000;
server.requestTimeout = 0; // SSE connections stay open

if (require.main === module) {
  server.listen(config.port, config.host, () => {
    const managers = get('SELECT COUNT(*) n FROM managers').n;
    console.log(`\n  HCA GPS — staff delivery tracking`);
    console.log(`  Dashboard  http://localhost:${config.port}/admin`);
    console.log(`  Staff app  http://localhost:${config.port}/staff`);
    console.log(`  Database   ${config.dbFile}`);
    if (!managers) console.log('\n  No manager account yet. Run:  npm run seed\n');
    else console.log('');
  });
  tracking.startSweeper();
  const purge = setInterval(() => auth.purgeExpired(), 3600000);
  purge.unref?.();

  for (const sig of ['SIGINT', 'SIGTERM']) {
    process.on(sig, () => {
      console.log('\nShutting down…');
      server.close(() => process.exit(0));
      setTimeout(() => process.exit(0), 3000).unref();
    });
  }
}

module.exports = server;

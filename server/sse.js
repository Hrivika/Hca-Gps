'use strict';
/**
 * Server-Sent Events hub. Dashboards subscribe once and receive position
 * updates, alerts and task changes as they happen — no polling, and unlike
 * WebSockets it needs no extra dependency and reconnects on its own.
 */
const clients = new Set();

function subscribe(req, res) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no'
  });
  res.write('retry: 3000\n\n');
  clients.add(res);

  const keepAlive = setInterval(() => {
    try { res.write(': ping\n\n'); } catch { /* closed */ }
  }, 25000);
  keepAlive.unref?.();

  const close = () => { clearInterval(keepAlive); clients.delete(res); };
  req.on('close', close);
  req.on('error', close);
  res.on('error', close);
}

function publish(event, data) {
  if (!clients.size) return;
  const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of [...clients]) {
    try { res.write(payload); } catch { clients.delete(res); }
  }
}

module.exports = { subscribe, publish, count: () => clients.size };

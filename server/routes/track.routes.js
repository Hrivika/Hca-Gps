'use strict';
/**
 * Location ingest. The phone posts a batch because the app queues points
 * while it has no signal and flushes them when it reconnects — a delivery
 * van spends a lot of its day in dead zones.
 */
const { requireStaff } = require('../auth');
const { json, readBody } = require('../http');
const tracking = require('../tracking');

module.exports = (router) => {
  router.post('/api/track', async (req, res) => {
    const user = requireStaff(req, res); if (!user) return;
    const body = await readBody(req);
    const batch = Array.isArray(body.pings) ? body.pings : [body];
    if (!batch.length) return json(res, 400, { error: 'No points supplied' });
    if (batch.length > 500) return json(res, 413, { error: 'Too many points in one batch' });

    // Oldest first, so distance and stop detection see the real sequence.
    batch.sort((a, b) => String(a.recorded_at || '').localeCompare(String(b.recorded_at || '')));

    // Only the final point of a flushed queue is "live" — broadcasting every
    // backlogged point would make the dashboard flicker through old history.
    let state = null;
    const rejected = [];
    batch.forEach((ping, i) => {
      try { state = tracking.ingest(user.id, ping, { silent: i < batch.length - 1 }); }
      catch (e) { rejected.push({ ping, error: e.message }); }
    });
    json(res, 200, { ok: true, accepted: batch.length - rejected.length, rejected, state: state || tracking.liveState(user.id) });
  });
};

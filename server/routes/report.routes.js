'use strict';
const { requireManager, requireStaff } = require('../auth');
const { json } = require('../http');
const reports = require('../reports');
const { localDate } = require('../time');

const today = () => localDate();

module.exports = (router) => {
  /** Every driver's day, worst unexplained-idle first. */
  router.get('/api/reports/day', async (req, res) => {
    if (!requireManager(req, res)) return;
    const date = req.query.date || today();
    json(res, 200, { date, board: reports.dayBoard(date) });
  });

  router.get('/api/reports/staff/:id', async (req, res) => {
    if (!requireManager(req, res)) return;
    const card = reports.scorecard(Number(req.params.id), req.query.date || today());
    if (!card) return json(res, 404, { error: 'Staff not found' });
    json(res, 200, card);
  });

  /** Breadcrumb trail for route replay. */
  router.get('/api/reports/trail/:id', async (req, res) => {
    if (!requireManager(req, res)) return;
    json(res, 200, reports.trail(Number(req.params.id), req.query.date || today()));
  });

  router.get('/api/reports/range', async (req, res) => {
    if (!requireManager(req, res)) return;
    const from = req.query.from || today();
    const to = req.query.to || today();
    json(res, 200, reports.range(req.query.staff_id || null, from, to));
  });

  router.get('/api/reports/range.csv', async (req, res) => {
    if (!requireManager(req, res)) return;
    const from = req.query.from || today();
    const to = req.query.to || today();
    const csv = reports.toCsv(reports.range(req.query.staff_id || null, from, to).rows);
    res.writeHead(200, {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': `attachment; filename="hca-gps-${from}-to-${to}.csv"`
    });
    res.end(csv);
  });

  /** A driver may see his own figures — transparency keeps the system honest. */
  router.get('/api/staff/me/scorecard', async (req, res) => {
    const user = requireStaff(req, res); if (!user) return;
    json(res, 200, reports.scorecard(user.id, req.query.date || today()));
  });
};

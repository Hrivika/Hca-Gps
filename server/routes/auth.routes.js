'use strict';
const { get } = require('../db');
const auth = require('../auth');
const { json, readBody, setCookie, clearCookie, parseCookies } = require('../http');

module.exports = (router) => {
  // --- manager (dashboard, cookie session) ---------------------------
  router.post('/api/auth/manager/login', async (req, res) => {
    const { email, password } = await readBody(req);
    const manager = get('SELECT * FROM managers WHERE lower(email) = lower(?)', String(email || '').trim());
    if (!manager || !auth.verifyPassword(password, manager.password_hash)) {
      return json(res, 401, { error: 'Wrong email or password' });
    }
    const token = auth.issueToken('manager', manager.id);
    setCookie(res, 'hca_session', token);
    json(res, 200, { ok: true, manager: { id: manager.id, name: manager.name, email: manager.email, role: manager.role } });
  });

  // --- staff (mobile app, bearer token) ------------------------------
  router.post('/api/auth/staff/login', async (req, res) => {
    const { code, pin } = await readBody(req);
    const staff = get('SELECT * FROM staff WHERE lower(code) = lower(?) AND active = 1', String(code || '').trim());
    if (!staff || !auth.verifyPassword(pin, staff.pin_hash)) {
      return json(res, 401, { error: 'Wrong staff code or PIN' });
    }
    const token = auth.issueToken('staff', staff.id);
    json(res, 200, {
      ok: true, token,
      staff: { id: staff.id, code: staff.code, name: staff.name, phone: staff.phone, vehicle: staff.vehicle }
    });
  });

  router.post('/api/auth/logout', async (req, res) => {
    const header = req.headers.authorization || '';
    const token = header.startsWith('Bearer ') ? header.slice(7).trim() : parseCookies(req).hca_session;
    if (token) auth.revokeToken(token);
    clearCookie(res, 'hca_session');
    json(res, 200, { ok: true });
  });

  router.get('/api/auth/me', async (req, res) => {
    const user = auth.currentUser(req);
    if (!user) return json(res, 401, { error: 'Not signed in' });
    json(res, 200, user.kind === 'manager' ? { kind: 'manager', manager: user.manager } : { kind: 'staff', staff: user.staff });
  });
};

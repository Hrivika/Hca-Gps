'use strict';
const crypto = require('node:crypto');
const { get, run, sessionSecret } = require('./db');
const config = require('./config');
const { json, parseCookies } = require('./http');

/* ---------------------------- passwords ---------------------------- */
function hashPassword(plain) {
  const salt = crypto.randomBytes(16);
  const key = crypto.scryptSync(String(plain), salt, 64);
  return `scrypt$${salt.toString('hex')}$${key.toString('hex')}`;
}

function verifyPassword(plain, stored) {
  if (!stored || !stored.startsWith('scrypt$')) return false;
  const [, saltHex, keyHex] = stored.split('$');
  try {
    const key = crypto.scryptSync(String(plain), Buffer.from(saltHex, 'hex'), 64);
    return crypto.timingSafeEqual(key, Buffer.from(keyHex, 'hex'));
  } catch { return false; }
}

/* ---------------------------- sessions ----------------------------- */
function issueToken(kind, subjectId) {
  const raw = crypto.randomBytes(24).toString('hex');
  const sig = crypto.createHmac('sha256', sessionSecret()).update(raw).digest('hex').slice(0, 32);
  const token = `${raw}.${sig}`;
  const expires = new Date(Date.now() + config.sessionDays * 86400000).toISOString().replace('T', ' ').slice(0, 19);
  run('INSERT INTO sessions (token, kind, subject_id, expires_at) VALUES (?, ?, ?, ?)', token, kind, subjectId, expires);
  return token;
}

function resolveToken(token) {
  if (!token || !token.includes('.')) return null;
  const [raw, sig] = token.split('.');
  const expect = crypto.createHmac('sha256', sessionSecret()).update(raw).digest('hex').slice(0, 32);
  if (sig.length !== expect.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expect))) return null;

  const session = get("SELECT * FROM sessions WHERE token = ? AND expires_at > datetime('now')", token);
  if (!session) return null;

  if (session.kind === 'manager') {
    const m = get('SELECT id, name, email, role FROM managers WHERE id = ?', session.subject_id);
    return m ? { kind: 'manager', manager: m, id: m.id } : null;
  }
  const s = get('SELECT id, code, name, phone, vehicle, active FROM staff WHERE id = ? AND active = 1', session.subject_id);
  return s ? { kind: 'staff', staff: s, id: s.id } : null;
}

const revokeToken = (token) => run('DELETE FROM sessions WHERE token = ?', token);

const purgeExpired = () => run("DELETE FROM sessions WHERE expires_at <= datetime('now')");

/** Managers use a cookie (desktop browser); the staff PWA sends a bearer token. */
function currentUser(req) {
  const header = req.headers.authorization || '';
  const bearer = header.startsWith('Bearer ') ? header.slice(7).trim() : null;
  const cookie = parseCookies(req).hca_session;
  return resolveToken(bearer || cookie);
}

function requireManager(req, res) {
  const user = currentUser(req);
  if (!user || user.kind !== 'manager') { json(res, 401, { error: 'Manager login required' }); return null; }
  return user;
}

function requireStaff(req, res) {
  const user = currentUser(req);
  if (!user || user.kind !== 'staff') { json(res, 401, { error: 'Staff login required' }); return null; }
  return user;
}

/** Either role — used by endpoints both apps read (e.g. a task's detail). */
function requireAny(req, res) {
  const user = currentUser(req);
  if (!user) { json(res, 401, { error: 'Login required' }); return null; }
  return user;
}

module.exports = {
  hashPassword, verifyPassword, issueToken, resolveToken, revokeToken,
  purgeExpired, currentUser, requireManager, requireStaff, requireAny
};

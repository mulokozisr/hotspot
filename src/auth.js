import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { db, log } from './db.js';

const SESSION_TTL = 12 * 60 * 60 * 1000; // 12h
const COOKIE = 'hs_admin';
// Only a hash of each session token is stored, so a copy of the database can't be used to sign in.
const tokenHash = token => crypto.createHash('sha256').update(String(token)).digest('hex');

export function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(password, salt, 64);
  return `scrypt$${salt.toString('hex')}$${hash.toString('hex')}`;
}

export function verifyPassword(password, stored) {
  const [alg, saltHex, hashHex] = String(stored).split('$');
  if (alg !== 'scrypt') return false;
  const hash = crypto.scryptSync(password, Buffer.from(saltHex, 'hex'), 64);
  const expected = Buffer.from(hashHex, 'hex');
  return expected.length === hash.length && crypto.timingSafeEqual(hash, expected);
}

/** Create the first admin account if none exists. */
export function ensureAdmin() {
  if (db.prepare('SELECT COUNT(*) AS n FROM admins').get().n > 0) return;
  const username = process.env.ADMIN_USER || 'admin';
  const password = process.env.ADMIN_PASSWORD || crypto.randomBytes(6).toString('base64url');
  db.prepare('INSERT INTO admins (username, password_hash, created_at) VALUES (?, ?, ?)')
    .run(username, hashPassword(password), Date.now());
  if (!process.env.ADMIN_PASSWORD) {
    // Also write it to a file so it is not lost if the console scrolls away.
    const file = path.resolve(process.env.DATA_DIR || 'data', 'initial-admin.txt');
    fs.writeFileSync(file, `username: ${username}\npassword: ${password}\n(delete this file after you change the password)\n`);
    console.log('\n==============================================');
    console.log(' First admin account created');
    console.log(`   username: ${username}`);
    console.log(`   password: ${password}`);
    console.log(` (also saved to ${file})`);
    console.log(' Change it in Admin > Settings after logging in.');
    console.log('==============================================\n');
  }
  log('info', `Admin account "${username}" created`);
}

function parseCookies(req) {
  const out = {};
  for (const part of (req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

export function login(req, res) {
  const { username, password } = req.body || {};
  const admin = db.prepare('SELECT * FROM admins WHERE username = ?').get(String(username || ''));
  if (!admin || !verifyPassword(String(password || ''), admin.password_hash)) {
    log('warn', `Failed admin login for "${username}" from ${req.ip}`);
    return res.status(401).json({ error: 'Invalid username or password' });
  }
  const token = crypto.randomBytes(32).toString('hex');
  db.prepare('DELETE FROM admin_sessions WHERE expires_at < ?').run(Date.now());
  db.prepare('INSERT INTO admin_sessions (token, admin_id, expires_at) VALUES (?, ?, ?)')
    .run(tokenHash(token), admin.id, Date.now() + SESSION_TTL);
  const secure = req.secure ? '; Secure' : '';
  res.setHeader('Set-Cookie', `${COOKIE}=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SESSION_TTL / 1000}${secure}`);
  log('info', `Admin "${admin.username}" logged in from ${req.ip}`);
  res.json({ ok: true, username: admin.username });
}

export function logout(req, res) {
  const token = parseCookies(req)[COOKIE];
  if (token) db.prepare('DELETE FROM admin_sessions WHERE token = ?').run(tokenHash(token));
  res.setHeader('Set-Cookie', `${COOKIE}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0`);
  res.json({ ok: true });
}

export function requireAdmin(req, res, next) {
  const token = parseCookies(req)[COOKIE];
  const row = token && db.prepare(`
    SELECT a.id, a.username FROM admin_sessions s JOIN admins a ON a.id = s.admin_id
    WHERE s.token = ? AND s.expires_at > ?`).get(tokenHash(token), Date.now());
  if (!row) return res.status(401).json({ error: 'Not logged in' });
  req.admin = row;
  next();
}

export function changePassword(req, res) {
  const { current, next: newPass } = req.body || {};
  const admin = db.prepare('SELECT * FROM admins WHERE id = ?').get(req.admin.id);
  if (!verifyPassword(String(current || ''), admin.password_hash)) {
    return res.status(400).json({ error: 'Current password is wrong' });
  }
  if (!newPass || String(newPass).length < 8) {
    return res.status(400).json({ error: 'New password must be at least 8 characters' });
  }
  db.prepare('UPDATE admins SET password_hash = ? WHERE id = ?').run(hashPassword(String(newPass)), admin.id);
  // Sign out every other session of this admin
  const thisSession = tokenHash(parseCookies(req)[COOKIE]);
  db.prepare('DELETE FROM admin_sessions WHERE admin_id = ? AND token != ?').run(admin.id, thisSession);
  log('info', `Admin "${admin.username}" changed their password`);
  res.json({ ok: true });
}

// Admin accounts and cookie sessions.
import { hashPassword, verifyPassword, passwordProblem, DUMMY_HASH, newToken, sha256 } from './security.js';

export const SESSION_COOKIE = 'hotspot_admin';
const SESSION_MS = 8 * 60 * 60 * 1000;

export function createAuth({ db, secureCookies, now = () => new Date() }) {
  async function createAdmin(username, password) {
    const name = String(username ?? '').trim();
    if (!/^[A-Za-z0-9._-]{3,40}$/.test(name)) throw new Error('Username must be 3 to 40 letters, digits, dots, dashes or underscores.');
    const problem = passwordProblem(password);
    if (problem) throw new Error(problem);
    const hash = await hashPassword(password);
    const existing = db.prepare('SELECT id FROM admins WHERE username=?').get(name);
    if (existing) {
      db.prepare('UPDATE admins SET password_hash=? WHERE id=?').run(hash, existing.id);
      db.prepare('DELETE FROM admin_sessions WHERE admin_id=?').run(existing.id);
      return { id: existing.id, updated: true };
    }
    return { id: Number(db.prepare('INSERT INTO admins(username, password_hash) VALUES (?,?)').run(name, hash).lastInsertRowid), updated: false };
  }

  const adminCount = () => db.prepare('SELECT count(*) AS n FROM admins').get().n;

  async function login(username, password) {
    const admin = db.prepare('SELECT * FROM admins WHERE username=?').get(String(username ?? '').trim());
    const ok = await verifyPassword(String(password ?? ''), admin?.password_hash ?? DUMMY_HASH);
    if (!admin || !ok) return null;
    const token = newToken();
    const expires = new Date(now().getTime() + SESSION_MS).toISOString();
    db.prepare('DELETE FROM admin_sessions WHERE expires_at <= ?').run(now().toISOString());
    db.prepare('INSERT INTO admin_sessions(token_hash, admin_id, expires_at) VALUES (?,?,?)').run(sha256(token), admin.id, expires);
    return { token, admin: { id: admin.id, username: admin.username } };
  }

  function sessionFromCookie(cookieHeader) {
    const token = parseCookies(cookieHeader)[SESSION_COOKIE];
    if (!token || !/^[a-f0-9]{64}$/.test(token)) return null;
    const row = db.prepare(`SELECT a.id, a.username FROM admin_sessions s JOIN admins a ON a.id=s.admin_id
      WHERE s.token_hash=? AND s.expires_at > ?`).get(sha256(token), now().toISOString());
    return row ? { id: row.id, username: row.username, token } : null;
  }

  function logout(token) {
    if (token) db.prepare('DELETE FROM admin_sessions WHERE token_hash=?').run(sha256(token));
  }

  const flags = `Path=/; HttpOnly; SameSite=Strict${secureCookies ? '; Secure' : ''}`;
  return {
    createAdmin, adminCount, login, sessionFromCookie, logout,
    sessionCookie: (token) => `${SESSION_COOKIE}=${token}; ${flags}; Max-Age=${SESSION_MS / 1000}`,
    clearCookie: () => `${SESSION_COOKIE}=; ${flags}; Max-Age=0`,
  };
}

export function parseCookies(header) {
  const cookies = {};
  for (const part of String(header ?? '').split(';')) {
    const index = part.indexOf('=');
    if (index > 0) cookies[part.slice(0, index).trim()] = part.slice(index + 1).trim();
  }
  return cookies;
}

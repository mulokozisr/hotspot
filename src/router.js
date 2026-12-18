/**
 * Router integration.
 *
 * - "mikrotik" mode talks to a MikroTik RouterOS v7 router over its REST API
 *   (enable with: /ip service enable www   or www-ssl for HTTPS).
 * - "simulation" mode keeps everything in the local database so the whole
 *   system can be tried without a router.
 */
import { db, getSettings } from './db.js';

export const profileName = plan => `hsb-plan-${plan.id}`;

/** Minutes -> RouterOS time string, e.g. 1500 -> "1d01:00:00" */
export function rosTime(minutes) {
  const d = Math.floor(minutes / 1440);
  const h = Math.floor((minutes % 1440) / 60);
  const m = minutes % 60;
  const hms = `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:00`;
  return d > 0 ? `${d}d${hms}` : hms;
}

function cfg() {
  const s = getSettings();
  return {
    mode: s.router_mode === 'mikrotik' ? 'mikrotik' : 'simulation',
    base: `${s.router_https === '1' ? 'https' : 'http'}://${s.router_host}/rest`,
    auth: 'Basic ' + Buffer.from(`${s.router_user}:${s.router_pass}`).toString('base64'),
    host: s.router_host,
  };
}

async function ros(method, pathName, body) {
  const c = cfg();
  if (!c.host) throw new Error('Router host is not set (Admin > Settings)');
  let res;
  try {
    res = await fetch(c.base + pathName, {
      method,
      headers: { Authorization: c.auth, 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(8000),
    });
  } catch (e) {
    const why = e.name === 'TimeoutError' ? 'timed out' : (e.cause?.code || e.cause?.message || e.message);
    throw new Error(`Cannot reach router at ${c.host} (${why}). Check the address and that the www service is enabled.`);
  }
  if (res.status === 401) throw new Error('Router rejected the API username or password');
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = text; }
  if (!res.ok) {
    const msg = data && typeof data === 'object' ? (data.detail || data.message || JSON.stringify(data)) : text;
    throw new Error(`Router ${method} ${pathName} failed (${res.status}): ${msg}`);
  }
  return data;
}

export function mode() {
  return cfg().mode;
}

export async function testConnection() {
  if (cfg().mode === 'simulation') return { ok: true, info: 'Simulation mode (no router)' };
  const r = await ros('GET', '/system/resource');
  const id = await ros('GET', '/system/identity').catch(() => ({}));
  return { ok: true, info: `${id.name || 'Router'} - RouterOS ${r.version}, ${r['board-name']}, uptime ${r.uptime}` };
}

/** Create/update the hotspot user profile that carries a plan's speed and device limits. */
export async function syncProfile(plan) {
  if (cfg().mode === 'simulation') return;
  const name = profileName(plan);
  const body = {
    'rate-limit': plan.rate_limit || '',
    'shared-users': String(plan.shared_users || 1),
  };
  const existing = await ros('GET', `/ip/hotspot/user/profile?name=${encodeURIComponent(name)}`);
  if (existing.length) await ros('PATCH', `/ip/hotspot/user/profile/${existing[0]['.id']}`, body);
  else await ros('PUT', '/ip/hotspot/user/profile', { name, ...body });
}

/** Create the hotspot login on the router for a voucher being activated. */
export async function createUser(voucher, plan) {
  if (cfg().mode === 'simulation') return;
  await syncProfile(plan);
  const existing = await ros('GET', `/ip/hotspot/user?name=${encodeURIComponent(voucher.code)}`);
  const body = {
    password: voucher.code,
    profile: profileName(plan),
    'limit-uptime': rosTime(plan.duration_minutes),
    comment: `hsb:${voucher.id}`,
  };
  if (plan.data_limit_mb > 0) body['limit-bytes-total'] = String(plan.data_limit_mb * 1024 * 1024);
  // One-device plans: the router only accepts this code from the phone that first used it
  if ((plan.shared_users || 1) <= 1 && voucher.mac) body['mac-address'] = voucher.mac;
  if (existing.length) await ros('PATCH', `/ip/hotspot/user/${existing[0]['.id']}`, body);
  else await ros('PUT', '/ip/hotspot/user', { name: voucher.code, ...body });
}

/** Disconnect and delete a voucher's login from the router. */
export async function removeUser(code) {
  if (cfg().mode === 'simulation') {
    db.prepare('DELETE FROM sim_active WHERE user = ?').run(code);
    return;
  }
  const active = await ros('GET', `/ip/hotspot/active?user=${encodeURIComponent(code)}`);
  for (const a of active) await ros('DELETE', `/ip/hotspot/active/${a['.id']}`);
  const users = await ros('GET', `/ip/hotspot/user?name=${encodeURIComponent(code)}`);
  for (const u of users) await ros('DELETE', `/ip/hotspot/user/${u['.id']}`);
}

/** Simulation only: record a login, as the router would after the portal's login form posts. */
export function simulateLogin(code, mac, address) {
  if (cfg().mode !== 'simulation') return;
  const exists = db.prepare('SELECT 1 FROM sim_active WHERE user = ? AND IFNULL(mac, \'\') = IFNULL(?, \'\')').get(code, mac || null);
  if (!exists) {
    db.prepare('INSERT INTO sim_active (user, mac, address, login_at) VALUES (?, ?, ?, ?)')
      .run(code, mac || null, address || null, Date.now());
  }
}

/** Currently connected hotspot users. */
export async function listActive() {
  if (cfg().mode === 'simulation') {
    return db.prepare('SELECT * FROM sim_active ORDER BY login_at DESC').all().map(r => ({
      id: String(r.id),
      user: r.user,
      mac: r.mac || '',
      address: r.address || '',
      uptime: formatDuration(Date.now() - r.login_at),
      bytesIn: 0,
      bytesOut: 0,
    }));
  }
  const rows = await ros('GET', '/ip/hotspot/active');
  return rows.map(r => ({
    id: r['.id'],
    user: r.user,
    mac: r['mac-address'] || '',
    address: r.address || '',
    uptime: r.uptime || '',
    bytesIn: Number(r['bytes-in'] || 0),
    bytesOut: Number(r['bytes-out'] || 0),
  }));
}

export async function kick(id) {
  if (cfg().mode === 'simulation') {
    db.prepare('DELETE FROM sim_active WHERE id = ?').run(Number(id));
    return;
  }
  await ros('DELETE', `/ip/hotspot/active/${id}`);
}

/** Router-side users this system created, with their usage counters. */
export async function listManagedUsers() {
  if (cfg().mode === 'simulation') return [];
  const rows = await ros('GET', '/ip/hotspot/user');
  return rows
    .filter(r => String(r.comment || '').startsWith('hsb:'))
    .map(r => ({
      id: r['.id'],
      name: r.name,
      bytes: Number(r['bytes-in'] || 0) + Number(r['bytes-out'] || 0),
      limitBytes: Number(r['limit-bytes-total'] || 0),
    }));
}

function formatDuration(ms) {
  const s = Math.floor(ms / 1000);
  const d = Math.floor(s / 86400), h = Math.floor((s % 86400) / 3600), m = Math.floor((s % 3600) / 60);
  return (d ? `${d}d` : '') + `${h}h${m}m${s % 60}s`;
}

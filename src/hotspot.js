// Domain logic: packages, voucher batches, redemption, expiry and routers.
import { transaction } from './db.js';
import { voucherCode, normalizeCode, encryptSecret, decryptSecret } from './security.js';

export class UserError extends Error {}

const MAC = /^([0-9A-F]{2}:){5}[0-9A-F]{2}$/;
export const normalizeMac = (value) => {
  const mac = String(value ?? '').trim().toUpperCase().replace(/-/g, ':');
  return MAC.test(mac) ? mac : null;
};

const intIn = (value, min, max, label) => {
  const n = Number(value);
  if (!Number.isInteger(n) || n < min || n > max) throw new UserError(`${label} must be a whole number from ${min} to ${max}.`);
  return n;
};
const text = (value, max, label, { required = true } = {}) => {
  const v = String(value ?? '').trim();
  if (required && !v) throw new UserError(`${label} is required.`);
  if (v.length > max) throw new UserError(`${label} must be at most ${max} characters.`);
  return v || null;
};

export function createHotspot({ db, gateway, secretKey, now = () => new Date() }) {
  const iso = () => now().toISOString();
  const event = (voucherId, name, detail = null) =>
    db.prepare('INSERT INTO voucher_events(voucher_id, event, detail, created_at) VALUES (?,?,?,?)').run(voucherId, name, detail, iso());

  // ---------- packages ----------
  function createPackage(input) {
    const name = text(input.name, 60, 'Name');
    const price = intIn(input.price, 0, 100_000_000, 'Price');
    const duration = intIn(input.duration_minutes, 1, 525_600, 'Duration (minutes)');
    const data = input.data_limit_mb === '' || input.data_limit_mb == null ? null : intIn(input.data_limit_mb, 1, 10_000_000, 'Data limit (MB)');
    const rate = text(input.rate_limit, 40, 'Speed limit', { required: false });
    if (rate && !/^\d+[kKmMgG]?(\/\d+[kKmMgG]?)?$/.test(rate)) throw new UserError('Speed limit must look like 2M/2M (upload/download).');
    const shared = intIn(input.shared_users ?? 1, 1, 20, 'Devices per voucher');
    try {
      return db.prepare('INSERT INTO packages(name, price, duration_minutes, data_limit_mb, rate_limit, shared_users) VALUES (?,?,?,?,?,?)')
        .run(name, price, duration, data, rate, shared).lastInsertRowid;
    } catch (error) {
      if (String(error.message).includes('UNIQUE')) throw new UserError('A package with that name already exists.');
      throw error;
    }
  }
  const listPackages = () => db.prepare(`SELECT p.*,
      (SELECT count(*) FROM vouchers v WHERE v.package_id=p.id AND v.status='unused') AS unused,
      (SELECT count(*) FROM vouchers v WHERE v.package_id=p.id AND v.status='active') AS active_count
    FROM packages p ORDER BY p.active DESC, p.price`).all();
  const getPackage = (id) => db.prepare('SELECT * FROM packages WHERE id=?').get(id);
  const setPackageActive = (id, active) => db.prepare('UPDATE packages SET active=? WHERE id=?').run(active ? 1 : 0, id);

  // ---------- vouchers ----------
  function createBatch({ packageId, quantity, note, adminId }) {
    const pkg = getPackage(Number(packageId));
    if (!pkg || !pkg.active) throw new UserError('Choose an active package.');
    const count = intIn(quantity, 1, 1000, 'Quantity');
    return transaction(db, () => {
      const batchId = db.prepare('INSERT INTO voucher_batches(package_id, quantity, note, created_by, created_at) VALUES (?,?,?,?,?)')
        .run(pkg.id, count, text(note, 120, 'Note', { required: false }), adminId ?? null, iso()).lastInsertRowid;
      const insert = db.prepare('INSERT OR IGNORE INTO vouchers(code, batch_id, package_id, created_at) VALUES (?,?,?,?)');
      let made = 0;
      for (let attempts = 0; made < count; attempts += 1) {
        if (attempts > count * 10) throw new Error('Could not generate unique voucher codes');
        made += Number(insert.run(voucherCode(), batchId, pkg.id, iso()).changes);
      }
      return batchId;
    });
  }

  const getBatch = (id) => db.prepare(`SELECT b.*, p.name AS package_name, p.price, p.duration_minutes, p.data_limit_mb
    FROM voucher_batches b JOIN packages p ON p.id=b.package_id WHERE b.id=?`).get(id);
  const batchVouchers = (id) => db.prepare('SELECT * FROM vouchers WHERE batch_id=? ORDER BY id').all(id);
  const listBatches = () => db.prepare(`SELECT b.*, p.name AS package_name,
      (SELECT count(*) FROM vouchers v WHERE v.batch_id=b.id AND v.status='unused') AS unused
    FROM voucher_batches b JOIN packages p ON p.id=b.package_id ORDER BY b.id DESC LIMIT 200`).all();

  function listVouchers({ status, q } = {}) {
    const where = [], args = [];
    if (['unused', 'active', 'expired', 'disabled'].includes(status)) { where.push('v.status=?'); args.push(status); }
    if (q) { where.push('v.code LIKE ?'); args.push(`%${normalizeCode(q)}%`); }
    return db.prepare(`SELECT v.*, p.name AS package_name, r.name AS router_name FROM vouchers v
      JOIN packages p ON p.id=v.package_id LEFT JOIN routers r ON r.id=v.router_id
      ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY v.id DESC LIMIT 500`).all(...args);
  }

  const voucherWithPackage = (code) => db.prepare(`SELECT v.*, p.duration_minutes, p.data_limit_mb, p.rate_limit,
      p.shared_users, p.name AS package_name FROM vouchers v JOIN packages p ON p.id=v.package_id WHERE v.code=?`).get(code);

  // ---------- routers ----------
  function routerConnection(row) {
    return { id: row.id, name: row.name, host: row.host, port: row.port, useTls: row.use_tls === 1,
      username: row.api_username, password: decryptSecret(row.api_password_enc, secretKey), hotspotServer: row.hotspot_server };
  }
  const listRouters = () => db.prepare('SELECT id, name, identity, host, port, use_tls, api_username, hotspot_server, active, last_seen_at, last_error FROM routers ORDER BY name').all();
  const getRouterRow = (id) => db.prepare('SELECT * FROM routers WHERE id=?').get(id);

  function addRouter(input) {
    if (!secretKey) throw new UserError('Set HOTSPOT_SECRET_KEY on the server before adding routers (see README).');
    const name = text(input.name, 60, 'Name');
    const host = text(input.host, 255, 'Address');
    if (!/^[A-Za-z0-9.:-]+$/.test(host)) throw new UserError('Address must be an IP address or host name.');
    const port = intIn(input.port || (input.use_tls ? 8729 : 8728), 1, 65535, 'API port');
    const username = text(input.api_username, 60, 'API username');
    const password = text(input.api_password, 128, 'API password');
    const identity = text(input.identity, 120, 'Router identity', { required: false });
    const server = text(input.hotspot_server, 60, 'Hotspot server', { required: false }) ?? 'all';
    try {
      return db.prepare(`INSERT INTO routers(name, identity, host, port, use_tls, api_username, api_password_enc, hotspot_server)
        VALUES (?,?,?,?,?,?,?,?)`).run(name, identity, host, port, input.use_tls ? 1 : 0, username, encryptSecret(password, secretKey), server).lastInsertRowid;
    } catch (error) {
      if (String(error.message).includes('UNIQUE')) throw new UserError('A router with that name or identity already exists.');
      throw error;
    }
  }
  const setRouterActive = (id, active) => db.prepare('UPDATE routers SET active=? WHERE id=?').run(active ? 1 : 0, id);
  const deleteRouter = (id) => {
    if (db.prepare("SELECT 1 FROM vouchers WHERE router_id=? AND status='active' LIMIT 1").get(id)) throw new UserError('This router has active vouchers. Disable it instead.');
    db.prepare('UPDATE vouchers SET router_id=NULL WHERE router_id=?').run(id);
    db.prepare('DELETE FROM routers WHERE id=?').run(id);
  };
  const markRouter = (id, error) => db.prepare('UPDATE routers SET last_seen_at=CASE WHEN ? IS NULL THEN ? ELSE last_seen_at END, last_error=? WHERE id=?')
    .run(error, iso(), error, id);

  async function callRouter(row, fn) {
    try {
      const result = await fn(routerConnection(row));
      markRouter(row.id, null);
      return result;
    } catch (error) {
      markRouter(row.id, String(error.message).slice(0, 300));
      throw error;
    }
  }

  async function testRouter(id) {
    const row = getRouterRow(id);
    if (!row) throw new UserError('Router not found.');
    const { identity } = await callRouter(row, (conn) => gateway.test(conn));
    if (identity && !row.identity) db.prepare('UPDATE routers SET identity=? WHERE id=? AND NOT EXISTS (SELECT 1 FROM routers WHERE identity=?)').run(identity, id, identity);
    return identity;
  }

  async function activeSessions(id) {
    const row = getRouterRow(id);
    if (!row) throw new UserError('Router not found.');
    return callRouter(row, (conn) => gateway.activeSessions(conn));
  }

  // The router a portal visitor is behind: matched by the identity MikroTik passes, else the only active one.
  function routerForPortal(identity) {
    if (identity) {
      const row = db.prepare('SELECT * FROM routers WHERE identity=? AND active=1').get(String(identity));
      if (row) return row;
    }
    const rows = db.prepare('SELECT * FROM routers WHERE active=1 LIMIT 2').all();
    return rows.length === 1 ? rows[0] : null;
  }

  // ---------- redemption ----------
  // Returns the credentials the portal submits to the router's login URL.
  async function redeem({ code: rawCode, mac: rawMac, identity }) {
    const code = normalizeCode(rawCode);
    if (code.length < 6 || code.length > 16) throw new UserError('Enter the voucher code printed on your ticket.');
    const mac = normalizeMac(rawMac);
    const voucher = voucherWithPackage(code);
    if (!voucher) throw new UserError('That voucher code is not valid.');
    if (voucher.status === 'disabled') throw new UserError('This voucher has been disabled. Please contact the attendant.');
    if (voucher.status === 'expired' || (voucher.expires_at && Date.parse(voucher.expires_at) <= now().getTime())) throw new UserError('This voucher has expired.');
    if (voucher.status === 'active' && voucher.shared_users === 1 && voucher.mac_address && mac && voucher.mac_address !== mac)
      throw new UserError('This voucher is already in use on another device.');

    const routerRow = voucher.router_id ? getRouterRow(voucher.router_id) : routerForPortal(identity);
    const firstUse = voucher.status === 'unused';
    const startsAt = now();
    const expiresAt = firstUse ? new Date(startsAt.getTime() + voucher.duration_minutes * 60_000).toISOString() : voucher.expires_at;
    const boundMac = voucher.mac_address ?? (voucher.shared_users === 1 ? mac : null);

    // Create the router user before using up the voucher, so a router outage never wastes a ticket.
    // No matching router means the customer could never get online, so the voucher stays unused.
    if (!routerRow) throw new UserError('The hotspot is not set up yet. Please ask the attendant.');
    try {
      await callRouter(routerRow, (conn) => gateway.ensureUser(conn, { ...voucher, mac_address: boundMac }, { ...voucher, id: voucher.package_id }));
    } catch {
      throw new UserError('The hotspot is temporarily unavailable. Please try again in a minute.');
    }

    if (firstUse) {
      const changed = transaction(db, () => {
        const result = db.prepare(`UPDATE vouchers SET status='active', first_used_at=?, expires_at=?, mac_address=?, router_id=?
          WHERE id=? AND status='unused'`).run(startsAt.toISOString(), expiresAt, boundMac, routerRow?.id ?? null, voucher.id);
        if (result.changes === 1) event(voucher.id, 'activated', JSON.stringify({ mac, router: routerRow?.name ?? null }));
        return result.changes;
      });
      if (changed !== 1) return redeem({ code, mac: rawMac, identity }); // someone else activated it first; re-check
    } else {
      event(voucher.id, 'login', JSON.stringify({ mac }));
    }
    return { username: code, password: code, expiresAt, packageName: voucher.package_name };
  }

  // ---------- expiry ----------
  async function expireDue() {
    const due = db.prepare("SELECT * FROM vouchers WHERE status='active' AND expires_at <= ? ORDER BY expires_at LIMIT 200").all(iso());
    let expired = 0, failed = 0;
    for (const voucher of due) {
      const routerRow = voucher.router_id ? getRouterRow(voucher.router_id) : null;
      if (routerRow) {
        try { await callRouter(routerRow, (conn) => gateway.removeUser(conn, voucher.code)); }
        catch { failed += 1; continue; } // retried on the next run; the router's own uptime limit still applies
      }
      transaction(db, () => {
        if (db.prepare("UPDATE vouchers SET status='expired' WHERE id=? AND status='active'").run(voucher.id).changes) {
          event(voucher.id, 'expired');
          expired += 1;
        }
      });
    }
    return { expired, failed };
  }

  async function disableVoucher(id) {
    const voucher = db.prepare('SELECT * FROM vouchers WHERE id=?').get(id);
    if (!voucher) throw new UserError('Voucher not found.');
    if (voucher.status === 'disabled' || voucher.status === 'expired') return { routerError: null };
    db.prepare("UPDATE vouchers SET status='disabled' WHERE id=?").run(id);
    event(id, 'disabled');
    const routerRow = voucher.router_id ? getRouterRow(voucher.router_id) : null;
    if (!routerRow) return { routerError: null };
    try { await callRouter(routerRow, (conn) => gateway.removeUser(conn, voucher.code)); return { routerError: null }; }
    catch (error) { return { routerError: error.message }; }
  }

  // ---------- reporting ----------
  function dashboard() {
    const counts = Object.fromEntries(db.prepare('SELECT status, count(*) AS n FROM vouchers GROUP BY status').all().map((r) => [r.status, r.n]));
    const since = (days) => new Date(now().getTime() - days * 86_400_000).toISOString();
    const revenue = (from) => db.prepare(`SELECT coalesce(sum(p.price),0) AS total, count(*) AS n FROM vouchers v
      JOIN packages p ON p.id=v.package_id WHERE v.first_used_at >= ?`).get(from);
    const startOfDay = new Date(now()); startOfDay.setHours(0, 0, 0, 0);
    return {
      counts: { unused: counts.unused ?? 0, active: counts.active ?? 0, expired: counts.expired ?? 0, disabled: counts.disabled ?? 0 },
      today: revenue(startOfDay.toISOString()), week: revenue(since(7)), month: revenue(since(30)),
      byPackage: db.prepare(`SELECT p.name, count(v.id) AS sold, count(v.id) * p.price AS revenue FROM packages p
        LEFT JOIN vouchers v ON v.package_id=p.id AND v.first_used_at >= ? GROUP BY p.id ORDER BY revenue DESC`).all(since(30)),
      recent: db.prepare(`SELECT v.code, v.first_used_at, v.mac_address, p.name AS package_name FROM vouchers v
        JOIN packages p ON p.id=v.package_id WHERE v.first_used_at IS NOT NULL ORDER BY v.first_used_at DESC LIMIT 10`).all(),
      routers: listRouters(),
    };
  }

  return { createPackage, listPackages, getPackage, setPackageActive, createBatch, getBatch, batchVouchers, listBatches,
    listVouchers, addRouter, listRouters, setRouterActive, deleteRouter, testRouter, activeSessions, routerForPortal,
    redeem, expireDue, disableVoucher, dashboard };
}

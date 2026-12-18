import express from 'express';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { db, getSettings, setSettings, log, SECRET_KEYS } from './db.js';
import * as auth from './auth.js';
import * as router from './router.js';
import * as billing from './billing.js';

export const app = express();
app.set('trust proxy', process.env.TRUST_PROXY === '1');
app.disable('x-powered-by');

// Security headers. Pages load scripts only from this server; the portal may post
// the login form to the router (which lives on another address), hence form-action.
app.use((req, res, next) => {
  res.setHeader('Content-Security-Policy', [
    "default-src 'self'", "script-src 'self'", "style-src 'self' 'unsafe-inline'", "img-src 'self' data:",
    "connect-src 'self'", "form-action 'self' http: https:", "frame-ancestors 'none'", "base-uri 'none'", "object-src 'none'",
  ].join('; '));
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  next();
});

app.use(express.json({ limit: '100kb' }));

/**
 * Admin changes must come from the admin pages on this same server. Browsers send an
 * Origin header with every POST/PUT/DELETE; if it names another site, refuse.
 */
export function sameOrigin(req, res, next) {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
  const origin = req.headers.origin;
  if (origin) {
    let host = null;
    try { host = new URL(origin).host; } catch {}
    const expected = req.headers['x-forwarded-host'] && app.get('trust proxy') ? req.headers['x-forwarded-host'] : req.headers.host;
    if (host !== expected) return res.status(403).json({ error: 'Request blocked: it did not come from this admin panel' });
  }
  if (!req.is('application/json') && Number(req.headers['content-length'] || 0) > 0) {
    return res.status(415).json({ error: 'Expected JSON' });
  }
  next();
}

// Wrap async handlers so errors become JSON responses
const h = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(e => {
  console.error(e);
  res.status(e.status || 400).json({ error: e.message || 'Something went wrong' });
});

// Simple in-memory rate limiter (per IP)
function rateLimit(max, windowMs) {
  const hits = new Map();
  return (req, res, next) => {
    const now = Date.now();
    const key = req.ip;
    const e = hits.get(key);
    if (!e || e.reset < now) hits.set(key, { n: 1, reset: now + windowMs });
    else if (++e.n > max) {
      return res.status(429).json({ error: 'Too many attempts. Please wait a few minutes and try again.' });
    }
    if (hits.size > 10000) for (const [k, v] of hits) if (v.reset < now) hits.delete(k);
    next();
  };
}

const publicPlan = p => ({
  id: p.id, name: p.name, price: p.price, durationMinutes: p.duration_minutes,
  dataLimitMb: p.data_limit_mb, rateLimit: p.rate_limit, devices: p.shared_users,
});

// ================================================================ portal API

app.get('/api/portal/info', (req, res) => {
  const s = getSettings();
  const plans = db.prepare('SELECT * FROM plans WHERE active = 1 ORDER BY price').all();
  res.json({
    loginHosts: s.router_login_hosts.split(',').map(x => x.trim().toLowerCase()).filter(Boolean),
    siteName: s.site_name,
    currency: s.currency,
    support: s.support_contact,
    onlinePayments: !!billing.providers[s.payment_provider],
    paymentProvider: billing.providers[s.payment_provider] ? s.payment_provider : null,
    demoPayments: s.payment_provider === 'demo',
    simulation: router.mode() === 'simulation',
    plans: plans.map(publicPlan),
  });
});

app.post('/api/portal/activate', rateLimit(15, 5 * 60_000), h(async (req, res) => {
  const { code, mac, ip } = req.body || {};
  const clientIp = /^[0-9a-fA-F.:]{3,45}$/.test(String(ip || '')) ? String(ip) : req.ip;
  const r = await billing.activateVoucher(code, { mac: cleanMac(mac), ip: clientIp });
  res.status(r.ok ? 200 : 400).json(r);
}));

app.get('/api/portal/status', rateLimit(30, 5 * 60_000), (req, res) => {
  const code = String(req.query.code || '').trim().toUpperCase();
  const v = db.prepare(`SELECT v.*, p.name AS plan_name FROM vouchers v JOIN plans p ON p.id = v.plan_id WHERE code = ?`).get(code);
  if (!v) return res.status(404).json({ error: 'Voucher not found' });
  res.json({ code: v.code, plan: v.plan_name, status: v.status, activatedAt: v.activated_at, expiresAt: v.expires_at });
});

app.post('/api/portal/purchase', rateLimit(10, 5 * 60_000), h(async (req, res) => {
  const { planId, phone, mac } = req.body || {};
  const r = await billing.startPurchase(planId, { phone: String(phone || '').trim().slice(0, 32), mac: cleanMac(mac) });
  res.json(r);
}));

app.get('/api/portal/payment/:ref', h(async (req, res) => {
  const p = await billing.checkPayment(String(req.params.ref));
  if (!p) return res.status(404).json({ error: 'Payment not found' });
  const out = { ref: p.ref, status: p.status, reason: p.status === 'failed' ? p.fail_reason : undefined };
  if (p.status === 'paid' && p.voucher_id) {
    out.code = db.prepare('SELECT code FROM vouchers WHERE id = ?').get(p.voucher_id).code;
  }
  res.json(out);
}));

app.post('/api/portal/payment/:ref/demo-confirm', h(async (req, res) => {
  const p = db.prepare('SELECT * FROM payments WHERE ref = ?').get(req.params.ref);
  if (!p || p.provider !== 'demo' || getSettings().payment_provider !== 'demo') {
    return res.status(403).json({ error: 'Demo payments are disabled' });
  }
  billing.markPaid(p.ref, 'DEMO');
  res.json({ ok: true });
}));

// Webhook endpoint for real payment providers (see billing.js providers)
app.post('/api/payments/callback/:provider', h(async (req, res) => {
  const accepted = await billing.handleCallback(String(req.params.provider), req.body, req);
  if (!accepted) return res.status(403).json({ ResultCode: 1, ResultDesc: 'Rejected' });
  res.json({ ResultCode: 0, ResultDesc: 'Accepted' });
}));

// ================================================================ admin API

const admin = express.Router();
admin.use(sameOrigin);
admin.post('/login', rateLimit(10, 10 * 60_000), auth.login);
admin.post('/logout', auth.logout);
admin.use(auth.requireAdmin);

admin.get('/me', (req, res) => res.json({ username: req.admin.username, routerMode: router.mode() }));
admin.post('/password', auth.changePassword);

admin.get('/stats', h(async (req, res) => {
  const now = Date.now();
  const startOfDay = new Date(); startOfDay.setHours(0, 0, 0, 0);
  const sum = since => db.prepare(`SELECT IFNULL(SUM(amount),0) AS total, COUNT(*) AS n FROM payments WHERE status='paid' AND paid_at >= ?`).get(since);
  const counts = Object.fromEntries(db.prepare('SELECT status, COUNT(*) AS n FROM vouchers GROUP BY status').all().map(r => [r.status, r.n]));
  const days = [];
  for (let i = 13; i >= 0; i--) {
    const d = new Date(startOfDay); d.setDate(d.getDate() - i);
    const next = new Date(d); next.setDate(next.getDate() + 1);
    const r = db.prepare(`SELECT IFNULL(SUM(amount),0) AS total, COUNT(*) AS n FROM payments WHERE status='paid' AND paid_at >= ? AND paid_at < ?`).get(d.getTime(), next.getTime());
    const date = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    days.push({ date, total: r.total, count: r.n });
  }
  const byPlan = db.prepare(`SELECT p.name, COUNT(*) AS n, SUM(pay.amount) AS total FROM payments pay JOIN plans p ON p.id = pay.plan_id
    WHERE pay.status='paid' AND pay.paid_at >= ? GROUP BY p.id ORDER BY total DESC`).all(now - 30 * 86400_000);
  let active = null, routerError = null;
  try { active = (await router.listActive()).length; } catch (e) { routerError = e.message; }
  res.json({
    revenue: { today: sum(startOfDay.getTime()), week: sum(now - 7 * 86400_000), month: sum(now - 30 * 86400_000) },
    vouchers: counts, days, byPlan, activeSessions: active, routerError, routerMode: router.mode(),
    currency: getSettings().currency,
  });
}));

// ---- plans
admin.get('/plans', (req, res) => {
  res.json(db.prepare(`SELECT p.*, (SELECT COUNT(*) FROM vouchers v WHERE v.plan_id = p.id) AS voucher_count FROM plans p ORDER BY price`).all());
});

function readPlan(body) {
  const p = {
    name: String(body.name || '').trim(),
    price: Number(body.price),
    duration_minutes: Math.round(Number(body.duration_minutes)),
    data_limit_mb: Math.max(0, Math.round(Number(body.data_limit_mb) || 0)),
    rate_limit: String(body.rate_limit || '').trim(),
    shared_users: Math.max(1, Math.round(Number(body.shared_users) || 1)),
    active: body.active === false || body.active === 0 || body.active === '0' ? 0 : 1,
  };
  if (!p.name) throw new Error('Name is required');
  if (!(p.price >= 0)) throw new Error('Price must be 0 or more');
  if (!(p.duration_minutes > 0)) throw new Error('Duration must be more than 0 minutes');
  if (p.rate_limit && !/^\d+[kKmMgG]?\/\d+[kKmMgG]?(\s.*)?$/.test(p.rate_limit)) {
    throw new Error('Speed limit must look like "2M/5M" (upload/download)');
  }
  return p;
}

async function trySyncProfile(plan) {
  try { await router.syncProfile(plan); return null; }
  catch (e) { log('error', `Profile sync for plan ${plan.name}: ${e.message}`); return e.message; }
}

admin.post('/plans', h(async (req, res) => {
  const p = readPlan(req.body || {});
  const r = db.prepare(`INSERT INTO plans (name, price, duration_minutes, data_limit_mb, rate_limit, shared_users, active, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(p.name, p.price, p.duration_minutes, p.data_limit_mb, p.rate_limit, p.shared_users, p.active, Date.now());
  const plan = billing.getPlan(r.lastInsertRowid);
  log('info', `Plan "${plan.name}" created`);
  res.json({ plan, warning: await trySyncProfile(plan) });
}));

admin.put('/plans/:id', h(async (req, res) => {
  if (!billing.getPlan(req.params.id)) throw new Error('Plan not found');
  const p = readPlan(req.body || {});
  db.prepare(`UPDATE plans SET name=?, price=?, duration_minutes=?, data_limit_mb=?, rate_limit=?, shared_users=?, active=? WHERE id=?`)
    .run(p.name, p.price, p.duration_minutes, p.data_limit_mb, p.rate_limit, p.shared_users, p.active, Number(req.params.id));
  const plan = billing.getPlan(req.params.id);
  log('info', `Plan "${plan.name}" updated`);
  res.json({ plan, warning: await trySyncProfile(plan) });
}));

admin.delete('/plans/:id', h(async (req, res) => {
  const id = Number(req.params.id);
  const used = db.prepare('SELECT COUNT(*) AS n FROM vouchers WHERE plan_id = ?').get(id).n
    + db.prepare('SELECT COUNT(*) AS n FROM payments WHERE plan_id = ?').get(id).n;
  if (used) throw new Error('This plan has vouchers or payments. Hide it from the portal instead (untick "Show on portal").');
  db.prepare('DELETE FROM plans WHERE id = ?').run(id);
  res.json({ ok: true });
}));

// ---- vouchers
function voucherFilter(query) {
  const where = [], args = [];
  if (query.status) { where.push('v.status = ?'); args.push(String(query.status)); }
  if (query.batch) { where.push('v.batch = ?'); args.push(String(query.batch)); }
  if (query.plan) { where.push('v.plan_id = ?'); args.push(Number(query.plan)); }
  if (query.q) { where.push('(v.code LIKE ? OR v.phone LIKE ? OR v.mac LIKE ?)'); const q = `%${query.q}%`; args.push(q, q, q); }
  return { w: where.length ? 'WHERE ' + where.join(' AND ') : '', args };
}

/** One CSV cell. Text that a spreadsheet would run as a formula gets a leading quote. */
export function csvCell(value) {
  let t = value == null ? '' : String(value);
  if (/^[=+\-@\t\r]/.test(t)) t = "'" + t;
  return /[",\r\n]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t;
}

admin.get('/vouchers.csv', (req, res) => {
  const { w, args } = voucherFilter(req.query);
  const rows = db.prepare(`SELECT v.*, p.name AS plan_name, p.price FROM vouchers v JOIN plans p ON p.id = v.plan_id ${w}
    ORDER BY v.id LIMIT 100000`).all(...args);
  const iso = t => (t ? new Date(t).toISOString() : '');
  const lines = [['code', 'plan', 'price', 'status', 'batch', 'source', 'created', 'activated', 'expires', 'mac', 'phone'].join(',')];
  for (const v of rows) {
    lines.push([v.code, v.plan_name, v.price, v.status, v.batch, v.source, iso(v.created_at), iso(v.activated_at), iso(v.expires_at), v.mac, v.phone]
      .map(csvCell).join(','));
  }
  const name = `vouchers-${req.query.batch ? String(req.query.batch).replace(/[^\w-]/g, '_') : new Date().toISOString().slice(0, 10)}.csv`;
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="${name}"`);
  res.send('\uFEFF' + lines.join('\r\n') + '\r\n');
});

admin.get('/vouchers', (req, res) => {
  const { w, args } = voucherFilter(req.query);
  const limit = Math.min(1000, Number(req.query.limit) || 100);
  const offset = Number(req.query.offset) || 0;
  const rows = db.prepare(`SELECT v.*, p.name AS plan_name, p.price FROM vouchers v JOIN plans p ON p.id = v.plan_id ${w}
    ORDER BY v.id DESC LIMIT ? OFFSET ?`).all(...args, limit, offset);
  const total = db.prepare(`SELECT COUNT(*) AS n FROM vouchers v ${w}`).get(...args).n;
  res.json({ rows, total });
});

admin.get('/batches', (req, res) => {
  res.json(db.prepare(`SELECT batch, COUNT(*) AS n, MIN(created_at) AS created_at,
    SUM(status='unused') AS unused FROM vouchers WHERE batch IS NOT NULL GROUP BY batch ORDER BY created_at DESC LIMIT 200`).all());
});

admin.post('/vouchers/generate', h(async (req, res) => {
  const { planId, count, batch, length } = req.body || {};
  const r = billing.createVouchers(planId, count, { batch: batch ? String(batch).trim().slice(0, 40) : undefined, length: Math.min(12, Math.max(6, Number(length) || 8)) });
  log('info', `Generated ${r.vouchers.length} vouchers in batch ${r.batch}`);
  res.json(r);
}));

admin.post('/vouchers/:id/disable', h(async (req, res) => {
  await billing.disableVoucher(req.params.id);
  res.json({ ok: true });
}));

admin.delete('/vouchers/:id', h(async (req, res) => {
  const v = db.prepare('SELECT * FROM vouchers WHERE id = ?').get(Number(req.params.id));
  if (!v) throw new Error('Voucher not found');
  if (v.status !== 'unused') throw new Error('Only unused vouchers can be deleted. Disable it instead.');
  if (db.prepare('SELECT 1 FROM payments WHERE voucher_id = ?').get(v.id)) throw new Error('This voucher was paid for. Disable it instead.');
  db.prepare('DELETE FROM vouchers WHERE id = ?').run(v.id);
  res.json({ ok: true });
}));

// ---- active sessions
admin.get('/active', h(async (req, res) => {
  const rows = await router.listActive();
  const info = db.prepare(`SELECT v.code, v.expires_at, p.name AS plan_name FROM vouchers v JOIN plans p ON p.id = v.plan_id WHERE v.code = ?`);
  res.json(rows.map(r => ({ ...r, ...(info.get(r.user) || {}) })));
}));

admin.post('/active/:id/kick', h(async (req, res) => {
  await router.kick(req.params.id);
  log('info', `Session ${req.params.id} disconnected by ${req.admin.username}`);
  res.json({ ok: true });
}));

// ---- payments
admin.get('/payments', (req, res) => {
  const where = [], args = [];
  if (req.query.status) { where.push('pay.status = ?'); args.push(String(req.query.status)); }
  if (req.query.q) { where.push('(pay.ref LIKE ? OR pay.phone LIKE ? OR pay.receipt LIKE ?)'); const q = `%${req.query.q}%`; args.push(q, q, q); }
  const w = where.length ? 'WHERE ' + where.join(' AND ') : '';
  res.json(db.prepare(`SELECT pay.*, p.name AS plan_name, v.code AS voucher_code FROM payments pay
    JOIN plans p ON p.id = pay.plan_id LEFT JOIN vouchers v ON v.id = pay.voucher_id ${w}
    ORDER BY pay.id DESC LIMIT 300`).all(...args));
});

admin.post('/payments/cash', h(async (req, res) => {
  const { planId, phone } = req.body || {};
  const v = billing.cashSale(planId, phone ? String(phone).trim() : null);
  log('info', `Cash sale by ${req.admin.username}: voucher ${v.code}`);
  res.json({ voucher: v });
}));

admin.post('/payments/:ref/confirm', h(async (req, res) => {
  const p = billing.markPaid(req.params.ref, `manual:${req.admin.username}`);
  res.json({ payment: p });
}));

admin.post('/payments/:ref/fail', h(async (req, res) => {
  billing.markFailed(req.params.ref, `Marked failed by ${req.admin.username}`);
  res.json({ ok: true });
}));

admin.post('/payments/:ref/check', h(async (req, res) => {
  const p = await billing.checkPayment(String(req.params.ref), { force: true });
  if (!p) throw new Error('Payment not found');
  res.json({ status: p.status, reason: p.fail_reason });
}));

admin.post('/payments/test-provider', h(async (req, res) => {
  const key = String(req.body?.provider || getSettings().payment_provider);
  const provider = billing.providers[key];
  if (!provider?.test) return res.json({ info: 'Nothing to test for this option' });
  res.json({ info: await provider.test() });
}));

// ---- settings
admin.get('/settings', (req, res) => {
  const s = getSettings();
  for (const k of SECRET_KEYS) s[k] = s[k] ? '********' : '';
  const callback = s.mpesa_callback_url
    ? `${s.mpesa_callback_url.replace(/\/+$/, '')}/api/payments/callback/mpesa?t=${s.mpesa_callback_token}` : '';
  delete s.mpesa_callback_token;
  res.json({
    ...s,
    mpesa_full_callback: callback,
    providers: Object.entries(billing.providers).map(([key, p]) => ({ key, label: p.label })),
  });
});

admin.put('/settings', h(async (req, res) => {
  const body = { ...(req.body || {}) };
  for (const k of SECRET_KEYS) if (body[k] === '********') delete body[k];
  delete body.mpesa_callback_token;
  if (body.mpesa_callback_url && !/^https:\/\/[^\s/]+/i.test(body.mpesa_callback_url)) {
    throw new Error('M-Pesa callback URL must start with https:// (Safaricom only calls HTTPS addresses)');
  }
  if (body.router_mode && !['simulation', 'mikrotik'].includes(body.router_mode)) throw new Error('Bad router mode');
  if (body.router_login_hosts != null) {
    const hosts = String(body.router_login_hosts).split(',').map(x => x.trim().toLowerCase()).filter(Boolean);
    const bad = hosts.find(x => !/^[a-z0-9.-]+(:\d+)?$/.test(x));
    if (bad) throw new Error(`"${bad}" is not a host name. Use names like hotspot.lan, separated by commas.`);
    body.router_login_hosts = hosts.join(', ');
  }
  setSettings(body);
  log('info', `Settings updated by ${req.admin.username}`);
  res.json({ ok: true });
}));

admin.post('/router/test', h(async (req, res) => {
  res.json(await router.testConnection());
}));

admin.post('/router/sync-profiles', h(async (req, res) => {
  const plans = db.prepare('SELECT * FROM plans').all();
  for (const p of plans) await router.syncProfile(p);
  res.json({ ok: true, count: plans.length });
}));

admin.get('/logs', (req, res) => {
  res.json(db.prepare('SELECT * FROM logs ORDER BY id DESC LIMIT 300').all());
});

app.use('/api/admin', admin);
app.use('/api', (req, res) => res.status(404).json({ error: 'Not found' }));

// ================================================================ static pages

const pub = fileURLToPath(new URL('../public', import.meta.url));
app.use('/portal', express.static(path.join(pub, 'portal')));
app.use('/admin', express.static(path.join(pub, 'admin')));
app.get('/', (req, res) => res.redirect('/portal/' + (req.url.includes('?') ? req.url.slice(req.url.indexOf('?')) : '')));

function cleanMac(mac) {
  const m = String(mac || '').toUpperCase().trim();
  return /^([0-9A-F]{2}[:-]){5}[0-9A-F]{2}$/.test(m) ? m.replace(/-/g, ':') : null;
}

// ================================================================ background jobs

export function startBackgroundJobs() {
  const timers = [
    setInterval(billing.runExpiryJob, 30_000),
    setInterval(() => billing.sweepPendingPayments().catch(e => log('error', `Payment sweep: ${e.message}`)), 60_000),
  ];
  billing.runExpiryJob();
  return () => timers.forEach(clearInterval);
}

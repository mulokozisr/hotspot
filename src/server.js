import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { join, dirname, extname } from 'node:path';
import { loadConfig } from './config.js';
import { openDatabase } from './db.js';
import { createAuth } from './auth.js';
import { createHotspot, UserError } from './hotspot.js';
import { createRouterGateway } from './gateway.js';
import { createRateLimiter } from './security.js';
import { views } from './views.js';

const PUBLIC_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'public');
const STATIC = { '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.svg': 'image/svg+xml' };
const PORTAL_PARAMS = ['mac', 'ip', 'identity', 'link-login-only', 'link-orig', 'chap-id'];

const ADMIN_CSP = "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; form-action 'self'; frame-ancestors 'none'; base-uri 'none'";
// The portal posts the voucher to the router's own login page, which is on the hotspot network.
const PORTAL_CSP = "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; form-action 'self' http: https:; frame-ancestors 'none'; base-uri 'none'";

const isPrivateIPv4 = (host) => {
  const parts = host.split('.').map(Number);
  if (parts.length !== 4 || parts.some((p) => !Number.isInteger(p) || p < 0 || p > 255)) return false;
  const [a, b] = parts;
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);
};

// Only send voucher credentials to a router on the local network (or a host the operator listed).
export function safeLoginUrl(value, allowedHosts = []) {
  try {
    const url = new URL(String(value));
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return null;
    const host = url.hostname.toLowerCase();
    return isPrivateIPv4(host) || allowedHosts.includes(host) ? url.href : null;
  } catch {
    return null;
  }
}

async function readForm(req, limit = 64 * 1024) {
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw Object.assign(new Error('Request body too large'), { status: 413 });
    chunks.push(chunk);
  }
  return Object.fromEntries(new URLSearchParams(Buffer.concat(chunks).toString('utf8')));
}

export function createApp({ config, db, gateway = createRouterGateway(), now = () => new Date() }) {
  const auth = createAuth({ db, secureCookies: config.secureCookies, now });
  const hotspot = createHotspot({ db, gateway, secretKey: config.secretKey, now });
  const loginLimiter = createRateLimiter({ limit: 10, windowMs: 15 * 60_000 });
  const portalLimiter = createRateLimiter({ limit: 15, windowMs: 15 * 60_000 });
  const brand = config.brandName, currency = config.currency;

  function send(res, status, body, { type = 'text/html; charset=utf-8', csp = ADMIN_CSP, headers = {} } = {}) {
    res.writeHead(status, {
      'content-type': type, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'x-frame-options': 'DENY',
      'referrer-policy': 'same-origin', 'content-security-policy': csp, ...headers,
    });
    res.end(body);
  }
  const redirect = (res, location, headers = {}) => { res.writeHead(303, { location, 'cache-control': 'no-store', ...headers }); res.end(); };
  const withFlash = (path, kind, message) => `${path}${path.includes('?') ? '&' : '?'}${kind}=${encodeURIComponent(message)}`;
  const flashFrom = (url) => ({ notice: url.searchParams.get('notice'), error: url.searchParams.get('error') });
  const clientIp = (req) => req.socket.remoteAddress ?? 'unknown';

  // Cross-site request protection for admin form posts (on top of SameSite=Strict cookies).
  function sameOrigin(req) {
    const source = req.headers.origin ?? req.headers.referer;
    if (!source) return false;
    try { return new URL(source).host === req.headers.host; } catch { return false; }
  }

  async function handlePortal(req, res, url) {
    const options = { csp: PORTAL_CSP };
    const packages = db.prepare('SELECT name, price, data_limit_mb FROM packages WHERE active=1 ORDER BY price').all();
    if (req.method === 'GET') {
      const params = Object.fromEntries(PORTAL_PARAMS.filter((k) => url.searchParams.has(k)).map((k) => [k, url.searchParams.get(k).slice(0, 2000)]));
      return send(res, 200, views.portal({ brand, packages, currency, error: url.searchParams.get('error'), params }), options);
    }
    if (req.method !== 'POST') return send(res, 405, 'Method not allowed', { type: 'text/plain' });
    const form = await readForm(req);
    const params = Object.fromEntries(PORTAL_PARAMS.filter((k) => form[k]).map((k) => [k, String(form[k]).slice(0, 2000)]));
    const key = `${clientIp(req)}|${form.mac ?? ''}`;
    if (!portalLimiter.hit(key, now().getTime()))
      return send(res, 429, views.portal({ brand, packages, currency, params, error: 'Too many attempts. Please wait 15 minutes and try again.' }), options);
    try {
      const result = await hotspot.redeem({ code: form.code, mac: form.mac, identity: form.identity });
      portalLimiter.reset(key);
      const loginUrl = safeLoginUrl(form['link-login-only'], config.loginHosts);
      if (!loginUrl) return send(res, 200, views.portalDone({ brand, error: null }), options);
      return send(res, 200, views.portalLogin({ brand, loginUrl, dst: form['link-orig'], ...result }), options);
    } catch (error) {
      if (!(error instanceof UserError)) throw error;
      return send(res, 200, views.portal({ brand, packages, currency, params, error: error.message }), options);
    }
  }

  async function handleAdmin(req, res, url, admin) {
    const path = url.pathname;
    const post = req.method === 'POST';
    const form = post ? await readForm(req) : {};
    let match;

    if (!post && path === '/admin') return send(res, 200, views.dashboard({ brand, admin, currency, data: hotspot.dashboard() }));

    if (path === '/admin/packages') {
      if (!post) return send(res, 200, views.packages({ brand, admin, currency, packages: hotspot.listPackages(), flash: flashFrom(url) }));
      hotspot.createPackage(form);
      return redirect(res, withFlash('/admin/packages', 'notice', 'Package created.'));
    }
    if (post && (match = path.match(/^\/admin\/packages\/(\d+)\/(activate|deactivate)$/))) {
      hotspot.setPackageActive(Number(match[1]), match[2] === 'activate');
      return redirect(res, '/admin/packages');
    }

    if (!post && path === '/admin/vouchers') {
      const filter = { status: url.searchParams.get('status') ?? '', q: url.searchParams.get('q') ?? '' };
      return send(res, 200, views.vouchers({ brand, admin, filter, flash: flashFrom(url), packages: hotspot.listPackages(),
        batches: hotspot.listBatches(), vouchers: hotspot.listVouchers(filter) }));
    }
    if (post && path === '/admin/batches') {
      const id = hotspot.createBatch({ packageId: form.package_id, quantity: form.quantity, note: form.note, adminId: admin.id });
      return redirect(res, withFlash('/admin/vouchers', 'notice', `Batch ${id} created. Use Print to make the tickets.`));
    }
    if (!post && (match = path.match(/^\/admin\/batches\/(\d+)\/(print|csv)$/))) {
      const batch = hotspot.getBatch(Number(match[1]));
      if (!batch) return send(res, 404, views.notFound({ brand }));
      const vouchers = hotspot.batchVouchers(batch.id);
      if (match[2] === 'print') return send(res, 200, views.batchPrint({ brand, batch, vouchers, currency }));
      const csv = ['code,package,price,status', ...vouchers.map((v) => `${v.code},"${batch.package_name.replace(/"/g, '""')}",${batch.price},${v.status}`)].join('\n');
      return send(res, 200, `${csv}\n`, { type: 'text/csv; charset=utf-8', headers: { 'content-disposition': `attachment; filename="batch-${batch.id}.csv"` } });
    }
    if (post && (match = path.match(/^\/admin\/vouchers\/(\d+)\/disable$/))) {
      const { routerError } = await hotspot.disableVoucher(Number(match[1]));
      return redirect(res, routerError
        ? withFlash('/admin/vouchers', 'error', `Voucher disabled, but the router could not be updated: ${routerError}. It will stop at its time limit.`)
        : withFlash('/admin/vouchers', 'notice', 'Voucher disabled.'));
    }

    if (!post && path === '/admin/routers') {
      let sessions = null, flash = flashFrom(url);
      const sessionsId = Number(url.searchParams.get('sessions'));
      if (sessionsId) {
        const router = hotspot.listRouters().find((r) => r.id === sessionsId);
        try { if (router) sessions = { router: router.name, rows: await hotspot.activeSessions(sessionsId) }; }
        catch (error) { flash = { error: `Could not reach ${router.name}: ${error.message}` }; }
      }
      return send(res, 200, views.routers({ brand, admin, routers: hotspot.listRouters(), sessions, flash, canStoreSecrets: Boolean(config.secretKey) }));
    }
    if (post && path === '/admin/routers') {
      if (!config.secretKey) throw new UserError('Set HOTSPOT_SECRET_KEY on the server before adding routers.');
      hotspot.addRouter(form);
      return redirect(res, withFlash('/admin/routers', 'notice', 'Router added. Press Test to check the connection.'));
    }
    if (post && (match = path.match(/^\/admin\/routers\/(\d+)\/(test|activate|deactivate|delete)$/))) {
      const id = Number(match[1]);
      if (match[2] === 'test') {
        try {
          const identity = await hotspot.testRouter(id);
          return redirect(res, withFlash('/admin/routers', 'notice', `Connected. Router identity: ${identity || '(none)'}.`));
        } catch (error) {
          return redirect(res, withFlash('/admin/routers', 'error', `Connection failed: ${error.message}`));
        }
      }
      if (match[2] === 'delete') hotspot.deleteRouter(id);
      else hotspot.setRouterActive(id, match[2] === 'activate');
      return redirect(res, '/admin/routers');
    }
    return send(res, 404, views.notFound({ brand }));
  }

  return async function handler(req, res) {
    const url = new URL(req.url, 'http://localhost');
    try {
      if (url.pathname === '/healthz') return send(res, 200, '{"status":"ok"}', { type: 'application/json' });
      if (url.pathname === '/') return redirect(res, `/portal${url.search}`);
      if (url.pathname.startsWith('/static/')) {
        const name = url.pathname.slice('/static/'.length);
        if (!/^[a-z0-9-]+\.(css|js|svg)$/.test(name)) return send(res, 404, 'Not found', { type: 'text/plain' });
        try {
          const body = await readFile(join(PUBLIC_DIR, name));
          res.writeHead(200, { 'content-type': STATIC[extname(name)], 'cache-control': 'public, max-age=3600', 'x-content-type-options': 'nosniff' });
          return res.end(body);
        } catch { return send(res, 404, 'Not found', { type: 'text/plain' }); }
      }
      if (url.pathname === '/portal') return await handlePortal(req, res, url);

      if (url.pathname === '/admin/login') {
        const needsSetup = auth.adminCount() === 0;
        if (req.method === 'GET') return send(res, 200, views.login({ brand, needsSetup, error: url.searchParams.get('error') }));
        if (!sameOrigin(req)) return send(res, 403, 'Invalid request origin', { type: 'text/plain' });
        const form = await readForm(req);
        if (!loginLimiter.hit(clientIp(req), now().getTime())) return send(res, 429, views.login({ brand, error: 'Too many attempts. Try again in 15 minutes.' }));
        const session = await auth.login(form.username, form.password);
        if (!session) return send(res, 401, views.login({ brand, error: 'Wrong username or password.' }));
        return redirect(res, '/admin', { 'set-cookie': auth.sessionCookie(session.token) });
      }

      if (url.pathname === '/admin' || url.pathname.startsWith('/admin/')) {
        const admin = auth.sessionFromCookie(req.headers.cookie);
        if (req.method === 'POST' && !sameOrigin(req)) return send(res, 403, 'Invalid request origin', { type: 'text/plain' });
        if (url.pathname === '/admin/logout' && req.method === 'POST') {
          auth.logout(admin?.token);
          return redirect(res, '/admin/login', { 'set-cookie': auth.clearCookie() });
        }
        if (!admin) return redirect(res, '/admin/login');
        try {
          return await handleAdmin(req, res, url, admin);
        } catch (error) {
          if (!(error instanceof UserError)) throw error;
          const back = req.headers.referer ? new URL(req.headers.referer).pathname : '/admin';
          return redirect(res, withFlash(back.startsWith('/admin') ? back : '/admin', 'error', error.message));
        }
      }
      return send(res, 404, views.notFound({ brand }));
    } catch (error) {
      if (error.status === 413) return send(res, 413, 'Request too large', { type: 'text/plain' });
      console.error('Request failed:', req.method, url.pathname, error);
      if (!res.headersSent) send(res, 500, 'Something went wrong. Please try again.', { type: 'text/plain' });
      else res.end();
    }
  };
}

export function startServer(config = loadConfig()) {
  const db = openDatabase(config.database);
  const gateway = createRouterGateway();
  const handler = createApp({ config, db, gateway });
  const server = createServer(handler);
  server.requestTimeout = 30_000;
  server.headersTimeout = 15_000;

  const hotspot = createHotspot({ db, gateway, secretKey: config.secretKey });
  let running = false;
  const timer = setInterval(async () => {
    if (running) return;
    running = true;
    try {
      const { expired, failed } = await hotspot.expireDue();
      if (expired || failed) console.log(`Expiry: ${expired} voucher(s) expired, ${failed} waiting for an unreachable router`);
    } catch (error) {
      console.error('Expiry run failed:', error);
    } finally {
      running = false;
    }
  }, config.expiryIntervalMs);
  timer.unref();

  server.listen(config.port, config.host, () => console.log(`Hotspot listening on http://${config.host}:${config.port}`));
  const stop = () => { clearInterval(timer); server.close(() => { db.close(); process.exit(0); }); };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
  return server;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) startServer();

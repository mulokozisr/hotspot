import './setup.js';
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

// A stand-in for Safaricom's Daraja API
const stk = [];
const daraja = http.createServer((req, res) => {
  let body = '';
  req.on('data', c => body += c);
  req.on('end', () => {
    res.setHeader('Content-Type', 'application/json');
    if (req.url.startsWith('/oauth/v1/generate')) return res.end(JSON.stringify({ access_token: 'tok', expires_in: '3599' }));
    if (req.url === '/mpesa/stkpush/v1/processrequest') {
      stk.push(JSON.parse(body));
      return res.end(JSON.stringify({ ResponseCode: '0', CheckoutRequestID: `ws_CO_${stk.length}`, MerchantRequestID: 'm1', CustomerMessage: 'ok' }));
    }
    if (req.url === '/mpesa/stkpushquery/v1/query') return res.end(JSON.stringify({ ResponseCode: '0' }));
    res.statusCode = 404; res.end('{}');
  });
});

let base, server, db, setSettings, getSettings;
let cookie = '';

async function call(method, path, body, headers = {}) {
  const res = await fetch(base + path, {
    method,
    headers: { 'Content-Type': 'application/json', Cookie: cookie, ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let data; try { data = JSON.parse(text); } catch { data = text; }
  return { status: res.status, data, headers: res.headers };
}

before(async () => {
  await new Promise(r => daraja.listen(0, '127.0.0.1', r));
  process.env.MPESA_BASE_URL = `http://127.0.0.1:${daraja.address().port}`;
  ({ db, setSettings, getSettings } = await import('../src/db.js'));
  const { app } = await import('../src/app.js');
  (await import('../src/auth.js')).ensureAdmin();
  server = await new Promise(r => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => { server?.close(); daraja.close(); });

test('pages send security headers', async () => {
  const res = await fetch(base + '/portal/');
  assert.equal(res.status, 200);
  const csp = res.headers.get('content-security-policy');
  assert.match(csp, /script-src 'self'/);
  assert.doesNotMatch(csp, /script-src[^;]*unsafe-inline/);
  assert.equal(res.headers.get('x-frame-options'), 'DENY');
  assert.equal(res.headers.get('x-powered-by'), null);
  assert.doesNotMatch(await res.text(), /<script>(?!<\/script>)/, 'no inline scripts');
});

test('admin login, wrong password and protected routes', async () => {
  assert.equal((await call('GET', '/api/admin/stats')).status, 401);
  assert.equal((await call('POST', '/api/admin/login', { username: 'admin', password: 'wrong' })).status, 401);
  const r = await call('POST', '/api/admin/login', { username: 'admin', password: 'test-password-123' });
  assert.equal(r.status, 200);
  const set = r.headers.get('set-cookie');
  assert.match(set, /HttpOnly/); assert.match(set, /SameSite=Strict/);
  cookie = set.split(';')[0];
  const token = cookie.split('=')[1];
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM admin_sessions WHERE token = ?').get(token).n, 0, 'raw token is not stored');
  assert.equal((await call('GET', '/api/admin/stats')).status, 200);
});

test('admin changes from another site are blocked', async () => {
  const r = await call('POST', '/api/admin/vouchers/generate', { planId: 1, count: 1 }, { Origin: 'https://evil.example' });
  assert.equal(r.status, 403);
  const ok = await call('POST', '/api/admin/vouchers/generate', { planId: 1, count: 1 }, { Origin: base });
  assert.equal(ok.status, 200);
});

test('secrets are masked in settings and kept when the mask is sent back', async () => {
  assert.equal((await call('PUT', '/api/admin/settings', { router_pass: 'pw-1', router_login_hosts: 'Hotspot.LAN, wifi.local' })).status, 200);
  const s = (await call('GET', '/api/admin/settings')).data;
  assert.equal(s.router_pass, '********');
  assert.equal(s.mpesa_callback_token, undefined);
  assert.equal(s.router_login_hosts, 'hotspot.lan, wifi.local');
  await call('PUT', '/api/admin/settings', { router_pass: '********' });
  assert.equal(getSettings().router_pass, 'pw-1');
  assert.equal((await call('PUT', '/api/admin/settings', { router_login_hosts: 'http://x/' })).status, 400);
  assert.deepEqual((await call('GET', '/api/portal/info')).data.loginHosts, ['hotspot.lan', 'wifi.local']);
});

test('voucher CSV export', async () => {
  const gen = await call('POST', '/api/admin/vouchers/generate', { planId: 1, count: 3, batch: 'CSV-TEST' });
  const res = await fetch(base + '/api/admin/vouchers.csv?batch=CSV-TEST', { headers: { Cookie: cookie } });
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /text\/csv/);
  assert.match(res.headers.get('content-disposition'), /vouchers-CSV-TEST\.csv/);
  const lines = (await res.text()).replace(/^\uFEFF/, '').trim().split('\r\n');
  assert.equal(lines[0], 'code,plan,price,status,batch,source,created,activated,expires,mac,phone');
  assert.equal(lines.length, 4);
  for (const v of gen.data.vouchers) assert.ok(lines.some(l => l.startsWith(v.code + ',')));
  assert.equal((await fetch(base + '/api/admin/vouchers.csv')).status, 401, 'needs login');
});

test('portal voucher login with device lock', async () => {
  const code = (await call('POST', '/api/admin/vouchers/generate', { planId: 1, count: 1 })).data.vouchers[0].code;
  const a = await call('POST', '/api/portal/activate', { code, mac: 'aa-bb-cc-dd-ee-01' });
  assert.equal(a.status, 200);
  const b = await call('POST', '/api/portal/activate', { code, mac: 'AA:BB:CC:DD:EE:02' });
  assert.equal(b.status, 400);
  assert.match(b.data.error, /another device/);
});

test('M-Pesa STK push: paid callback issues a voucher, forged and underpaid callbacks do not', async () => {
  setSettings({ payment_provider: 'mpesa', mpesa_env: 'sandbox', mpesa_consumer_key: 'k', mpesa_consumer_secret: 's', mpesa_callback_url: 'https://example.test' });
  const token = getSettings().mpesa_callback_token;
  const plan = db.prepare('SELECT * FROM plans WHERE id = 1').get();

  assert.equal((await call('POST', '/api/portal/purchase', { planId: 1, phone: '12345' })).status, 400);
  const p = await call('POST', '/api/portal/purchase', { planId: 1, phone: '0712345678' });
  assert.equal(p.status, 200, JSON.stringify(p.data));
  const sent = stk.at(-1);
  assert.equal(sent.PhoneNumber, '254712345678');
  assert.equal(Number(sent.Amount), Math.ceil(plan.price));
  assert.match(sent.CallBackURL, new RegExp(`^https://example\\.test/api/payments/callback/mpesa\\?t=${token}$`));
  assert.match(sent.Timestamp, /^\d{14}$/);

  const checkout = db.prepare('SELECT provider_ref FROM payments WHERE ref = ?').get(p.data.ref).provider_ref;
  const cb = (amount, t = token) => call('POST', `/api/payments/callback/mpesa?t=${t}`, { Body: { stkCallback: {
    MerchantRequestID: 'm1', CheckoutRequestID: checkout, ResultCode: 0, ResultDesc: 'ok',
    CallbackMetadata: { Item: [{ Name: 'Amount', Value: amount }, { Name: 'MpesaReceiptNumber', Value: 'TST123' }] } } } });

  assert.equal((await cb(plan.price, 'forged')).status, 403);
  assert.equal((await call('GET', `/api/portal/payment/${p.data.ref}`)).data.status, 'pending');
  assert.equal((await cb(plan.price)).status, 200);
  const done = (await call('GET', `/api/portal/payment/${p.data.ref}`)).data;
  assert.equal(done.status, 'paid');
  assert.match(done.code, /^[A-Z2-9]{8}$/);

  const p2 = await call('POST', '/api/portal/purchase', { planId: 1, phone: '0712345678' });
  const checkout2 = db.prepare('SELECT provider_ref FROM payments WHERE ref = ?').get(p2.data.ref).provider_ref;
  await call('POST', `/api/payments/callback/mpesa?t=${token}`, { Body: { stkCallback: {
    CheckoutRequestID: checkout2, ResultCode: 0, ResultDesc: 'ok',
    CallbackMetadata: { Item: [{ Name: 'Amount', Value: 1 }, { Name: 'MpesaReceiptNumber', Value: 'TST124' }] } } } });
  const under = (await call('GET', `/api/portal/payment/${p2.data.ref}`)).data;
  assert.equal(under.status, 'failed');
  assert.equal(under.code, undefined);
});

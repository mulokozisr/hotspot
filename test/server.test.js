import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { openDatabase } from '../src/db.js';
import { createAuth } from '../src/auth.js';
import { createApp, safeLoginUrl } from '../src/server.js';
import { encryptSecret } from '../src/security.js';

const config = { brandName: 'Test Wi-Fi', currency: 'TZS', secretKey: 'b'.repeat(64), secureCookies: false, loginHosts: [] };
const gateway = { async ensureUser() {}, async removeUser() {}, async test() { return { identity: 'R1' }; }, async activeSessions() { return []; } };

async function start() {
  const db = openDatabase(':memory:');
  await createAuth({ db, secureCookies: false }).createAdmin('owner', 'correct horse battery');
  const server = createServer(createApp({ config, db, gateway }));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const request = (path, { form, cookie, origin = base, method } = {}) => fetch(base + path, {
    method: method ?? (form ? 'POST' : 'GET'), redirect: 'manual',
    headers: { ...(form ? { 'content-type': 'application/x-www-form-urlencoded', origin } : {}), ...(cookie ? { cookie } : {}) },
    body: form ? new URLSearchParams(form) : undefined,
  });
  return { db, server, base, request };
}

test('login URLs are limited to the local network', () => {
  assert.equal(safeLoginUrl('http://10.5.50.1/login'), 'http://10.5.50.1/login');
  assert.equal(safeLoginUrl('http://192.168.88.1/login'), 'http://192.168.88.1/login');
  assert.equal(safeLoginUrl('https://evil.example/login'), null);
  assert.equal(safeLoginUrl('http://hotspot.local/login', ['hotspot.local']), 'http://hotspot.local/login');
  assert.equal(safeLoginUrl('javascript:alert(1)'), null);
  assert.equal(safeLoginUrl('http://user:pw@10.0.0.1/'), null);
});

test('admin pages need a session; sign-in rejects cross-site posts', async () => {
  const { server, request } = await start();
  try {
    assert.equal((await request('/admin')).headers.get('location'), '/admin/login');
    // Browsers only send a real Origin on form posts if the referrer policy allows it.
    assert.equal((await request('/admin/login')).headers.get('referrer-policy'), 'same-origin');
    assert.equal((await request('/admin/login', { form: { username: 'owner', password: 'correct horse battery' }, origin: 'https://evil.example' })).status, 403);
    assert.equal((await request('/admin/login', { form: { username: 'owner', password: 'wrong password!' } })).status, 401);
    const login = await request('/admin/login', { form: { username: 'owner', password: 'correct horse battery' } });
    assert.equal(login.status, 303);
    assert.match(login.headers.get('set-cookie'), /HttpOnly; SameSite=Strict/);
    const cookie = login.headers.get('set-cookie').split(';')[0];
    assert.equal((await request('/admin', { cookie })).status, 200);
    const created = await request('/admin/packages', { cookie, form: { name: '1 Hour', price: '500', duration_minutes: '60', shared_users: '1' } });
    assert.match(created.headers.get('location'), /notice=Package/);
    assert.equal((await request('/admin/packages', { cookie, form: { name: 'X', price: '1', duration_minutes: '1' }, origin: 'https://evil.example' })).status, 403);
  } finally {
    server.close();
  }
});

test('the portal redeems a voucher and hands it to the router login page', async () => {
  const { db, server, request } = await start();
  try {
    db.prepare("INSERT INTO packages(name, price, duration_minutes) VALUES ('1 Hour', 500, 60)").run();
    db.prepare('INSERT INTO voucher_batches(package_id, quantity) VALUES (1, 1)').run();
    db.prepare("INSERT INTO vouchers(code, batch_id, package_id) VALUES ('ABCD2345', 1, 1)").run();

    const page = await (await request('/portal?mac=AA:BB:CC:DD:EE:FF&link-login-only=http%3A%2F%2F10.5.50.1%2Flogin')).text();
    assert.match(page, /name="link-login-only" value="http:\/\/10.5.50.1\/login"/);
    assert.match(page, /TZS 500/);

    const bad = await (await request('/portal', { form: { code: 'NOPE1234', 'link-login-only': 'http://10.5.50.1/login' } })).text();
    assert.match(bad, /not valid/);

    // With no router set up the voucher is refused and stays unused.
    const noRouter = await (await request('/portal', { form: { code: 'ABCD2345', mac: 'AA:BB:CC:DD:EE:FF', 'link-login-only': 'http://10.5.50.1/login' } })).text();
    assert.match(noRouter, /not set up yet/);
    assert.equal(db.prepare("SELECT status FROM vouchers WHERE code='ABCD2345'").get().status, 'unused');
    db.prepare("INSERT INTO routers(name, host, api_username, api_password_enc) VALUES ('Shop A', '10.0.0.1', 'api', ?)").run(encryptSecret('pw', config.secretKey));

    const ok = await (await request('/portal', { form: { code: 'abcd-2345', mac: 'AA:BB:CC:DD:EE:FF', 'link-login-only': 'http://10.5.50.1/login', 'link-orig': 'http://example.com/' } })).text();
    assert.match(ok, /action="http:\/\/10.5.50.1\/login"/);
    assert.match(ok, /name="username" value="ABCD2345"/);
    assert.match(ok, /name="dst" value="http:\/\/example.com\/"/);

    // A login URL off the local network never receives the code.
    const phish = await (await request('/portal', { form: { code: 'ABCD2345', mac: 'AA:BB:CC:DD:EE:FF', 'link-login-only': 'https://evil.example/' } })).text();
    assert.doesNotMatch(phish, /evil\.example/);
    assert.doesNotMatch(phish, /ABCD2345/);
  } finally {
    server.close();
  }
});

test('page output escapes user-controlled text', async () => {
  const { server, request } = await start();
  try {
    const page = await (await request('/portal?error=%3Cscript%3Ealert(1)%3C%2Fscript%3E&mac=%22%3E%3Cb%3E')).text();
    assert.doesNotMatch(page, /<script>alert/);
    assert.doesNotMatch(page, /"><b>/);
  } finally {
    server.close();
  }
});

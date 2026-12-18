import './setup.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { db, getSettings, setSettings, encryptSecret, decryptSecret } from '../src/db.js';
import { isAllowedLoginUrl, isPrivateAddress } from '../public/portal/loginhost.js';
import { csvCell } from '../src/app.js';
import { normalizePhone } from '../src/mpesa.js';

test('router and M-Pesa passwords are encrypted in the database', () => {
  setSettings({ router_pass: 'router-secret', mpesa_passkey: 'pk-secret', mpesa_consumer_secret: 'cs-secret' });
  const raw = Object.fromEntries(db.prepare("SELECT key, value FROM settings WHERE key IN ('router_pass','mpesa_passkey','mpesa_consumer_secret')").all().map(r => [r.key, r.value]));
  for (const v of Object.values(raw)) {
    assert.match(v, /^enc:v1:/);
    assert.doesNotMatch(v, /secret/);
  }
  const s = getSettings();
  assert.equal(s.router_pass, 'router-secret');
  assert.equal(s.mpesa_passkey, 'pk-secret');
  assert.equal(s.mpesa_consumer_secret, 'cs-secret');
});

test('encryption uses a fresh IV and detects tampering', () => {
  const a = encryptSecret('same'), b = encryptSecret('same');
  assert.notEqual(a, b);
  assert.equal(decryptSecret(a), 'same');
  const parts = a.split(':');
  parts[4] = Buffer.from('tampered').toString('base64');
  const err = console.error; console.error = () => {};
  try { assert.equal(decryptSecret(parts.join(':')), ''); } finally { console.error = err; }
  assert.equal(decryptSecret('plain-old-value'), 'plain-old-value');
});

test('portal only sends codes to private router addresses or listed hosts', () => {
  for (const ok of ['http://10.5.50.1/login', 'http://192.168.88.1/login', 'https://172.20.0.1/login', 'http://100.64.0.1/login', 'http://[fd00::1]/login']) {
    assert.equal(isAllowedLoginUrl(ok), true, ok);
  }
  for (const bad of ['http://evil.example/login', 'http://8.8.8.8/login', 'javascript:alert(1)', 'http://172.32.0.1/', 'http://10.0.0.1@evil.example/', 'http://user:pw@10.0.0.1/', 'not a url', '']) {
    assert.equal(isAllowedLoginUrl(bad), false, bad);
  }
  assert.equal(isAllowedLoginUrl('http://hotspot.lan/login'), false);
  assert.equal(isAllowedLoginUrl('http://hotspot.lan/login', ['hotspot.lan']), true);
  assert.equal(isPrivateAddress('192.168.1.300'), false);
});

test('CSV cells are quoted and cannot run as spreadsheet formulas', () => {
  assert.equal(csvCell('ABCD2345'), 'ABCD2345');
  assert.equal(csvCell('a,b'), '"a,b"');
  assert.equal(csvCell('say "hi"'), '"say ""hi"""');
  assert.equal(csvCell('=HYPERLINK("x")'), `"'=HYPERLINK(""x"")"`);
  assert.equal(csvCell('+1'), "'+1");
  assert.equal(csvCell(null), '');
});

test('M-Pesa phone numbers are normalised', () => {
  assert.equal(normalizePhone('0712 345 678'), '254712345678');
  assert.equal(normalizePhone('+254 112 345 678'), '254112345678');
  assert.equal(normalizePhone('254712345678'), '254712345678');
  assert.equal(normalizePhone('12345'), null);
});

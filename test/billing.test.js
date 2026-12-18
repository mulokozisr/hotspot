import './setup.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { db, setSettings } from '../src/db.js';
import * as billing from '../src/billing.js';
import { rosTime } from '../src/router.js';

const planId = (devices) => Number(db.prepare(`INSERT INTO plans (name, price, duration_minutes, data_limit_mb, rate_limit, shared_users, created_at)
  VALUES ('Test', 10, 60, 0, '1M/1M', ?, ?)`).run(devices, Date.now()).lastInsertRowid);
const newCode = (pid) => billing.createVouchers(pid, 1).vouchers[0].code;
const MAC_A = 'AA:BB:CC:DD:EE:01', MAC_B = 'AA:BB:CC:DD:EE:02';

setSettings({ router_mode: 'simulation', payment_provider: 'demo' });

test('codes use only unambiguous characters', () => {
  const { vouchers } = billing.createVouchers(planId(1), 200);
  for (const v of vouchers) assert.match(v.code, /^[A-HJ-NP-Z2-9]{8}$/);
  assert.equal(new Set(vouchers.map(v => v.code)).size, 200);
});

test('first use starts the clock; the code works in lower case with dashes', async () => {
  const code = newCode(planId(1));
  const lower = code.toLowerCase().replace(/(....)/, '$1-');
  const before = Date.now();
  const r = await billing.activateVoucher(lower, { mac: MAC_A });
  assert.equal(r.ok, true);
  assert.equal(r.username, code);
  assert.ok(r.expiresAt >= before + 60 * 60_000 && r.expiresAt <= Date.now() + 60 * 60_000);
  const again = await billing.activateVoucher(code, { mac: MAC_A });
  assert.equal(again.ok, true);
  assert.equal(again.expiresAt, r.expiresAt, 're-login does not restart the clock');
});

test('a one-device voucher is locked to the first phone', async () => {
  const code = newCode(planId(1));
  assert.equal((await billing.activateVoucher(code, { mac: MAC_A })).ok, true);
  const other = await billing.activateVoucher(code, { mac: MAC_B });
  assert.equal(other.ok, false);
  assert.match(other.error, /another device/);
});

test('a multi-device voucher works on several phones', async () => {
  const code = newCode(planId(3));
  assert.equal((await billing.activateVoucher(code, { mac: MAC_A })).ok, true);
  assert.equal((await billing.activateVoucher(code, { mac: MAC_B })).ok, true);
});

test('expired, disabled and unknown codes are refused', async () => {
  const pid = planId(1);
  const expired = newCode(pid);
  await billing.activateVoucher(expired, { mac: MAC_A });
  db.prepare('UPDATE vouchers SET expires_at = ? WHERE code = ?').run(Date.now() - 1000, expired);
  await billing.runExpiryJob();
  assert.equal(db.prepare('SELECT status FROM vouchers WHERE code = ?').get(expired).status, 'expired');
  assert.match((await billing.activateVoucher(expired)).error, /expired/);

  const disabled = newCode(pid);
  const id = db.prepare('SELECT id FROM vouchers WHERE code = ?').get(disabled).id;
  await billing.disableVoucher(id);
  assert.match((await billing.activateVoucher(disabled)).error, /disabled/);

  assert.match((await billing.activateVoucher('NOPE1234')).error, /Invalid/);
});

test('if the router fails, the voucher stays unused', async () => {
  setSettings({ router_mode: 'mikrotik', router_host: '127.0.0.1:1' });
  try {
    const code = newCode(planId(1));
    const r = await billing.activateVoucher(code, { mac: MAC_A });
    assert.equal(r.ok, false);
    const v = db.prepare('SELECT status, mac, expires_at FROM vouchers WHERE code = ?').get(code);
    assert.deepEqual({ ...v }, { status: 'unused', mac: null, expires_at: null });
  } finally {
    setSettings({ router_mode: 'simulation', router_host: '' });
  }
});

test('demo purchase issues a voucher once paid; cash sale is recorded as cash', async () => {
  const pid = planId(1);
  const p = await billing.startPurchase(pid, { phone: '0712345678', mac: MAC_A });
  assert.equal((await billing.checkPayment(p.ref)).status, 'pending');
  billing.markPaid(p.ref, 'DEMO');
  billing.markPaid(p.ref, 'DEMO'); // a repeated confirmation must not issue a second voucher
  const pay = db.prepare('SELECT * FROM payments WHERE ref = ?').get(p.ref);
  assert.equal(pay.status, 'paid');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM vouchers WHERE id = ?').get(pay.voucher_id).n, 1);
  assert.equal(db.prepare('SELECT source FROM vouchers WHERE id = ?').get(pay.voucher_id).source, 'purchase');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM payments WHERE voucher_id = ?').get(pay.voucher_id).n, 1);

  const v = billing.cashSale(pid, null);
  assert.equal(db.prepare('SELECT batch, source FROM vouchers WHERE code = ?').get(v.code).batch, 'cash');
});

test('RouterOS time format', () => {
  assert.equal(rosTime(60), '01:00:00');
  assert.equal(rosTime(1500), '1d01:00:00');
  assert.equal(rosTime(43200), '30d00:00:00');
});

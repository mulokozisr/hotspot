import test from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase } from '../src/db.js';
import { createHotspot, UserError } from '../src/hotspot.js';

const KEY = 'a'.repeat(64);

function setup() {
  let clock = new Date('2026-12-01T10:00:00Z');
  const calls = [];
  const gateway = {
    down: false,
    async ensureUser(router, voucher, pkg) { if (gateway.down) throw new Error('unreachable'); calls.push(['ensure', router.name, voucher.code, pkg.id, voucher.mac_address]); },
    async removeUser(router, code) { if (gateway.down) throw new Error('unreachable'); calls.push(['remove', router.name, code]); },
    async test() { return { identity: 'Shop-A' }; },
    async activeSessions() { return []; },
  };
  const db = openDatabase(':memory:');
  const hotspot = createHotspot({ db, gateway, secretKey: KEY, now: () => clock });
  const packageId = Number(hotspot.createPackage({ name: '1 Hour', price: 500, duration_minutes: 60, rate_limit: '2M/5M', shared_users: 1 }));
  const routerId = Number(hotspot.addRouter({ name: 'Shop A', identity: 'Shop-A', host: '10.0.0.1', api_username: 'api', api_password: 'pw' }));
  const batchId = hotspot.createBatch({ packageId, quantity: 5 });
  const codes = hotspot.batchVouchers(batchId).map((v) => v.code);
  return { db, hotspot, gateway, calls, codes, packageId, routerId, advance: (minutes) => { clock = new Date(clock.getTime() + minutes * 60_000); } };
}

test('a batch makes the requested number of unique, readable codes', () => {
  const { codes } = setup();
  assert.equal(codes.length, 5);
  assert.equal(new Set(codes).size, 5);
  for (const code of codes) assert.match(code, /^[A-HJKMNP-Z2-9]{8}$/);
});

test('package input is validated', () => {
  const { hotspot } = setup();
  assert.throws(() => hotspot.createPackage({ name: 'Bad', price: -1, duration_minutes: 60 }), UserError);
  assert.throws(() => hotspot.createPackage({ name: 'Bad', price: 1, duration_minutes: 60, rate_limit: 'fast' }), UserError);
  assert.throws(() => hotspot.createPackage({ name: '1 Hour', price: 1, duration_minutes: 60 }), /already exists/);
});

test('router passwords are encrypted at rest', () => {
  const { db } = setup();
  const row = db.prepare('SELECT api_password_enc FROM routers').get();
  assert.ok(row.api_password_enc.startsWith('v1:'));
  assert.ok(!row.api_password_enc.includes('pw'));
});

test('first use activates the voucher, binds the device and creates the router user', async () => {
  const { hotspot, calls, codes, db } = setup();
  const result = await hotspot.redeem({ code: codes[0].toLowerCase(), mac: 'aa-bb-cc-dd-ee-ff', identity: 'Shop-A' });
  assert.equal(result.username, codes[0]);
  assert.equal(result.expiresAt, '2026-12-01T11:00:00.000Z');
  const voucher = db.prepare('SELECT * FROM vouchers WHERE code=?').get(codes[0]);
  assert.equal(voucher.status, 'active');
  assert.equal(voucher.mac_address, 'AA:BB:CC:DD:EE:FF');
  assert.deepEqual(calls[0], ['ensure', 'Shop A', codes[0], voucher.package_id, 'AA:BB:CC:DD:EE:FF']);
});

test('the same device can sign in again; another device cannot', async () => {
  const { hotspot, codes } = setup();
  await hotspot.redeem({ code: codes[0], mac: 'AA:BB:CC:DD:EE:FF' });
  await hotspot.redeem({ code: codes[0], mac: 'AA:BB:CC:DD:EE:FF' });
  await assert.rejects(hotspot.redeem({ code: codes[0], mac: '11:22:33:44:55:66' }), /another device/);
});

test('unknown, expired and disabled vouchers are refused', async () => {
  const { hotspot, codes, advance, db } = setup();
  await assert.rejects(hotspot.redeem({ code: 'ZZZZZZZZ' }), /not valid/);
  await hotspot.redeem({ code: codes[0], mac: 'AA:BB:CC:DD:EE:FF' });
  advance(61);
  await assert.rejects(hotspot.redeem({ code: codes[0], mac: 'AA:BB:CC:DD:EE:FF' }), /expired/);
  const id = db.prepare('SELECT id FROM vouchers WHERE code=?').get(codes[1]).id;
  await hotspot.disableVoucher(id);
  await assert.rejects(hotspot.redeem({ code: codes[1] }), /disabled/);
});

test('a router outage does not use up the voucher', async () => {
  const { hotspot, gateway, codes, db } = setup();
  gateway.down = true;
  await assert.rejects(hotspot.redeem({ code: codes[0] }), /temporarily unavailable/);
  assert.equal(db.prepare('SELECT status FROM vouchers WHERE code=?').get(codes[0]).status, 'unused');
  assert.match(db.prepare('SELECT last_error FROM routers').get().last_error, /unreachable/);
  gateway.down = false;
  await hotspot.redeem({ code: codes[0] });
  assert.equal(db.prepare('SELECT status FROM vouchers WHERE code=?').get(codes[0]).status, 'active');
});

test('expiry removes the router user, and retries while the router is down', async () => {
  const { hotspot, gateway, calls, codes, advance, db } = setup();
  await hotspot.redeem({ code: codes[0] });
  advance(30);
  assert.deepEqual(await hotspot.expireDue(), { expired: 0, failed: 0 });
  advance(31);
  gateway.down = true;
  assert.deepEqual(await hotspot.expireDue(), { expired: 0, failed: 1 });
  assert.equal(db.prepare('SELECT status FROM vouchers WHERE code=?').get(codes[0]).status, 'active');
  gateway.down = false;
  assert.deepEqual(await hotspot.expireDue(), { expired: 1, failed: 0 });
  assert.deepEqual(calls.at(-1), ['remove', 'Shop A', codes[0]]);
  assert.equal(db.prepare('SELECT status FROM vouchers WHERE code=?').get(codes[0]).status, 'expired');
});

test('the dashboard counts revenue when vouchers are first used', async () => {
  const { hotspot, codes } = setup();
  hotspot.createPackage({ name: '1 Week', price: 10000, duration_minutes: 10080 });
  await hotspot.redeem({ code: codes[0] });
  await hotspot.redeem({ code: codes[1] });
  const data = hotspot.dashboard();
  assert.equal(data.today.total, 1000);
  // A package nobody used earns nothing.
  assert.deepEqual(data.byPackage.map((p) => [p.name, p.sold, p.revenue]), [['1 Hour', 2, 1000], ['1 Week', 0, 0]]);
  assert.deepEqual(data.counts, { unused: 3, active: 2, expired: 0, disabled: 0 });
});

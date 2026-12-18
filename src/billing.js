/**
 * Core billing logic: vouchers, activation, payments, expiry.
 */
import crypto from 'node:crypto';
import { db, log, tx, getSettings } from './db.js';
import * as router from './router.js';
import { mpesa } from './mpesa.js';

const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no 0/O/1/I

export function randomCode(len = 8) {
  const bytes = crypto.randomBytes(len);
  let out = '';
  for (let i = 0; i < len; i++) out += ALPHABET[bytes[i] % ALPHABET.length];
  return out;
}

export function getPlan(id) {
  return db.prepare('SELECT * FROM plans WHERE id = ?').get(Number(id));
}

export function createVouchers(planId, count, { batch, source = 'batch', phone = null, length = 8 } = {}) {
  const plan = getPlan(planId);
  if (!plan) throw new Error('Plan not found');
  const n = Math.max(1, Math.min(1000, Number(count) || 1));
  const batchName = batch || `B${new Date().toISOString().slice(0, 10).replace(/-/g, '')}-${randomCode(4)}`;
  const insert = db.prepare('INSERT INTO vouchers (code, plan_id, batch, source, phone, created_at) VALUES (?, ?, ?, ?, ?, ?)');
  const exists = db.prepare('SELECT 1 FROM vouchers WHERE code = ?');
  const created = [];
  tx(() => {
    for (let i = 0; i < n; i++) {
      let code;
      do { code = randomCode(length); } while (exists.get(code));
      const r = insert.run(code, plan.id, batchName, source, phone, Date.now());
      created.push({ id: Number(r.lastInsertRowid), code, plan_id: plan.id, batch: batchName });
    }
  });
  return { batch: batchName, vouchers: created };
}

/**
 * Validate a voucher code and make sure it can log in on the router.
 * First use starts the clock; later uses (re-login, another device) just re-check.
 */
export async function activateVoucher(rawCode, { mac, ip } = {}) {
  const code = String(rawCode || '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
  const v = db.prepare('SELECT * FROM vouchers WHERE code = ?').get(code);
  if (!v) return { ok: false, error: 'Invalid voucher code' };
  if (v.status === 'disabled') return { ok: false, error: 'This voucher has been disabled' };
  if (v.status === 'expired' || (v.expires_at && v.expires_at <= Date.now())) {
    return { ok: false, error: 'This voucher has expired' };
  }
  const plan = getPlan(v.plan_id);
  const now = Date.now();
  // A one-device voucher stays with the phone that first used it
  if (plan.shared_users <= 1 && v.mac && mac && v.mac !== mac) {
    log('warn', `Voucher ${code} refused for ${mac}: locked to ${v.mac}`);
    return { ok: false, error: 'This voucher is already in use on another device' };
  }
  let voucher = v;
  if (v.status === 'active' && !v.mac && mac) {
    db.prepare('UPDATE vouchers SET mac = ? WHERE id = ?').run(mac, v.id);
    voucher = { ...v, mac };
  }
  if (v.status === 'unused') {
    const expires = now + plan.duration_minutes * 60_000;
    db.prepare(`UPDATE vouchers SET status = 'active', activated_at = ?, expires_at = ?, mac = ? WHERE id = ?`)
      .run(now, expires, mac || null, v.id);
    voucher = { ...v, status: 'active', activated_at: now, expires_at: expires, mac: mac || null };
    log('info', `Voucher ${code} activated (${plan.name})${mac ? ' by ' + mac : ''}`);
  }
  try {
    await router.createUser(voucher, plan);
  } catch (e) {
    log('error', `Could not create router user for ${code}: ${e.message}`);
    if (v.status === 'unused') {
      // roll back so the customer does not lose time
      db.prepare(`UPDATE vouchers SET status = 'unused', activated_at = NULL, expires_at = NULL, mac = NULL WHERE id = ?`).run(v.id);
    } else if (voucher.mac !== v.mac) {
      db.prepare('UPDATE vouchers SET mac = NULL WHERE id = ?').run(v.id);
    }
    return { ok: false, error: 'The network is having trouble right now. Please try again in a minute.' };
  }
  router.simulateLogin(code, mac, ip);
  return {
    ok: true,
    username: code,
    password: code,
    plan: plan.name,
    expiresAt: voucher.expires_at,
    simulation: router.mode() === 'simulation',
  };
}

export async function expireVoucher(v, reason) {
  db.prepare(`UPDATE vouchers SET status = 'expired' WHERE id = ?`).run(v.id);
  try {
    await router.removeUser(v.code);
  } catch (e) {
    log('error', `Could not remove ${v.code} from router: ${e.message}`);
  }
  log('info', `Voucher ${v.code} expired (${reason})`);
}

export async function disableVoucher(id) {
  const v = db.prepare('SELECT * FROM vouchers WHERE id = ?').get(Number(id));
  if (!v) throw new Error('Voucher not found');
  db.prepare(`UPDATE vouchers SET status = 'disabled' WHERE id = ?`).run(v.id);
  await router.removeUser(v.code).catch(e => log('error', `Could not remove ${v.code} from router: ${e.message}`));
  log('info', `Voucher ${v.code} disabled`);
}

/** Runs periodically: expire vouchers whose time or data is used up. */
let running = false;
export async function runExpiryJob() {
  if (running) return;
  running = true;
  try {
    const due = db.prepare(`SELECT * FROM vouchers WHERE status = 'active' AND expires_at <= ?`).all(Date.now());
    for (const v of due) await expireVoucher(v, 'time up');

    if (router.mode() === 'mikrotik') {
      const users = await router.listManagedUsers();
      for (const u of users) {
        if (u.limitBytes > 0 && u.bytes >= u.limitBytes) {
          const v = db.prepare(`SELECT * FROM vouchers WHERE code = ? AND status = 'active'`).get(u.name);
          if (v) await expireVoucher(v, 'data limit reached');
        }
      }
    }
  } catch (e) {
    log('error', `Expiry job: ${e.message}`);
  } finally {
    running = false;
  }
}

// ---------------------------------------------------------------- payments

/**
 * Payment providers.
 *   initiate(payment, plan) -> { message, providerRef?, demo? }   start the payment
 *   validatePhone(phone)    -> normalized phone (optional)
 *   parseCallback(body, req)-> { checkoutId, status, receipt, amount, reason } (optional webhook)
 *   query(providerRef)      -> { status: 'paid'|'failed'|'pending', reason } (optional status check)
 *   test()                  -> string (optional "Test connection")
 */
export const providers = {
  demo: {
    label: 'Demo (simulated payment)',
    async initiate() {
      return { message: 'Demo mode: press "Simulate payment" to complete the purchase.', demo: true };
    },
  },
  mpesa,
};

export async function startPurchase(planId, { phone, mac }) {
  const plan = getPlan(planId);
  if (!plan || !plan.active) throw new Error('Plan not available');
  const providerKey = getSettings().payment_provider;
  const provider = providers[providerKey];
  if (!provider) throw new Error('Online payments are not enabled. Please buy a voucher from the attendant.');
  if (provider.validatePhone) phone = provider.validatePhone(phone);
  const ref = 'P' + Date.now().toString(36).toUpperCase() + randomCode(4);
  db.prepare(`INSERT INTO payments (ref, plan_id, amount, phone, mac, provider, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`)
    .run(ref, plan.id, plan.price, phone || null, mac || null, providerKey, Date.now());
  const payment = db.prepare('SELECT * FROM payments WHERE ref = ?').get(ref);
  let info;
  try {
    info = await provider.initiate(payment, plan);
  } catch (e) {
    markFailed(ref, e.message);
    throw e;
  }
  if (info.providerRef) db.prepare('UPDATE payments SET provider_ref = ? WHERE ref = ?').run(info.providerRef, ref);
  log('info', `Payment ${ref} started via ${providerKey}: ${plan.name}, ${plan.price}${phone ? ', ' + phone : ''}`);
  return { ref, amount: plan.price, message: info.message, demo: !!info.demo };
}

/** Confirm a payment and issue its voucher. Safe to call twice. */
export function markPaid(ref, receipt = null) {
  return tx(() => {
    const p = db.prepare('SELECT * FROM payments WHERE ref = ?').get(ref);
    if (!p) throw new Error('Payment not found');
    if (p.status === 'paid') return p;
    const cash = p.provider === 'cash';
    const { vouchers } = createVouchers(p.plan_id, 1, { batch: cash ? 'cash' : 'online', source: cash ? 'manual' : 'purchase', phone: p.phone });
    db.prepare(`UPDATE payments SET status = 'paid', paid_at = ?, receipt = ?, voucher_id = ?, fail_reason = NULL WHERE id = ?`)
      .run(Date.now(), receipt, vouchers[0].id, p.id);
    log('info', `Payment ${ref} confirmed${receipt ? ' (' + receipt + ')' : ''}, voucher ${vouchers[0].code} issued`);
    return db.prepare('SELECT * FROM payments WHERE id = ?').get(p.id);
  });
}

export function markFailed(ref, reason = null) {
  const r = db.prepare(`UPDATE payments SET status = 'failed', fail_reason = ? WHERE ref = ? AND status = 'pending'`).run(reason, ref);
  if (r.changes) log('info', `Payment ${ref} failed${reason ? ': ' + reason : ''}`);
}

/** Webhook from a provider. Returns true if it was accepted. */
export async function handleCallback(providerKey, body, req) {
  const provider = providers[providerKey];
  if (!provider?.parseCallback) return false;
  const r = provider.parseCallback(body, req);
  if (!r) return false;
  const p = db.prepare('SELECT * FROM payments WHERE provider = ? AND provider_ref = ?').get(providerKey, r.checkoutId);
  if (!p) { log('warn', `${providerKey} callback for unknown request ${r.checkoutId}`); return true; }
  if (r.status === 'paid') {
    if (r.amount != null && r.amount < Math.ceil(p.amount)) {
      log('error', `Payment ${p.ref}: paid ${r.amount}, expected ${Math.ceil(p.amount)}. Not issuing a voucher.`);
      markFailed(p.ref, `Underpaid: ${r.amount}`);
    } else {
      markPaid(p.ref, r.receipt);
    }
  } else {
    markFailed(p.ref, r.reason);
  }
  return true;
}

/**
 * Ask the provider for the result of a pending payment (fallback when the
 * callback never arrives). Throttled so polling portals don't hammer the API.
 */
export async function checkPayment(ref, { force = false } = {}) {
  const p = db.prepare('SELECT * FROM payments WHERE ref = ?').get(ref);
  if (!p || p.status !== 'pending' || !p.provider_ref) return p;
  const provider = providers[p.provider];
  if (!provider?.query) return p;
  const age = Date.now() - p.created_at;
  if (!force && (age < 20_000 || (p.checked_at && Date.now() - p.checked_at < 15_000))) return p;
  db.prepare('UPDATE payments SET checked_at = ? WHERE id = ?').run(Date.now(), p.id);
  try {
    const r = await provider.query(p.provider_ref);
    if (r.status === 'paid') markPaid(p.ref, 'confirmed by status query');
    else if (r.status === 'failed') markFailed(p.ref, r.reason);
    else if (age > 5 * 60_000) markFailed(p.ref, 'Timed out waiting for payment');
  } catch (e) {
    log('error', `Status check for ${p.ref}: ${e.message}`);
  }
  return db.prepare('SELECT * FROM payments WHERE id = ?').get(p.id);
}

/** Background sweep: settle pending payments whose callback never arrived. */
export async function sweepPendingPayments() {
  const pending = db.prepare(`SELECT ref FROM payments WHERE status = 'pending' AND provider_ref IS NOT NULL AND created_at > ?`)
    .all(Date.now() - 24 * 3600_000);
  for (const p of pending) await checkPayment(p.ref);
}


/** Cash sale at the counter: records the payment and returns the voucher. */
export function cashSale(planId, phone) {
  const plan = getPlan(planId);
  if (!plan) throw new Error('Plan not found');
  const ref = 'C' + Date.now().toString(36).toUpperCase() + randomCode(4);
  db.prepare(`INSERT INTO payments (ref, plan_id, amount, phone, provider, created_at) VALUES (?, ?, ?, ?, 'cash', ?)`)
    .run(ref, plan.id, plan.price, phone || null, Date.now());
  const p = markPaid(ref);
  return db.prepare('SELECT * FROM vouchers WHERE id = ?').get(p.voucher_id);
}

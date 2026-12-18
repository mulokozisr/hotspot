/**
 * M-Pesa STK push (Lipa na M-Pesa Online) via Safaricom Daraja.
 *
 * Flow: initiate() sends an STK push, the customer's phone shows a PIN prompt,
 * Safaricom POSTs the result to our callback URL. If the callback can't reach
 * us (e.g. server not public yet), poll() asks Daraja for the result instead.
 */
import { getSettings, log } from './db.js';

const BASE = {
  sandbox: 'https://sandbox.safaricom.co.ke',
  production: 'https://api.safaricom.co.ke',
};
// Safaricom's public sandbox test shortcode and passkey
const SANDBOX_SHORTCODE = '174379';
const SANDBOX_PASSKEY = 'bfb279f9aa9bdbcf158e97dd71a467cd2e0c893059b10f78e6b72ada1ed2c919';

function config() {
  const s = getSettings();
  const env = s.mpesa_env === 'production' ? 'production' : 'sandbox';
  const shortcode = s.mpesa_shortcode || (env === 'sandbox' ? SANDBOX_SHORTCODE : '');
  return {
    env,
    base: process.env.MPESA_BASE_URL || BASE[env],
    key: s.mpesa_consumer_key,
    secret: s.mpesa_consumer_secret,
    shortcode,
    passkey: s.mpesa_passkey || (env === 'sandbox' ? SANDBOX_PASSKEY : ''),
    type: s.mpesa_type === 'till' ? 'CustomerBuyGoodsOnline' : 'CustomerPayBillOnline',
    partyB: (s.mpesa_type === 'till' && s.mpesa_till) ? s.mpesa_till : shortcode,
    account: (s.mpesa_account_ref || s.site_name || 'WIFI').replace(/[^A-Za-z0-9 ]/g, '').slice(0, 12) || 'WIFI',
    callbackBase: String(s.mpesa_callback_url || '').replace(/\/+$/, ''),
    callbackToken: s.mpesa_callback_token,
  };
}

/** 07XXXXXXXX / 01XXXXXXXX / +2547XXXXXXXX / 2547XXXXXXXX -> 2547XXXXXXXX */
export function normalizePhone(raw) {
  let p = String(raw || '').replace(/[\s\-()]/g, '').replace(/^\+/, '');
  if (/^0[17]\d{8}$/.test(p)) p = '254' + p.slice(1);
  else if (/^[17]\d{8}$/.test(p)) p = '254' + p;
  return /^254[17]\d{8}$/.test(p) ? p : null;
}

/** Daraja wants Kenya time (UTC+3) as YYYYMMDDHHmmss */
function timestamp() {
  const d = new Date(Date.now() + 3 * 3600_000);
  const z = n => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}${z(d.getUTCMonth() + 1)}${z(d.getUTCDate())}${z(d.getUTCHours())}${z(d.getUTCMinutes())}${z(d.getUTCSeconds())}`;
}

let tokenCache = { token: null, exp: 0, key: null };
async function accessToken(c) {
  if (!c.key || !c.secret) throw new Error('M-Pesa consumer key/secret are not set');
  if (tokenCache.token && tokenCache.key === c.key + c.env && tokenCache.exp > Date.now()) return tokenCache.token;
  const res = await fetch(`${c.base}/oauth/v1/generate?grant_type=client_credentials`, {
    headers: { Authorization: 'Basic ' + Buffer.from(`${c.key}:${c.secret}`).toString('base64') },
    signal: AbortSignal.timeout(15000),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.access_token) throw new Error(`M-Pesa auth failed (${res.status}): ${data.errorMessage || 'check consumer key/secret and environment'}`);
  tokenCache = { token: data.access_token, exp: Date.now() + (Number(data.expires_in || 3599) - 60) * 1000, key: c.key + c.env };
  return data.access_token;
}

async function daraja(c, path, body) {
  const token = await accessToken(c);
  let res;
  try {
    res = await fetch(c.base + path, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(20000),
    });
  } catch (e) {
    throw new Error(`Cannot reach M-Pesa (${e.cause?.code || e.message})`);
  }
  const data = await res.json().catch(() => ({}));
  if (res.status === 401) tokenCache.token = null;
  return { ok: res.ok, status: res.status, data };
}

function password(c, ts) {
  return Buffer.from(c.shortcode + c.passkey + ts).toString('base64');
}

export const mpesa = {
  label: 'M-Pesa STK push',
  needsPhone: true,

  validatePhone(phone) {
    const p = normalizePhone(phone);
    if (!p) throw new Error('Enter a valid Safaricom number, e.g. 0712 345 678');
    return p;
  },

  async initiate(payment) {
    const c = config();
    if (!c.shortcode || !c.passkey) throw new Error('M-Pesa is not fully set up (shortcode/passkey)');
    if (!c.callbackBase) throw new Error('M-Pesa callback URL is not set');
    const amount = Math.ceil(Number(payment.amount));
    if (amount < 1) throw new Error('This plan is free or too cheap for M-Pesa (minimum KES 1)');
    const ts = timestamp();
    const body = {
      BusinessShortCode: c.shortcode,
      Password: password(c, ts),
      Timestamp: ts,
      TransactionType: c.type,
      Amount: amount,
      PartyA: payment.phone,
      PartyB: c.partyB,
      PhoneNumber: payment.phone,
      CallBackURL: `${c.callbackBase}/api/payments/callback/mpesa?t=${c.callbackToken}`,
      AccountReference: c.account,
      TransactionDesc: 'WiFi',
    };
    const r = await daraja(c, '/mpesa/stkpush/v1/processrequest', body);
    if (!r.ok || r.data.ResponseCode !== '0') {
      log('error', `M-Pesa STK push for ${payment.ref} failed: ${JSON.stringify(r.data)}`);
      throw new Error(r.data.errorMessage || r.data.ResponseDescription || 'M-Pesa request failed. Please try again.');
    }
    return {
      providerRef: r.data.CheckoutRequestID,
      message: `Check your phone (${payment.phone}) and enter your M-Pesa PIN to pay KES ${amount}.`,
    };
  },

  /** Parse Safaricom's callback. Returns { checkoutId, status, receipt, amount, reason } or null. */
  parseCallback(body, req) {
    const c = config();
    if (!c.callbackToken || req.query.t !== c.callbackToken) {
      log('warn', `Rejected M-Pesa callback with bad token from ${req.ip}`);
      return null;
    }
    const cb = body?.Body?.stkCallback;
    if (!cb?.CheckoutRequestID) return null;
    const items = Object.fromEntries((cb.CallbackMetadata?.Item || []).map(i => [i.Name, i.Value]));
    return {
      checkoutId: cb.CheckoutRequestID,
      status: Number(cb.ResultCode) === 0 ? 'paid' : 'failed',
      receipt: items.MpesaReceiptNumber || null,
      amount: items.Amount != null ? Number(items.Amount) : null,
      reason: cb.ResultDesc,
    };
  },

  /** Ask Daraja for the result of an STK push. Returns { status: 'paid'|'failed'|'pending', reason }. */
  async query(checkoutId) {
    const c = config();
    const ts = timestamp();
    const r = await daraja(c, '/mpesa/stkpushquery/v1/query', {
      BusinessShortCode: c.shortcode, Password: password(c, ts), Timestamp: ts, CheckoutRequestID: checkoutId,
    });
    // Still being processed: Daraja answers with an error code instead of a result
    if (r.data.errorCode) return { status: 'pending', reason: r.data.errorMessage };
    if (r.data.ResultCode === undefined) return { status: 'pending' };
    return { status: String(r.data.ResultCode) === '0' ? 'paid' : 'failed', reason: r.data.ResultDesc };
  },

  async test() {
    const c = config();
    await accessToken({ ...c });
    tokenCache.token = null; // force a fresh token next time in case the keys change
    return `Connected to M-Pesa ${c.env}. Shortcode ${c.shortcode}, ${c.type === 'CustomerBuyGoodsOnline' ? 'till ' + c.partyB : 'paybill'}.`;
  },
};

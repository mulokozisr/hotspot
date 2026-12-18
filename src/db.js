import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export const DATA_DIR = process.env.DATA_DIR || path.resolve('data');
fs.mkdirSync(DATA_DIR, { recursive: true });

// ---------------------------------------------------------------- secret encryption
// Router and M-Pesa passwords are stored encrypted (AES-256-GCM). The key comes from
// HOTSPOT_SECRET_KEY (64 hex characters) or, if that is not set, from data/secret.key,
// which is created on first start. Back the key up with the database: without it the
// stored passwords can't be read and have to be entered again.
export const SECRET_KEYS = ['router_pass', 'mpesa_consumer_secret', 'mpesa_passkey'];
const ENC_PREFIX = 'enc:v1:';

function loadKey() {
  const fromEnv = process.env.HOTSPOT_SECRET_KEY;
  if (fromEnv) {
    if (!/^[0-9a-fA-F]{64}$/.test(fromEnv)) throw new Error('HOTSPOT_SECRET_KEY must be 64 hex characters (openssl rand -hex 32)');
    return Buffer.from(fromEnv, 'hex');
  }
  const file = path.join(DATA_DIR, 'secret.key');
  if (!fs.existsSync(file)) {
    fs.writeFileSync(file, crypto.randomBytes(32).toString('hex') + '\n', { mode: 0o600, flag: 'wx' });
  }
  const hex = fs.readFileSync(file, 'utf8').trim();
  if (!/^[0-9a-fA-F]{64}$/.test(hex)) throw new Error(`${file} is not a valid key (64 hex characters expected)`);
  return Buffer.from(hex, 'hex');
}
const KEY = loadKey();

export function encryptSecret(plain) {
  if (!plain) return '';
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', KEY, iv);
  const ct = Buffer.concat([c.update(String(plain), 'utf8'), c.final()]);
  return ENC_PREFIX + [iv, c.getAuthTag(), ct].map(b => b.toString('base64')).join(':');
}

export function decryptSecret(stored) {
  if (!stored) return '';
  if (!String(stored).startsWith(ENC_PREFIX)) return String(stored); // written before encryption existed
  try {
    const [iv, tag, ct] = String(stored).slice(ENC_PREFIX.length).split(':').map(x => Buffer.from(x, 'base64'));
    const d = crypto.createDecipheriv('aes-256-gcm', KEY, iv);
    d.setAuthTag(tag);
    return Buffer.concat([d.update(ct), d.final()]).toString('utf8');
  } catch {
    console.error('[warn] A stored password could not be decrypted (wrong or replaced secret key). Enter it again in Settings.');
    return '';
  }
}

export const db = new DatabaseSync(path.join(DATA_DIR, 'hotspot.db'));

db.exec(`
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS admins (
  id INTEGER PRIMARY KEY,
  username TEXT UNIQUE NOT NULL,
  password_hash TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS admin_sessions (
  token TEXT PRIMARY KEY,
  admin_id INTEGER NOT NULL REFERENCES admins(id) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS plans (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  price REAL NOT NULL DEFAULT 0,
  duration_minutes INTEGER NOT NULL,
  data_limit_mb INTEGER NOT NULL DEFAULT 0,      -- 0 = unlimited
  rate_limit TEXT NOT NULL DEFAULT '',           -- MikroTik format rx/tx e.g. "2M/5M"
  shared_users INTEGER NOT NULL DEFAULT 1,       -- devices per voucher
  active INTEGER NOT NULL DEFAULT 1,             -- shown on portal
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS vouchers (
  id INTEGER PRIMARY KEY,
  code TEXT UNIQUE NOT NULL,
  plan_id INTEGER NOT NULL REFERENCES plans(id),
  status TEXT NOT NULL DEFAULT 'unused',         -- unused | active | expired | disabled
  batch TEXT,
  source TEXT NOT NULL DEFAULT 'batch',          -- batch | purchase | manual
  created_at INTEGER NOT NULL,
  activated_at INTEGER,
  expires_at INTEGER,
  mac TEXT,
  phone TEXT
);
CREATE INDEX IF NOT EXISTS idx_vouchers_status ON vouchers(status);

CREATE TABLE IF NOT EXISTS payments (
  id INTEGER PRIMARY KEY,
  ref TEXT UNIQUE NOT NULL,
  plan_id INTEGER NOT NULL REFERENCES plans(id),
  amount REAL NOT NULL,
  phone TEXT,
  mac TEXT,
  provider TEXT NOT NULL,
  provider_ref TEXT,
  status TEXT NOT NULL DEFAULT 'pending',        -- pending | paid | failed
  voucher_id INTEGER REFERENCES vouchers(id),
  created_at INTEGER NOT NULL,
  paid_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_payments_paid ON payments(status, paid_at);

CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT
);

CREATE TABLE IF NOT EXISTS sim_active (            -- active sessions in simulation mode
  id INTEGER PRIMARY KEY,
  user TEXT NOT NULL,
  mac TEXT,
  address TEXT,
  login_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS logs (
  id INTEGER PRIMARY KEY,
  ts INTEGER NOT NULL,
  level TEXT NOT NULL,
  message TEXT NOT NULL
);
`);

const DEFAULT_SETTINGS = {
  site_name: 'My Wi-Fi',
  currency: 'KES',
  support_contact: '',
  router_mode: 'simulation',       // simulation | mikrotik
  router_host: '',                 // e.g. 192.168.88.1 or 192.168.88.1:8080
  router_https: '0',
  router_user: '',
  router_pass: '',
  payment_provider: 'demo',        // demo | mpesa | none
  mpesa_env: 'sandbox',            // sandbox | production
  mpesa_consumer_key: '',
  mpesa_consumer_secret: '',
  mpesa_type: 'paybill',           // paybill | till
  mpesa_shortcode: '',             // paybill number, or store/head-office number for a till
  mpesa_till: '',                  // till number (Buy Goods only)
  mpesa_passkey: '',
  mpesa_account_ref: '',
  mpesa_callback_url: '',          // public https base URL of this server
  router_login_hosts: '',          // extra router login host names allowed besides private IPs (comma separated)
  mpesa_callback_token: crypto.randomBytes(16).toString('hex'),
};
// Columns added after the first release
const payCols = db.prepare('PRAGMA table_info(payments)').all().map(c => c.name);
if (!payCols.includes('receipt')) db.exec('ALTER TABLE payments ADD COLUMN receipt TEXT');
if (!payCols.includes('fail_reason')) db.exec('ALTER TABLE payments ADD COLUMN fail_reason TEXT');
if (!payCols.includes('checked_at')) db.exec('ALTER TABLE payments ADD COLUMN checked_at INTEGER');
db.exec('CREATE INDEX IF NOT EXISTS idx_payments_provider_ref ON payments(provider_ref)');

const insertDefault = db.prepare('INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)');
for (const [k, v] of Object.entries(DEFAULT_SETTINGS)) insertDefault.run(k, v);

// Encrypt any passwords saved in plain text by an older version
for (const k of SECRET_KEYS) {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(k);
  if (row?.value && !row.value.startsWith(ENC_PREFIX)) {
    db.prepare('UPDATE settings SET value = ? WHERE key = ?').run(encryptSecret(row.value), k);
  }
}

export function getSettings() {
  const rows = db.prepare('SELECT key, value FROM settings').all();
  const s = Object.fromEntries(rows.map(r => [r.key, r.value]));
  for (const k of SECRET_KEYS) s[k] = decryptSecret(s[k]);
  return s;
}

export function setSettings(obj) {
  const stmt = db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value');
  for (const [k, v] of Object.entries(obj)) {
    if (!(k in DEFAULT_SETTINGS)) continue;
    const value = String(v ?? '');
    stmt.run(k, SECRET_KEYS.includes(k) ? encryptSecret(value) : value);
  }
}

export function log(level, message) {
  db.prepare('INSERT INTO logs (ts, level, message) VALUES (?, ?, ?)').run(Date.now(), level, message);
  console.log(`[${level}] ${message}`);
}

let txDepth = 0;
export function tx(fn) {
  if (txDepth > 0) return fn(); // already inside a transaction
  txDepth++;
  try { return runTx(fn); } finally { txDepth--; }
}
function runTx(fn) {
  db.exec('BEGIN');
  try {
    const r = fn();
    db.exec('COMMIT');
    return r;
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

// Seed some starter plans on first run
if (db.prepare('SELECT COUNT(*) AS n FROM plans').get().n === 0) {
  const p = db.prepare('INSERT INTO plans (name, price, duration_minutes, data_limit_mb, rate_limit, shared_users, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)');
  const now = Date.now();
  p.run('1 Hour', 20, 60, 0, '2M/2M', 1, now);
  p.run('1 Day', 50, 1440, 0, '3M/5M', 1, now);
  p.run('1 Week', 250, 10080, 0, '5M/10M', 2, now);
  p.run('1 Month', 800, 43200, 0, '5M/10M', 3, now);
}

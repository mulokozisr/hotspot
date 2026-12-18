import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

// Ordered schema migrations. Append new entries; never edit an applied one.
const migrations = [
  `CREATE TABLE admins (
     id INTEGER PRIMARY KEY,
     username TEXT NOT NULL UNIQUE COLLATE NOCASE,
     password_hash TEXT NOT NULL,
     created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
   );
   CREATE TABLE admin_sessions (
     token_hash TEXT PRIMARY KEY,
     admin_id INTEGER NOT NULL REFERENCES admins(id) ON DELETE CASCADE,
     expires_at TEXT NOT NULL,
     created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
   );
   CREATE TABLE routers (
     id INTEGER PRIMARY KEY,
     name TEXT NOT NULL UNIQUE,
     identity TEXT UNIQUE,
     host TEXT NOT NULL,
     port INTEGER NOT NULL DEFAULT 8728,
     use_tls INTEGER NOT NULL DEFAULT 0 CHECK (use_tls IN (0,1)),
     api_username TEXT NOT NULL,
     api_password_enc TEXT NOT NULL,
     hotspot_server TEXT NOT NULL DEFAULT 'all',
     active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0,1)),
     last_seen_at TEXT,
     last_error TEXT,
     created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
   );
   CREATE TABLE packages (
     id INTEGER PRIMARY KEY,
     name TEXT NOT NULL UNIQUE,
     price INTEGER NOT NULL CHECK (price >= 0),
     duration_minutes INTEGER NOT NULL CHECK (duration_minutes > 0),
     data_limit_mb INTEGER CHECK (data_limit_mb IS NULL OR data_limit_mb > 0),
     rate_limit TEXT,
     shared_users INTEGER NOT NULL DEFAULT 1 CHECK (shared_users BETWEEN 1 AND 20),
     active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0,1)),
     created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
   );
   CREATE TABLE voucher_batches (
     id INTEGER PRIMARY KEY,
     package_id INTEGER NOT NULL REFERENCES packages(id),
     quantity INTEGER NOT NULL CHECK (quantity BETWEEN 1 AND 1000),
     note TEXT,
     created_by INTEGER REFERENCES admins(id),
     created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
   );
   CREATE TABLE vouchers (
     id INTEGER PRIMARY KEY,
     code TEXT NOT NULL UNIQUE,
     batch_id INTEGER NOT NULL REFERENCES voucher_batches(id),
     package_id INTEGER NOT NULL REFERENCES packages(id),
     status TEXT NOT NULL DEFAULT 'unused' CHECK (status IN ('unused','active','expired','disabled')),
     router_id INTEGER REFERENCES routers(id),
     mac_address TEXT,
     first_used_at TEXT,
     expires_at TEXT,
     created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
   );
   CREATE INDEX vouchers_status_expiry ON vouchers(status, expires_at);
   CREATE INDEX vouchers_batch ON vouchers(batch_id);
   CREATE TABLE voucher_events (
     id INTEGER PRIMARY KEY,
     voucher_id INTEGER NOT NULL REFERENCES vouchers(id),
     event TEXT NOT NULL,
     detail TEXT,
     created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
   );
   CREATE INDEX voucher_events_voucher ON voucher_events(voucher_id);`,
];

export function openDatabase(file) {
  if (file !== ':memory:') mkdirSync(dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000; PRAGMA synchronous=NORMAL;');
  migrate(db);
  return db;
}

function migrate(db) {
  db.exec('CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)');
  const applied = new Set(db.prepare('SELECT version FROM schema_migrations').all().map((r) => r.version));
  migrations.forEach((sql, index) => {
    const version = index + 1;
    if (applied.has(version)) return;
    transaction(db, () => {
      db.exec(sql);
      db.prepare('INSERT INTO schema_migrations(version, applied_at) VALUES (?, ?)').run(version, new Date().toISOString());
    });
  });
}

// Runs fn inside a transaction; rolls back if it throws.
export function transaction(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

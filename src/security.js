import { scrypt, randomBytes, timingSafeEqual, createHash, createCipheriv, createDecipheriv, randomInt } from 'node:crypto';
import { promisify } from 'node:util';

const scryptAsync = promisify(scrypt);
const SCRYPT = { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };

export async function hashPassword(password) {
  const salt = randomBytes(16);
  const key = await scryptAsync(password, salt, 32, SCRYPT);
  return `scrypt$${salt.toString('hex')}$${key.toString('hex')}`;
}

export async function verifyPassword(password, encoded) {
  const [scheme, saltHex, keyHex] = String(encoded).split('$');
  if (scheme !== 'scrypt' || !saltHex || !keyHex) return false;
  const key = await scryptAsync(password, Buffer.from(saltHex, 'hex'), 32, SCRYPT);
  const expected = Buffer.from(keyHex, 'hex');
  return expected.length === key.length && timingSafeEqual(key, expected);
}

// A hash that always fails, so unknown usernames take as long as known ones.
export const DUMMY_HASH = `scrypt$${'0'.repeat(32)}$${'0'.repeat(64)}`;

export function passwordProblem(password) {
  if (typeof password !== 'string' || password.length < 10 || password.length > 128) return 'Use a password of 10 to 128 characters.';
  return null;
}

export const newToken = () => randomBytes(32).toString('hex');
export const sha256 = (value) => createHash('sha256').update(value).digest('hex');

// Voucher codes: no 0/O, 1/I/L, so they are easy to read off a printed slip.
const ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
export function voucherCode(length = 8) {
  let code = '';
  for (let i = 0; i < length; i += 1) code += ALPHABET[randomInt(ALPHABET.length)];
  return code;
}
export const normalizeCode = (value) => String(value ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');

// AES-256-GCM for router API passwords stored in the database.
export function encryptSecret(plain, keyHex) {
  if (!keyHex) throw new Error('HOTSPOT_SECRET_KEY is not set, so router passwords cannot be stored.');
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', Buffer.from(keyHex, 'hex'), iv);
  const data = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  return ['v1', iv.toString('base64'), cipher.getAuthTag().toString('base64'), data.toString('base64')].join(':');
}

export function decryptSecret(encoded, keyHex) {
  if (!keyHex) throw new Error('HOTSPOT_SECRET_KEY is not set, so router passwords cannot be read.');
  const [version, iv, tag, data] = String(encoded).split(':');
  if (version !== 'v1') throw new Error('Unknown secret format');
  const decipher = createDecipheriv('aes-256-gcm', Buffer.from(keyHex, 'hex'), Buffer.from(iv, 'base64'));
  decipher.setAuthTag(Buffer.from(tag, 'base64'));
  return Buffer.concat([decipher.update(Buffer.from(data, 'base64')), decipher.final()]).toString('utf8');
}

// Simple fixed-window limiter kept in memory (single process).
export function createRateLimiter({ limit, windowMs }) {
  const buckets = new Map();
  return {
    hit(key, now = Date.now()) {
      const bucket = buckets.get(key);
      if (!bucket || bucket.resetAt <= now) {
        buckets.set(key, { count: 1, resetAt: now + windowMs });
        if (buckets.size > 10_000) for (const [k, b] of buckets) if (b.resetAt <= now) buckets.delete(k);
        return true;
      }
      bucket.count += 1;
      return bucket.count <= limit;
    },
    reset(key) { buckets.delete(key); },
  };
}

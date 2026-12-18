// Imported first by every test file: gives each test process its own empty data folder.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'hotspot-test-'));
process.env.ADMIN_USER = 'admin';
process.env.ADMIN_PASSWORD = 'test-password-123';
delete process.env.HOTSPOT_SECRET_KEY;
delete process.env.MPESA_BASE_URL;
const { db } = await import('../src/db.js');
process.on('exit', () => {
  try { db.close(); } catch {}
  try { fs.rmSync(process.env.DATA_DIR, { recursive: true, force: true }); } catch {}
});

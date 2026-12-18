// Minimal MikroTik RouterOS API client (plain API on 8728 or API-SSL on 8729).
// Protocol: https://help.mikrotik.com/docs/display/ROS/API
import net from 'node:net';
import tls from 'node:tls';

export function encodeLength(length) {
  if (length < 0x80) return Buffer.from([length]);
  if (length < 0x4000) return Buffer.from([(length >> 8) | 0x80, length & 0xff]);
  if (length < 0x200000) return Buffer.from([(length >> 16) | 0xc0, (length >> 8) & 0xff, length & 0xff]);
  if (length < 0x10000000) return Buffer.from([(length >> 24) | 0xe0, (length >> 16) & 0xff, (length >> 8) & 0xff, length & 0xff]);
  return Buffer.from([0xf0, (length >>> 24) & 0xff, (length >> 16) & 0xff, (length >> 8) & 0xff, length & 0xff]);
}

// Returns [length, bytesUsed] or null if the buffer does not yet hold the whole prefix.
export function decodeLength(buffer, offset = 0) {
  if (offset >= buffer.length) return null;
  const first = buffer[offset];
  const need = first < 0x80 ? 1 : first < 0xc0 ? 2 : first < 0xe0 ? 3 : first < 0xf0 ? 4 : 5;
  if (offset + need > buffer.length) return null;
  if (need === 1) return [first, 1];
  if (need === 2) return [((first & 0x3f) << 8) | buffer[offset + 1], 2];
  if (need === 3) return [((first & 0x1f) << 16) | (buffer[offset + 1] << 8) | buffer[offset + 2], 3];
  if (need === 4) return [((first & 0x0f) * 0x1000000) + (buffer[offset + 1] << 16) + (buffer[offset + 2] << 8) + buffer[offset + 3], 4];
  return [buffer.readUInt32BE(offset + 1), 5];
}

export function encodeSentence(words) {
  const parts = [];
  for (const word of words) {
    const bytes = Buffer.from(word, 'utf8');
    parts.push(encodeLength(bytes.length), bytes);
  }
  parts.push(Buffer.from([0]));
  return Buffer.concat(parts);
}

// Splits a byte stream into sentences (arrays of words).
export class SentenceReader {
  constructor() { this.buffer = Buffer.alloc(0); this.words = []; }
  push(chunk) {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    const sentences = [];
    let offset = 0;
    for (;;) {
      const prefix = decodeLength(this.buffer, offset);
      if (!prefix) break;
      const [length, used] = prefix;
      if (offset + used + length > this.buffer.length) break;
      const word = this.buffer.subarray(offset + used, offset + used + length).toString('utf8');
      offset += used + length;
      if (length === 0) { sentences.push(this.words); this.words = []; } else this.words.push(word);
    }
    this.buffer = this.buffer.subarray(offset);
    return sentences;
  }
}

export class RouterOSError extends Error {}

function parseAttributes(words) {
  const record = {};
  for (const word of words) {
    if (!word.startsWith('=')) continue;
    const split = word.indexOf('=', 1);
    if (split > 0) record[word.slice(1, split)] = word.slice(split + 1);
  }
  return record;
}

export class RouterOSClient {
  constructor({ host, port = 8728, tls: useTls = false, timeoutMs = 8000, rejectUnauthorized = false }) {
    this.options = { host, port, useTls, timeoutMs, rejectUnauthorized };
    this.socket = null;
    this.reader = new SentenceReader();
    this.pending = [];
    this.queue = Promise.resolve();
  }

  connect() {
    const { host, port, useTls, timeoutMs, rejectUnauthorized } = this.options;
    return new Promise((resolve, reject) => {
      const socket = useTls
        ? tls.connect({ host, port, rejectUnauthorized, servername: net.isIP(host) ? undefined : host })
        : net.connect({ host, port });
      const fail = (error) => { cleanup(); socket.destroy(); reject(error); };
      const timer = setTimeout(() => fail(new RouterOSError(`Timed out connecting to ${host}:${port}`)), timeoutMs);
      const cleanup = () => { clearTimeout(timer); socket.off('error', fail); };
      socket.once(useTls ? 'secureConnect' : 'connect', () => {
        cleanup();
        this.socket = socket;
        socket.setTimeout(timeoutMs);
        socket.on('timeout', () => this.#failAll(new RouterOSError('Router stopped responding')));
        socket.on('data', (chunk) => this.#onData(chunk));
        socket.on('error', (error) => this.#failAll(error));
        socket.on('close', () => this.#failAll(new RouterOSError('Router connection closed')));
        resolve(this);
      });
      socket.once('error', fail);
    });
  }

  #onData(chunk) {
    for (const words of this.reader.push(chunk)) {
      const current = this.pending[0];
      if (!current) continue;
      const [type, ...rest] = words;
      if (type === '!re') current.rows.push(parseAttributes(rest));
      else if (type === '!trap') current.error = new RouterOSError(parseAttributes(rest).message ?? 'Router rejected the command');
      else if (type === '!fatal') { this.#failAll(new RouterOSError(rest.join(' ') || 'Router closed the session')); return; }
      else if (type === '!done') {
        this.pending.shift();
        if (current.error) current.reject(current.error);
        else current.resolve({ rows: current.rows, ret: parseAttributes(rest).ret });
      }
    }
  }

  #failAll(error) {
    for (const item of this.pending.splice(0)) item.reject(error);
    this.socket?.destroy();
  }

  // Sends one command; attributes become =key=value words, queries become ?key=value.
  command(path, attributes = {}, queries = {}) {
    const words = [path];
    for (const [key, value] of Object.entries(attributes)) if (value !== undefined && value !== null) words.push(`=${key}=${value}`);
    for (const [key, value] of Object.entries(queries)) words.push(`?${key}=${value}`);
    const run = () => new Promise((resolve, reject) => {
      if (!this.socket || this.socket.destroyed) { reject(new RouterOSError('Not connected to router')); return; }
      this.pending.push({ resolve, reject, rows: [], error: null });
      this.socket.write(encodeSentence(words));
    });
    const result = this.queue.then(run, run);
    this.queue = result.catch(() => {});
    return result;
  }

  async login(username, password) {
    await this.command('/login', { name: username, password });
  }

  close() {
    if (!this.socket) return;
    this.socket.end();
    this.socket.destroy();
    this.socket = null;
  }
}

// Opens a session, runs fn(client), always closes.
export async function withRouter(router, fn) {
  const client = new RouterOSClient({ host: router.host, port: router.port, tls: router.useTls });
  await client.connect();
  try {
    await client.login(router.username, router.password);
    return await fn(client);
  } finally {
    client.close();
  }
}

import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { encodeLength, decodeLength, encodeSentence, SentenceReader, RouterOSClient } from '../src/routeros.js';
import { formatUptime } from '../src/gateway.js';

test('word lengths round-trip at every size boundary', () => {
  for (const n of [0, 1, 0x7f, 0x80, 0x3fff, 0x4000, 0x1fffff, 0x200000, 0xfffffff, 0x10000000]) {
    const encoded = encodeLength(n);
    assert.deepEqual(decodeLength(encoded), [n, encoded.length], `length ${n}`);
  }
});

test('sentence reader handles words split across chunks', () => {
  const bytes = Buffer.concat([encodeSentence(['!re', '=name=A', '=x=' + 'y'.repeat(300)]), encodeSentence(['!done'])]);
  const reader = new SentenceReader();
  const sentences = [];
  for (let i = 0; i < bytes.length; i += 7) sentences.push(...reader.push(bytes.subarray(i, i + 7)));
  assert.deepEqual(sentences, [['!re', '=name=A', '=x=' + 'y'.repeat(300)], ['!done']]);
});

test('uptime limits use RouterOS time syntax', () => {
  assert.equal(formatUptime(30), '30m');
  assert.equal(formatUptime(60), '1h');
  assert.equal(formatUptime(90), '1h30m');
  assert.equal(formatUptime(1440), '1d');
  assert.equal(formatUptime(1500), '1d1h');
});

// A tiny fake router that speaks the API protocol.
function fakeRouter(handle) {
  const received = [];
  const server = net.createServer((socket) => {
    const reader = new SentenceReader();
    socket.on('data', (chunk) => {
      for (const words of reader.push(chunk)) {
        received.push(words);
        for (const reply of handle(words)) socket.write(encodeSentence(reply));
      }
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port, received })));
}

test('client logs in, reads rows and surfaces traps', async () => {
  const { server, port, received } = await fakeRouter(([command, ...args]) => {
    if (command === '/login') return args.includes('=password=secret') ? [['!done']] : [['!trap', '=message=invalid user name or password'], ['!done']];
    if (command === '/ip/hotspot/user/print') return [['!re', '=.id=*1', '=name=ABC'], ['!re', '=.id=*2', '=name=DEF'], ['!done']];
    return [['!trap', '=message=no such command'], ['!done']];
  });
  const client = new RouterOSClient({ host: '127.0.0.1', port });
  try {
    await client.connect();
    await client.login('api', 'secret');
    const { rows } = await client.command('/ip/hotspot/user/print', {}, { name: 'ABC' });
    assert.deepEqual(rows, [{ '.id': '*1', name: 'ABC' }, { '.id': '*2', name: 'DEF' }]);
    assert.deepEqual(received[1], ['/ip/hotspot/user/print', '?name=ABC']);
    await assert.rejects(client.command('/bogus'), /no such command/);
    // The connection still works after a trap.
    assert.equal((await client.command('/ip/hotspot/user/print')).rows.length, 2);
  } finally {
    client.close();
    server.close();
  }
});

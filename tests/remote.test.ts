import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeServer, Remote } from '../src/sync/remote';
import { PROTOCOL } from '../shared/protocol';
import { VERSION } from '../shared/version';

test('server URL requires TLS except loopback or explicitly selected HTTP test mode', () => {
  assert.equal(normalizeServer('http://127.0.0.1:27123'), 'http://127.0.0.1:27123');
  assert.equal(normalizeServer('https://notes.example.com/'), 'https://notes.example.com');
  assert.throws(() => normalizeServer('http://192.168.1.2:27123'), /HTTPS/);
  assert.equal(normalizeServer('http://192.168.1.2:27123', true), 'http://192.168.1.2:27123');
  for (const url of ['https://user:password@example.com/', 'https://example.com/path', 'https://example.com/?token=secret', 'file:///test', 'https://example.com/#fragment']) assert.throws(() => normalizeServer(url));
});

test('every request advertises the running plugin version for the admin console', async () => {
  const seen: Record<string, string>[] = [];
  const remote = new Remote('http://127.0.0.1', 'vault', 'token', async (_url, _method, headers) => {
    seen.push(headers);
    return { status: 200, body: Buffer.from('ok') };
  });
  await remote.request('/v1/test');
  assert.equal(seen[0]['X-Client-Version'], VERSION);
  assert.equal(seen[0].Authorization, 'Bearer token');
});

test('long polling is only requested from a server that advertises it', async () => {
  const seen: string[] = [];
  let health: Record<string, unknown> = { ok: true, protocol: PROTOCOL, backend: 'sqlite', longPoll: 10 };
  const remote = new Remote('http://127.0.0.1', 'vault', 'token', async url => {
    seen.push(url);
    if (url.endsWith('/v1/health')) return { status: 200, body: Buffer.from(JSON.stringify(health)) };
    return { status: 200, body: Buffer.from(JSON.stringify({ serverId: 's', epoch: 'e', cursor: 7, more: false, changes: [], excludedPaths: [] })) };
  });
  assert.equal(remote.longPoll, 0);
  await remote.verifyProtocol();
  assert.equal(remote.longPoll, 10);
  await remote.changes(3, 'e', 10);
  assert.match(seen[1], /after=3/); assert.match(seen[1], /wait=10/);
  await remote.changes(3, 'e');
  assert.doesNotMatch(seen[2], /wait=/);

  // An older gateway has no `longPoll` field; the plugin must keep polling.
  const legacy = new Remote('http://127.0.0.1', 'vault', 'token', async () => ({ status: 200, body: Buffer.from(JSON.stringify({ ok: true, protocol: PROTOCOL, backend: 'sqlite' })) }));
  await legacy.verifyProtocol();
  assert.equal(legacy.longPoll, 0);
});

test('authentication and server failures remain visible and can be retried', async () => {
  for (const status of [401, 403, 500, 503]) {
    let attempts = 0;
    const remote = new Remote('http://127.0.0.1', 'vault', 'token', async () => {
      attempts++;
      return attempts === 1 ? {status, body: Buffer.from('unavailable')} : {status: 200, body: Buffer.from('ok')};
    });
    await assert.rejects(remote.request('/v1/test'), new RegExp(`HTTP ${status}`));
    assert.equal((await remote.request('/v1/test')).toString(), 'ok');
  }
});

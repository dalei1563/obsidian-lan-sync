import test from 'node:test';
import assert from 'node:assert/strict';
import { join, resolve, sep } from 'node:path';
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { AddressInfo } from 'node:net';
import { Store } from '../server/store';
import { hash, id, validatePath } from '../shared/protocol';
import { fixture, revision, transport } from './helpers';
import { checkRate, clientAddress, makeServer, MAX_CHANGES_WAIT_SECONDS, parseChangesWait, parseTrustProxy } from '../server/http';

test('pairing is single use, expires, is vault-scoped, and can be revoked', async t => {
  const f = await fixture(t);
  const p = f.store.createPair('Other');
  const paired = f.store.pair(p.code, 'new');
  assert.throws(() => f.store.pair(p.code, 'again'), /原仓库为这台设备重新生成连接码/);
  const expired = f.store.createPair('Other', paired.vaultId);
  f.store.db.prepare('UPDATE pairing SET expires=0 WHERE code_hash=?').run(hash(expired.code));
  assert.throws(() => f.store.pair(expired.code, 'late'), /原仓库为这台设备重新生成连接码/);
  const cross = await transport(f.url + `/v1/vaults/${paired.vaultId}/state`, 'GET', { Authorization: 'Bearer ' + f.first.token });
  assert.equal(cross.status, 403);
  f.store.db.prepare('UPDATE devices SET revoked=1 WHERE id=?').run(f.first.deviceId);
  await assert.rejects(f.remoteA.snapshot(), /撤销/);
});
test('unpaired devices are rejected and pairing attempts are rate limited despite forwarded headers', async t => {
  const f = await fixture(t);
  assert.equal((await transport(f.url + `/v1/vaults/${f.first.vaultId}/state`, 'GET', {})).status, 401);
  for (let n = 0; n < 10; n++) {
    const response = await transport(f.url + '/v1/pair', 'POST', {'Content-Type': 'application/json', 'X-Forwarded-For': `192.0.2.${n}`}, Buffer.from(JSON.stringify({code: 'a'.repeat(24), deviceName: 'unknown'})));
    assert.equal(response.status, 401);
  }
  const limited = await transport(f.url + '/v1/pair', 'POST', {'Content-Type': 'application/json', 'X-Forwarded-For': '192.0.2.99'}, Buffer.from(JSON.stringify({code: 'b'.repeat(24), deviceName: 'unknown'})));
  assert.equal(limited.status, 429);
});
test('rate limit buckets have a hard bound and expire without evicting active entries', () => {
  const limits = new Map<string, {count: number; until: number}>();
  for (let n = 0; n < 1000; n++) assert.equal(checkRate(limits, `${n}:pair`, 0), true);
  assert.equal(checkRate(limits, 'new:pair', 1), false); assert.equal(limits.size, 1000);
  assert.equal(checkRate(limits, '0:pair', 1), true);
  assert.equal(checkRate(limits, 'new:pair', 60000), true); assert.equal(limits.size, 1);
});
test('binary objects preserve Chinese, BOM, CRLF and zero bytes; corrupt bytes rejected', async t => {
  const f = await fixture(t);
  for (const data of [Buffer.from('\ufeff---\r\n标题: 中文\r\n---\r\n[[双链]]'), Buffer.alloc(0)]) {
    await f.remoteA.put(data, hash(data)); assert.deepEqual(await f.remoteA.get(hash(data)), data);
  }
  await assert.rejects(f.remoteA.put(Buffer.from('wrong'), hash('right')), /哈希/);
  const binary = Buffer.from([0xff, 0, 0x80]); await f.remoteA.put(binary, hash(binary)); assert.deepEqual(await f.remoteA.get(hash(binary)), binary);
  // Upload in another vault cannot expose an object under the same hash.
  const other = f.store.pair(f.store.createPair('Other').code, 'other');
  assert.throws(() => f.store.getObject(other.vaultId, hash(Buffer.alloc(0))), /不存在/);
});
test('concurrent revisions retain branches, idempotency and explicit merge', async t => {
  const f = await fixture(t), base = Buffer.from('base');
  await f.remoteA.put(base, hash(base));
  const root = revision(f.first.deviceId, base); await f.remoteA.commit(root);
  const dataA = Buffer.from('A'), dataB = Buffer.from('B');
  await f.remoteA.put(dataA, hash(dataA)); await f.remoteB.put(dataB, hash(dataB));
  const a = revision(f.first.deviceId, dataA, { fileId: root.fileId, parents: [root.id] });
  const b = revision(f.second.deviceId, dataB, { fileId: root.fileId, parents: [root.id] });
  await Promise.all([f.remoteA.commit(a), f.remoteB.commit(b)]);
  assert.equal((await f.remoteA.snapshot()).files[0].heads.length, 2);
  const once = await f.remoteA.commit(a), twice = await f.remoteA.commit(a); assert.equal(once.seq, twice.seq);
  await assert.rejects(f.remoteA.commit({ ...a, path: 'changed.md' }), /不同内容/);
  const merge = revision(f.first.deviceId, dataA, { fileId: root.fileId, parents: [a.id, b.id] });
  await f.remoteA.commit(merge);
  assert.deepEqual((await f.remoteA.snapshot()).files[0].heads.map(h => h.id), [merge.id]);
  assert.equal((await f.remoteA.history(root.fileId)).length, 4);
});
test('invalid paths, unknown parents, forged device and path collisions do not commit', async t => {
  const f = await fixture(t), data = Buffer.from('note'); await f.remoteA.put(data, hash(data));
  for (const path of ['../evil.md', '.obsidian/x.md', 'CON.md', 'a\\b.md', 'A/../b.md', 'file.md.', 'a//b.md', '/absolute.md', 'e\u0301.md']) assert.throws(() => validatePath(path));
  const r = revision(f.first.deviceId, data, { path: 'Folder/Note.md' }); await f.remoteA.commit(r);
  await assert.rejects(f.remoteA.commit(revision(f.first.deviceId, data, { path: 'folder/note.md' })), /路径/);
  await assert.rejects(f.remoteA.commit(revision(f.first.deviceId, data, { path: 'Folder/Note.md/child.md' })), /路径/);
  await assert.rejects(f.remoteA.commit(revision(f.first.deviceId, data, { parents: [id()] })), /父修订/);
  await assert.rejects(f.remoteA.commit(revision(f.second.deviceId, data)), /当前设备/);
  assert.equal((await f.remoteA.snapshot()).files.length, 1);
});
test('incremental pagination, epoch checks, backup and restoration preserve history', async t => {
  const f = await fixture(t), data = Buffer.from('x'); f.store.putObject(f.first.vaultId, hash(data), data);
  let last = revision(f.first.deviceId, data);
  for (let n = 0; n < 105; n++) {
    if (n) last = revision(f.first.deviceId, data, { fileId: last.fileId, parents: [last.id] });
    f.store.commit(f.first.vaultId, last, f.first.deviceId);
  }
  const snapshot = f.store.snapshot(f.first.vaultId);
  const first = f.store.changes(f.first.vaultId, 0, snapshot.epoch);
  assert.equal(first.changes.length, 100); assert.equal(first.more, true);
  const second = f.store.changes(f.first.vaultId, first.cursor, snapshot.epoch);
  assert.equal(second.changes.length, 5); assert.equal(second.cursor, snapshot.cursor);
  assert.throws(() => f.store.changes(f.first.vaultId, 0, 'old'), /重新核对/);
  const backup = join(f.root, 'backup'); f.store.backup(backup); assert.equal(existsSync(join(backup, 'backup.json')), true);
  const restored = new Store(backup, true);
  try {
    assert.equal(restored.serverId, f.store.serverId); assert.notEqual(restored.epoch, f.store.epoch);
    assert.equal(restored.snapshot(f.first.vaultId).files[0].heads[0].id, last.id);
    assert.deepEqual(restored.getObject(f.first.vaultId, hash(data)), data);
  } finally { restored.close(); }
});
test('changes long polling holds the request and returns as soon as a device commits', async t => {
  const f = await fixture(t);
  const snapshot = f.store.snapshot(f.first.vaultId);
  const headers = { Authorization: 'Bearer ' + f.first.token };
  const path = `/v1/vaults/${f.first.vaultId}/changes?after=${snapshot.cursor}&epoch=${encodeURIComponent(snapshot.epoch)}`;

  // Nothing to report: the request is released at the deadline, not before.
  const idleStart = Date.now();
  const idle = await transport(f.url + path + '&wait=1', 'GET', headers);
  const idleMs = Date.now() - idleStart;
  assert.equal(idle.status, 200);
  assert.deepEqual(JSON.parse(idle.body.toString('utf8')).changes, []);
  assert.ok(idleMs >= 900 && idleMs < 4000, `idle long poll returned after ${idleMs} ms`);

  // A commit made by another device releases the parked request immediately.
  const started = Date.now();
  const pending = transport(f.url + path + '&wait=8', 'GET', headers);
  await new Promise(done => setTimeout(done, 200));
  const data = Buffer.from('另一个设备写入');
  f.store.putObject(f.first.vaultId, hash(data), data);
  f.store.commit(f.first.vaultId, revision(f.first.deviceId, data), f.first.deviceId);
  const response = await pending;
  const body = JSON.parse(response.body.toString('utf8'));
  assert.equal(response.status, 200);
  assert.equal(body.changes.length, 1);
  assert.equal(body.changes[0].file.heads[0].path, 'note.md');
  assert.ok(Date.now() - started < 4000, 'commit should wake the long poll well before the wait expires');
});
test('an idle long poll answers from the page it already has instead of re-reading changes', async t => {
  const f = await fixture(t);
  const snapshot = f.store.snapshot(f.first.vaultId);
  let reads = 0; const changes = f.store.changes.bind(f.store);
  f.store.changes = ((...args: Parameters<typeof changes>) => { reads++; return changes(...args); }) as typeof f.store.changes;

  const started = Date.now();
  const response = await transport(`${f.url}/v1/vaults/${f.first.vaultId}/changes?after=${snapshot.cursor}&epoch=${encodeURIComponent(snapshot.epoch)}&wait=1`, 'GET', { Authorization: 'Bearer ' + f.first.token });
  assert.equal(response.status, 200);
  assert.deepEqual(JSON.parse(response.body.toString('utf8')).changes, []);
  assert.ok(Date.now() - started >= 900);
  // One read before parking, none after the wait expires: an idle device costs a
  // single change query per cycle instead of a second one that can only be empty.
  assert.equal(reads, 1);
  // The waiter reports the timeout rather than pretending something changed.
  assert.equal(await f.store.waitForChange(f.first.vaultId, snapshot.cursor, snapshot.epoch, 30), false);
});
test('changes wait parameter is bounded and ignores malformed values', () => {
  assert.equal(parseChangesWait(null), 0);
  assert.equal(parseChangesWait(''), 0);
  assert.equal(parseChangesWait('0'), 0);
  assert.equal(parseChangesWait('-3'), 0);
  assert.equal(parseChangesWait('abc'), 0);
  assert.equal(parseChangesWait('0.4'), 1);
  assert.equal(parseChangesWait('3'), 3);
  assert.equal(parseChangesWait('9999'), MAX_CHANGES_WAIT_SECONDS);
});
test('trusted proxy mode keys rate limits by the client hop and ignores spoofed prefixes', async t => {
  const runtime = resolve('.test-runtime'), root = join(runtime, 'proxy-' + id()); mkdirSync(root, { recursive: true });
  const store = new Store(join(root, 'data'), true), server = makeServer(store, undefined, undefined, undefined, { trustProxy: true });
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  t.after(async () => {
    await new Promise<void>(done => { server.close(() => done()); server.closeAllConnections(); }); store.close();
    if (!resolve(root).startsWith(runtime + sep)) throw new Error('Unsafe test cleanup target');
    rmSync(root, { recursive: true, force: true });
  });
  const attempt = (forwarded: string) => transport(url + '/v1/pair', 'POST',
    { 'Content-Type': 'application/json', 'X-Forwarded-For': forwarded },
    Buffer.from(JSON.stringify({ code: 'a'.repeat(24), deviceName: 'unknown' })));
  for (let n = 0; n < 10; n++) assert.equal((await attempt('198.51.100.1')).status, 401);
  assert.equal((await attempt('198.51.100.1')).status, 429);
  // A different client behind the same proxy keeps its own bucket.
  assert.equal((await attempt('198.51.100.2')).status, 401);
  // Client supplied entries are not the trusted right-most hop.
  assert.equal((await attempt('192.0.2.1, 198.51.100.3')).status, 401);
});
test('clientAddress only trusts X-Forwarded-For when explicitly enabled and validates the hop', () => {
  const request = (forwarded?: string | string[], remoteAddress = '10.0.0.5') => ({ socket: { remoteAddress }, headers: { 'x-forwarded-for': forwarded } }) as unknown as Parameters<typeof clientAddress>[0];
  assert.equal(clientAddress(request('198.51.100.9'), false), '10.0.0.5');
  assert.equal(clientAddress(request('198.51.100.9'), true), '198.51.100.9');
  assert.equal(clientAddress(request('192.0.2.1, 198.51.100.9'), true), '198.51.100.9');
  assert.equal(clientAddress(request(undefined), true), '10.0.0.5');
  assert.equal(clientAddress(request('not-an-address'), true), '10.0.0.5');
  assert.equal(clientAddress(request(''), true), '10.0.0.5');
  assert.equal(clientAddress(request('198.51.100.9, "quoted"'), true), '10.0.0.5');
  assert.equal(clientAddress(request(['198.51.100.8', '198.51.100.9']), true), '198.51.100.9');
  // An allowlist only trusts the header when the peer really is the proxy.
  assert.equal(clientAddress(request('198.51.100.9', '127.0.0.1'), ['127.0.0.1']), '198.51.100.9');
  assert.equal(clientAddress(request('198.51.100.9', '::ffff:127.0.0.1'), ['127.0.0.1']), '198.51.100.9');
  assert.equal(clientAddress(request('198.51.100.9', '10.0.0.5'), ['127.0.0.1']), '10.0.0.5');
  assert.equal(clientAddress(request('198.51.100.9', '::ffff:10.0.0.5'), true), '198.51.100.9');
});
test('SYNC_TRUST_PROXY parsing accepts false, true and a proxy allowlist', () => {
  assert.equal(parseTrustProxy(undefined), false);
  assert.equal(parseTrustProxy(''), false);
  assert.equal(parseTrustProxy('false'), false);
  assert.equal(parseTrustProxy(' true '), true);
  assert.deepEqual(parseTrustProxy('127.0.0.1, ::ffff:172.18.0.1'), ['127.0.0.1', '172.18.0.1']);
  assert.equal(parseTrustProxy(' , '), false);
});

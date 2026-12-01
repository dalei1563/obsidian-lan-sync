import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { spawn } from 'node:child_process';
import { Store } from '../server/store';
import { id } from '../shared/protocol';

function runtime() {
  const base = resolve('.test-runtime'), root = join(base, 'cli-invite-' + id()); mkdirSync(root, { recursive: true });
  return { base, root };
}
function cleanup(base: string, root: string) {
  if (!resolve(root).startsWith(base + sep)) throw new Error('Unsafe cleanup target');
  rmSync(root, { recursive: true, force: true });
}
function invoke(args: string[]): Promise<{ code: number | null; out: string; err: string }> {
  return new Promise((done, fail) => {
    const child = spawn(process.execPath, ['dist/server/cli.cjs', ...args], {
      env: { ...process.env, SYNC_BACKEND: 'sqlite' }, windowsHide: true, timeout: 60000,
    });
    let out = '', err = '';
    child.stdout.on('data', b => { out += b; });
    child.stderr.on('data', b => { err += b; });
    child.once('error', fail);
    child.once('close', code => done({ code, out, err }));
  });
}
const vaultIdOf = (out: string) => /^Vault: (\S+)$/m.exec(out)?.[1];

test('a default vault deleted from the admin console does not break later invite commands', async t => {
  const { base, root } = runtime();
  t.after(() => cleanup(base, root));
  const pointer = join(root, 'default-vault');

  const first = await invoke(['invite', '--data', root, '--url', 'http://127.0.0.1:27123', '--name', '会话记录']);
  assert.equal(first.code, 0, first.err);
  const firstId = vaultIdOf(first.out);
  assert.ok(firstId, first.out);
  assert.equal(readFileSync(pointer, 'utf8'), firstId, 'the first invite records the default vault');

  // Deleting the vault is what the admin console does; the CLI pointer is not part of it.
  const store = new Store(root);
  try { store.deleteVault(firstId, '会话记录'); } finally { store.close(); }

  const second = await invoke(['invite', '--data', root, '--url', 'http://127.0.0.1:27123', '--name', '会话记录']);
  assert.equal(second.code, 0, second.err);
  const secondId = vaultIdOf(second.out);
  assert.ok(secondId, second.out);
  assert.notEqual(secondId, firstId, 'a fresh vault replaces the deleted default');
  assert.match(second.err, /no longer exists/, 'the stale pointer is reported, not silently ignored');
  assert.equal(readFileSync(pointer, 'utf8'), secondId, 'the pointer records the replacement vault');
  assert.equal(existsSync(pointer), true);

  const third = await invoke(['invite', '--data', root, '--url', 'http://127.0.0.1:27123', '--name', '会话记录']);
  assert.equal(third.code, 0, third.err);
  assert.equal(vaultIdOf(third.out), secondId, 'repeated invites keep joining the replacement vault');
  assert.equal(third.err.trim(), '', 'a healthy pointer is not reported as stale');
});

test('an explicit --vault that does not exist still fails instead of creating a vault', async t => {
  const { base, root } = runtime();
  t.after(() => cleanup(base, root));
  const missing = id();
  const result = await invoke(['invite', '--data', root, '--url', 'http://127.0.0.1:27123', '--vault', missing]);
  assert.notEqual(result.code, 0);
  assert.match(result.err, /不存在/);
  assert.equal(existsSync(join(root, 'default-vault')), false, 'a failed invite must not record a default vault');
});

test('--new-vault creates a separate vault without moving the default pointer', async t => {
  const { base, root } = runtime();
  t.after(() => cleanup(base, root));
  const pointer = join(root, 'default-vault');
  const first = await invoke(['invite', '--data', root, '--url', 'http://127.0.0.1:27123', '--name', '默认库']);
  assert.equal(first.code, 0, first.err);
  const defaultId = vaultIdOf(first.out)!;
  const separate = await invoke(['invite', '--data', root, '--url', 'http://127.0.0.1:27123', '--name', '独立库', '--new-vault']);
  assert.equal(separate.code, 0, separate.err);
  const separateId = vaultIdOf(separate.out)!;
  assert.notEqual(separateId, defaultId);
  assert.equal(readFileSync(pointer, 'utf8'), defaultId, '--new-vault leaves the default alone');
  const again = await invoke(['invite', '--data', root, '--url', 'http://127.0.0.1:27123', '--name', '默认库']);
  assert.equal(vaultIdOf(again.out), defaultId);
});

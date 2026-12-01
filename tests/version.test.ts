import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { VERSION } from '../shared/version';

const read = (path: string) => readFileSync(path, 'utf8');

test('CLI, admin console, plugin manifest and deployment scripts agree on one version', () => {
  const pkg = JSON.parse(read('package.json')) as { version: string };
  const lock = JSON.parse(read('package-lock.json')) as { version: string; packages: Record<string, { version?: string }> };
  const manifest = JSON.parse(read('manifest.json')) as { version: string };
  assert.equal(pkg.version, VERSION, 'package.json');
  assert.equal(lock.version, VERSION, 'package-lock.json');
  assert.equal(lock.packages['']?.version, VERSION, 'package-lock.json root package');
  assert.equal(manifest.version, VERSION, 'manifest.json');
  const setup = /^prefix=''; public_url=''; version='([0-9]+\.[0-9]+\.[0-9]+)'/m.exec(read('deployment/setup-images.sh'));
  assert.equal(setup?.[1], VERSION, 'deployment/setup-images.sh default');
  assert.match(read('deployment/bootstrap-images.sh'), new RegExp(`--version ${VERSION.replace(/\./g, '\\.')}\\b`), 'deployment/bootstrap-images.sh');
});

test('the CLI reports the current version instead of a hard-coded older one', () => {
  const cli = read('server/cli.ts');
  assert.match(cli, /LAN Note Sync \$\{VERSION\}/, 'server/cli.ts help banner');
  assert.match(cli, /from '\.\.\/shared\/version'/, 'server/cli.ts imports the shared version');
  const admin = read('server/admin.ts');
  assert.match(admin, /options\.version \?\? VERSION/, 'server/admin.ts fallback version');
});

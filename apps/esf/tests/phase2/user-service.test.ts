import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { promisify } from 'node:util';
import { registerInstance } from '../../src/bootstrap/instance.js';
import { enableUserService } from '../../src/bootstrap/user-service.js';

const exec = promisify(execFile);

async function fixture(t: TestContext) {
  const dir = await mkdtemp(join(await realpath(tmpdir()), 'esf-systemd-'));
  const root = join(dir, 'project');
  const config = join(dir, 'config');
  const bin = join(dir, 'bin');
  const priorPath = process.env.PATH;
  const priorConfig = process.env.XDG_CONFIG_HOME;
  t.after(async () => {
    if (priorPath === undefined) delete process.env.PATH; else process.env.PATH = priorPath;
    if (priorConfig === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = priorConfig;
    await rm(dir, { recursive: true, force: true });
  });
  await mkdir(root);
  await mkdir(bin);
  // Install real unit files into a temporary config tree, but never enable or
  // start anything in the operator's systemd session during the test.
  await symlink('/usr/bin/true', join(bin, 'systemctl'));
  process.env.PATH = `${bin}:${priorPath ?? ''}`;
  process.env.XDG_CONFIG_HOME = config;
  const entry = await registerInstance(root, join(dir, 'state'));
  const file = join(config, 'systemd', 'user', `eregion-esf@${entry.id}.service`);
  return { entry, file, bin };
}

test('generated_user_unit_passes_systemd_validation', async (t) => {
  const { entry, file } = await fixture(t);
  await enableUserService(entry, '');
  await exec('/usr/bin/systemd-analyze', ['--user', 'verify', file]);
});

test('user_unit_prefers_the_validated_runtime_even_when_path_contains_an_older_node', async (t) => {
  const { entry, file, bin } = await fixture(t);
  await writeFile(join(bin, 'node'), '#!/bin/sh\nprintf "v22.16.0\\n"\n', { mode: 0o700 });
  await enableUserService(entry, '');
  const unit = await readFile(file, 'utf8');
  const environment = unit.split('\n').find((line) => line.startsWith('Environment="PATH='));
  assert.ok(environment?.startsWith(`Environment="PATH=${dirname(process.execPath)}:`), environment);
  assert.ok(unit.includes(`ExecStart=:"${process.execPath}"`));
});

test('setup_repairs_only_the_legacy_quoted_working_directory', async (t) => {
  const { entry, file } = await fixture(t);
  await enableUserService(entry, '');
  const current = await readFile(file, 'utf8');
  const legacy = current.replace(/^WorkingDirectory=(\/[^\n]+)$/m, 'WorkingDirectory="$1"');
  assert.notEqual(legacy, current, 'the test must recreate the original broken directive');
  await writeFile(file, legacy);
  await enableUserService(entry, '');
  assert.equal(await readFile(file, 'utf8'), current);
  assert.deepEqual(await registerInstance(entry.root, join(entry.state, '..')), entry);

  const custom = legacy.replace('RestartSec=2', 'RestartSec=5');
  await writeFile(file, custom);
  await assert.rejects(enableUserService(entry, ''), /unit settings changed/);
  assert.equal(await readFile(file, 'utf8'), custom);
});

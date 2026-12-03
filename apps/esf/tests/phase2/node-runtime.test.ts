import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { selectEsfNode } from '../../src/bootstrap/node-runtime.js';

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'esf-node-selection-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  async function node(name: string, version: string) {
    const dir = join(root, name);
    await mkdir(dir);
    const file = join(dir, 'node');
    await writeFile(file, `#!/bin/sh\nprintf '%s\\n' '${version}'\n`, { mode: 0o700 });
    return { dir, file };
  }
  return { node };
}

test('setup_skips_the_old_nvm_node_and_selects_a_compatible_absolute_executable', async (t) => {
  const { node } = await fixture(t);
  const nvm = await node('nvm', 'v22.16.0');
  const system = await node('system', 'v26.13.1');
  const path = [nvm.dir, system.dir].join(delimiter);
  assert.equal(await selectEsfNode({ current: nvm.file, path, fallback: [] }), system.file);
  assert.equal(await selectEsfNode({ current: system.file, path, fallback: [] }), system.file);
});

test('setup_reports_the_node_version_and_path_when_no_compatible_runtime_is_available', async (t) => {
  const { node } = await fixture(t);
  const nvm = await node('old node', 'v22.16.0');
  await assert.rejects(selectEsfNode({ current: nvm.file, path: '', fallback: [] }), (error: Error) => {
    assert.match(error.message, /ESF requires Node 22\.19 or newer/);
    assert.match(error.message, /22\.16\.0/);
    assert.ok(error.message.includes(nvm.file));
    return true;
  });
});

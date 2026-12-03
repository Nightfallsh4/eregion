import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { test } from 'node:test';
import { stageNpmArtifacts } from '../../src/execution/npm-dependencies.js';

test('stages only lockfile-listed npm cache content and rejects missing or corrupted bytes', async (t) => {
  const temp = await mkdtemp(join(tmpdir(), 'esf-npm-artifact-'));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const cache = join(temp, 'cache');
  const destination = join(temp, 'destination');
  const payload = Buffer.from('fixture artifact');
  const digest = createHash('sha512').update(payload).digest();
  const hex = digest.toString('hex');
  const relative = join('content-v2', 'sha512', hex.slice(0, 2), hex.slice(2, 4), hex.slice(4));
  await writeFile(join(temp, 'package-lock.json'), JSON.stringify({ lockfileVersion: 3, packages: {
    '': {}, 'node_modules/a': { resolved: 'https://registry.npmjs.org/a/-/a-1.0.0.tgz', integrity: `sha512-${digest.toString('base64')}` },
  } }));
  await assert.rejects(stageNpmArtifacts(temp, destination, cache), /artifact missing/);
  const artifact = join(cache, relative);
  await mkdir(dirname(artifact), { recursive: true });
  await writeFile(artifact, 'corrupt bytes');
  await assert.rejects(stageNpmArtifacts(temp, destination, cache), /integrity/);
  await writeFile(artifact, payload);
  await writeFile(join(cache, 'unrelated'), 'not staged');
  assert.equal(await stageNpmArtifacts(temp, destination, cache), true);
  assert.deepEqual(await readFile(join(destination, '_cacache', relative)), payload);
  await assert.rejects(readFile(join(destination, '_cacache', 'unrelated')), { code: 'ENOENT' });
});

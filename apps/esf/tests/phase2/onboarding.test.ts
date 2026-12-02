import assert from 'node:assert/strict';
import { cp, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fixtureGit as git } from '../../src/bootstrap/fixture.js';
import { discoverRepos, enrolRepo, proposeRepoSetup } from '../../src/bootstrap/onboard-repo.js';
import { readProjectConfig } from '../../src/project/config.js';
import { registerInstance } from '../../src/bootstrap/instance.js';

async function project(t: TestContext, profile?: string) {
  const temp = await mkdtemp(join(tmpdir(), 'esf-onboarding-'));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const root = join(temp, 'project');
  const repo = join(root, 'app');
  const state = join(temp, 'state');
  await mkdir(join(repo, '.pi'), { recursive: true });
  await mkdir(state, { mode: 0o700 });
  await git(repo, 'init', '--initial-branch=dev', '--template=');
  await writeFile(join(repo, 'README.md'), 'Fixture project\n');
  if (profile) await writeFile(join(repo, '.pi/quality.json'), profile);
  await git(repo, 'add', '.');
  await git(repo, 'commit', '-m', 'Initial project');
  return { temp, root, repo, state, path: 'app', target: 'dev' as const };
}

const profile = JSON.stringify({ commands: { unit: 'sh check.sh' }, required: ['unit'] });

test('setup_reuses_url_and_only_enrols_after_target_commit', async (t) => {
  const p = await project(t);
  const instance = await registerInstance(p.root, p.state);
  assert.deepEqual(await registerInstance(join(p.root, '.'), p.state), instance);
  const proposal = await proposeRepoSetup({ ...p, setup: async () => ({
    files: { '.pi/quality.json': profile, 'check.sh': 'test -f README.md\n' }, conversation: ['Use the existing README as the smoke subject.'],
  }) });
  assert.deepEqual(proposal.files.sort(), ['.pi/quality.json', 'check.sh']);
  assert.equal((await readProjectConfig(p.root)).repo, undefined);
  await assert.rejects(git(p.repo, 'show', 'dev:check.sh'));
  const enrolled = await enrolRepo({ ...p, proposalId: proposal.id });
  assert.equal(await git(p.repo, 'rev-parse', 'dev'), enrolled.commit);
  assert.equal(await git(p.repo, 'show', 'dev:check.sh'), 'test -f README.md');
  assert.equal(JSON.parse(await git(p.repo, 'show', 'dev:.pi/quality.json')).mergeTarget, 'dev');
  assert.deepEqual((await readProjectConfig(p.root)).repo, { path: 'app', target: 'dev' });
  const copy = join(p.temp, 'copy');
  await cp(p.root, copy, { recursive: true });
  assert.notEqual((await registerInstance(copy, p.state)).id, instance.id);
});

test('bad_profile_is_repaired_existing_valid_checks_preserved', async (t) => {
  const bad = await project(t, '{broken');
  const proposal = await proposeRepoSetup({ ...bad, setup: async ({ force }) => {
    assert.equal(force, true);
    return { files: { '.pi/quality.json': '{"commands":{"unit":"true"},"required":["unit"]}' }, conversation: [] };
  } });
  await enrolRepo({ ...bad, proposalId: proposal.id });
  const good = await project(t, '{"commands":{"unit":"true","later":"false"},"required":["unit"],"timeoutMs":1500}');
  const edit = await proposeRepoSetup({ ...good, setup: async () => assert.fail('regenerated a valid profile') });
  await enrolRepo({ ...good, proposalId: edit.id });
  assert.deepEqual(JSON.parse(await git(good.repo, 'show', 'dev:.pi/quality.json')), {
    commands: { unit: 'true', later: 'false' }, required: ['unit'], timeoutMs: 1500, mergeTarget: 'dev',
  });
});

test('failed_checks_or_outside_path_never_enrol', async (t) => {
  const p = await project(t, '{"commands":{"unit":"echo failure; exit 2"},"required":["unit"]}');
  const base = await git(p.repo, 'rev-parse', 'dev');
  const outside = await project(t);
  await symlink(outside.repo, join(p.root, 'escape'));
  await git(p.repo, 'worktree', 'add', '--detach', join(p.root, 'linked'), 'dev');
  assert.deepEqual((await discoverRepos(p.root)).map((r) => r.path), ['app']);
  for (const path of ['escape', 'linked', '../outside']) await assert.rejects(proposeRepoSetup({ ...p, path }));
  await assert.rejects(proposeRepoSetup(p), /unit.*failure/s);
  assert.equal((await readProjectConfig(p.root)).repo, undefined);
  assert.equal(await git(p.repo, 'rev-parse', 'dev'), base);
});

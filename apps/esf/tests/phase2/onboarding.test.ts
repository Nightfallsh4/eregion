import assert from 'node:assert/strict';
import { cp, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fixtureGit as git } from '../../src/bootstrap/fixture.js';
import * as setup from '../../src/bootstrap/onboard-repo.js';
import { discoverRepos, enrolRepo, proposeRepoSetup } from '../../src/bootstrap/onboard-repo.js';
import { readProjectConfig } from '../../src/project/config.js';
import { registerInstance } from '../../src/bootstrap/instance.js';
import { sandboxTools } from '../../src/execution/sandbox.js';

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

test('generated setup retries an unavailable sandbox command before asking for approval', async (t) => {
  const p = await project(t);
  await writeFile(join(p.repo, 'app.js'), 'export const status = "Ready";\n');
  await git(p.repo, 'add', 'app.js');
  await git(p.repo, 'commit', '-m', 'Add app');
  const target = await git(p.repo, 'rev-parse', 'dev');
  let turns = 0;
  const proposal = await proposeRepoSetup({ ...p, setup: async ({ failure }) => {
    const files: Record<string, string> = {};
    turns++;
    if (turns === 1) {
      assert.equal(failure, undefined);
      files['.pi/quality.json'] = JSON.stringify({ commands: { format: 'npx prettier --check .' }, required: ['format'] });
      files['failed-attempt.sh'] = 'exit 1\n';
      return { files, conversation: ['Try the npx check.'] };
    }
    assert.equal(turns, 2);
    assert.equal(failure?.name, 'format');
    assert.match(failure?.output ?? '', /npx.*command not found/);
    files['.pi/quality.json'] = JSON.stringify({ commands: { syntax: 'node --check app.js' }, required: ['syntax'] });
    return { files, conversation: ['Syntax only; dependency-based formatting checks are unavailable.'] };
  } });
  assert.equal(turns, 2);
  assert.equal(await git(p.repo, 'rev-parse', 'dev'), target);
  assert.deepEqual(proposal.files, ['.pi/quality.json']);
  assert.deepEqual(proposal.checks.map(({ name, exitCode }) => [name, exitCode]), [['syntax', 0]]);
  assert.match(proposal.conversation.join('\n'), /format.*unavailable/i);
  const enrolled = await enrolRepo({ ...p, proposalId: proposal.id });
  assert.equal(await git(p.repo, 'rev-parse', 'dev'), enrolled.commit);
});

test('setup never replaces an existing valid profile when its tool is unavailable', async (t) => {
  const p = await project(t, JSON.stringify({ commands: { format: 'npx prettier --check .' }, required: ['format'] }));
  await assert.rejects(proposeRepoSetup({ ...p, setup: async () => assert.fail('Existing profile was replaced') }), /npx.*command not found/);
  assert.equal(await setup.pendingRepoSetup(p.state), undefined);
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

test('valid_pi_quality_names_and_formatting_are_preserved', async (t) => {
  const quality = { commands: { 'unit:smoke': ' true ' }, required: [' unit:smoke '], timeoutMs: 500 };
  const p = await project(t, JSON.stringify(quality));
  const proposal = await proposeRepoSetup({ ...p, setup: async () => assert.fail('regenerated a valid Pi profile') });
  await enrolRepo({ ...p, proposalId: proposal.id });
  assert.deepEqual(JSON.parse(await git(p.repo, 'show', 'dev:.pi/quality.json')), { ...quality, mergeTarget: 'dev' });
});

test('sandbox package tools run repo scripts without host home or installed dependency mounts', async (t) => {
  const tools = ['npm', 'bun'].filter((tool) => sandboxTools().includes(tool));
  if (!tools.length) return t.skip('Neither optional package runtime is installed on this host');
  const commands = Object.fromEntries(tools.map((tool) => [tool, `${tool} run validate`]));
  const p = await project(t, JSON.stringify({ commands, required: tools }));
  await writeFile(join(p.repo, 'package.json'), JSON.stringify({ scripts: { validate: 'test "$HOME" = /tmp/home && test ! -e node_modules/host-only && test ! -e /usr/lib/node_modules/tsx' } }));
  await git(p.repo, 'add', 'package.json');
  await git(p.repo, 'commit', '-m', 'Add offline package script');
  await mkdir(join(p.repo, 'node_modules', 'host-only'), { recursive: true });
  const proposal = await proposeRepoSetup(p);
  assert.deepEqual(proposal.checks.map(({ name, exitCode }) => [name, exitCode]), tools.map((tool) => [tool, 0]));
});

test('onboarding_checks_independently_see_the_approved_tree', async (t) => {
  const commands = { scratch: 'printf temporary > README.md', original: 'test "$(cat README.md)" = "Fixture project"' };
  const p = await project(t, JSON.stringify({ commands, required: ['scratch', 'original'] }));
  const proposal = await proposeRepoSetup(p);
  assert.deepEqual(proposal.checks.map((check) => check.exitCode), [0, 0]);
  await enrolRepo({ ...p, proposalId: proposal.id });
  assert.equal(await git(p.repo, 'show', 'dev:README.md'), 'Fixture project');
});

test('the_latest_setup_proposal_survives_reopen_and_stale_approval_fails', async (t) => {
  const p = await project(t, '{"commands":{"unit":"true"},"required":["unit"]}');
  const base = await git(p.repo, 'rev-parse', 'dev');
  const old = await proposeRepoSetup(p);
  const latest = await proposeRepoSetup({ ...p, reviewService: undefined });
  await assert.rejects(enrolRepo({ ...p, proposalId: old.id }), /superseded/i);
  assert.equal(await git(p.repo, 'rev-parse', 'dev'), base);
  assert.equal((await setup.pendingRepoSetup(p.state))?.id, latest.id);
  await enrolRepo({ ...p, proposalId: latest.id });
  assert.equal(await setup.pendingRepoSetup(p.state), undefined);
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

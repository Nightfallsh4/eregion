import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { fixtureGit as git } from '../../src/bootstrap/fixture.js';
import { registerInstance } from '../../src/bootstrap/instance.js';
import { enrolRepo, proposeRepoSetup } from '../../src/bootstrap/onboard-repo.js';
import { startEsf } from '../../src/service.js';
import type { FeatureReviewer, ManagerTurn, ProjectSnapshot } from '../../src/tasks/manager.js';
import { selectReadyRuns } from '../../src/execution/scheduler.js';

const createIgnoredDependency = `node -e "const fs = require('node:fs'); fs.mkdirSync('node_modules', { recursive: true }); fs.writeFileSync('node_modules/fixture', 'dependency');"`;
const row = (repo: string) => ({ repo, workflow: 'b' as const, reason: 'A scoped change.', instruction: 'Change status.txt from Ready to Available' });
async function project(t: TestContext, managerTurn: ManagerTurn, reviewFeature?: FeatureReviewer, npmFixture = false) {
  const temp = await mkdtemp(join(tmpdir(), 'esf-routing-'));
  const root = join(temp, 'project');
  t.after(() => rm(temp, { recursive: true, force: true }));
  for (const path of ['api', 'web']) {
    const repo = join(root, path);
    await mkdir(join(repo, '.pi'), { recursive: true });
    await git(repo, 'init', '--initial-branch=dev', '--template=');
    await writeFile(join(repo, '.pi/quality.json'), JSON.stringify({ commands: { unit: 'test -s status.txt && if test -f status.test.sh; then sh status.test.sh; fi' }, required: ['unit'], mergeTarget: 'dev' }));
    await writeFile(join(repo, 'status.txt'), 'Ready\n');
    if (npmFixture) {
      await writeFile(join(repo, 'package.json'), JSON.stringify({ name: 'esf-fixture', scripts: { test: 'read -r label < status.txt && test "$label" = Available' } }));
      await writeFile(join(repo, 'package-lock.json'), JSON.stringify({ name: 'esf-fixture', lockfileVersion: 3, packages: { '': { name: 'esf-fixture' } } }));
    }
    await git(repo, 'add', '.'); await git(repo, 'commit', '-m', 'Initial');
  }
  const project = await registerInstance(root, join(temp, 'state'));
  for (const path of ['api', 'web']) {
    const proposal = await proposeRepoSetup({ root, state: project.state, path, target: 'dev' });
    await enrolRepo({ root, state: project.state, proposalId: proposal.id });
  }
  const app = await startEsf({ project, managerTurn, reviewFeature, testProvider: true });
  t.after(() => app.close());
  const ticket = new URL(await app.pairingLink()).hash.slice(1);
  const pair = await fetch(`${app.origin}/api/v1/pair`, { method: 'POST', headers: { Origin: app.origin, 'Content-Type': 'application/json' }, body: JSON.stringify({ ticket }) });
  assert.equal(pair.status, 200);
  const { csrf } = await pair.json();
  const headers = { Origin: app.origin, Cookie: pair.headers.get('set-cookie')!.split(';')[0], 'X-ESF-CSRF': csrf, 'Content-Type': 'application/json' };
  const action = (requestId: string, kind: string, input: object) => fetch(`${app.origin}/api/v1/actions`, { method: 'POST', headers,
    body: JSON.stringify({ requestId, kind, input }) });
  async function until(predicate: (view: ProjectSnapshot) => unknown) {
    const deadline = Date.now() + 45_000;
    let latest: ProjectSnapshot | undefined;
    do {
      const response = await fetch(`${app.origin}/api/v1/snapshot`, { headers });
      assert.equal(response.status, 200);
      const view = latest = (await response.json()).snapshot.project as ProjectSnapshot;
      if (predicate(view)) return view;
      if (view.tasks[0]?.status === 'blocked' && view.tasks[0].run) break;
      await wait(80);
    } while (Date.now() < deadline);
    assert.fail(`Expected durable project state: ${JSON.stringify(latest?.tasks)}`);
  }
  return { action, until, project };
}

test('approved repository tests recover a saved feature without another worker run', async (t) => {
  const { action, until } = await project(t, async () => ({ kind: 'task', title: 'Change label', instruction: 'Change label and run npm test', integrationRequired: false,
    assignments: [{ ...row('api'), instruction: 'Change status.txt from Ready to Available and run npm test.' }] }),
  async (task) => {
    const passed = !!task.merge?.evidence?.checks.some((check) => check.command === 'npm test' && check.exitCode === 0);
    return { accept: passed, reason: passed ? 'The exact candidate passed npm test.' : 'The repository suite did not run.' };
  }, true);
  await action('chat', 'chat.submit', { text: 'Change the API label and run npm test' });
  const task = (await until((view) => view.tasks.length)).tasks[0];
  await action('approve', 'route.resolve', { id: task.id, expectedRevision: 1, choice: 'approve' });
  const run = (await until((view) => view.tasks[0]?.run?.phase === 'waiting-for-check')).tasks[0].run!;
  await action('checks', 'decision.resolve', { id: run.id, choice: 'approve' });
  const blocked = (await until((view) => view.tasks[0]?.status === 'blocked')).tasks[0];
  assert.equal(blocked.run?.phase, 'feature-ready');
  assert.equal((await action('stale-test', 'landing.npm-test', { id: task.id, runId: 'stale' })).status, 409);
  assert.equal((await action('test', 'landing.npm-test', { id: task.id, runId: run.id })).status, 202);
  const done = (await until((view) => view.tasks[0]?.status === 'done')).tasks[0];
  assert.equal(done.run?.id, run.id);
  assert.equal(done.merge?.receipt?.commit, blocked.run?.commit);
});

test('re-review saved feature rejects a moved ref and reuses the exact published run', async (t) => {
  let accepted = false;
  const { action, until, project: instance } = await project(t, async () => ({ kind: 'task', title: 'Change label', instruction: row('api').instruction,
    integrationRequired: false, assignments: [row('api')] }), async () => ({ accept: accepted, reason: 'Fixture landing verdict.' }));
  await action('chat', 'chat.submit', { text: 'Change the API label' });
  const task = (await until((view) => view.tasks.length)).tasks[0];
  await action('approve', 'route.resolve', { id: task.id, expectedRevision: 1, choice: 'approve' });
  const pending = (await until((view) => view.tasks[0]?.run?.phase === 'waiting-for-check')).tasks[0].run!;
  await action('checks', 'decision.resolve', { id: pending.id, choice: 'approve' });
  const saved = (await until((view) => view.tasks[0]?.status === 'blocked')).tasks[0].run!;
  const repo = join(instance.root, 'api');
  const base = await git(repo, 'rev-parse', 'dev');
  const ref = `refs/heads/esf/${saved.id}`;
  const input = { id: task.id, runId: saved.id, savedRunId: saved.id, commit: saved.commit };
  await git(repo, 'update-ref', ref, base);
  assert.equal((await action('moved', 'workflow.review-saved', input)).status, 409);
  await git(repo, 'update-ref', ref, saved.commit!);
  accepted = true;
  assert.equal((await action('recover', 'workflow.review-saved', input)).status, 202);
  assert.equal((await action('recover', 'workflow.review-saved', input)).status, 202);
  const done = (await until((view) => view.tasks[0]?.status === 'done')).tasks[0];
  assert.equal(done.run?.id, saved.id);
  assert.equal(done.merge?.receipt?.commit, saved.commit);
  assert.ok(done.merge?.evidence?.passed);
});

test('re-review saved feature preserves the sibling and requires integration evidence', async (t) => {
  const requirement = row('api').instruction;
  const reviewed: string[] = [];
  const { action, until, project: instance } = await project(t, async () => ({ kind: 'task', title: 'Change labels', instruction: 'Change both labels',
    integrationRequired: true, scenario: { entry: 'web', instructions: 'Check the combined application.',
      checks: [{ repo: 'api', path: '/status', contains: 'Available', requirement }] }, assignments: [row('api'), row('web')] }), async (task) => {
    if (task.route.repo === 'web') return { accept: true, reason: 'Web feature verified.' };
    reviewed.push(task.run!.commit!);
    return reviewed.length === 1 ? { accept: false, reason: 'Fixture asks for a repair.', unmet: requirement }
      : { accept: true, reason: 'Saved API feature verified.' };
  });
  await action('chat', 'chat.submit', { text: 'Change both labels' });
  const [api, web] = (await until((view) => view.tasks[0]?.assignments?.length === 2)).tasks[0].assignments!;
  const assignments = (view: ProjectSnapshot) => view.tasks[0]?.assignments ?? [];
  const approveRoute = (id: string) => action(`approve-${id}`, 'route.resolve', { id, expectedRevision: 1, choice: 'approve' });
  const decide = (id: string, choice: string) => action(`check-${id}`, 'decision.resolve', { id, choice });
  await approveRoute(web.id);
  const webRun = assignments(await until((view) => assignments(view)[1]?.run?.phase === 'waiting-for-check'))[1].run!;
  await decide(webRun.id, 'approve');
  const sibling = assignments(await until((view) => assignments(view)[1]?.status === 'feature-ready'))[1].run!;
  await approveRoute(api.id);
  const apiRun = assignments(await until((view) => assignments(view)[0]?.run?.phase === 'waiting-for-check'))[0].run!;
  await decide(apiRun.id, 'approve');
  const repair = assignments(await until((view) => assignments(view)[0]?.run?.phase === 'waiting-for-check' && assignments(view)[0].run?.id !== apiRun.id))[0].run!;
  await decide(repair.id, 'reject');
  const blocked = assignments(await until((view) => assignments(view)[0]?.status === 'blocked'))[0];
  const commit = reviewed[0];
  const select = { id: api.id, runId: repair.id, savedRunId: apiRun.id, commit };
  const apiRepo = join(instance.root, 'api');
  const webRepo = join(instance.root, 'web');
  const bases = await Promise.all([apiRepo, webRepo].map((repo) => git(repo, 'rev-parse', 'dev')));
  const ref = `refs/heads/esf/${apiRun.id}`;
  assert.equal((await action('stale', 'workflow.review-saved', { ...select, runId: apiRun.id })).status, 409);
  await git(apiRepo, 'update-ref', ref, bases[0]);
  assert.equal((await action('moved', 'workflow.review-saved', select)).status, 409);
  await git(apiRepo, 'update-ref', ref, commit);
  const statuses = await Promise.all(['recover-one', 'recover-two'].map(async (key) => (await action(key, 'workflow.review-saved', select)).status));
  assert.deepEqual(statuses.sort(), [202, 409]);
  const integrated = assignments(await until((view) => assignments(view)[0]?.status === 'merge-blocked'));
  assert.equal(integrated[0].run?.id, apiRun.id);
  assert.equal(integrated[0].earlierRuns?.at(-1)?.id, repair.id);
  assert.deepEqual(integrated[0].repairs, blocked.repairs);
  assert.equal(integrated[1].run?.commit, sibling.commit);
  assert.deepEqual(reviewed, [commit, commit]);
  assert.ok(integrated.every((assignment) => assignment.merge?.evidence?.passed && !assignment.merge.receipt));
  assert.deepEqual(await Promise.all([apiRepo, webRepo].map((repo) => git(repo, 'rev-parse', 'dev'))), bases);
});

test('a verified unchanged repair returns its published base to review without a dummy commit', async (t) => {
  const instruction = `${row('api').instruction} fixture-unchanged-repair`;
  const reviewed: string[] = [];
  const { action, until, project: instance } = await project(t, async () => ({ kind: 'task', title: 'Change label', instruction,
    integrationRequired: false, assignments: [{ ...row('api'), workflow: 'pbr', instruction }] }), async (task) => {
    reviewed.push(task.run!.commit!);
    return reviewed.length === 1 ? { accept: false, reason: 'Fixture asks for independent re-verification.', unmet: instruction }
      : { accept: true, reason: 'The already-existing change was verified.' };
  });
  await action('chat', 'chat.submit', { text: 'Change the API label' });
  const task = (await until((view) => view.tasks.length)).tasks[0];
  await action('approve', 'route.resolve', { id: task.id, expectedRevision: 1, choice: 'approve' });
  const original = (await until((view) => view.tasks[0]?.run?.phase === 'waiting-for-check')).tasks[0].run!;
  await action('original-checks', 'decision.resolve', { id: original.id, choice: 'approve' });
  const repair = (await until((view) => view.tasks[0]?.run?.phase === 'waiting-for-check' && view.tasks[0].run.id !== original.id)).tasks[0].run!;
  await action('repair-checks', 'decision.resolve', { id: repair.id, choice: 'approve' });
  const done = (await until((view) => view.tasks[0]?.status === 'done')).tasks[0];
  assert.deepEqual(reviewed, [done.merge?.receipt?.commit, done.merge?.receipt?.commit]);
  assert.equal(done.run?.id, original.id);
  assert.equal(done.earlierRuns?.at(-1)?.id, repair.id);
  await assert.rejects(git(join(instance.root, 'api'), 'rev-parse', '--verify', `refs/heads/esf/${repair.id}`));
});

test('an ordinary no-change run never publishes a feature', async (t) => {
  const { action, until, project: instance } = await project(t, async () => ({ kind: 'task', title: 'Change label', instruction: row('api').instruction,
    integrationRequired: false, assignments: [row('api')] }));
  const repo = join(instance.root, 'api');
  await writeFile(join(repo, 'status.txt'), 'Available\n');
  await git(repo, 'add', 'status.txt');
  await git(repo, 'commit', '-m', 'Set the requested label in the baseline');
  const base = await git(repo, 'rev-parse', 'dev');
  await action('chat', 'chat.submit', { text: 'Change the API label' });
  const task = (await until((view) => view.tasks.length)).tasks[0];
  await action('approve', 'route.resolve', { id: task.id, expectedRevision: 1, choice: 'approve' });
  const pending = (await until((view) => view.tasks[0]?.status === 'waiting-for-check')).tasks[0].run!;
  await action('check', 'decision.resolve', { id: pending.id, choice: 'approve' });
  const blocked = (await until((view) => view.tasks[0]?.status === 'blocked')).tasks[0];
  assert.match(blocked.blocker ?? '', /no changes to commit/i);
  assert.equal(blocked.savedFeatures, undefined);
  await assert.rejects(git(repo, 'rev-parse', '--verify', `refs/heads/esf/${pending.id}`));
  assert.equal(await git(repo, 'rev-parse', 'dev'), base);
});

const plan: ManagerTurn = async ({ message }) => ({ kind: 'task', title: 'Change labels', instruction: 'Two independent changes.', integrationRequired: false,
  assignments: message.revisionRequest ? [{ ...row('api'), reason: 'Revised API scope.' }] : [row('api'), row('web')] });

test('stale_tab_cannot_approve_revised_row', async (t) => {
  const { action, until } = await project(t, plan);
  assert.equal((await action('chat', 'chat.submit', { text: 'Change the API and web labels' })).status, 202);
  const first = (await until((view) => view.tasks[0]?.assignments?.length === 2)).tasks[0].assignments![0];
  assert.equal((await action('revise', 'route.revise', { id: first.id, expectedRevision: 1, feedback: 'Narrow the API scope.' })).status, 202);
  await until((view) => view.tasks[0]?.assignments?.[0]?.route.reason === 'Revised API scope.');
  assert.equal((await action('stale', 'route.resolve', { id: first.id, expectedRevision: 1, choice: 'approve' })).status, 409);
  const latest = (await until((view) => view.tasks[0]?.assignments?.[0]?.route.revision === 2)).tasks[0].assignments!;
  assert.equal(latest[0].status, 'needs-approval');
  assert.equal(latest[0].run, undefined);
  assert.equal(latest[1].route.revision, 1);
});

test('an explicit workflow revision keeps the integrated assignment and its requirements intact', async (t) => {
  const requirement = 'Change status.txt from Ready to Available';
  const { action, until } = await project(t, async ({ message }) => message.revisionRequest
    ? { kind: 'reply', reply: 'The existing route is sufficient.' }
    : { kind: 'task', title: 'Change labels', instruction: 'Two integrated changes.', integrationRequired: true,
      scenario: { entry: 'web', instructions: 'Inspect the API status through the web app.', checks: [{ repo: 'api', path: '/status', contains: 'Available', requirement }] },
      assignments: [{ ...row('api'), requirements: [requirement] }, { ...row('web'), workflow: 'pbt', dependsOn: ['api'], requirements: [requirement] }] });
  await action('chat', 'chat.submit', { text: 'Change the integrated labels' });
  const before = (await until((view) => view.tasks[0]?.assignments)).tasks[0];
  const [api, web] = before.assignments!;
  assert.equal((await action('revise', 'route.revise', { id: web.id, expectedRevision: 1, feedback: 'use /pbr for frontend app' })).status, 202);
  const after = (await until((view) => view.tasks[0]?.assignments?.[1]?.route.revision === 2 && !view.tasks[0].assignments[1].route.revising)).tasks[0];
  const [sameApi, revised] = after.assignments!;
  assert.equal(revised.route.workflow, 'pbr');
  assert.equal(revised.blocker, undefined);
  assert.equal(revised.route.choice, null);
  assert.equal(revised.instruction, web.instruction);
  assert.deepEqual(revised.requirements, web.requirements);
  assert.deepEqual(revised.dependsOn, web.dependsOn);
  assert.deepEqual(after.scenario, before.scenario);
  assert.deepEqual(sameApi, api);
});

test('PBT explains an unpinned test command and verifies it on retry only after pinning and approval', async (t) => {
  const { action, until, project: instance } = await project(t, async () => ({ kind: 'task', title: 'Change label', instruction: 'Change the API label.', integrationRequired: false,
    assignments: [{ ...row('api'), workflow: 'pbt', instruction: `${row('api').instruction} fixture-unpinned-npm-test` }] }), undefined, true);
  await action('chat', 'chat.submit', { text: 'Change the API label' });
  const task = (await until((view) => view.tasks.length)).tasks[0];
  await action('approve', 'route.resolve', { id: task.id, expectedRevision: 1, choice: 'approve' });
  const run = (await until((view) => view.tasks[0]?.run?.phase === 'waiting-for-check')).tasks[0].run!;
  assert.equal((await action('checks', 'decision.resolve', { id: run.id, choice: 'approve' })).status, 202);
  const blocked = (await until((view) => view.tasks[0]?.status === 'blocked')).tasks[0];
  assert.equal(blocked.run?.commit, undefined);
  assert.match(blocked.blocker ?? '', /npm test.*not pinned.*quality\.json/i);

  const repo = join(instance.root, 'api');
  const path = join(repo, '.pi', 'quality.json');
  const profile = JSON.parse(await readFile(path, 'utf8'));
  profile.commands['npm-suite'] = 'npm test';
  profile.required.push('npm-suite');
  await writeFile(path, JSON.stringify(profile));
  // Reproduce a nonempty, ignored node_modules left by dependency preparation.
  const manifestPath = join(repo, 'package.json');
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  manifest.scripts.test = `${createIgnoredDependency} && ${manifest.scripts.test}`;
  await writeFile(manifestPath, JSON.stringify(manifest));
  await writeFile(join(repo, '.gitignore'), 'node_modules/\n');
  await git(repo, 'add', '.pi/quality.json', 'package.json', '.gitignore');
  await git(repo, 'commit', '-m', 'Pin the repository test suite');
  assert.equal((await action('retry', 'workflow.retry', { id: task.id, runId: run.id })).status, 202);
  const retry = (await until((view) => view.tasks[0]?.run?.phase === 'waiting-for-check' && view.tasks[0].run.id !== run.id)).tasks[0].run!;
  assert.ok(retry.checkApproval?.checks.some((check) => check.command === 'npm test'));
  assert.equal((await action('retry-checks', 'decision.resolve', { id: retry.id, choice: 'approve' })).status, 202);
  const done = (await until((view) => view.tasks[0]?.status === 'done')).tasks[0];
  assert.ok(done.merge?.evidence?.checks.some((check) => check.command === 'npm test' && check.exitCode === 0));
});

test('approved_row_waits_for_dependency_and_its_parent_is_retained', async (t) => {
  const { action, until } = await project(t, async () => ({ kind: 'task', title: 'Change labels', instruction: 'Two repo changes.', integrationRequired: false,
    assignments: [row('api'), { ...row('web'), dependsOn: ['api'] }] }));
  await action('chat', 'chat.submit', { text: 'Change the labels' });
  const [api, web] = (await until((view) => view.tasks[0]?.assignments)).tasks[0].assignments!;
  assert.equal((await action('web', 'route.resolve', { id: web.id, expectedRevision: 1, choice: 'approve' })).status, 202);
  await action('priority', 'queue.prioritize', { id: web.id });
  const view = await until((state) => state.tasks[0]?.assignments?.[1]?.priority === -1);
  assert.equal(view.tasks[0].assignments![1].run, undefined);
  assert.equal(web.parentId, api.id);
  assert.equal(view.tasks[0].assignments![0].status, 'needs-approval');
});

test('blocked API retry retains its draft and releases the approved dependent after a verified handoff', async (t) => {
  const { action, until, project: instance } = await project(t, async () => ({ kind: 'task', title: 'Change labels', instruction: 'Two repo changes.', integrationRequired: false,
    assignments: [{ ...row('api'), workflow: 'pbr', instruction: `${row('api').instruction} fixture-retry-after-block` }, { ...row('web'), dependsOn: ['api'] }] }));
  await action('chat', 'chat.submit', { text: 'Change both labels' });
  const [api, web] = (await until((view) => view.tasks[0]?.assignments)).tasks[0].assignments!;
  for (const assignment of [web, api]) await action(`route-${assignment.id}`, 'route.resolve', { id: assignment.id, expectedRevision: 1, choice: 'approve' });
  const blocked = (await until((view) => view.tasks[0]?.assignments?.[0].status === 'blocked')).tasks[0].assignments!;
  const oldRun = blocked[0].run!.id;
  const draft = join(instance.state, 'runs', oldRun, 'private-repo', 'status.txt');
  assert.equal(await readFile(draft, 'utf8'), 'Available\n');
  assert.equal(blocked[1].run, undefined);
  assert.match(blocked[1].queueReason ?? '', /api.*blocked/i);
  assert.equal((await action('stale-retry', 'workflow.retry', { id: api.id, runId: web.id })).status, 409);
  assert.equal((await action('retry', 'workflow.retry', { id: api.id, runId: oldRun })).status, 202);
  const retry = (await until((view) => view.tasks[0]?.assignments?.[0].run?.phase === 'waiting-for-check')).tasks[0].assignments!;
  assert.notEqual(retry[0].run!.id, oldRun);
  assert.equal(retry[0].earlierRuns?.at(-1)?.id, oldRun);
  assert.equal(retry[1].run, undefined);
  await action('approve-retry-checks', 'decision.resolve', { id: retry[0].run!.id, choice: 'approve' });
  const resumed = (await until((view) => view.tasks[0]?.assignments?.[1].run?.phase === 'waiting-for-check')).tasks[0].assignments!;
  assert.equal(resumed[1].incoming?.[0].runId, retry[0].run?.id);
  assert.equal(await readFile(draft, 'utf8'), 'Available\n');
  await action('web-checks', 'decision.resolve', { id: resumed[1].run!.id, choice: 'approve' });
  await until((view) => view.tasks[0]?.status === 'done');
});

test('new_repo_keeps_independent_approved_run', async (t) => {
  const { action, until } = await project(t, async ({ task, message }) => task && message.context
    ? { kind: 'extend', title: 'Change labels', instruction: 'Two independent changes.', integrationRequired: false, assignments: [row('web')] }
    : { kind: 'task', title: 'Change labels', instruction: 'One change.', integrationRequired: false, assignments: [row('api')] });
  await action('chat', 'chat.submit', { text: 'Change the API label' });
  const first = (await until((view) => view.tasks.length)).tasks[0];
  await action('approve', 'route.resolve', { id: first.id, expectedRevision: 1, choice: 'approve' });
  const waiting = (await until((view) => view.tasks[0]?.run?.phase === 'waiting-for-check')).tasks[0];
  await action('extend', 'chat.submit', { text: 'Also change the web label independently', context: { kind: 'task', id: first.id } });
  const current = (await until((view) => view.tasks[0]?.assignments?.length === 2)).tasks[0].assignments!;
  assert.equal(current[0].run?.id, waiting.run!.id);
  assert.equal(current[0].route.choice, 'approve');
  assert.equal(current[1].status, 'needs-approval');
  await action('deny', 'decision.resolve', { id: waiting.run!.id, choice: 'reject' });
  await until((view) => view.tasks[0]?.assignments?.[0]?.status === 'blocked');
});

for (const workflow of ['pbt', 'pbr', 'dpbt', 'dpbr'] as const) test(`native /${workflow} records its own evidence`, async (t) => {
  const { action, until, project: instance } = await project(t, async () => ({ kind: 'task', title: 'Change label', instruction: 'Change status.txt from Ready to Available',
    integrationRequired: false, assignments: [{ ...row('api'), workflow }] }));
  if (workflow === 'pbr') {
    const repo = join(instance.root, 'api');
    const path = join(repo, '.pi', 'quality.json');
    const profile = JSON.parse(await readFile(path, 'utf8'));
    profile.commands.unit = `${createIgnoredDependency} && ${profile.commands.unit}`;
    await writeFile(path, JSON.stringify(profile));
    await writeFile(join(repo, '.gitignore'), 'node_modules/\n');
    await git(repo, 'add', '.pi/quality.json', '.gitignore');
    await git(repo, 'commit', '-m', 'Exercise ignored dependencies during review finalization');
  }
  assert.equal((await action('chat', 'chat.submit', { text: 'Change the API label' })).status, 202);
  const task = (await until((view) => view.tasks[0]?.route.workflow === workflow)).tasks[0];
  await action('approve', 'route.resolve', { id: task.id, expectedRevision: 1, choice: 'approve' });
  if (workflow.startsWith('d')) {
    const design = (await until((view) => view.tasks[0]?.run?.phase === 'waiting-for-design')).tasks[0].run!;
    assert.ok(design.design && design.design.source.includes('Available'));
    assert.equal((await action('design', 'design.resolve', { id: design.id, choice: 'approve', digest: design.design.digest })).status, 202);
  }
  const running = (await until((view) => view.tasks[0]?.run?.phase === 'waiting-for-check')).tasks[0];
  await action('checks', 'decision.resolve', { id: running.run!.id, choice: 'approve' });
  const done = (await until((view) => view.tasks[0]?.status === 'done')).tasks[0];
  assert.equal(done.run?.evidence?.[0]?.source, workflow.endsWith('r') ? 'reviewer' : 'tester');
  assert.equal(done.run?.evidence?.[0]?.outcome, 'pass');
  const reviewer = workflow.endsWith('r');
  const transcript = done.run?.agents?.find(({ role }) => role === (reviewer ? 'reviewer' : 'tester'))?.transcript ?? [];
  assert.ok(transcript.some(({ kind, text }) => kind === 'prompt' && text.includes(reviewer ? 'Task: Review build iteration' : 'Task: Verify the implementation')));
  assert.ok(transcript.some(({ kind, label, text }) => kind === 'handoff-received' && label?.startsWith('builder') && text.includes('Fixture build')));
  assert.ok(transcript.some(({ kind, text }) => kind === 'handoff-sent' && text.includes(reviewer ? 'Fixture review' : 'Fixture test')));
});

for (const next of ['build', 'review'] as const) test(`resume from ${next} reuses accepted PBR work`, async (t) => {
  const instruction = `${row('api').instruction} fixture-resume-${next}`;
  const { action, until, project: instance } = await project(t, async () => ({ kind: 'task', title: 'Change label', instruction,
    integrationRequired: false, assignments: [{ ...row('api'), workflow: 'pbr', instruction }] }));
  await action('chat', 'chat.submit', { text: 'Change the API label' });
  const task = (await until((view) => view.tasks.length)).tasks[0];
  await action('approve', 'route.resolve', { id: task.id, expectedRevision: 1, choice: 'approve' });
  const blocked = (await until((view) => view.tasks[0]?.status === 'blocked')).tasks[0].run!;
  assert.equal(blocked.checkpoint?.next, next);
  assert.equal((await action('resume', 'workflow.resume', { id: task.id, runId: blocked.id, checkpointId: blocked.checkpoint!.id })).status, 202);
  const pending = (await until((view) => view.tasks[0]?.run?.phase === 'waiting-for-check')).tasks[0].run!;
  assert.notEqual(pending.id, blocked.id);
  assert.deepEqual(pending.agents?.map(({ role }) => role).sort(), next === 'build' ? ['builder', 'reviewer'] : ['reviewer']);
  await action('checks', 'decision.resolve', { id: pending.id, choice: 'approve' });
  await until((view) => view.tasks[0]?.status === 'done');
  if (next === 'build') {
    assert.match(await readFile(join(instance.state, 'runs', blocked.id, 'private-repo', 'partial.txt'), 'utf8'), /Incomplete/);
    await assert.rejects(git(join(instance.root, 'api'), 'show', 'dev:partial.txt'));
  }
});

test('resume from test verification reuses the paired PBT build and authored tests', async (t) => {
  const previous = process.env.ESF_TEST_CHECK_APPROVAL_MS;
  process.env.ESF_TEST_CHECK_APPROVAL_MS = '800';
  t.after(() => { if (previous === undefined) delete process.env.ESF_TEST_CHECK_APPROVAL_MS; else process.env.ESF_TEST_CHECK_APPROVAL_MS = previous; });
  const { action, until } = await project(t, async () => ({ kind: 'task', title: 'Change label', instruction: row('api').instruction,
    integrationRequired: false, assignments: [{ ...row('api'), workflow: 'pbt' }] }));
  await action('chat', 'chat.submit', { text: 'Change the API label' });
  const task = (await until((view) => view.tasks.length)).tasks[0];
  await action('approve', 'route.resolve', { id: task.id, expectedRevision: 1, choice: 'approve' });
  const blocked = (await until((view) => view.tasks[0]?.status === 'blocked')).tasks[0].run!;
  assert.equal(blocked.checkpoint?.next, 'test');
  delete process.env.ESF_TEST_CHECK_APPROVAL_MS;
  assert.equal((await action('resume', 'workflow.resume', { id: task.id, runId: blocked.id, checkpointId: blocked.checkpoint!.id })).status, 202);
  const resumed = (await until((view) => view.tasks[0]?.run?.phase === 'waiting-for-check')).tasks[0].run!;
  assert.notEqual(resumed.id, blocked.id);
  await action('checks', 'decision.resolve', { id: resumed.id, choice: 'approve' });
  const done = (await until((view) => view.tasks[0]?.status === 'done')).tasks[0].run!;
  assert.deepEqual(done.agents?.map(({ role, phase }) => [role, phase]), [['tester', 'test-verification-1']]);
});

test('resume from required checks reuses the PBR feature draft without replaying agents', async (t) => {
  const previous = process.env.ESF_TEST_CHECK_APPROVAL_MS;
  process.env.ESF_TEST_CHECK_APPROVAL_MS = '800';
  t.after(() => { if (previous === undefined) delete process.env.ESF_TEST_CHECK_APPROVAL_MS; else process.env.ESF_TEST_CHECK_APPROVAL_MS = previous; });
  const { action, until, project: instance } = await project(t, async () => ({ kind: 'task', title: 'Change label', instruction: row('api').instruction,
    integrationRequired: false, assignments: [{ ...row('api'), workflow: 'pbr' }] }));
  await action('chat', 'chat.submit', { text: 'Change the API label' });
  const task = (await until((view) => view.tasks.length)).tasks[0];
  await action('approve', 'route.resolve', { id: task.id, expectedRevision: 1, choice: 'approve' });
  const blocked = (await until((view) => view.tasks[0]?.status === 'blocked')).tasks[0].run!;
  assert.equal(blocked.checkpoint?.next, 'checks');
  delete process.env.ESF_TEST_CHECK_APPROVAL_MS;
  assert.equal((await action('bad-checkpoint', 'workflow.resume', { id: task.id, runId: blocked.id, checkpointId: 'wrong' })).status, 409);
  const input = { id: task.id, runId: blocked.id, checkpointId: blocked.checkpoint!.id };
  const file = join(instance.state, 'runs', blocked.id, `phase-checkpoint-${input.checkpointId}.json`);
  const original = await readFile(file, 'utf8');
  const modified = JSON.parse(original);
  modified.payload.handoff.summary = 'Replaced checkpoint';
  await writeFile(file, JSON.stringify(modified));
  assert.equal((await action('replaced-checkpoint', 'workflow.resume', input)).status, 409);
  await writeFile(file, original);
  const responses = await Promise.all(['resume', 'other-resume'].map((key) => action(key, 'workflow.resume', input)));
  assert.deepEqual(responses.map(({ status }) => status).sort(), [202, 409]);
  assert.equal((await action(responses[0].status === 202 ? 'resume' : 'other-resume', 'workflow.resume', input)).status, 202);
  const newRun = (await until((view) => view.tasks[0]?.run?.phase === 'waiting-for-check' && view.tasks[0].run.id !== blocked.id)).tasks[0].run!;
  assert.equal(newRun.agents?.length ?? 0, 0);
  assert.equal(newRun.checkApproval?.checks[0].name, 'unit');
  assert.equal((await action('new-approval', 'decision.resolve', { id: newRun.id, choice: 'approve' })).status, 202);
  const done = (await until((view) => view.tasks[0]?.status === 'done')).tasks[0];
  assert.equal(done.run?.id, newRun.id);
  assert.ok(done.merge?.evidence?.passed);
});

test('a failed required check invalidates the pre-check resume point', async (t) => {
  const { action, until, project: instance } = await project(t, async () => ({ kind: 'task', title: 'Change label', instruction: row('api').instruction,
    integrationRequired: false, assignments: [{ ...row('api'), workflow: 'pbr' }] }));
  const repo = join(instance.root, 'api');
  await writeFile(join(repo, '.pi/quality.json'), JSON.stringify({ commands: { unit: 'test -f never-created' }, required: ['unit'], mergeTarget: 'dev' }));
  await git(repo, 'add', '.pi/quality.json');
  await git(repo, 'commit', '-m', 'Pin the failing fixture check');
  await action('chat', 'chat.submit', { text: 'Change the API label' });
  const task = (await until((view) => view.tasks.length)).tasks[0];
  await action('approve', 'route.resolve', { id: task.id, expectedRevision: 1, choice: 'approve' });
  const pending = (await until((view) => view.tasks[0]?.status === 'waiting-for-check')).tasks[0].run!;
  assert.equal(pending.checkpoint?.next, 'checks');
  assert.equal((await action('check', 'decision.resolve', { id: pending.id, choice: 'approve' })).status, 202);
  const blocked = (await until((view) => view.tasks[0]?.status === 'blocked')).tasks[0].run!;
  assert.equal(blocked.checkpoint, undefined);
  assert.equal(blocked.commit, undefined);
  assert.equal((await action('resume', 'workflow.resume', { id: task.id, runId: blocked.id, checkpointId: pending.checkpoint!.id })).status, 409);
});

test('pbr_check_approval_lists_commands_and_expires_without_running_them', async (t) => {
  const previous = process.env.ESF_TEST_CHECK_APPROVAL_MS;
  process.env.ESF_TEST_CHECK_APPROVAL_MS = '2100';
  t.after(() => { if (previous === undefined) delete process.env.ESF_TEST_CHECK_APPROVAL_MS; else process.env.ESF_TEST_CHECK_APPROVAL_MS = previous; });
  const { action, until } = await project(t, async () => ({ kind: 'task', title: 'Change label', instruction: 'Change the API label',
    integrationRequired: false, assignments: [{ ...row('api'), workflow: 'pbr' }] }));
  await action('chat', 'chat.submit', { text: 'Change the API label' });
  const task = (await until((view) => view.tasks[0]?.route.workflow === 'pbr')).tasks[0];
  await action('approve', 'route.resolve', { id: task.id, expectedRevision: 1, choice: 'approve' });
  const pending = (await until((view) => view.tasks[0]?.status === 'waiting-for-check')).tasks[0];
  assert.deepEqual(pending.run?.checkApproval?.checks, [{ name: 'unit', command: 'test -s status.txt && if test -f status.test.sh; then sh status.test.sh; fi' }]);
  assert.ok((pending.run?.checkApproval?.expiresAt ?? 0) > Date.now());
  const blocked = (await until((view) => view.tasks[0]?.status === 'blocked')).tasks[0];
  assert.match(blocked.blocker ?? '', /approval expired.*no required checks were run/i);
  assert.equal(blocked.run?.commit, undefined);
  assert.equal((await action('late', 'decision.resolve', { id: pending.run!.id, choice: 'approve' })).status, 409);
});

test('pbr reports missing acceptance evidence without asking the operator to approve checks', async (t) => {
  const { action, until } = await project(t, async () => ({ kind: 'task', title: 'Change label', instruction: 'Change the API label',
    integrationRequired: false, assignments: [{ ...row('api'), instruction: 'fixture-missing-criteria: Change status.txt from Ready to Available', workflow: 'pbr' }] }));
  await action('chat', 'chat.submit', { text: 'Change the API label' });
  const task = (await until((view) => view.tasks[0]?.route.workflow === 'pbr')).tasks[0];
  await action('approve', 'route.resolve', { id: task.id, expectedRevision: 1, choice: 'approve' });
  const blocked = (await until((view) => view.tasks[0]?.status === 'blocked')).tasks[0];
  assert.match(blocked.blocker ?? '', /reviewer did not provide acceptance-criteria/i);
  assert.equal(blocked.run?.checkApproval, undefined);
  assert.ok(blocked.run?.nativeRunId);
});

test('paused_agent_instruction_precedes_next_action_other_agents_continue', async (t) => {
  const { action, until } = await project(t, async () => ({ kind: 'task', title: 'Change labels', instruction: 'Two independent changes.',
    integrationRequired: false, assignments: [{ ...row('api'), workflow: 'pbr' }, { ...row('web'), workflow: 'b' }] }));
  await action('chat', 'chat.submit', { text: 'Change the labels independently' });
  const [api, web] = (await until((view) => view.tasks[0]?.assignments)).tasks[0].assignments!;
  await action('api', 'route.resolve', { id: api.id, expectedRevision: 1, choice: 'approve' });
  const active = (await until((view) => view.tasks[0]?.assignments?.[0].run?.agents?.find((agent) => agent.role === 'reviewer' && agent.state === 'working'))).tasks[0].assignments![0];
  const target = { runId: active.run!.id, role: 'reviewer' };
  assert.equal((await action('pause', 'agent.control', { ...target, action: 'pause' })).status, 202);
  await until((view) => view.tasks[0]?.assignments?.[0].run?.agents?.find((agent) => agent.role === 'reviewer' && agent.state === 'paused' && agent.slotReleased));
  await action('limit', 'execution.settings', { limit: 1, routingMode: 'review-first' });
  assert.equal((await action('web', 'route.resolve', { id: web.id, expectedRevision: 1, choice: 'approve' })).status, 202);
  const webBefore = (await until((view) => view.tasks[0]?.assignments?.[1].status === 'waiting-for-check')).tasks[0].assignments![1];
  assert.equal((await action('steer', 'agent.control', { ...target, action: 'instruct', text: 'Check the final newline.' })).status, 202);
  assert.equal((await action('resume', 'agent.control', { ...target, action: 'resume' })).status, 202);
  const queued = (await until((view) => view.tasks[0]?.assignments?.[0].agentControls?.roles.reviewer?.resumeRequested)).tasks[0].assignments![0];
  assert.equal(queued.run?.agents?.find((agent) => agent.role === 'reviewer')?.state, 'paused');
  await action('web-check', 'decision.resolve', { id: webBefore.run!.id, choice: 'approve' });
  const resumed = (await until((view) => view.tasks[0]?.assignments?.[0].status === 'waiting-for-check')).tasks[0].assignments![0];
  const transcript = resumed.run?.agents?.find((agent) => agent.role === 'reviewer')?.transcript ?? [];
  const instruction = transcript.findIndex((entry) => entry.kind === 'instruction' && entry.text.includes('newline'));
  assert.ok(instruction >= 0 && transcript.slice(instruction + 1).some((entry) => entry.kind === 'message'));
  await action('api-check', 'decision.resolve', { id: target.runId, choice: 'approve' });
  await until((view) => view.tasks[0]?.status === 'done');
});

test('coordinator_escalates_after_three_distinct_unsuccessful_fixes', async (t) => {
  const repairsPlan: ManagerTurn = async (input) => {
    const outcome = await plan(input);
    if (!('assignments' in outcome)) return outcome;
    return { ...outcome, assignments: outcome.assignments.map((assignment) => assignment.repo === 'api'
      ? { ...assignment, instruction: `${assignment.instruction} fixture-distinct-repairs` } : assignment) };
  };
  const { action, until } = await project(t, repairsPlan, async (task) => task.route.repo === 'api'
    ? { accept: false, reason: 'The API requirement is still unmet.', unmet: task.instruction }
    : { accept: true, reason: 'Web passed.' });
  await action('chat', 'chat.submit', { text: 'Change both status labels independently' });
  const [api, web] = (await until((view) => view.tasks[0]?.assignments)).tasks[0].assignments!;
  await action('api', 'route.resolve', { id: api.id, expectedRevision: 1, choice: 'approve' });
  await action('web', 'route.resolve', { id: web.id, expectedRevision: 1, choice: 'approve' });
  const waiting = (await until((view) => view.tasks[0]?.assignments?.every((assignment) => assignment.status === 'waiting-for-check'))).tasks[0].assignments!;
  await action('api-check', 'decision.resolve', { id: waiting[0].run!.id, choice: 'approve' });
  await action('web-check', 'decision.resolve', { id: waiting[1].run!.id, choice: 'approve' });
  for (let index = 1; index <= 3; index++) {
    const { run } = (await until((view) => view.tasks[0]?.assignments?.[0].repairs?.length === index &&
      view.tasks[0]?.assignments?.[0].status === 'waiting-for-check')).tasks[0].assignments![0];
    await action(`fix-${index}`, 'decision.resolve', { id: run!.id, choice: 'approve' });
  }
  const blocked = (await until((view) => view.tasks[0]?.assignments?.[0].blocker?.includes('Three fresh fixes'))).tasks[0];
  assert.equal(blocked.status, 'blocked');
  assert.equal(new Set(blocked.assignments![0].repairs!.map(({ runId }) => runId)).size, 3);
  assert.ok(blocked.assignments![0].repairs!.every(({ result }) => result === 'failed'));
  assert.equal(blocked.assignments![1].run?.id, waiting[1].run!.id);
  assert.equal(blocked.assignments![1].run?.phase, 'feature-ready');
  assert.equal(blocked.assignments![1].merge?.receipt, undefined);
});

test('priority_cannot_bypass_dependency_or_limit', () => {
  const queue = [{ id: 'blocked', eligible: false }, { id: 'api' }, { id: 'web' }, { id: 'docs' }, { id: 'last' }];
  assert.deepEqual(selectReadyRuns(queue, 0, 3), ['api', 'web', 'docs']);
  assert.deepEqual(selectReadyRuns(queue, 2, 1), []);
  assert.deepEqual(selectReadyRuns(queue, 0, 1), ['api'], 'a settled pause frees a slot');
});

import { expect, test } from '@playwright/test';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { fixtureGit as git } from '../../src/bootstrap/fixture.js';
import { registerInstance } from '../../src/bootstrap/instance.js';
import { enrolRepo, proposeRepoSetup } from '../../src/bootstrap/onboard-repo.js';
import { startEsf } from '../../src/service.js';

test('onboarding reports progress, updates the brief, and chat follows the latest reply', async ({ page }) => {
  const temp = await mkdtemp(join(tmpdir(), 'esf-onboarding-browser-'));
  const root = join(temp, 'project');
  const quality = JSON.stringify({ commands: { unit: 'test -s README.md' }, required: ['unit'], mergeTarget: 'dev' });
  try {
    for (const [path, guidance] of [['API', 'API uses route tests.'], ['app', 'App uses component tests.']]) {
      const repo = join(root, path);
      await mkdir(join(repo, '.pi'), { recursive: true });
      await git(repo, 'init', '--initial-branch=dev', '--template=');
      await writeFile(join(repo, 'README.md'), `${guidance}\n`);
      if (path === 'API') await writeFile(join(repo, '.pi/quality.json'), quality);
      await git(repo, 'add', '.'); await git(repo, 'commit', '-m', 'Initial');
    }
    const project = await registerInstance(root, join(temp, 'state'));
    const proposal = await proposeRepoSetup({ root, state: project.state, path: 'API', target: 'dev' });
    await enrolRepo({ root, state: project.state, proposalId: proposal.id });
    const service = await startEsf({ project, testProvider: true,
      managerTurn: async ({ message }) => message.text === 'Ask me which repo'
        ? { kind: 'clarify', reply: 'Which repo should change?' }
        : { kind: 'reply', reply: `${'Long reply line.\n'.repeat(65)}End of ${message.text}` }, setup: async () => {
      await wait(1800);
      return { files: { '.pi/quality.json': quality }, conversation: ['Keep this check offline.'] };
    } });
    try {
      await page.goto(await service.pairingLink());
      await page.getByRole('link', { name: 'Settings', exact: true }).click();
      await page.getByRole('button', { name: 'Approve brief', exact: true }).click();
      await expect(page.getByText('Approved revision 1')).toBeVisible();
      await page.getByRole('link', { name: 'Repository setup' }).click();
      await page.getByRole('combobox', { name: 'Repository', exact: true }).selectOption('app');
      await page.getByRole('combobox', { name: 'Local merge target' }).selectOption('dev');
      await page.getByRole('button', { name: 'Review & set up selected repo' }).click();
      await expect(page.getByRole('status').filter({ hasText: /asking the setup model/i })).toBeVisible();
      await expect(page.getByRole('status').filter({ hasText: 'Checks passed.' })).toBeVisible();
      await page.getByRole('link', { name: 'Overview', exact: true }).click();
      const queue = page.getByRole('region', { name: 'Waiting for you' });
      await queue.getByRole('button', { name: 'Approve, commit to dev & enrol' }).click();
      await expect(queue.getByRole('heading', { name: 'Proposed brief update' })).toBeVisible();
      await page.getByRole('link', { name: 'Settings', exact: true }).click();
      await expect(page.getByRole('heading', { name: 'Proposed brief update' })).toBeVisible();
      await expect(page.getByText('Approved revision 1')).toBeVisible();
      const brief = join(root, '.esf', 'project-brief.md');
      expect(await readFile(brief, 'utf8')).not.toContain('App uses component tests.');
      await page.getByRole('link', { name: 'Overview', exact: true }).click();
      await queue.getByRole('button', { name: 'Approve brief update' }).click();
      await expect.poll(() => readFile(brief, 'utf8')).toMatch(/API uses route tests\.[\s\S]*App uses component tests\./);
      await page.getByRole('button', { name: 'Project Manager', exact: true }).click();
      const history = page.getByRole('list', { name: 'Project conversation' });
      const message = page.getByRole('textbox', { name: 'Message' });
      const send = async (text: string) => {
        await message.fill(text);
        await message.press('Enter');
        await expect(history.getByText(`End of ${text}`, { exact: false })).toHaveCount(1);
      };
      const distance = () => history.evaluate((list) => list.scrollHeight - list.scrollTop - list.clientHeight);
      await send('first reply');
      await expect.poll(distance).toBeLessThan(5);
      await send('second reply');
      await expect.poll(distance).toBeLessThan(5);
      await history.evaluate((list) => { list.scrollTop = 0; });
      const jump = page.getByRole('button', { name: 'Jump to latest' });
      await expect(jump).toBeVisible();
      await send('third reply');
      expect(await history.evaluate((list) => list.scrollTop)).toBeLessThan(5);
      await jump.click();
      await expect.poll(distance).toBeLessThan(5);
      await message.fill('Ask me which repo');
      await message.press('Enter');
      await expect(queue.getByText('Which repo should change?')).toBeVisible();
      await page.reload();
      await queue.getByRole('textbox', { name: 'Reply to Project Manager' }).fill('The API repo');
      await queue.getByRole('button', { name: 'Send reply' }).click();
      await expect(queue.getByText('Which repo should change?')).toHaveCount(0);
    } finally { await service.close(); }
  } finally { await rm(temp, { recursive: true, force: true }); }
});

for (const scenario of ['checks', 'design', 'repository tests', 'checkpoint resume', 'saved feature'] as const) {
  test(`overview can resolve ${scenario} without opening the run`, async ({ page }) => {
    const temp = await mkdtemp(join(tmpdir(), 'esf-overview-decision-'));
    const root = join(temp, 'project');
    const repo = join(root, 'api');
    const design = scenario === 'design';
    const recovery = scenario === 'repository tests';
    const resume = scenario === 'checkpoint resume';
    const savedFeature = scenario === 'saved feature';
    let reviewed = 0;
    if (resume) test.setTimeout(55_000);
    const approvalTimeout = process.env.ESF_TEST_CHECK_APPROVAL_MS;
    const resetApprovalTimeout = () => {
      if (approvalTimeout === undefined) delete process.env.ESF_TEST_CHECK_APPROVAL_MS;
      else process.env.ESF_TEST_CHECK_APPROVAL_MS = approvalTimeout;
    };
    const workflow = design ? 'dpbr' : resume ? 'pbr' : 'b';
    try {
      await mkdir(join(repo, '.pi'), { recursive: true });
      await git(repo, 'init', '--initial-branch=dev', '--template=');
      await writeFile(join(repo, '.pi/quality.json'), JSON.stringify({ commands: { unit: 'test -s status.txt' }, required: ['unit'], mergeTarget: 'dev' }));
      await writeFile(join(repo, 'status.txt'), 'Ready\n');
      if (recovery) {
        await writeFile(join(repo, 'package.json'), JSON.stringify({ name: 'esf-fixture', scripts: { test: 'read -r label < status.txt && test "$label" = Available' } }));
        await writeFile(join(repo, 'package-lock.json'), JSON.stringify({ name: 'esf-fixture', lockfileVersion: 3, packages: { '': { name: 'esf-fixture' } } }));
      }
      await git(repo, 'add', '.'); await git(repo, 'commit', '-m', 'Initial');
      const base = await git(repo, 'rev-parse', 'dev');
      const project = await registerInstance(root, join(temp, 'state'));
      const proposal = await proposeRepoSetup({ root, state: project.state, path: 'api', target: 'dev' });
      await enrolRepo({ root, state: project.state, proposalId: proposal.id });
      if (resume) process.env.ESF_TEST_CHECK_APPROVAL_MS = '1500';
      const service = await startEsf({ project, testProvider: true, reviewFeature: recovery ? async (task) => ({
        accept: !!task.merge?.evidence?.passed, reason: task.merge?.evidence?.passed ? 'Repository tests passed.' : 'Repository tests did not run.',
      }) : savedFeature ? async () => ({ accept: ++reviewed > 1, reason: 'Fixture landing review.' }) : undefined, managerTurn: async () => ({
        kind: 'task', title: 'Update status label', instruction: 'Change status.txt from Ready to Available', integrationRequired: false,
        assignments: [{ repo: 'api', workflow, reason: 'Test a guarded decision.', instruction: 'Change status.txt from Ready to Available' }],
      }) });
      try {
        await page.goto(await service.pairingLink());
        await page.getByRole('button', { name: 'Project Manager', exact: true }).click();
        await page.getByRole('textbox', { name: 'Message' }).fill('Change the status label.');
        await page.getByRole('button', { name: 'Send' }).click();
        const queue = page.getByRole('region', { name: 'Waiting for you', exact: true });
        await queue.getByRole('button', { name: 'Approve brief', exact: true }).click();
        await queue.getByRole('button', { name: 'Approve & start' }).click();
        if (savedFeature) {
          await queue.getByRole('button', { name: 'Approve checks' }).click({ timeout: 20_000 });
          await expect(page.getByTestId('task-status')).toHaveText('Blocked', { timeout: 20_000 });
          expect(await git(repo, 'rev-parse', 'dev')).toBe(base);
          await page.getByRole('link', { name: 'Open task' }).first().click();
          await expect(page.getByText(/Candidate and required integration checks still apply/)).toBeVisible();
          await page.getByRole('button', { name: /^Re-review saved feature · api ·/ }).click();
          await expect(page.getByRole('status').filter({ hasText: /^Done$/ })).toBeVisible({ timeout: 20_000 });
          expect(reviewed).toBe(2);
          return;
        }
        if (resume) {
          await expect(page.getByTestId('task-status')).toHaveText('Blocked', { timeout: 25_000 });
          resetApprovalTimeout();
          expect(await git(repo, 'rev-parse', 'dev')).toBe(base);
          await page.getByRole('link', { name: 'Open task' }).first().click();
          const resumeButton = page.getByRole('button', { name: 'Resume from required checks', exact: true });
          await expect(resumeButton).toBeVisible();
          await expect(page.getByRole('button', { name: 'Start fresh · api', exact: true })).toBeVisible();
          await expect(page.getByText(/Incomplete edits are not carried forward/)).toBeVisible();
          await resumeButton.click();
          await page.getByRole('button', { name: 'Approve checks' }).click({ timeout: 20_000 });
          await expect(page.getByRole('status').filter({ hasText: /^Done$/ })).toBeVisible({ timeout: 20_000 });
          return;
        }
        if (recovery) {
          await queue.getByRole('button', { name: 'Approve checks' }).click({ timeout: 20_000 });
          const approve = queue.getByRole('button', { name: 'Approve & run npm test', exact: true });
          await expect(approve).toBeVisible({ timeout: 20_000 });
          await approve.click();
          await expect(page.getByTestId('task-status')).toHaveText('Done', { timeout: 20_000 });
          await expect(queue).toHaveCount(0);
          expect(await git(repo, 'rev-parse', 'dev')).not.toBe(base);
          return;
        }
        const reject = queue.getByRole('button', { name: design ? 'Reject design' : 'Reject checks' });
        await expect(reject).toBeVisible({ timeout: 20_000 });
        if (design) {
          await queue.getByText('Inspect static mockup source').click();
          await expect(queue.getByText('<main><p>Available</p></main>', { exact: true })).toBeVisible();
        }
        await reject.click();
        await expect(page.getByRole('heading', { name: 'Factory floor' })).toBeVisible();
        await expect(queue).toHaveCount(0);
        await expect(page.getByText('Blocked', { exact: true })).toBeVisible();
        expect(await git(repo, 'rev-parse', 'dev')).toBe(base);
      } finally { await service.close(); }
    } finally {
      if (resume) resetApprovalTimeout();
      await rm(temp, { recursive: true, force: true });
    }
  });
}

test('partial_routing_then_two_local_merges', async ({ page }) => {
  const signedIn = process.env.ESF_SIGNED_IN_SMOKE === '1';
  test.setTimeout(signedIn ? 300_000 : 45_000);
  if (signedIn) page.setDefaultTimeout(90_000);
  const visible = { timeout: signedIn ? 90_000 : 20_000 };
  const temp = await mkdtemp(join(tmpdir(), 'esf-phase3-browser-'));
  const root = join(temp, 'project');
  try {
    for (const path of ['api', 'web']) {
      const repo = join(root, path);
      await mkdir(join(repo, '.pi'), { recursive: true });
      await git(repo, 'init', '--initial-branch=dev', '--template=');
      await writeFile(join(repo, '.pi/quality.json'), JSON.stringify({ commands: { unit: 'test -s status.txt' }, required: ['unit'], mergeTarget: 'dev' }));
      await writeFile(join(repo, 'status.txt'), 'Ready\n');
      await git(repo, 'add', '.'); await git(repo, 'commit', '-m', 'Initial');
    }
    const project = await registerInstance(root, join(temp, 'state'));
    const refs = () => Promise.all(['api', 'web'].map((path) => git(join(root, path), 'rev-parse', 'dev')));
    const base = await refs();
    for (const path of ['api', 'web']) {
      const proposal = await proposeRepoSetup({ root, state: project.state, path, target: 'dev' });
      await enrolRepo({ root, state: project.state, proposalId: proposal.id });
    }
    const service = await startEsf(signedIn ? { project, model: process.env.ESF_SMOKE_MODEL } : { project, testProvider: true, managerTurn: async () => ({
      kind: 'task', title: 'Update both labels', instruction: 'Update both repositories independently.', integrationRequired: false,
      assignments: ['api', 'web'].map((repo) => ({ repo, workflow: 'b' as const, reason: 'One bounded change.', instruction: `Change only ${repo}/status.txt from Ready to Available` })),
    }) });
    try {
      await page.goto(await service.pairingLink());
      await page.getByRole('button', { name: 'Project Manager', exact: true }).click();
      const message = page.getByRole('textbox', { name: 'Message' });
      const request = 'Please assign two independent /b workflows in one task: in api and web, change only status.txt from Ready to Available and keep the trailing newline.';
      const scope = 'Do not change the quality profile. No combined integration proof is needed.';
      await message.fill(request);
      await message.press('End');
      await message.press('Shift+Enter');
      await page.keyboard.insertText(scope);
      await expect(message).toHaveValue(`${request}\n${scope}`);
      await expect(page.getByRole('list', { name: 'Project conversation' }).getByRole('listitem')).toHaveCount(0);
      await message.press('Enter');
      const queue = page.getByRole('region', { name: 'Waiting for you', exact: true });
      const more = queue.getByRole('button', { name: 'See other requests' });
      const routingError = page.getByText('The Project Manager could not process that message.', { exact: false });
      await expect(more.or(routingError).first()).toBeVisible(visible);
      if (await routingError.isVisible()) throw new Error(await routingError.innerText());
      await expect(queue.getByRole('button', { name: 'Approve & start' })).toHaveCount(1);
      await more.click();
      await queue.getByRole('button', { name: 'Approve & start' }).nth(1).click();
      await expect(queue.getByRole('list', { name: 'Commands awaiting approval' })).toContainText('test -s status.txt', visible);
      await expect(queue.getByRole('button', { name: 'Reject checks' })).toBeVisible(visible);
      await queue.getByRole('button', { name: 'Approve checks' }).click();
      await expect(page.getByRole('heading', { name: 'Factory floor' })).toBeVisible();
      await page.getByRole('link', { name: 'Open task' }).first().click();
      const pending = page.getByRole('region', { name: / assignment$/ }).filter({ has: page.getByRole('button', { name: 'Approve & start' }) });
      const started = page.getByRole('region', { name: / assignment$/ }).filter({ has: page.getByRole('button', { name: 'Approve checks' }) });
      await expect(pending.getByRole('button', { name: 'Approve & start' })).toBeVisible(visible);
      const approveChecks = async () => {
        const id = await started.getByTestId('run-id').innerText();
        const assignment = page.getByRole('region', { name: / assignment$/ }).filter({ has: page.getByTestId('run-id').filter({ hasText: id }) });
        await started.getByRole('button', { name: 'Approve checks' }).click();
        const ready = assignment.getByRole('heading', { name: 'Feature ready', exact: true });
        const blocked = assignment.getByText('Blocked', { exact: true });
        await expect(ready.or(blocked).first()).toBeVisible(visible);
        if (await blocked.isVisible()) throw new Error(`Run ${id} blocked after check approval:\n${await assignment.innerText()}`);
        const repo = (await assignment.getAttribute('aria-label'))!.replace(/ assignment$/, '');
        expect(await git(join(root, repo), 'show', `esf/${id}:status.txt`)).toBe('Available');
      };
      const firstReady = page.getByRole('region', { name: / assignment$/ }).getByRole('heading', { name: 'Feature ready', exact: true });
      await expect(firstReady).toBeVisible(visible);
      expect(await refs()).toEqual(base);
      await page.getByRole('link', { name: 'Workflows', exact: true }).click();
      const parent = page.getByRole('link', { name: /^#1 · / }).first();
      await expect(parent).toBeVisible(visible);
      await parent.click();
      await writeFile(join(root, 'web/status.txt'), 'Operator edit\n');
      await pending.getByRole('button', { name: 'Approve & start' }).click();
      await approveChecks();
      await expect(page.getByRole('button', { name: 'Retry merge' })).toBeVisible(visible);
      expect(await refs()).toEqual(base);
      await expect(page.getByText('Done', { exact: true })).toHaveCount(0);
      await writeFile(join(root, 'web/status.txt'), 'Ready\n');
      await page.getByRole('button', { name: 'Retry merge' }).click();
      await expect(page.getByRole('heading', { name: 'Completion summary' })).toBeVisible(visible);
      for (const path of ['api', 'web']) {
        const assignment = page.getByRole('region', { name: `${path} assignment` });
        expect(await git(join(root, path), 'show', 'dev:status.txt')).toBe('Available');
        await expect(assignment.getByTestId('landed-revision')).toHaveText(await git(join(root, path), 'rev-parse', 'dev'));
      }
      const manager = page.getByRole('complementary', { name: 'Project Manager', exact: true });
      page.once('dialog', (dialog) => dialog.accept());
      await manager.getByRole('button', { name: 'Clear conversation' }).click();
      await expect(manager.getByRole('listitem')).toHaveCount(0);
      await expect(manager.getByRole('button', { name: 'Restore history' })).toHaveCount(0);
      await expect(manager.getByText(request, { exact: false })).toHaveCount(0);
      const grip = manager.getByRole('separator', { name: 'Resize conversation sidebar' });
      const before = (await manager.boundingBox())!.width;
      const { x, y } = (await grip.boundingBox())!;
      await page.mouse.move(x + 6, y + 140);
      await page.mouse.down();
      await page.mouse.move(x - 134, y + 140);
      await page.mouse.up();
      await expect.poll(async () => (await manager.boundingBox())?.width ?? 0).toBeGreaterThan(before + 100);
      await page.getByRole('region', { name: 'api assignment' }).getByRole('link', { name: 'Open run' }).click();
      await page.getByRole('link', { name: 'builder conversation' }).click();
      const agent = page.getByRole('main').getByRole('region', { name: 'builder conversation', exact: true });
      await expect(agent.getByRole('list', { name: 'builder transcript' })).toBeVisible();
      await expect(agent.getByText('Agent reply:', { exact: true }).first()).toBeVisible();
      await expect(agent.getByText(/Prompt given · .* task/).first()).toBeVisible();
      await expect(agent.getByText(/Handoff sent · builder/).first()).toBeVisible();
      await agent.getByRole('button', { name: 'Clear conversation' }).click();
      await expect(agent.getByRole('listitem')).toHaveCount(0);
      await page.reload();
      await expect(agent.getByText('No new messages.')).toBeVisible();
      await page.getByRole('button', { name: 'Project Manager', exact: true }).click();
      await expect.poll(async () => (await manager.boundingBox())?.width ?? 0).toBeGreaterThan(before + 100);
      await agent.getByRole('button', { name: 'Restore history' }).click();
      await expect(agent.getByRole('listitem').first()).toBeVisible();
    } finally { await service.close(); }
  } finally {
    if (signedIn) console.log(`Signed-in fixture: ${temp}`);
    else await rm(temp, { recursive: true, force: true });
  }
});

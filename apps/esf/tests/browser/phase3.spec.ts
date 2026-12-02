import { expect, test } from '@playwright/test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fixtureGit as git } from '../../src/bootstrap/fixture.js';
import { registerInstance } from '../../src/bootstrap/instance.js';
import { enrolRepo, proposeRepoSetup } from '../../src/bootstrap/onboard-repo.js';
import { startEsf } from '../../src/service.js';

test('partial_routing_then_two_local_merges', async ({ page }) => {
  const signedIn = process.env.ESF_SIGNED_IN_SMOKE === '1';
  test.setTimeout(signedIn ? 300_000 : 45_000);
  if (signedIn) page.setDefaultTimeout(90_000);
  const visible = signedIn ? { timeout: 90_000 } : {};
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
      assignments: ['api', 'web'].map((repo) => ({ repo, workflow: 'b' as const, reason: 'One bounded change.', instruction: 'Change status.txt from Ready to Available' })),
    }) });
    try {
      await page.goto(await service.pairingLink());
      await page.getByRole('button', { name: 'Project Manager', exact: true }).click();
      await page.getByRole('textbox', { name: 'Message' }).fill('Please assign two independent /b workflows in one task: in api and web, change only status.txt from Ready to Available and keep the trailing newline. Do not change the quality profile. No combined integration proof is needed.');
      await page.getByRole('button', { name: 'Send' }).click();
      const queue = page.getByRole('region', { name: 'Waiting for you', exact: true });
      await expect(queue.getByRole('button', { name: 'See other requests' })).toBeVisible(visible);
      await expect(queue.getByRole('button', { name: 'Approve & start' })).toHaveCount(1);
      await queue.getByRole('button', { name: 'See other requests' }).click();
      await queue.getByRole('button', { name: 'Approve & start' }).nth(1).click();
      await page.getByRole('link', { name: 'Open task' }).click();
      const pending = page.getByRole('region', { name: / assignment$/ }).filter({ has: page.getByRole('button', { name: 'Approve & start' }) });
      const started = page.getByRole('region', { name: / assignment$/ }).filter({ has: page.getByRole('button', { name: 'Approve checks' }) });
      await expect(pending.getByRole('button', { name: 'Approve & start' })).toBeVisible(visible);
      await started.getByRole('button', { name: 'Approve checks' }).click();
      await expect(page.getByRole('region', { name: / assignment$/ }).getByText('Feature ready', { exact: true }).first()).toBeVisible(visible);
      expect(await refs()).toEqual(base);
      await page.getByRole('link', { name: 'Workflows', exact: true }).click();
      const parent = page.getByRole('link', { name: /^#1 · / }).first();
      await expect(parent).toBeVisible(visible);
      await parent.click();
      await writeFile(join(root, 'web/status.txt'), 'Operator edit\n');
      await pending.getByRole('button', { name: 'Approve & start' }).click();
      await started.getByRole('button', { name: 'Approve checks' }).click();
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
    } finally { await service.close(); }
  } finally {
    if (signedIn) console.log(`Signed-in fixture: ${temp}`);
    else await rm(temp, { recursive: true, force: true });
  }
});

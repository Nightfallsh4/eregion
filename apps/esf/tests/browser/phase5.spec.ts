import { expect, test } from '@playwright/test';
import { once } from 'node:events';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fixtureGit as git } from '../../src/bootstrap/fixture.js';
import { registerInstance } from '../../src/bootstrap/instance.js';
import { enrolRepo, proposeRepoSetup } from '../../src/bootstrap/onboard-repo.js';
import { startEsf } from '../../src/service.js';
import type { ProjectSnapshot } from '../../src/tasks/manager.js';
import { createServiceRepos } from '../phase4/fixture.js';

const criterion = 'Change status.txt from Ready to Available';
const definition = { version: 1, phases: [
  { id: 'review-a', title: 'Review label', instruction: 'Inspect the existing label.', mode: 'read', dependsOn: [] },
  { id: 'review-b', title: 'Review file', instruction: 'Inspect the status file format.', mode: 'read', dependsOn: [] },
  { id: 'fix', title: 'Fix status', instruction: 'Update the status to meet the requirement.', mode: 'write', dependsOn: ['review-a', 'review-b'] },
  { id: 'verify', title: 'Verify status', instruction: 'Verify the current label against the requirement.', mode: 'read', dependsOn: ['fix'] },
], repair: { fix: 'fix', verify: ['verify'], maxRounds: 1 } };

test('custom_run_shows_parallel_join_and_repair_round', async ({ page, browser }) => {
  test.setTimeout(90_000);
  const temp = await mkdtemp(join(tmpdir(), 'esf-phase5-browser-'));
  const root = join(temp, 'project');
  let hits = 0;
  const endpoint = createServer((_req, res) => { hits++; res.end('status-probe-ok'); });
  endpoint.listen(0, '127.0.0.1'); await once(endpoint, 'listening');
  const address = endpoint.address();
  if (!address || typeof address === 'string') throw new Error('No fixture port');
  const origin = `http://127.0.0.1:${address.port}`;
  try {
    await createServiceRepos(root);
    const commit = () => git(join(root, 'api'), 'rev-parse', 'dev');
    const initial = await commit();
    const project = await registerInstance(root, join(temp, 'state'));
    const setup = await proposeRepoSetup({ root, state: project.state, path: 'api', target: 'dev' });
    await enrolRepo({ root, state: project.state, proposalId: setup.id });
    const service = await startEsf({ project, testProvider: true, managerTurn: async ({ message, capabilities }) => {
      if (message.text === 'Ask a question') return { kind: 'clarify', reply: 'Which repository should change?' };
      if (message.answerTo) return { kind: 'reply', reply: 'Thanks, I have the repository.' };
      if (message.text === 'Propose sequence') return { kind: 'capability-proposal', reply: 'Two readers, one writer, then verification.', proposal: { kind: 'workflow', name: 'status-sequence', definition } };
      if (message.text === 'Propose tool') return { kind: 'capability-proposal', reply: 'Check the local fixture status.', proposal: { kind: 'tool', name: 'status-probe',
        definition: { role: 'builder', origin, method: 'GET', description: 'Read fixture status' } } };
      return { kind: 'task', title: 'Update the API status', instruction: criterion, integrationRequired: false,
        assignments: [{ repo: 'api', workflow: capabilities?.find((c) => c.name === 'status-sequence' && c.status === 'enabled')?.id ?? 'b',
          instruction: `${criterion}. ESF custom tool ${origin}/probe`, reason: 'Use the approved project sequence.', requirements: [criterion] }] };
    } });
    try {
      await page.goto(await service.pairingLink());
      await page.getByRole('button', { name: 'Project Manager', exact: true }).click();
      const chat = async (text: string) => {
        await page.getByRole('textbox', { name: 'Message', exact: true }).fill(text);
        await page.getByRole('button', { name: 'Send', exact: true }).click();
      };
      const snapshot = () => page.evaluate(async () => (await (await fetch('/api/v1/snapshot', { headers: {
        'x-esf-csrf': localStorage.getItem('eregion-esf-pairing-verifier')!,
      } })).json()).snapshot.project as ProjectSnapshot);
      await chat('Ask a question');
      const queue = page.getByRole('region', { name: 'Waiting for you' });
      await expect(queue.getByText('Which repository should change?')).toBeVisible();
      await expect(page.getByText('Replying to: Which repository should change?')).toBeVisible();
      await chat('Use the API repository.');
      await expect(queue.getByText('Which repository should change?')).toHaveCount(0);
      await expect(page.getByText('Thanks, I have the repository.')).toBeVisible();
      await chat('Propose sequence');
      await page.getByRole('button', { name: 'Enable status-sequence', exact: true }).click();
      await chat('Propose tool');
      await expect(page.getByRole('button', { name: 'Enable status-probe', exact: true })).toBeVisible();
      const drawerButton = page.getByRole('button', { name: 'Project Manager', exact: true });
      await page.getByRole('link', { name: 'Settings', exact: true }).click();
      await drawerButton.click();
      const tool = page.getByRole('article', { name: 'status-probe capability' });
      await tool.getByRole('button', { name: 'Enable status-probe', exact: true }).click();
      await expect(tool.getByText('Project Manager proposal · enabled')).toBeVisible();
      expect((await snapshot()).access?.grants ?? []).toHaveLength(0);
      expect(hits).toBe(0);
      const create = page.locator('form').filter({ has: page.getByRole('button', { name: 'Create project capability' }) });
      await create.getByLabel('Capability name').fill('status-specialist');
      await create.getByLabel('Markdown guidance').fill('Use the scoped project status probe when explicitly requested.');
      await create.getByLabel('Optional dependencies').selectOption({ label: 'status-probe · v1' });
      await create.getByRole('button', { name: 'Create project capability' }).click();
      await expect(page.getByRole('article', { name: 'status-specialist capability' })).toBeVisible();
      await drawerButton.click();
      const chatPanel = page.getByRole('list', { name: 'Project conversation' });
      await expect(chatPanel.getByText('Project Manager proposal · enabled', { exact: true })).toHaveCount(2);
      await chat('Update the API status with the approved sequence.');
      await page.getByRole('link', { name: 'Open task' }).click();
      await drawerButton.click();
      await page.getByText('Choose a one-run specialist', { exact: true }).click();
      await page.getByLabel('One-run agent').selectOption({ label: 'status-specialist · v1' });
      await page.getByRole('button', { name: 'Save one-run selection' }).click();
      await expect(page.getByText('builder: status-specialist')).toBeVisible();
      await page.getByRole('button', { name: 'Approve & start' }).click();
      const permissions = page.getByRole('region', { name: 'Tool permissions' });
      await expect(permissions.getByText(`GET ${origin}`, { exact: true })).toBeVisible({ timeout: 20_000 });
      const runId = await page.getByTestId('run-id').textContent();
      const graph = page.getByRole('region', { name: 'Custom workflow phases' });
      await expect(graph.getByText(/Writer in progress/)).toHaveCount(1);
      await expect(graph.getByText('Joins review-a, review-b', { exact: false })).toBeVisible();
      const during = (await snapshot()).tasks[0].run?.sequence;
      expect(during?.results.map((r) => r.revision)).toEqual([initial, initial]);
      expect(during?.pendingWrite).toBe('fix');
      expect(during?.round).toBe(0);
      await expect(graph.getByText(/Findings for writer/)).toBeVisible();
      expect(hits).toBe(0);
      await permissions.getByRole('button', { name: 'Allow for this task' }).click();
      await expect.poll(() => hits).toBe(1);
      await expect(page.getByRole('button', { name: 'Approve checks' })).toBeVisible({ timeout: 25_000 });
      await expect(graph.getByRole('link', { name: 'review-a-0' }).first()).toBeVisible();
      await expect(graph.getByRole('link', { name: 'review-b-0' }).first()).toBeVisible();
      await expect(graph.getByText(/Changes requested/)).toBeVisible();
      await expect(graph.getByRole('heading', { name: /Round 1/ })).toBeVisible();
      await expect(page.getByTestId('run-id')).toHaveText(runId!);
      expect(await commit()).toBe(initial);
      await page.getByRole('button', { name: 'Stop', exact: true }).click();
      await expect(page.getByRole('button', { name: 'Restart', exact: true })).toBeVisible();
      await page.getByRole('button', { name: 'Restart', exact: true }).click();
      await expect(page.getByRole('button', { name: 'Approve checks' })).toBeVisible({ timeout: 15_000 });
      await expect(page.getByTestId('run-id')).toHaveText(runId!);
      expect((await snapshot()).tasks[0].run?.sequence?.results).toHaveLength(6);
      await page.getByRole('button', { name: 'Approve checks' }).click();
      await expect(page.getByRole('heading', { name: 'Completion summary' })).toBeVisible({ timeout: 25_000 });
      await expect(page.getByTestId('landed-revision')).toHaveText(await commit());
      expect(await git(join(root, 'api'), 'show', 'dev:status.txt')).toBe('Available');
      expect((await snapshot()).capabilities?.roles).toEqual([]);

      const otherRoot = join(temp, 'other-project');
      await mkdir(otherRoot);
      const other = await registerInstance(otherRoot, join(temp, 'state'));
      const second = await startEsf({ project: other });
      const secondContext = await browser.newContext();
      try {
        const otherPage = await secondContext.newPage();
        await otherPage.goto(await second.pairingLink());
        await otherPage.getByRole('link', { name: 'Settings', exact: true }).click();
        await expect(otherPage.getByRole('heading', { name: 'Agents and skills' })).toBeVisible();
        await expect(otherPage.getByRole('article', { name: 'status-specialist capability' })).toHaveCount(0);
      } finally { await secondContext.close(); await second.close(); }
    } finally { await service.close(); }
  } finally {
    await new Promise<void>((resolve) => endpoint.close(() => resolve()));
    await rm(temp, { recursive: true, force: true });
  }
});

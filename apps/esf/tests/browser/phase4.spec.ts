import { expect, test } from '@playwright/test';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fixtureGit as git } from '../../src/bootstrap/fixture.js';
import { registerInstance } from '../../src/bootstrap/instance.js';
import { enrolRepo, proposeRepoSetup } from '../../src/bootstrap/onboard-repo.js';
import { startEsf } from '../../src/service.js';
import { createServiceRepos, requirement, routes, scenario } from '../phase4/fixture.js';

test('review_opens_real_preview_then_reopens_same_scenario', async ({ page, context }) => {
  test.setTimeout(90_000);
  const temp = await mkdtemp(join(tmpdir(), 'esf-phase4-browser-'));
  const root = join(temp, 'project');
  let hits = 0;
  const fixtureEndpoint = createServer((_req, res) => { hits++; res.end('read-only fixture response'); });
  fixtureEndpoint.listen(0, '127.0.0.1');
  await once(fixtureEndpoint, 'listening');
  const address = fixtureEndpoint.address();
  if (!address || typeof address === 'string') throw new Error('Missing test endpoint');
  const fixtureOrigin = `http://127.0.0.1:${address.port}`;
  try {
    await createServiceRepos(root, false, 3500);
    const refs = () => Promise.all(routes.map((repo) => git(join(root, repo), 'rev-parse', 'dev')));
    const initial = await refs();
    const project = await registerInstance(root, join(temp, 'state'));
    for (const path of routes) {
      const proposal = await proposeRepoSetup({ root, state: project.state, path, target: 'dev' });
      await enrolRepo({ root, state: project.state, proposalId: proposal.id });
    }
    let clockAdvance = 0;
    const service = await startEsf({ project, testProvider: true, now: () => Date.now() + clockAdvance, managerTurn: async () => ({
      kind: 'task', title: 'Update API and web labels', instruction: requirement, integrationRequired: true, scenario,
      assignments: routes.map((repo) => ({ repo, workflow: 'b', reason: 'One bounded change.',
        instruction: repo === 'web' ? `Change status.txt from Ready to Available. ESF fixture access ${fixtureOrigin}/probe` : 'Change status.txt from Ready to Available',
        requirements: repo === 'web' ? [requirement] : ['Return the new API label'] })),
    }) });
    try {
      await page.goto(await service.pairingLink());
      await page.getByRole('button', { name: 'Project Manager', exact: true }).click();
      await page.getByRole('textbox', { name: 'Message' }).fill('Show both updated status labels and verify the web requests real API data.');
      await page.getByRole('button', { name: 'Send' }).click();
      await page.getByRole('link', { name: 'Open task' }).click();
      const taskUrl = page.url();
      for (const repo of routes) await page.getByRole('region', { name: `${repo} assignment` }).getByRole('button', { name: 'Approve & start' }).click();
      const permissions = page.getByRole('region', { name: 'Tool permissions' });
      await expect(permissions.getByText(`GET ${fixtureOrigin}`, { exact: true })).toBeVisible({ timeout: 20_000 });
      expect(hits).toBe(0);
      await permissions.getByRole('button', { name: 'Remember for project' }).click();
      await expect(permissions.getByText('Lasting grant:', { exact: false })).toBeVisible();
      await permissions.getByRole('button', { name: 'Confirm project grant' }).click();
      await expect.poll(() => hits).toBe(1);
      for (const repo of routes) await page.getByRole('region', { name: `${repo} assignment` }).getByRole('button', { name: 'Approve checks' }).click();
      const review = page.getByRole('region', { name: 'Integration review' });
      await expect(review.getByRole('heading', { name: 'Attempt 1 · Failed' })).toBeVisible({ timeout: 25_000 });
      expect(await refs()).toEqual(initial);
      await page.getByRole('region', { name: 'web assignment' }).getByRole('button', { name: 'Approve checks' }).click({ timeout: 20_000 });
      const livePopup = context.waitForEvent('page');
      await review.getByRole('link', { name: 'Open live preview' }).click({ timeout: 25_000 });
      const livePage = await livePopup;
      await expect(livePage.getByText('web=Available, API=Available')).toBeVisible();
      const liveAddress = livePage.url();
      await expect(page.getByRole('heading', { name: 'Completion summary' })).toBeVisible({ timeout: 30_000 });
      await expect(context.request.get(liveAddress, { maxRetries: 0 })).rejects.toThrow();
      await livePage.close();
      const passed = review.locator('[aria-label="Review attempt 2"]');
      await expect(passed.getByRole('heading', { name: 'Attempt 2 · Passed' })).toBeVisible();
      await expect(passed.getByText('Preview stopped', { exact: true })).toBeVisible();
      for (const commit of await refs()) await expect(passed.getByText(commit)).toBeVisible();
      for (let attempt = 0; attempt < 2; attempt++) {
        await passed.getByRole('button', { name: 'Start preview' }).click();
        const popup = context.waitForEvent('page');
        await passed.getByRole('link', { name: 'Open preview' }).click();
        const preview = await popup;
        await expect(preview.getByText('web=Available, API=Available')).toBeVisible();
        const address = preview.url();
        expect(new URL(address).hostname).toBe('127.0.0.2');
        expect(new URL(address).origin).not.toBe(service.origin);
        // Even an origin-aware client with the dashboard's CSRF verifier is refused.
        const csrf = await page.evaluate(() => localStorage.getItem('eregion-esf-pairing-verifier'));
        const response = await context.request.post(`${service.origin}/api/v1/actions`, { headers: { origin: new URL(address).origin, 'x-esf-csrf': csrf! },
          data: { kind: 'task.control', requestId: 'cross-origin', input: { id: taskUrl.split('/').at(-1), action: 'stop' } } });
        expect(response.status()).toBe(403);
        await preview.close();
        await passed.getByRole('button', { name: 'Stop preview' }).click();
        await expect(passed.getByText('Preview stopped', { exact: true })).toBeVisible();
        await expect(context.request.get(address, { maxRetries: 0 })).rejects.toThrow();
        await expect(page.getByRole('heading', { name: 'Completion summary' })).toBeVisible();
        await expect(review.getByRole('heading', { name: 'Attempt 2 · Passed' })).toHaveCount(1);
      }
      clockAdvance = 15 * 86_400_000;
      await expect(passed.getByText(/Preview no longer available/)).toBeVisible({ timeout: 20_000 });
      await expect(passed.getByRole('button', { name: 'Start preview' })).toHaveCount(0);
      await expect(passed.getByRole('heading', { name: 'Attempt 2 · Passed' })).toBeVisible();
      for (const commit of await refs()) await expect(passed.getByText(commit)).toBeVisible();
    } finally { await service.close(); }
  } finally {
    await new Promise<void>((resolve) => fixtureEndpoint.close(() => resolve()));
    await rm(temp, { recursive: true, force: true });
  }
});

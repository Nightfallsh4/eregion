import { expect, test, type Page } from '@playwright/test';
import { access, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDemoFixture, fixtureGit } from '../../src/bootstrap/fixture.js';
import { startEsf } from '../../src/service.js';

const request = 'Change the demo status label from Ready to Available';

async function openAndRoute(page: Page, link: string) {
  await page.goto(link);
  await page.getByRole('textbox', { name: 'Message' }).fill(request);
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  await page.getByRole('button', { name: 'Approve & start' }).click();
  await expect(page.getByRole('heading', { name: 'Run the fixture check?' })).toBeVisible({ timeout: 30_000 });
}

test('fixture_task_recovers_during_pending_decision', async ({ page, context }) => {
  test.setTimeout(65_000);
  const root = await mkdtemp(join(tmpdir(), 'esf-browser-'));
  const fixture = await createDemoFixture(join(root, 'fixture'));
  let service = await startEsf({ fixture, testProvider: true });
  try {
    await openAndRoute(page, await service.pairingLink());
    const runId = await page.getByTestId('run-id').textContent();
    expect(runId).toMatch(/^[a-f0-9-]{36}$/);
    const origin = service.origin;
    await page.close();
    await service.close();
    expect(await fixtureGit(fixture.repo, 'rev-parse', 'esf-demo')).toBe(fixture.base);
    await expect(access(join(fixture.root, 'private-repo', '.check-executed'))).rejects.toMatchObject({ code: 'ENOENT' });
    service = await startEsf({ fixture, port: Number(new URL(origin).port), testProvider: true });
    const reopened = await context.newPage();
    await reopened.goto(origin);
    await expect(reopened.getByRole('heading', { name: 'Run the fixture check?' })).toBeVisible();
    await expect(reopened.getByTestId('run-id')).toHaveText(runId!);
    await reopened.getByRole('button', { name: 'Approve check' }).click();
    await expect(reopened.getByRole('heading', { name: 'Feature ready' })).toBeVisible({ timeout: 20_000 });
    await expect(reopened.getByText('Fixture check passed')).toBeVisible();
    await expect(reopened.getByText('+Available', { exact: false })).toBeVisible();
    await expect(reopened.getByTestId('run-id')).toHaveText(runId!);
    const feature = await fixtureGit(fixture.repo, 'rev-parse', 'esf-demo');
    await expect(reopened.getByTestId('feature-commit')).toHaveText(feature);
    expect(await fixtureGit(fixture.repo, 'show', 'esf-demo:status.txt')).toBe('Available');
    expect(await fixtureGit(fixture.repo, 'rev-parse', 'dev')).toBe(fixture.base);
  } finally { await service.close(); await rm(root, { force: true, recursive: true }); }
});

test('reject_leaves_the_guarded_check_unexecuted', async ({ page }) => {
  test.setTimeout(55_000);
  const root = await mkdtemp(join(tmpdir(), 'esf-browser-'));
  const fixture = await createDemoFixture(join(root, 'fixture'));
  const service = await startEsf({ fixture, testProvider: true });
  try {
    await openAndRoute(page, await service.pairingLink());
    await page.getByRole('button', { name: 'Reject check' }).click();
    await expect(page.getByText('The required check was denied and was not run.')).toBeVisible();
    await expect(access(join(fixture.root, 'private-repo', '.check-executed'))).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await fixtureGit(fixture.repo, 'rev-parse', 'esf-demo')).toBe(fixture.base);
    expect(await fixtureGit(fixture.repo, 'rev-parse', 'dev')).toBe(fixture.base);
  } finally { await service.close(); await rm(root, { force: true, recursive: true }); }
});

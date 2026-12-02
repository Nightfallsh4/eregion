import { expect, test } from '@playwright/test';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fixtureGit as git } from '../../src/bootstrap/fixture.js';
import { registerInstance } from '../../src/bootstrap/instance.js';
import { startEsf } from '../../src/service.js';
import type { ManagerTurn } from '../../src/tasks/manager.js';

const managerTurn: ManagerTurn = async ({ message }) => ({ kind: 'task', title: 'Update status label',
  instruction: message.text, reason: 'One bounded text change fits /b.' });

test('onboard_assign_and_land_one_repo', async ({ page, context }) => {
  test.setTimeout(80_000);
  const temp = await mkdtemp(join(tmpdir(), 'esf-phase2-browser-'));
  const root = join(temp, 'project'); const repo = join(root, 'app'); const state = join(temp, 'state');
  await mkdir(join(repo, '.pi'), { recursive: true }); await mkdir(state, { mode: 0o700 });
  await git(repo, 'init', '--initial-branch=dev', '--template=');
  await writeFile(join(repo, '.pi/quality.json'), JSON.stringify({ commands: { unit: 'git rev-parse HEAD; test -s status.txt' }, required: ['unit'] }));
  await writeFile(join(repo, 'status.txt'), 'Ready\n'); await writeFile(join(repo, 'README.md'), 'Project guidance\n');
  await git(repo, 'add', '.'); await git(repo, 'commit', '-m', 'Initial');
  const project = await registerInstance(root, state);
  let service = await startEsf({ project, testProvider: true, managerTurn });
  try {
    await page.goto(await service.pairingLink());
    await page.getByRole('combobox', { name: 'Repository', exact: true }).selectOption('app');
    await page.getByRole('combobox', { name: 'Local merge target' }).selectOption('dev');
    await page.getByRole('button', { name: 'Review & set up selected repo' }).click();
    await expect(page.getByText('Required checks passed:', { exact: false })).toBeVisible();
    await page.getByRole('button', { name: 'Approve, commit to dev & enrol' }).click();
    await expect(page.getByRole('heading', { name: 'Factory floor' })).toBeVisible();
    const base = await git(repo, 'rev-parse', 'dev');
    expect(JSON.parse(await git(repo, 'show', 'dev:.pi/quality.json')).mergeTarget).toBe('dev');
    await page.getByRole('button', { name: 'Project Manager', exact: true }).click();
    await page.getByRole('textbox', { name: 'Message' }).fill('Change status.txt from Ready to Available');
    await page.getByRole('button', { name: 'Send' }).click();
    await page.getByRole('link', { name: 'Open task' }).click();
    await page.getByRole('button', { name: 'Approve & start' }).click();
    await expect(page.getByRole('heading', { name: 'Run the required checks?' })).toBeVisible({ timeout: 30_000 });
    const run = await page.getByTestId('run-id').textContent();
    const url = page.url();
    await page.getByRole('button', { name: 'Stop', exact: true }).click();
    await expect(page.getByRole('status')).toHaveText('Stopped');
    await page.close(); await service.close();
    service = await startEsf({ project, testProvider: true, managerTurn });
    const reopened = await context.newPage();
    await reopened.goto(url);
    await expect(reopened.getByRole('status')).toHaveText('Stopped');
    await reopened.getByRole('button', { name: 'Restart', exact: true }).click();
    await expect(reopened.getByTestId('run-id')).toHaveText(run!);
    await writeFile(join(repo, 'README.md'), 'Unsaved operator edit\n');
    await reopened.getByRole('button', { name: 'Approve checks' }).click();
    await expect(reopened.getByRole('status')).toHaveText('Merge blocked', { timeout: 25_000 });
    await expect(reopened.getByText(/operator files were untouched/i)).toBeVisible();
    expect(await git(repo, 'rev-parse', 'dev')).toBe(base);
    expect(await readFile(join(repo, 'README.md'), 'utf8')).toBe('Unsaved operator edit\n');
    await writeFile(join(repo, 'README.md'), 'Project guidance\n');
    await expect(reopened.getByRole('button', { name: 'Retry merge' })).toBeVisible();
    expect(await git(repo, 'rev-parse', 'dev')).toBe(base);
    await reopened.getByRole('button', { name: 'Retry merge' }).click();
    await expect(reopened.getByRole('heading', { name: 'Completion summary' })).toBeVisible({ timeout: 25_000 });
    const commit = await git(repo, 'rev-parse', 'dev');
    await expect(reopened.getByTestId('landed-revision')).toHaveText(commit);
    expect(commit).not.toBe(base);
    expect(await readFile(join(repo, 'status.txt'), 'utf8')).toBe('Available\n');
    await reopened.reload();
    await expect(reopened.getByTestId('landed-revision')).toHaveText(commit);
  } finally { await service.close(); await rm(temp, { recursive: true, force: true }); }
});

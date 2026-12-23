import { expect, test, type Page } from '@playwright/test';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { registerInstance } from '../../src/bootstrap/instance.js';
import { enrolRepo, proposeRepoSetup } from '../../src/bootstrap/onboard-repo.js';
import { startEsf } from '../../src/service.js';
import { createServiceRepos } from '../phase4/fixture.js';

async function open(page: Page) {
  const temp = await mkdtemp(join(tmpdir(), 'esf-floor-'));
  const root = join(temp, 'project');
  await createServiceRepos(root);
  const project = await registerInstance(root, join(temp, 'host-state'));
  const setup = await proposeRepoSetup({ root, state: project.state, path: 'api', target: 'dev' });
  await enrolRepo({ root, state: project.state, proposalId: setup.id });
  const config: Parameters<typeof startEsf>[0] = { project, testProvider: true,
    managerTurn: async ({ message, executeTool }) => {
      if (message.text === 'What is still running?') {
        const result = await executeTool!('list_work', {}, 1);
        return { kind: 'reply', reply: result.text };
      }
      return { kind: 'task', title: 'Update label', instruction: message.text, reason: 'One label.' };
    } };
  let service = await startEsf(config);
  try {
    await page.goto(await service.pairingLink());
    await page.getByRole('button', { name: 'Project Manager', exact: true }).click();
    const message = page.getByRole('textbox', { name: 'Message' });
    await message.fill('Change status.txt to Available');
    await message.press('Enter');
    await expect(page.getByRole('button', { name: 'Approve & start' })).toBeVisible();
    return { message, root, origin: service.origin, async stop() { await service.close(); }, async start() { service = await startEsf(config); },
      async close() { await service.close(); await rm(temp, { recursive: true, force: true }); } };
  } catch (error) { await service.close(); await rm(temp, { recursive: true, force: true }); throw error; }
}

test('confirmed slash clear resets both tabs, preserves work, and Status uses a visible tool', async ({ page, context }) => {
  const fixture = await open(page);
  const second = await context.newPage();
  try {
    const conversation = (tab: Page) => tab.getByRole('list', { name: 'Project conversation' });
    await second.goto(fixture.origin);
    await second.getByRole('button', { name: 'Project Manager', exact: true }).click();
    await expect(conversation(second).getByText('Change status.txt to Available')).toBeVisible();
    page.once('dialog', (dialog) => dialog.accept());
    await fixture.message.fill('/clear');
    await fixture.message.press('Enter');
    await expect(conversation(page).getByRole('listitem')).toHaveCount(0);
    await expect(conversation(second).getByRole('listitem')).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Approve & start' })).toBeVisible();
    const composer = second.getByRole('textbox', { name: 'Message' });
    await composer.fill('What is still running?');
    await composer.press('Enter');
    await expect(conversation(page).getByText('list_work · succeeded')).toBeVisible();
    await expect(conversation(page).getByText(/Update label.*needs-approval/)).toBeVisible();
    await expect(conversation(page).getByText('Change status.txt to Available')).toHaveCount(0);
  } finally { await second.close(); await fixture.close(); }
});

test('drawer_drag_preserves_draft_and_context', async ({ page }) => {
  await page.setViewportSize({ width: 1180, height: 880 });
  const fixture = await open(page);
  try {
    const grip = page.getByRole('separator', { name: 'Resize conversation sidebar' });
    const task = page.getByRole('link', { name: '#1 · Update label', exact: true }).last();
    await task.click();
    await expect(page.getByText('Viewing: Task #1 · Update label')).toBeVisible();
    await fixture.message.fill('Keep this draft');
    await expect(grip).toHaveAttribute('aria-valuenow', '342');
    const { x, y, width } = (await grip.boundingBox())!;
    await page.mouse.move(x + width / 2, y + 120); await page.mouse.down();
    await page.mouse.move(x + width / 2 - 48, y + 120);
    await expect(grip).toHaveAttribute('aria-valuenow', '390');
    await page.mouse.move(x + width / 2 - 96, y + 120); await page.mouse.up();
    await expect(grip).toHaveAttribute('aria-valuenow', '438');
    await page.getByRole('link', { name: 'Workflows', exact: true }).click();
    await expect(page.getByText('Viewing: Project', { exact: true })).toBeVisible();
    await grip.press('Escape');
    const toggle = page.getByRole('button', { name: 'Project Manager', exact: true });
    await expect(toggle).toBeFocused(); await toggle.click();
    await expect(fixture.message).toHaveValue('Keep this draft');
    await expect(grip).toHaveAttribute('aria-valuenow', '438');
    await grip.press('ArrowLeft'); await expect(grip).toHaveAttribute('aria-valuenow', '454');
    await page.getByRole('button', { name: 'Reset width', exact: true }).click();
    await expect(grip).toHaveAttribute('aria-valuenow', '342');
    await page.setViewportSize({ width: 375, height: 800 });
    await expect(grip).toBeVisible();
    await expect(fixture.message).toHaveValue('Keep this draft');
    await grip.press('Home'); await expect(grip).toHaveAttribute('aria-valuenow', '280');
    await grip.press('End'); await expect(grip).toHaveAttribute('aria-valuenow', '363');
    await grip.dblclick(); await expect(grip).toHaveAttribute('aria-valuenow', '342');
  } finally { await fixture.close(); }
});

test('reduced_motion_keeps_decision_feedback', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const fixture = await open(page);
  try {
    await page.getByRole('button', { name: 'Close', exact: true }).click();
    await page.getByRole('button', { name: 'Approve & start' }).click();
    await expect(page.getByRole('status').filter({ hasText: 'Routing approved' })).toBeVisible();
    const row = page.locator('.floor-task[data-effect]').filter({ hasText: 'Update label' });
    await expect(row).toHaveCSS('animation-name', 'none');
    await page.setViewportSize({ width: 380, height: 780 });
    await page.getByRole('link', { name: 'Workflows', exact: true }).click();
    await expect(page.getByRole('link', { name: '#1 · Update label', exact: true })).toBeVisible();
  } finally { await fixture.close(); }
});

test('factory floor reflows and stays dark under a light system preference', async ({ page }) => {
  await page.emulateMedia({ colorScheme: 'light' });
  await page.setViewportSize({ width: 1440, height: 900 });
  const fixture = await open(page);
  try {
    await page.getByRole('button', { name: 'Close', exact: true }).click();
    await expect(page.locator('html')).toHaveCSS('color-scheme', 'dark');
    await expect.poll(() => page.evaluate(() => [...document.fonts].some((font) =>
      font.family.includes('IBM Plex Sans') && font.status === 'loaded'))).toBe(true);
    const nav = page.getByRole('navigation', { name: 'Project pages' });
    await expect(nav).toHaveCSS('position', 'fixed');
    await expect(nav.getByRole('link', { name: 'Overview' })).toHaveAttribute('aria-current', 'page');
    await expect(page.getByRole('list', { name: 'Production stations' }).getByRole('listitem')).toHaveCount(4);
    await page.getByRole('button', { name: 'Done', exact: true }).click();
    await expect(page.getByText('No tasks match this filter.')).toBeVisible();
    await page.setViewportSize({ width: 320, height: 740 });
    const fits = () => page.evaluate(() => document.documentElement.scrollWidth === document.documentElement.clientWidth);
    await expect.poll(fits).toBe(true);
    await nav.getByRole('link', { name: 'Workflows' }).click();
    await expect(page.getByRole('heading', { name: 'Workflows', exact: true })).toBeVisible();
    await nav.getByRole('link', { name: 'Settings' }).click();
    await page.getByRole('combobox', { name: 'Theme', exact: true }).selectOption('Custom');
    await page.getByLabel('canvas', { exact: true }).fill('#ffffff');
    await expect(page.getByRole('button', { name: 'Save project appearance and chat settings' })).toBeDisabled();
    await expect.poll(fits).toBe(true);
  } finally { await fixture.close(); }
});

test('approval deep links, portable appearance and completion receipt', async ({ page }) => {
  test.setTimeout(45_000);
  const fixture = await open(page);
  try {
    const task = await page.getByRole('link', { name: '#1 · Update label', exact: true }).last().getAttribute('href');
    await page.goto(`${fixture.origin}/approvals/${task!.split('/').at(-1)}`);
    await expect(page.getByRole('heading', { name: 'Operator approval' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Approve & start' })).toBeVisible();
    await page.getByRole('link', { name: 'Settings', exact: true }).click();
    await page.getByRole('textbox', { name: 'Project title' }).fill('Label Workshop');
    await page.getByRole('combobox', { name: 'Theme', exact: true }).selectOption('Yarrow');
    await page.getByRole('combobox', { name: 'Project Manager updates' }).selectOption('Quiet');
    await page.getByRole('button', { name: 'Save project appearance and chat settings' }).click();
    await expect(page).toHaveTitle('Label Workshop · Settings');
    await expect.poll(async () => JSON.parse(await readFile(join(fixture.root, '.esf/appearance.json'), 'utf8').catch(() => '{}')).theme).toBe('Yarrow');
    await fixture.stop();
    await expect(page.getByRole('alert').filter({ hasText: 'Reconnecting' })).toBeVisible();
    await fixture.start();
    await expect(page.getByRole('alert').filter({ hasText: 'Reconnecting' })).toHaveCount(0);
    await expect(page).toHaveTitle('Label Workshop · Settings');
    await page.goto(`${fixture.origin}/approvals/${task!.split('/').at(-1)}`);
    await page.getByRole('button', { name: 'Approve & start' }).click();
    await page.goto(`${fixture.origin}${task}`);
    await page.getByRole('button', { name: 'Approve checks' }).click({ timeout: 15_000 });
    await expect(page.getByRole('heading', { name: 'Completion summary' })).toBeAttached({ timeout: 15_000 });
    await page.goto(`${fixture.origin}${task}#completion`);
    await page.reload();
    await expect(page.getByRole('heading', { name: 'Completion summary' })).toBeInViewport();
    await expect.poll(() => page.evaluate(async () => {
      const csrf = localStorage.getItem('eregion-esf-pairing-verifier')!;
      const response = await fetch('/api/v1/snapshot', { headers: { 'X-ESF-CSRF': csrf } });
      return (await response.json()).snapshot.project.tasks[0].completionViewedAt;
    })).toBeGreaterThan(0);
  } finally { await fixture.close(); }
});

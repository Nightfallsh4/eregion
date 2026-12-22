import { spawn } from 'node:child_process';
import type { ProjectSnapshot, ProjectTask } from './manager.js';

export type NotificationRequest = { key: string; path: string; title: string; text: string; since?: number };
export type NotificationLedger = Record<string, { since: number; sent?: true }>;
const delay = 180_000;

export function pendingNotifications(view: ProjectSnapshot): NotificationRequest[] {
  const requests: NotificationRequest[] = [];
  const decision = (key: string, path: string, text: string) => requests.push({ key, path, title: 'ESF needs your input', text });
  const active = new Map<string, ProjectTask[]>();
  for (const task of view.tasks) {
    const path = `/tasks/${task.id}`;
    if (task.status === 'done') {
      if (task.terminalAt !== undefined && task.completionViewedAt === undefined) requests.push({ key: `done:${task.id}`, path: `${path}#completion`,
        title: 'ESF task completed', text: `Open the completion summary for Task #${task.number}.`, since: task.terminalAt });
      continue;
    }
    if (task.cancelRequestedAt !== undefined) continue;
    const rows = (task.assignments ?? [task]).filter((row) => !row.manualStop);
    active.set(task.id, rows);
    for (const row of rows) {
      if (row.status === 'needs-approval' && !row.route.choice && !row.route.revising) decision(`route:${row.id}:${row.route.revision ?? 0}`, `/approvals/${row.id}`, `Task #${task.number} is waiting for routing approval.`);
      if (row.run && row.status === 'waiting-for-design' && row.run.design && !row.designDecision) decision(`design:${row.run.id}:${row.run.design.digest}`, `/approvals/${row.run.id}`, `Task #${task.number} is waiting for a design decision.`);
      if (row.run && row.status === 'waiting-for-check' && !row.decision) decision(`check:${row.run.id}`, `/approvals/${row.run.id}`, `Task #${task.number} is waiting for check approval.`);
    }
  }
  for (const request of view.access?.requests ?? []) {
    if (!request.choice && active.get(request.request.task)?.some((row) => row.route.repo === request.request.repo &&
      ['running', 'waiting-for-check', 'waiting-for-design'].includes(row.status))) decision(`access:${request.id}`, `/approvals/${request.id}`, 'An active workflow is waiting for a permission decision.');
  }
  if (view.pendingSetupId) decision(`setup:${view.pendingSetupId}`, `/approvals/${view.pendingSetupId}`, 'Repository setup is waiting for approval.');
  for (const message of view.questions ?? []) decision(`question:${message.id}`, `/approvals/${message.id}`, 'The Project Manager is waiting for an answer.');
  for (const capability of view.capabilities?.entries ?? []) if (capability.status === 'pending') {
    decision(`capability:${capability.id}`, `/approvals/${capability.id}`, 'A project capability is waiting for approval.');
  }
  return requests;
}

export function prepareNotifications(ledger: NotificationLedger, pending: NotificationRequest[], now: number) {
  const current = Object.fromEntries(pending.map(({ key, since }) => [key, ledger[key] ?? { since: since ?? now }]));
  // Keep sent IDs even through Stop/Restart, but discard inactive unseen timers.
  for (const [key, value] of Object.entries(ledger)) if (!(key in current) && value.sent) current[key] = value;
  return current;
}

export function dueNotifications(ledger: NotificationLedger, pending: NotificationRequest[], now: Date) {
  return pending.filter(({ key }) => !ledger[key].sent && +now - ledger[key].since >= delay);
}

/** Claiming is durable before dispatch. A missing desktop daemon does not block work. */
export function notifyLinux(origin: string, { title, text, path }: NotificationRequest) {
  const link = new URL(path, origin);
  if (link.origin !== origin || link.hostname !== '127.0.0.1') return;
  const notifier = spawn('notify-send', ['--app-name=Eregion Software Factory', '--action=open=Open ESF', '--expire-time=30000', '--', title, `${text}\n${link.href}`],
    { stdio: ['ignore', 'pipe', 'ignore'] });
  let result = '';
  notifier.stdout?.on('data', (chunk) => { result = `${result}${chunk}`.slice(0, 64); });
  notifier.on('error', () => {});
  const timer = setTimeout(() => notifier.kill(), 60_000).unref();
  notifier.on('close', (code) => {
    clearTimeout(timer);
    if (code === 0 && result.trim() === 'open') {
      const browser = spawn('xdg-open', [link.href], { detached: true, stdio: 'ignore' });
      browser.on('error', () => {});
      browser.unref();
    }
  });
  notifier.unref();
  (notifier.stdout as (typeof notifier.stdout & { unref?: () => void }) | null)?.unref?.();
}
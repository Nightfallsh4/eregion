import { readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { DemoFixture } from '../bootstrap/fixture.js';
import type { ChatSubmission, Choice, DecisionAction } from '../contracts.js';
import type { EsfStore } from '../durable-store.js';
import { PiWorkflowAdapter, runDirectory } from '../execution/pi-adapter.js';
import { prepareWorkspace, publishFeature, restoreWorkspace } from '../execution/workspace.js';

async function relayDecision(dir: string, choice: Choice) {
  const path = join(dir, 'decision');
  const prior = await readFile(path, 'utf8').catch((error) => {
    if (error.code !== 'ENOENT') throw error;
    return null;
  });
  if (prior === choice) return;
  if (prior !== null) throw new Error('Decision file does not match durable approval');
  const temporary = join(dir, 'decision.next');
  await writeFile(temporary, choice, { mode: 0o600 });
  await rename(temporary, path);
}

export function startDemoTasks(store: EsfStore, fixture: DemoFixture, options: { model?: string; testProvider?: boolean }) {
  const adapter = new PiWorkflowAdapter(store, fixture, undefined, options);
  async function reconcile() {
    const task = (await store.snapshot()).task;
    if (task?.route !== 'approve' || task.blocker || (task.run && ['feature-ready', 'rejected', 'blocked'].includes(task.run.phase))) return;
    if (!task.run) {
      const workspace = await restoreWorkspace(fixture) ?? await prepareWorkspace({ fixture });
      const spec = { assignmentId: task.id, attempt: 1, workflow: 'b' as const, workspace };
      const id = await store.reserveRun(spec);
      await adapter.start(id, spec);
      return;
    }
    const id = task.run.id;
    const reservation = await store.reservation(id);
    if (!reservation) throw new Error('Run reservation is missing');
    if (!reservation.launchIntended) {
      await adapter.resume(id);
      return;
    }
    const run = await adapter.inspect(id);
    if (!run) throw new Error('Run observation is missing');
    if (run.phase === 'waiting-for-check' && task.decision?.choice) {
      await relayDecision(runDirectory(fixture, id), task.decision.choice);
    }
    if (run.phase === 'verified') {
      if (!run.commit || task.decision?.choice !== 'approve') throw new Error('Publication lacks approved check evidence');
      const commit = await publishFeature(fixture, reservation.spec.workspace, run.commit);
      await store.recordRun({ ...run, phase: 'feature-ready', commit });
    } else {
      await store.recordRun(run);
    }
  }

  let pending: Promise<void> | undefined;
  let closed = false;
  const tick = () => {
    if (!closed && !pending) {
      pending = reconcile().catch(async () => {
        await store.blockTask('Could not safely reconcile the fixture workflow. No target update was attempted.');
      }).catch(() => {
        console.error('ESF could not persist the fixture blocker');
      }).finally(() => { pending = undefined; });
    }
  };
  const timer = setInterval(tick, 180);
  tick();
  return {
    submitChat(input: ChatSubmission) {
      return store.admit({ requestId: input.requestId, kind: 'chat.submit', input: { text: input.text } });
    },
    decide(input: DecisionAction) {
      return store.admit({ requestId: input.requestId, kind: input.kind, input: { id: input.id, choice: input.choice } });
    },
    async close() {
      closed = true;
      clearInterval(timer);
      await pending;
    },
  };
}

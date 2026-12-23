import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AssistantMessage, Context } from '@earendil-works/pi-ai';
import { fixtureGit as git } from '../src/bootstrap/fixture.js';
import { operatorModel } from '../src/execution/provider-access.js';
import { modelManagerTurn, type ProjectMessage, type ProjectTask } from '../src/tasks/manager.js';
import { openPinnedReview } from '../src/tasks/landing-review.js';
import { readManagerTool, renderEvidenceSection, type PmToolExecutor } from '../src/tasks/manager-tools.js';
import { summarizeUsage, type PmUsageSample } from '../tests/fixtures/pm-completion.js';

const args = process.argv.slice(2);
if (args.length && (args.length !== 2 || args[0] !== '--model' || !args[1].includes('/'))) throw new Error('Usage: benchmark-pm-context.ts [--model provider/id]');
const model = args[1];
const root = await mkdtemp(join(tmpdir(), 'esf-pm-bench-'));
try {
  await git(root, 'init', '--initial-branch=dev', '--template=');
  await writeFile(join(root, 'status.txt'), 'Ready\n');
  await git(root, 'add', '.'); await git(root, 'commit', '-m', 'Baseline');
  const base = (await git(root, 'rev-parse', 'HEAD')).trim();
  await writeFile(join(root, 'status.txt'), 'Available\n');
  await git(root, 'add', '.'); await git(root, 'commit', '-m', 'Feature');
  const revision = (await git(root, 'rev-parse', 'HEAD')).trim();
  const repo = { path: '.', target: 'dev' as const, commit: base };
  const task = { id: 'fixture-task', number: 1, title: 'Update status', instruction: 'TASK-BODY-SENTINEL: Change status.txt to Available.', messageId: 'fixture-request',
    route: { repo: '.', target: 'dev', workflow: 'b', reason: 'A small text edit.', choice: 'approve' }, manualStop: false, decision: null,
    status: 'feature-ready', run: { id: 'fixture-run', phase: 'feature-ready', commit: revision, handoff: 'Updated status.txt to Available.', briefRevision: 1, completedPhases: ['builder'] } } as ProjectTask;
  const history: ProjectMessage[] = Array.from({ length: 16 }, (_, i) => ({ id: `history-${i}`, role: i % 2 ? 'manager' : 'operator',
    text: `OLD-HISTORY-SENTINEL ${i}. ${'Discussed labels, dependency checks and release notes. '.repeat(12)}` }));
  const brief = { revision: 1, approvedAt: 1, text: 'Keep status labels short and preserve the text-file interface.' };
  const cases: { scenario: string; text: string; context?: boolean; clarify?: boolean }[] = [
    ...['Hello', 'Thanks', 'What can you help with?', 'Explain the review policy', 'What does an enrolled repo mean?', 'Can you discuss an idea?'].map((text) => ({ scenario: 'routine', text })),
    { scenario: 'status', text: 'What is still running?', context: true },
    { scenario: 'clarification', text: 'What if we change the label?', clarify: true },
    { scenario: 'answer', text: 'Answer to your question: Which label?\n\nOperator reply: Available.', context: true },
    { scenario: 'review', text: '' },
  ];
  const pinned = await openPinnedReview({ repo: root, base, revision, requirements: [task.instruction], input: undefined });
  if (!pinned) throw new Error('The benchmark feature fixture has no pinned diff');
  const capabilities = [{ id: 'project:workflow:smoke', kind: 'workflow', name: 'smoke', version: 1, status: 'enabled' }] as const;
  const reports = [];
  for (const [i, item] of cases.entries()) {
    const turnId = `fixture-${i}`;
    const samples: PmUsageSample[] = [];
    let serializedBytes = 0;
    const actual = model ? await operatorModel(model, root, (usage, elapsedMs) => samples.push({ scenario: item.scenario, turnId,
      attempt: samples.length + 1, input: usage && usage.input + usage.cacheRead + usage.cacheWrite, output: usage?.output,
      cacheRead: usage?.cacheRead, cacheWrite: usage?.cacheWrite, elapsedMs })) : undefined;
    const loadModel: typeof operatorModel = async () => ({
      capabilities: actual?.capabilities ?? { reasoning: false, contextWindow: 128_000, maxTokens: 4096 },
      async complete(context: Context, signal: AbortSignal) {
        serializedBytes += Buffer.byteLength(JSON.stringify(context));
        if (actual) return actual.complete(context, signal);
        samples.push({ scenario: item.scenario, turnId, attempt: samples.length + 1, elapsedMs: 0 });
        const round = context.messages.filter(({ role }) => role === 'toolResult').length;
        const tool = (name: string, args: Record<string, string | boolean>) => ({ stopReason: 'toolUse', content: [{ type: 'toolCall', id: `fixture-${round}`, name, arguments: args }] }) as AssistantMessage;
        if (item.scenario === 'review') {
          if (round < 2) return tool('get_review_evidence', { reviewId: 'fixture-review', section: round ? 'diff' : 'requirements' });
          return tool('submit_review', { reviewId: 'fixture-review', accept: true, reason: 'The pinned diff shows Available.' });
        }
        if (item.clarify && !round) return tool('ask_operator', { question: 'Which label?' });
        if (item.scenario === 'status' && !round) return tool('list_work', { kind: 'run' });
        return { stopReason: 'stop', content: [{ type: 'text', text: 'Understood.' }] } as AssistantMessage;
      },
    });
    const start = performance.now();
    let completed = false;
    try {
      const reviewing = item.scenario === 'review';
      let asked = false; let accepted = false; let lookedUp = false;
      const executeTool: PmToolExecutor = async (name, input) => {
        if (name === 'ask_operator') { asked = typeof input.question === 'string'; return { text: 'Question fixture-question · awaiting-answer', park: asked }; }
        if (name === 'get_review_evidence' && typeof input.section === 'string') {
          const section = input.section;
          const evidence = section === 'diff' ? pinned.diff : section === 'requirements' ? `${task.instruction}\n- ${task.instruction}` : section === 'paths' ? pinned.paths.join('\n') : task.run?.handoff ?? '';
          return { text: renderEvidenceSection(section, revision, evidence, Number(input.offset ?? 0)) };
        }
        if (name === 'submit_review') { accepted = input.accept === true; return { text: 'Verdict recorded; existing landing gates still apply.', park: true }; }
        const result = readManagerTool({ tasks: [task], messages: history, turns: [], capabilities: [...capabilities] }, name, input);
        if (!result.error && ['list_work', 'get_task', 'get_run'].includes(name)) lookedUp = true;
        return result;
      };
      const outcome = await modelManagerTurn(root, model, loadModel)({ message: { id: turnId, role: reviewing ? 'manager' : 'operator',
        text: reviewing ? 'Review requested: fixture-review\nPinned run: fixture-run. Use the review evidence tools and submit a verdict.' : item.text,
        ...(reviewing ? { alert: { kind: 'review_requested', reviewId: 'fixture-review' }, context: { kind: 'run', id: 'fixture-run' } } : item.context ? { context: { kind: 'task', id: task.id } } : {}) },
        history, task: item.context ? task : undefined, repo, repos: [repo, { ...repo, path: 'web' }, { ...repo, path: 'service' }], brief,
        capabilities: [...capabilities], executeTool });
      completed = reviewing ? accepted : item.clarify ? asked : (item.scenario !== 'status' || lookedUp) && 'reply' in outcome && !!outcome.reply && !outcome.reply.includes('reached its turn budget');
    } catch { /* Keep failed attempts in the report, without logging provider payloads. */ }
    const totals = summarizeUsage(samples);
    reports.push({ scenario: item.scenario, turnId, completed, serializedBytes, ...totals,
      ...(totals.calls === totals.unknownUsageCalls ? { input: null, output: null } : {}),
      ...(totals.calls === totals.incompleteCacheCalls ? { cacheRead: null, cacheWrite: null } : {}),
      wallMs: Math.round(performance.now() - start) });
  }
  console.log(JSON.stringify({ fixture: 'pm-context-v1', mode: model ? 'provider usage' : 'scripted request bytes (not tokens)', model: model ?? null, reports }, null, 2));
  if (reports.some((row) => !row.completed)) process.exitCode = 1;
} finally {
  await rm(root, { force: true, recursive: true });
}

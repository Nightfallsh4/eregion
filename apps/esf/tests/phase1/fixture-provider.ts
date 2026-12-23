import { setTimeout as wait } from 'node:timers/promises';
import type { AssistantMessage, Context, TextContent, ToolCall } from '@earendil-works/pi-ai';
import type { DemoModel } from '../../src/execution/provider-access.js';
import type { BuiltInWorkflow } from '../../src/tasks/routing.js';

const criterion = 'Change status.txt from Ready to Available';
const check = 'test -s status.txt && if test -f status.test.sh; then sh status.test.sh; fi';
function scripted(context: Context, workflow: BuiltInWorkflow): (TextContent | ToolCall)[] {
  const start = context.messages.findLastIndex((message) => message.role === 'user' && JSON.stringify(message.content).includes('Task:'));
  const user = context.messages[start];
  const task = user?.role === 'user' ? typeof user.content === 'string' ? user.content : user.content.flatMap((part) => part.type === 'text' ? [part.text] : []).join('') : '';
  const turns = context.messages.slice(Math.max(0, start + 1)).filter((message) => message.role === 'toolResult');
  const write = (path: string, content: string, id = 'write') => ({ type: 'toolCall' as const, id: `fixture-${id}`, name: 'write', arguments: { path, content } });
  const report = (phase: string, data: Record<string, unknown> = {}) => [{ type: 'text' as const,
    text: `\u0060\u0060\u0060json\n${JSON.stringify({ phase, iteration: 1, summary: `Fixture ${phase} checked the configured label.`, artifacts: [], decisions: [], ...data })}\n\u0060\u0060\u0060` }];
  const artifact = (path: string, action = 'created') => ({ path, description: 'Fixture evidence', action });
  const custom = /ESF custom phase ([a-z-]+), repair round (\d+)/.exec(task);
  if (custom) {
    const [, id, round] = custom;
    const projectProbe = /ESF custom tool (http:\/\/127\.0\.0\.1:\d+\/probe)/.exec(task);
    if (id === 'fix' && round === '0' && projectProbe) {
      const tool = 'esf_project_status_probe_v1';
      if (!turns.length) return [{ type: 'toolCall', id: 'fixture-scope-refused', name: tool,
        arguments: { url: 'http://127.0.0.1:1/outside', reason: 'Verify the tool enforces its declared scope' } }];
      if (!turns[0].isError) throw new Error('Out-of-scope fixture tool call was not refused');
      if (turns.length === 1) return [{ type: 'toolCall', id: 'fixture-custom-grant', name: tool,
        arguments: { url: projectProbe[1], reason: 'Read the local fixture response' } }];
      if (!JSON.stringify(turns[1].content).includes('status-probe-ok')) throw new Error('The permitted fixture call did not return the endpoint response');
    }
    if (id === 'fix' && round === '0' && !task.includes('Initial inspection: the label is still Ready.')) throw new Error('Missing advisory findings in the writer handoff');
    if (id === 'fix' && !turns.some((turn) => turn.toolName === 'write')) return [write('status.txt', round === '0' ? 'Needs repair\n' : 'Available\n')];
    if (id !== 'fix' && !turns.length) return [{ type: 'toolCall', id: 'fixture-custom-read', name: 'read', arguments: { path: 'status.txt' } }];
    const read = JSON.stringify(turns[0]?.content);
    const change = id === 'review-b' && read?.includes('Ready') || id === 'verify' && !read?.includes('Available');
    const findings = change ? [{ requirement: criterion, detail: id === 'review-b' ? 'Initial inspection: the label is still Ready.' : 'The label is not Available.' }] : [];
    return [{ type: 'text', text: JSON.stringify({ outcome: change ? 'changes_requested' : 'pass', evidence: `Fixture ${id} round ${round}: ${id === 'fix' ? 'updated the label' : 'inspected status.txt'}`, findings }) }];
  }
  if (workflow !== 'b' && task.includes('Create an isolated, reviewable static UI mockup')) {
    const path = '/workspace/acache/esf-design/index.html';
    return turns.length ? report('design', { artifacts: [artifact(path)] }) : [write(path, '<main><p>Available</p></main>')];
  }
  if (workflow !== 'b' && /Task: Plan this/.test(task)) {
    const builder = /(?:Builder plan|implementation instructions) at ([^;\n]+)/.exec(task)?.[1];
    const tester = /Tester test cases and scenarios at (\S+)\. Variant/.exec(task)?.[1];
    if (!builder) throw new Error('Fixture could not locate the reserved plan');
    if (!turns.length) return [write(builder, `# Status label\n\n## Acceptance Criteria\n\n- ${criterion}\n`, 'builder-plan')];
    if (tester && turns.length === 1) return [write(tester, `# Tests\n\nCASE-1: check the status file.\n\n\`${check}\`\n`, 'tester-plan')];
    return report('plan', { builderPlanPath: builder, testerPlanPath: tester, artifacts: [artifact(builder), ...(tester ? [artifact(tester)] : [])] });
  }
  if (workflow !== 'b' && /Task: (?:Independently author|Author) tests/.test(task)) {
    return turns.length ? report('test', { testStage: 'authoring', testStrategy: 'Run the status scenario.', artifacts: [artifact('status.test.sh')] })
      : [write('status.test.sh', 'test "$(cat status.txt)" = Available\n', 'author-test')];
  }
  if (workflow !== 'b' && /Task: Verify the implementation/.test(task)) {
    const command = task.includes('fixture-unpinned-npm-test') ? 'npm test' : check;
    if (!turns.length) return [{ type: 'toolCall', id: 'fixture-run-tests', name: 'bash', arguments: { command } }];
    if (command === 'npm test' && turns[0].isError) return report('test', { testStage: 'verification', status: 'blocked' });
    const failed = turns.some((entry) => entry.isError);
    return report('test', { testStage: 'verification', status: failed ? 'fail' : 'pass', testRuns: [{ name: command === 'npm test' ? 'npm-suite' : 'unit', command, exitCode: failed ? 1 : 0 }],
      testerPlanClearance: [{ id: 'CASE-1', evidence: 'Checked the actual status file.', status: failed ? 'failed' : 'passed' }] });
  }
  if (workflow !== 'b' && /Task: Review build iteration/.test(task)) {
    if (!turns.length) return [{ type: 'toolCall', id: 'fixture-review-diff', name: 'esf_inspect_changes', arguments: {} }];
    const sawActualDiff = turns.some((entry) => entry.toolName === 'esf_inspect_changes' && !entry.isError && JSON.stringify(entry.content).includes('+Available'));
    const unchangedRepair = task.includes('fixture-unchanged-repair') && task.includes('Fix only this unmet approved requirement');
    const missing = task.includes('fixture-missing-criteria') || (!sawActualDiff && !unchangedRepair) ||
      (task.includes('fixture-resume-review') && !task.includes('Resuming from the saved phase checkpoint')) ||
      (task.includes('fixture-retry-after-block') && !task.includes('Retry of blocked workflow'));
    return report('review', { status: 'pass', reviewedAcceptanceCriteria: missing ? [] : [criterion],
      gitDiffSummary: 'The status label changed from Ready to Available.' });
  }
  const inputs = workflow === 'b' ? context.messages.flatMap((message) => message.role === 'user' ? [JSON.stringify(message.content)] : []).join('\n') : '';
  const probe = /ESF fixture access (http:\/\/127\.0\.0\.1:\d+\/probe)/.exec(inputs);
  if (probe) {
    const results = context.messages.filter((message) => message.role === 'toolResult');
    if (!results.some((message) => message.toolName === 'esf_http')) return [{ type: 'toolCall', id: 'fixture-brokered-http', name: 'esf_http',
      arguments: { url: probe[1], method: 'GET', reason: 'Read the disposable fixture endpoint' } }];
    if (!results.some((message) => message.toolName === 'write')) return [write('status.txt', 'Incorrect\n', 'initial-integration-failure')];
    return [{ type: 'text', text: 'Wrote the initial status label for integration review.' }];
  }
  if (task.includes('fixture-resume-build') && !task.includes('Resuming from the saved phase checkpoint')) {
    if (!turns.length) return [write('partial.txt', 'Incomplete edits must not be reused.', 'partial')];
    throw new Error('Fixture stopped before producing a Builder handoff');
  }
  if (task.includes('fixture-unchanged-repair') && task.includes('Fix only this unmet approved requirement')) return report('build', { buildStage: 'completed' });
  if (task.includes('fixture-distinct-repairs') && task.includes('Fix only this unmet approved requirement')) {
    if (!turns.length) return [{ type: 'toolCall', id: 'fixture-read-repair-base', name: 'read', arguments: { path: 'status.txt' } }];
    if (turns.length === 1) return [write('status.txt', JSON.stringify(turns[0].content).includes('Still wrong A') ? 'Still wrong B\n' : 'Still wrong A\n')];
    return [{ type: 'text', text: 'Changed the label in a way that does not satisfy the requirement.' }];
  }
  const usedTool = turns.length || workflow === 'b' && context.messages.some((message) => message.role === 'toolResult');
  const qualified = /Change only (api|web)\/status\.txt/.exec(task);
  // Emulate a model following the manager's path unless the worker establishes the repo root.
  if (!usedTool) return [write(qualified && !task.includes(`Repository ${JSON.stringify(qualified[1])} is already mounted at /workspace`)
    ? `${qualified[1]}/status.txt` : 'status.txt', 'Available\n', 'change')];
  return workflow === 'b' ? [{ type: 'text', text: 'Changed status.txt from Ready to Available.' }]
    : report('build', { buildStage: 'completed', artifacts: [artifact('status.txt', 'modified')] });
}

export function fixtureProvider(workflow: BuiltInWorkflow = 'b'): DemoModel {
  return {
    capabilities: { reasoning: false, contextWindow: 16000, maxTokens: 2048 },
    async complete(context, signal) {
      const last = context.messages.findLast((message) => message.role === 'user');
      if (last?.role === 'user' && JSON.stringify(last.content).includes('Task: Review build iteration')) await wait(700, undefined, { signal });
      if (last?.role === 'user' && JSON.stringify(last.content).includes('ESF custom phase fix, repair round 0')) await wait(750, undefined, { signal });
      const content = scripted(context, workflow);
      return {
        role: 'assistant', api: 'esf-unix', provider: 'esf', model: 'fixture', timestamp: Date.now(),
        stopReason: content.some((part) => part.type === 'toolCall') ? 'toolUse' : 'stop', content,
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      } satisfies AssistantMessage;
    },
  };
}

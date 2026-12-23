import type { Tool } from '@earendil-works/pi-ai';
import type { ManagerTurn, ProjectMessage, ProjectTask, ResourceRef } from './manager.js';
import type { RequirementEvidence } from './handoff.js';

export type PmToolResult = { text: string; error?: boolean; resource?: ResourceRef; park?: boolean };
export type PmToolExecutor = (name: string, args: Record<string, unknown>, ordinal: number, round?: number) => Promise<PmToolResult>;
export type PmSources = { tasks: ProjectTask[]; messages: ProjectMessage[]; turns: string[]; capabilities: Parameters<ManagerTurn>[0]['capabilities'] };
const string = { type: 'string' };
const page = { cursor: string, limit: { type: 'integer', minimum: 1, maximum: 25 } };
export function pmTool(name: string, description: string, properties: Record<string, object>, required: string[] = []): Tool {
  return { name, description, parameters: { type: 'object', properties, required, additionalProperties: false } };
}
export const readTools = [
  pmTool('list_work', 'List tasks or runs and their latest status; optional exact status filter.', { kind: { enum: ['task', 'run'] }, status: string, ...page }),
  pmTool('get_task', 'Read assignment requirements, progress, or task summary.', { taskId: string, section: { enum: ['summary', 'requirements', 'progress'] } }, ['taskId']),
  pmTool('get_run', 'Read run summary, progress or bounded evidence.', { runId: string, section: { enum: ['summary', 'progress', 'evidence'] } }, ['runId']),
  pmTool('get_turn_queue', 'Read queued turn references, not their contents.', page),
  pmTool('find_chat', 'Search messages in this PM conversation.', { query: string, ...page }, ['query']),
  pmTool('get_capability', 'Read capability summary by exact ID.', { id: string }, ['id']),
];
const assignment = { type: 'object', additionalProperties: false, required: ['repo', 'workflow', 'instruction', 'reason'], properties: {
  repo: string, workflow: string, instruction: string, reason: string, dependsOn: { type: 'array', items: string }, requirements: { type: 'array', items: string },
} };
const route = { title: string, instruction: string, assignments: { type: 'array', items: assignment }, integrationRequired: { type: 'boolean' },
  scenario: { type: 'object', required: ['entry', 'instructions', 'checks'], properties: { entry: string, instructions: string,
    checks: { type: 'array', items: { type: 'object', properties: { repo: string, path: string, contains: string, requirement: string, kind: string } } } } } };
export const actionTools = [
  pmTool('ask_operator', 'Ask a clarification and park this turn until an answer arrives.', { question: string,
    resource: { type: 'object', properties: { kind: { enum: ['task', 'run'] }, id: string }, required: ['kind', 'id'], additionalProperties: false } }, ['question']),
  pmTool('start_task', 'Submit explicit work through the routing and approval policy.', route, ['title', 'instruction', 'assignments', 'integrationRequired']),
  pmTool('extend_task', 'Add new repository assignments to the selected task.', route, ['title', 'instruction', 'assignments', 'integrationRequired']),
  pmTool('revise_route', 'Revise the selected assignment during a route-revision turn.', { assignment }, ['assignment']),
  pmTool('start_run', 'Request scheduling for an eligible approved assignment; does not bypass policy.', { assignmentId: string, expectedRouteRevision: { type: 'integer' } }, ['assignmentId', 'expectedRouteRevision']),
  pmTool('propose_capability', 'Submit a capability proposal for operator review, only upon explicit request.', { reply: string,
    proposal: { type: 'object', properties: { name: string, kind: { enum: ['agent', 'skill', 'workflow', 'tool'] }, definition: { type: 'object', additionalProperties: true }, replaces: string }, required: ['name', 'kind', 'definition'] } }, ['reply', 'proposal']),
];
export const reviewTools = [
  pmTool('get_review_evidence', 'Read one section of the active review’s pinned evidence. Continue at nextOffset if shown.', { reviewId: string,
    section: { enum: ['requirements', 'checks', 'diff', 'paths'] }, offset: { type: 'integer', minimum: 0 } }, ['reviewId', 'section']),
  pmTool('inspect_review_files', 'Inspect up to eight tracked paths at the pinned baseline and feature revisions.', { reviewId: string, paths: { type: 'array', items: string } }, ['reviewId', 'paths']),
  pmTool('submit_review', 'Submit an evidence-based verdict. A fixable unmet requirement needs a verbatim finding from inspected feature source.', { reviewId: string,
    accept: { type: 'boolean' }, reason: string, unmet: string, finding: { type: 'object', required: ['path', 'quote'], properties: { path: string, quote: string } } }, ['reviewId', 'accept', 'reason']),
];
export const evidencePageSize = 5400;
export function renderEvidenceSection(section: string, revision: string, text: string, offset: number) {
  const end = offset + evidencePageSize;
  return `## ${section} · ${revision}\n${text.slice(offset, end) || '(none)'}${end < text.length ? `\nNext offset: ${end}` : ''}`;
}
export const clip = (text: string, max = 1200) => text.length > max ? `${text.slice(0, max)}\n[Truncated]` : text;
export const checkLine = ({ name, exitCode }: { name: string; exitCode: number | null }) => `${name}: ${exitCode === null ? 'no exit status' : `exit ${exitCode}`}`;
export const requirementLine = ({ requirement, source, revision, outcome, summary, checks }: RequirementEvidence) =>
  `- ${requirement} · ${source} @ ${revision} · ${outcome}${summary ? ` · ${summary}` : ''}${checks.length ? `\n  Checks: ${checks.map(checkLine).join('; ')}` : ''}`;
const fail = (text: string): PmToolResult => ({ text, error: true });
const summary = (row: ProjectTask) => `- #${row.number} ${row.id} · ${row.route.repo} · ${clip(row.title, 140)} · ${row.status} · route r${row.route.revision ?? 0}`;
const runLine = (run: NonNullable<ProjectTask['run']>, row: ProjectTask) => `- ${run.id} · task ${row.id} · ${row.route.repo} · ${run.phase}`;
function paginate(rows: { id: string; text: string }[], args: Record<string, unknown>): PmToolResult {
  const cursor = args.cursor;
  const limit = args.limit ?? 10;
  if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > 25) return fail('Limit must be between 1 and 25.');
  const start = cursor === undefined ? 0 : rows.findIndex((row) => row.id === cursor) + 1;
  if (cursor !== undefined && !start) return fail('Cursor is not available for this listing.');
  const visible: typeof rows = [];
  let size = 0;
  for (const row of rows.slice(start, start + limit)) {
    if (visible.length && size + row.text.length > 4800) break;
    visible.push(row);
    size += row.text.length;
  }
  const more = start + visible.length < rows.length;
  return { text: visible.length ? `${visible.map((row) => row.text).join('\n')}${more ? `\nNext cursor: ${visible.at(-1)!.id}` : ''}` : '(none)' };
}

export function readManagerTool(source: PmSources, name: string, args: Record<string, unknown>): PmToolResult {
  const { tasks, messages, turns, capabilities } = source;
  const newest = () => [...tasks].reverse();
  const runs = () => newest().flatMap((task) => [task.run, ...(task.earlierRuns ?? []).slice().reverse()].flatMap((run) => run ? [{ run, task }] : []));
  switch (name) {
    case 'list_work':
      if (args.kind !== undefined && args.kind !== 'run' && args.kind !== 'task') return fail('Invalid work kind.');
      return paginate(args.kind === 'run'
        ? runs().filter(({ run }) => args.status === undefined || args.status === run.phase).map(({ run, task }) => ({ id: run.id, text: runLine(run, task) }))
        : newest().filter((task) => args.status === undefined || args.status === task.status).map((task) => ({ id: task.id, text: summary(task) })), args);
    case 'get_task': {
      const row = tasks.find(({ id }) => id === args.taskId);
      if (!row) return fail('Task not found in scope.');
      const section = args.section ?? 'summary';
      if (!['summary', 'requirements', 'progress'].includes(String(section))) return fail('Unknown task section.');
      const text = section === 'requirements' ? [summary(row), row.instruction, ...(row.requirements ?? []).map((item) => `- ${item}`)].join('\n')
        : section === 'progress' ? [summary(row), row.blocker, row.queueReason, row.run && runLine(row.run, row)].filter(Boolean).join('\n') : summary(row);
      return { text: clip(text, 6000), resource: { kind: 'task', id: row.id } };
    }
    case 'get_run': {
      const entry = runs().find(({ run }) => run.id === args.runId);
      if (!entry) return fail('Run not found in scope.');
      const { run, task } = entry;
      const section = args.section ?? 'summary';
      if (!['summary', 'progress', 'evidence'].includes(String(section))) return fail('Unknown run section.');
      const heading = runLine(run, task);
      const text = section === 'evidence' ? [heading, run.commit, run.handoff, ...(run.evidence ?? []).map(requirementLine), ...(run.nativeChecks ?? []).map(checkLine)].filter(Boolean).join('\n')
        : section === 'progress' ? [heading, run.detail, `Completed: ${run.completedPhases.join(', ')}`].filter(Boolean).join('\n') : heading;
      return { text: clip(text, 6000), resource: { kind: 'run', id: run.id } };
    }
    case 'get_turn_queue': return paginate(turns.map((id) => ({ id, text: `- ${id} · queued` })), args);
    case 'find_chat': {
      if (typeof args.query !== 'string' || !args.query.trim() || args.query.length > 200) return fail('Provide a query of 1–200 characters.');
      const query = args.query.trim().toLowerCase();
      return paginate(messages.filter((row) => !row.update && row.text.toLowerCase().includes(query)).map((row) => ({ id: row.id, text: `- ${row.id} · ${row.role}: ${clip(row.text, 450)}` })), args);
    }
    case 'get_capability': {
      const capability = capabilities?.find(({ id }) => id === args.id);
      return capability ? { text: `- ${capability.id} · ${capability.kind} · ${capability.name} (v${capability.version}) · ${capability.status}` } : fail('Capability not found.');
    }
    default: return fail('Unknown Project Manager tool.');
  }
}

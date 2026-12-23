export const fixtureRequest = 'Change the demo status label from Ready to Available';
export const checkOperation = 'fixture.beforeQualityCheck';
export type Choice = 'approve' | 'reject';
export type ChatSubmission = { requestId: string; text: string };
export type DecisionAction = { requestId: string; kind: 'route.resolve' | 'decision.resolve'; id: string; choice: Choice; expectedRevision?: number };
export type Action =
  | { requestId: string; kind: 'chat.submit'; input: { text: string } }
  | { requestId: string; kind: DecisionAction['kind']; input: { id: string; choice: Choice; expectedRevision?: number } };

export type DemoTask = {
  id: string;
  route: 'pending' | Choice;
  run: RunObservation | null;
  decision: { id: string; operation: typeof checkOperation; choice: Choice | null } | null;
  blocker: string | null;
};

export type ActionReceipt = {
  id: string;
  cursor: number;
  generation?: number;
};

export type Snapshot = {
  cursor: number;
  messages: { id: string; text: string }[];
  task: DemoTask | null;
  project?: import('./tasks/manager.js').ProjectSnapshot;
};

export type RunId = string;
export type RunSpec = {
  assignmentId: string;
  attempt: number;
  workflow: import('./tasks/routing.js').BuiltInWorkflow;
  workspace: import('./execution/workspace.js').Workspace;
  access?: { task: string; repo: string; repoRoot: string };
  repairBase?: { runId: string; commit: string };
  resumeFrom?: { runId: string; checkpointId: string };
  project?: { request: string; repo?: string; brief?: string; commands: Record<string, string>; required: string[]; envChecks?: string[]; handoffs?: import('./tasks/handoff.js').HandoffRef[];
    pins?: import('./project/capabilities.js').PinnedCapabilities;
    sequence?: import('./project/workflow-schema.js').CustomWorkflowDefinition; requirements?: string[] };
};
export type RunRef = { id: RunId };
export type Reservation = { id: RunId; spec: RunSpec; launchIntended: number | null };
export type RunObservation = RunRef & {
  phase: 'starting' | 'build' | 'waiting-for-design' | 'waiting-for-check' | 'checking' | 'verified' | 'feature-ready' | 'rejected' | 'blocked';
  nativeRunId?: string;
  commit?: string;
  unchangedRepairBase?: { runId: string; commit: string };
  checkpoint?: import('./execution/run-checkpoint.js').Checkpoint;
  detail?: string;
  handoff?: string;
  nativeChecks?: import('./tasks/handoff.js').NativeCheck[];
  checkApproval?: { expiresAt: number; checks: { name: string; command: string }[] };
  nativeHandoff?: import('./tasks/handoff.js').NativeRunReport['handoffs'][number];
  design?: { digest: string; source: string; summary: string };
  agents?: import('./execution/agent-session.js').AgentView[];
  activity?: { phase: string; at: number };
  sequence?: import('./execution/custom-sequence.js').CustomRunState;
};

export class ActionConflict extends Error {}

export function parseAction(raw: unknown): Action | null {
  const value = raw as { requestId?: unknown; kind?: unknown; input?: Record<string, unknown> } | null;
  if (typeof value?.requestId !== 'string' || !/^[\w-]{1,100}$/.test(value.requestId)) return null;
  const { requestId, kind, input } = value;
  if (kind === 'chat.submit' && typeof input?.text === 'string' && input.text.trim() && input.text.length <= 2_000) {
    return { requestId, kind, input: { text: input.text } };
  }
  if ((kind === 'route.resolve' || kind === 'decision.resolve') && typeof input?.id === 'string' &&
    /^[\w.:-]{1,140}$/.test(input.id) && (input.choice === 'approve' || input.choice === 'reject')) {
    if (input.expectedRevision === undefined) return { requestId, kind, input: { id: input.id, choice: input.choice } };
    if (kind !== 'route.resolve' || typeof input.expectedRevision !== 'number' || !Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 1) return null;
    return { requestId, kind, input: { id: input.id, choice: input.choice, expectedRevision: input.expectedRevision } };
  }
  return null;
}

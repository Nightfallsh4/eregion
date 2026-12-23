import { createHash, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { readFile, readdir } from 'node:fs/promises';
import { approveCapability, assignRole, emptyRegistry, enabled, importProjectCapability, installCapability, listCapabilities, pinCapabilities,
  type Capability, type CapabilityDecision, type CapabilityRegistry, type CapabilityScope, type PinnedCapabilities, type RoleAssignment } from '../project/capabilities.js';
import { guidance, projectProposal } from '../project/proposal.js';
import { capabilitySlug, type CustomWorkflowDefinition } from '../project/workflow-schema.js';
import { BACKGROUND_CONTEXT as background } from '@earendil-works/chord/context';
import { createModels } from '@earendil-works/pi-ai/models';
import { createRegistry, defineDoc, Harness } from '@earendil-works/pi-durable';
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node';
import { pendingRepoSetup, readEnrollments, type RepoEnrollment } from '../bootstrap/onboard-repo.js';
import { landBatch, observedBatchLandings, observeLandedCandidate, prepareLandingBatch, type VerifiedBatch } from '../execution/landing-batch.js';
import { candidateRefs, startIntegrationReview, validScenario, verifyReviewTuple, type IntegrationSpec, type ReviewReceipt, type Scenario } from '../review/reviewer.js';
import { previews } from '../review/preview.js';
import { openAccessPolicy, type AccessSnapshot, type Choice as AccessChoice } from '../execution/access-policy.js';
import { selectReadyRuns } from '../execution/scheduler.js';
import { builtInWorkflows, requestedBuiltInWorkflow, requireRoutingRevision, validDependencies, type BuiltInWorkflow, type RoutingMode } from './routing.js';
import { ActionConflict, type ActionReceipt, type Choice, type DecisionAction, type RunObservation } from '../contracts.js';
import { operatorModel } from '../execution/provider-access.js';
import type { Context } from '@earendil-works/pi-ai';
import { renderManagerSystemPrompt, renderTurn } from './manager-context.js';
import { actionTools, checkLine, clip, evidencePageSize, readManagerTool, readTools, renderEvidenceSection, requirementLine, reviewTools, type PmToolExecutor, type PmToolResult } from './manager-tools.js';
import { cancelProjectRun, launchProjectRun, observeProjectRun, prepareProjectRun, projectRunDir, publishProjectFeature, relayAgentControls, relayDesignChoice, relayProjectChoice, suspendProjectRun, type ProjectRunSpec, type RunnerOptions } from '../execution/project-runner.js';
import { canonicalRepo, DirtyTarget, git, MovedTarget, oid, RepoBusy, targetOid } from '../execution/project-git.js';
import { prepareCandidate, verifyCandidate, type MergeCandidate, type QualityEvidence } from '../execution/merge-candidate.js';
import { landCandidate, type MergeReceipt } from '../execution/local-landing.js';
import { draftBrief, explicitBrief, writeBrief, type BriefChange, type BriefRevision } from '../project/brief.js';
import { changeTaskControl, type TaskControl } from './task-controls.js';
import { openPinnedReview, validatePinnedVerdict, type ReviewContext, type FeatureReview } from './landing-review.js';
import { modelSummariser, normaliseHandoff, requestRepoSummary, type HandoffRef, type RequirementEvidence } from './handoff.js';
import { isAgentRole, type AgentControls, type AgentRole } from '../execution/agent-session.js';
import { loadPhaseCheckpoint } from '../execution/run-checkpoint.js';
import { finishFreshRepair, recordFreshRepair, repairEscalated, type RepairAttempt } from './repairs.js';
import { cancelled, requestCancellation, settleCancellation, terminalTime } from './lifecycle.js';
import { expireArtifacts as expireFiles, expiryDates, expireReview, type Artifact, type ExpiryReport } from '../review/retention.js';
import { removeMergedWorkspace, workspacePresence } from '../execution/worktree-cleanup.js';
import { pendingNotifications, prepareNotifications, dueNotifications as selectDue, type NotificationLedger, type NotificationRequest } from './notifications.js';
import { selectConversationUpdate, type ConversationUpdate } from '../project/conversation-policy.js';
import { defaultAppearance, parseAppearance, type Appearance } from '../project/appearance.js';
import { canonicalOwnedDirectory, readAppearance, readJson, writeAppearance } from '../project/config.js';

export type ResourceRef = { kind: 'task' | 'run'; id: string; agent?: AgentRole };
export type ProjectChat = { requestId: string; text: string; context?: ResourceRef; answerTo?: string; expectedGeneration?: number };
export type PmToolEvent = { generation: number; turnId: string; ordinal: number; tool: string; state: 'running' | 'succeeded' | 'failed'; summary: string; resource?: ResourceRef };
export type ReviewRequest = { id: string; assignmentId: string; runId: string; repo: string; target: 'dev' | 'main'; featureCommit: string; baseCommit: string;
  targetCommit: string; evidenceStage: 'feature' | 'checked'; candidate?: string; verdict?: FeatureReview; receipt?: string };
export type ProjectMessage = { tool?: PmToolEvent; alert?: { kind: 'review_requested'; reviewId: string }; id: string; role: 'operator' | 'manager'; text: string; context?: ResourceRef; taskId?: string; awaitingAnswer?: boolean; answerTo?: string; revisionRequest?: { assignmentId: string; revision: number }; capabilityId?: string; update?: ConversationUpdate };
export type RouteProposal = { repo: string; target: 'dev' | 'main'; workflow: BuiltInWorkflow; reason: string; choice: Choice | null; revision?: number; feedback?: string; revising?: boolean;
  customWorkflow?: { id: string; name: string; version: number }; specialists?: Partial<Record<AgentRole, string>> };
type ProposedAssignment = { repo: string; workflow: string; reason: string; instruction: string; dependsOn?: string[]; requirements?: string[] };
export type ProjectTask = {
  id: string; number: number; title: string; instruction: string; messageId: string;
  route: RouteProposal; manualStop: boolean; decision: Choice | null; blocker?: string;
  parentId?: string; assignments?: ProjectTask[]; dependsOn?: string[]; integrationRequired?: boolean; incoming?: HandoffRef[];
  launchIntent?: string;
  priority?: number; taskInstruction?: string; partial?: boolean; queueReason?: string;
  cancelRequestedAt?: number; cancelledAt?: number; terminalAt?: number; completionViewedAt?: number;
  logsExpired?: boolean; detailsExpired?: boolean; expiresAt?: { large: number; standard: number };
  scenario?: Scenario; reviews?: ReviewReceipt[]; activeReview?: { id: string; ready: boolean };
  designDecision?: { digest: string; choice: Choice }; agentControls?: AgentControls;
  requirements?: string[]; repair?: { requirement: string; finding: string; base?: { runId: string; commit: string } };
  repairs?: RepairAttempt[]; earlierRuns?: NonNullable<ProjectTask['run']>[];
  savedFeatures?: { runId: string; commit: string }[];
  reviewingSavedFeature?: boolean;
  status: 'needs-approval' | 'approved' | 'running' | 'waiting-for-design' | 'waiting-for-check' | 'stopping' | 'stopped' | 'blocked' | 'feature-ready' | 'verifying' | 'merge-blocked' | 'done' | 'cancelling' | 'cancelled';
  merge?: { review?: string; evidence?: QualityEvidence; receipt?: MergeReceipt };
  run?: RunObservation & { briefRevision: number; completedPhases: string[]; workspaceStatus?: 'present' | 'retained' | 'missing' | 'removed'; files?: string[]; evidence?: RequirementEvidence[]; specialists?: Partial<Record<AgentRole, string>> };
};
export type ProjectSnapshot = {
  cursor: number; generation?: number; responding?: boolean; messages: ProjectMessage[]; conversation?: ProjectMessage[]; questions?: ProjectMessage[]; tasks: ProjectTask[]; brief?: BriefRevision; briefDraft?: string; enrolled?: RepoEnrollment;
  appearance?: Appearance; pendingSince?: Record<string, number>; pendingSetupId?: string;
  enrollments?: RepoEnrollment[]; limit?: number; routingMode?: RoutingMode; access?: AccessSnapshot; capabilities?: CapabilityRegistry; globalCapabilities?: Capability[];
};
export type ManagerOutcome = { kind: 'clarify' | 'reply' | 'unsupported'; reply: string }
  | { kind: 'capability-proposal'; proposal: unknown; reply: string }
  | { kind: 'task'; title: string; instruction: string; reason: string }
  | { kind: 'task' | 'extend'; title: string; instruction: string; assignments: ProposedAssignment[]; integrationRequired: boolean; scenario?: Scenario };
export type ManagerTurn = (input: { message: ProjectMessage; history: ProjectMessage[]; task?: ProjectTask; repo: RepoEnrollment;
  repos: RepoEnrollment[]; brief?: BriefRevision; capabilities?: Pick<Capability, 'id' | 'kind' | 'name' | 'version' | 'status'>[];
  generation?: number; signal?: AbortSignal; executeTool?: PmToolExecutor; onTextDelta?: (text: string) => Promise<void> }) => Promise<ManagerOutcome>;

type State = ProjectSnapshot & {
  briefScope?: string[]; briefDraftScope?: string[];
  turns: string[];
  pmQuestions?: Record<string, ProjectMessage & { initiating?: string }>;
  pmEffects?: Record<string, { digest: string; result: PmToolResult }>;
  pmReviews?: Record<string, ReviewRequest>;
  admissions: Record<string, { action: string; receipt: ActionReceipt }>;
  runs: Record<string, { requestedBy?: string; spec?: ProjectRunSpec; brief?: string; launchAt?: number; relayed?: boolean; resumeAt?: number; pins?: PinnedCapabilities;
    continuation?: NonNullable<ProjectRunSpec['resumeFrom']> }>;
  landings: Record<string, { reviewed: boolean; candidate?: MergeCandidate; evidence?: QualityEvidence; intended?: boolean; npmTest?: boolean; moved: number }>;
  briefWritten?: number;
  batches?: Record<string, VerifiedBatch>;
  batchMoves?: Record<string, number>;
  reviewSpecs?: Record<string, IntegrationSpec>;
  notifications?: NotificationLedger;
  appearanceWritten?: string;
  retentionRetry?: Record<string, Artifact[]>;
};
const stateDoc = defineDoc<State>({ kind: 'esf.project', version: 1, scope: 'conversation', history: 'latest', fork: 'initial',
  initial: () => ({ cursor: 0, messages: [], tasks: [], turns: [], admissions: {}, runs: {}, landings: {} }), checkpointWhen: () => true });
const uuid = /^[a-f0-9-]{36}$/;
const requestKey = /^[\w-]{1,100}$/;
const messageText = (text: unknown, max = 2000): text is string => typeof text === 'string' && !!text.trim() && text.length <= max;
const copy = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
const fingerprint = (action: string) => `sha256:${createHash('sha256').update(action).digest('hex')}`;

export function modelManagerTurn(root: string, model = '', loadModel: typeof operatorModel = operatorModel): ManagerTurn {
  return async (input) => {
    const engine = await loadModel(model, root);
    const policy = `You are the Project Manager, not a worker. Reply in plain text. Use ask_operator for every question directed to the operator; never put a clarification question in a plain reply. If a suggested change is tentative and lacks the intended result, ask one targeted clarification. Use start_task only for explicit requests to do work. Never enable capabilities, start workers directly, or bypass approvals and checks. Assign only enrolled repos; use paths relative to the assignment's repo. Choose b for small edits, pbt for Tester coverage, pbr for Reviewer assessment, dpbt/dpbr when design needs approval, or an enabled workflow ID. Include every affected repo. Add a dependency only when a verified peer handoff is needed; otherwise state the shared contract in both instructions. Request combined review when proving interaction requires it; include a reproducible HTTP scenario whose checks cite verbatim assignment requirements, not just readiness. Use extend_task for explicit additional scope, revise_route for route feedback, and propose_capability only on explicit request. Do not assume new dependencies or network access are authorised.`;
    const reviewing = !!input.message.alert;
    const request: Context = { systemPrompt: renderManagerSystemPrompt(input, reviewing ? `${policy}\nReview the pinned feature in this conversation. Always call get_review_evidence for BOTH requirements and diff before calling submit_review, even if the request seems self-evident. Submit a verdict with the tool, not in plain text. A diff may not show behaviour already implemented; inspect owning source if uncertain. Passing checks are not evidence for every requirement. Do not invent defects or treat missing evidence as a concrete defect. A verdict is not permission to land.` : policy),
      tools: [...readTools, ...(reviewing ? reviewTools : actionTools)],
      messages: [{ role: 'user', content: renderTurn({ turnId: input.message.id, generation: input.generation ?? 0,
        trigger: { kind: reviewing ? 'event' : input.message.revisionRequest ? 'revision' : input.message.answerTo ? 'answer' : 'message', text: input.message.text,
          resource: input.message.context ?? (input.task ? { kind: 'task', id: input.task.id } : undefined) } }), timestamp: Date.now() }] };
    const timeout = AbortSignal.timeout(120_000);
    const signal = input.signal ? AbortSignal.any([input.signal, timeout]) : timeout;
    const estimate = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
    const availableInput = engine.capabilities.contextWindow - engine.capabilities.maxTokens - 256;
    let ordinal = 0;
    let text = '';
    for (let round = 0; round < 6; round++) {
      signal.throwIfAborted();
      // Use one UTF-8 byte per estimated token plus framing overhead. This is a
      // conservative budget guard, not measured provider usage.
      if (estimate(request) > availableInput) break;
      let streamed = '';
      const response = engine.stream
        ? await engine.stream({ ...request, messages: [...request.messages] }, signal, async (event) => {
          if (event.type !== 'text_delta') return;
          streamed += event.delta;
          await input.onTextDelta?.(streamed);
        })
        : await engine.complete({ ...request, messages: [...request.messages] }, signal);
      signal.throwIfAborted();
      const calls = response.content.filter((part) => part.type === 'toolCall');
      if (response.stopReason === 'length' || response.stopReason === 'error' || response.stopReason === 'aborted') break;
      if (!calls.length) {
        text = response.content.flatMap((part) => part.type === 'text' ? [part.text] : []).join('');
        await input.onTextDelta?.(text);
        break;
      }
      if (streamed) await input.onTextDelta?.('');
      if (round === 5 || ordinal + calls.length > 12 || estimate(request) + estimate(response) + 512 * calls.length > availableInput ||
        new Set(calls.map(({ id }) => id)).size !== calls.length || calls.some((call) => call.argumentsError || !call.arguments || Array.isArray(call.arguments) || typeof call.arguments !== 'object')) break;
      request.messages.push(response);
      for (const call of calls) {
        const index = ++ordinal;
        const result = input.executeTool ? await input.executeTool(call.name, call.arguments, index, round)
          : readManagerTool({ tasks: input.task ? [input.task] : [], capabilities: input.capabilities, messages: input.history, turns: [] }, call.name, call.arguments);
        if (result.park) return { kind: 'reply', reply: '' };
        const resultFrame = { role: 'toolResult' as const, toolCallId: call.id, toolName: call.name, isError: !!result.error, timestamp: Date.now() };
        const room = Math.max(0, availableInput - estimate(request) - estimate(resultFrame) - 512 * Math.max(0, calls.length - 1));
        let resultText = clip(result.text, 6000);
        // JSON escaping and UTF-8 may cost more than one byte per character.
        if (estimate(resultText) > room) {
          if (reviewing) return { kind: 'reply', reply: 'The Project Manager could not fit the pinned review evidence in this turn.' };
          resultText = clip(resultText, Math.max(0, Math.floor((room - 40) / 6)));
        }
        request.messages.push({ ...resultFrame, content: [{ type: 'text', text: resultText }] });
      }
    }
    if (!text) return { kind: 'reply', reply: 'The Project Manager reached its turn budget before completing the response.' };
    return { kind: 'reply', reply: clip(text, 2000) };
  };
}

export type { FeatureReview } from './landing-review.js';
export type FeatureReviewer = (task: ProjectTask, diff: string) => Promise<FeatureReview>;
const criteriaFor = (task: ProjectTask) => task.requirements ?? [task.instruction];

const builtIn = (workflow: string): workflow is BuiltInWorkflow => builtInWorkflows.some((name) => name === workflow);
function parseAssignments(outcome: Extract<ManagerOutcome, { kind: 'task' | 'extend' }>, repos: RepoEnrollment[], existing: string[] = [],
  capabilities: Pick<Capability, 'id' | 'kind' | 'scope' | 'status'>[] | Pick<Capability, 'id' | 'kind' | 'status'>[] = []): ProposedAssignment[] | undefined {
  if (!messageText(outcome.title, 140) || !messageText(outcome.instruction, 2500)) return;
  if ('reason' in outcome) return repos.length && messageText(outcome.reason, 800)
    ? [{ repo: repos[0].path, workflow: 'b', instruction: outcome.instruction, reason: outcome.reason }] : undefined;
  const rows = outcome.assignments;
  if (typeof outcome.integrationRequired !== 'boolean' || !Array.isArray(rows) || !rows.length || rows.length > repos.length ||
    rows.some((row) => !row || (!builtIn(row.workflow) && !capabilities.some((c) => c.id === row.workflow && c.kind === 'workflow' && c.status === 'enabled')) || !repos.some((repo) => repo.path === row.repo) ||
      !messageText(row.reason, 800) || !messageText(row.instruction, 2500) ||
      (row.requirements !== undefined && (!Array.isArray(row.requirements) || !row.requirements.length || row.requirements.length > 12 ||
        row.requirements.some((requirement) => !messageText(requirement, 1000)) || new Set(row.requirements).size !== row.requirements.length)) ||
      (row.dependsOn !== undefined && (!Array.isArray(row.dependsOn) || row.dependsOn.some((dep) => typeof dep !== 'string')))) ||
    !validDependencies(rows, existing)) return;
  return rows;
}

const group = (state: State, id: string) => state.tasks.filter((row) => row.id === id || row.parentId === id);
function canReviewSaved(state: State, row: ProjectTask) {
  const parent = row.parentId ?? row.id;
  return row.status === 'blocked' && !row.manualStop && row.cancelRequestedAt === undefined && row.route.choice === 'approve' &&
    !state.batches?.[parent] && !state.landings[parent]?.intended && group(state, parent).every((peer) =>
      !peer.merge?.receipt && peer.cancelRequestedAt === undefined);
}
function savedFeature(state: State, row: ProjectTask, run: ProjectTask['run']) {
  if (!run || !uuid.test(run.id) || run.phase !== 'feature-ready' || !run.commit || !oid.test(run.commit)) return false;
  const spec = state.runs[run.id]?.spec;
  const custom = row.route.customWorkflow;
  const definition = custom && enabled(state.capabilities ?? emptyRegistry(), custom.id, 'workflow');
  return spec?.assignmentId === row.id && spec.workflow === row.route.workflow && spec.project.repo === row.route.repo &&
    spec.workspace.featureRef === `refs/heads/esf/${run.id}` && JSON.stringify(spec.project.requirements) === JSON.stringify(criteriaFor(row)) &&
    (custom ? definition?.version === custom.version && JSON.stringify(definition.definition) === JSON.stringify(spec.project.sequence) : !spec.project.sequence);
}
function rowWithRecovery(state: State, row: ProjectTask): ProjectTask {
  if (!canReviewSaved(state, row)) return row;
  const found = [row.run, ...(row.earlierRuns ?? []).slice().reverse()].filter((run): run is NonNullable<ProjectTask['run']> & { commit: string } => savedFeature(state, row, run));
  const savedFeatures = [...new Map(found.map(({ id, commit }) => [id, { runId: id, commit }])).values()];
  return savedFeatures.length ? { ...row, savedFeatures } : row;
}
function pendingHandoffs(state: State, row: ProjectTask) {
  return (row.dependsOn ?? []).flatMap((id) => {
    const peer = state.tasks.find((task) => task.id === id);
    if (peer?.run?.phase === 'feature-ready' && peer.run.commit) return [];
    return [{ repo: peer?.route.repo ?? 'Missing assignment', blocked: !peer || peer.status === 'blocked' || peer.status === 'merge-blocked' }];
  });
}
function projectView(state: State): ProjectSnapshot {
  const { cursor, messages, brief, briefDraft, enrolled, enrollments, limit, routingMode, access, capabilities, appearance } = state;
  const tasks = state.tasks.filter((row) => !row.parentId).map((parent) => {
    const rows = group(state, parent.id);
    const finished = terminalTime(parent, rows);
    const cancellation = parent.cancelRequestedAt !== undefined ? (cancelled(parent) ? 'cancelled' : 'cancelling') : undefined;
    const expiresAt = finished === undefined ? undefined : expiryDates(finished);
    if (rows.length === 1) return { ...rowWithRecovery(state, parent), status: cancellation ?? parent.status, terminalAt: finished, expiresAt } satisfies ProjectTask;
    const status = cancellation ?? (rows.every((row) => row.status === 'done') ? 'done'
      : rows.some((row) => row.status === 'merge-blocked') ? 'merge-blocked'
      : rows.some((row) => row.status === 'stopping') ? 'stopping'
      : rows.some((row) => row.status === 'verifying') ? 'verifying'
      : rows.some((row) => row.status === 'waiting-for-design' || row.status === 'waiting-for-check' || row.status === 'running') ? 'running'
      : rows.some((row) => row.status === 'blocked') ? 'blocked'
      : rows.some((row) => row.status === 'needs-approval') ? 'needs-approval'
      : rows.some((row) => row.status === 'approved') ? 'approved'
      : rows.some((row) => row.status === 'stopped') ? 'stopped' : 'feature-ready');
    const assignments = rows.map((row) => {
      if (row.status !== 'approved') return rowWithRecovery(state, row);
      const pending = pendingHandoffs(state, row);
      return pending.length ? { ...row, queueReason: `Waiting for handoff: ${pending.map(({ repo, blocked }) => `${repo}${blocked ? ' (blocked)' : ''}`).join(', ')}` } : row;
    });
    return { ...parent, status, terminalAt: finished, expiresAt, instruction: parent.taskInstruction ?? parent.instruction, assignments } satisfies ProjectTask;
  });
  const filtered = messages.filter(({ update }) => !update || selectConversationUpdate(update, appearance?.conversation ?? 'Focused'));
  const pendingSince = Object.fromEntries(Object.entries(state.notifications ?? {}).map(([key, { since }]) => [key, since]));
  return copy({ cursor, generation: state.generation ?? 0, responding: state.turns.some((id) => !state.messages.find((message) => message.id === id)?.alert), tasks, messages: messages.slice(-100), conversation: filtered.slice(-50), questions: Object.values(state.pmQuestions ?? {}).filter((message) => message.awaitingAnswer).map(({ initiating: _initiating, ...question }) => question), brief, briefDraft,
    enrolled, enrollments, limit, routingMode, access, capabilities, appearance, pendingSince, pendingSetupId: state.pendingSetupId, globalCapabilities: listCapabilities(emptyRegistry(), 'global') });
}

export async function startProjectManager(options: RunnerOptions & { turn?: ManagerTurn; loadModel?: typeof operatorModel; review?: FeatureReviewer; now?: () => number; notify?: (request: NotificationRequest) => void }) {
  const storage = await openNodeSqliteStorage(join(options.state, 'project.sqlite'));
  const harness = await Harness.open(storage, { registry: createRegistry(), models: createModels() }, background);
  const root = await harness.root(background);
  const turn = options.turn ?? modelManagerTurn(options.root, options.model, options.loadModel);
  const now = options.now ?? Date.now;
  const preview = previews();
  const accessPolicy = await openAccessPolicy(options.state);
  const fixtureReview: FeatureReviewer | undefined = options.review ?? (options.testProvider && !options.loadModel
    ? async () => ({ accept: true, reason: 'Fixture handoff and scope are consistent.' }) : undefined);
  const mutate = <T>(fn: (state: State) => T) => root.commit(async (tx) => fn(await tx.doc(stateDoc, root.id)), background);
  const get = async () => {
    const state = await harness.snapshot(stateDoc, root.id, background);
    if (!state) throw new Error('Missing Project Manager state');
    return state;
  };
  const portable = await readAppearance(options.root).catch(() => defaultAppearance);
  await mutate((state) => {
    state.appearance ??= portable;
    state.landings ??= {};
    state.capabilities ??= emptyRegistry();
    for (const admission of Object.values(state.admissions)) if (!admission.action.startsWith('sha256:')) admission.action = fingerprint(admission.action);
    state.pmReviews ??= {};
    state.pmEffects ??= {};
    state.pmQuestions ??= Object.fromEntries(state.messages.filter((message) => message.awaitingAnswer).map((message) => [message.id, copy(message)]));
    for (const message of state.messages) if (message.tool?.state === 'running') {
      message.tool.state = 'failed'; message.tool.summary = 'Interrupted before completion.'; state.cursor++;
    }
    for (const task of state.tasks) if (task.activeReview) { delete task.activeReview; state.cursor++; }
  });

  function admit(requestId: string, action: unknown, apply: (state: State, id: string) => void, includeGeneration = false) {
    if (!requestKey.test(requestId)) throw new TypeError('Invalid request ID');
    const key = `request:${requestId}`;
    const encoded = fingerprint(JSON.stringify(action));
    return mutate((state) => {
      const found = state.admissions[key];
      if (found) {
        if (found.action !== encoded) throw new ActionConflict('Request ID already used for another action');
        return copy(found.receipt);
      }
      const id = randomUUID();
      apply(state, id);
      trackNotifications(state);
      const receipt = { id, cursor: ++state.cursor, ...(includeGeneration ? { generation: state.generation ?? 0 } : {}) };
      state.admissions[key] = { action: encoded, receipt };
      return copy(receipt);
    });
  }
  function reply(state: State, text: string, context?: ResourceRef, taskId?: string, awaitingAnswer?: boolean, capabilityId?: string) {
    const message = copy({ id: randomUUID(), role: 'manager' as const, text, context, taskId, awaitingAnswer, capabilityId });
    state.messages.push(message);
    if (awaitingAnswer) (state.pmQuestions ??= {})[message.id] = copy(message);
    return message;
  }
  function conversationUpdate(state: State, row: ProjectTask, kind: ConversationUpdate['kind'], text: string) {
    const taskId = row.parentId ?? row.id;
    state.messages.push({ id: randomUUID(), role: 'manager', text, taskId, context: { kind: 'task', id: taskId }, update: { kind, text, taskId } });
  }
  function trackNotifications(doc: State) {
    doc.notifications = prepareNotifications(doc.notifications ?? {}, pendingNotifications(projectView(doc)), now());
  }
  async function dueNotifications(at: Date) {
    await refreshAccess();
    const setup = await pendingRepoSetup(options.state).catch(() => undefined);
    return mutate((doc) => {
      if (doc.pendingSetupId !== setup?.id) { doc.pendingSetupId = setup?.id; doc.cursor++; }
      const pending = pendingNotifications(projectView(doc));
      const ledger = prepareNotifications(doc.notifications ?? {}, pending, now());
      const due = selectDue(ledger, pending, at);
      for (const { key } of due) ledger[key].sent = true;
      doc.notifications = ledger;
      return copy(due);
    });
  }
  function saveBrief(state: State, text: string) {
    if (!messageText(text, 5000)) throw new TypeError('Invalid project brief');
    state.brief = { text, revision: (state.brief?.revision ?? 0) + 1, approvedAt: Date.now() };
    delete state.briefDraft;
    delete state.briefDraftScope;
    return state.brief;
  }
  async function toolReceipt(state: State, message: ProjectMessage, name: string, ordinal: number, execute: () => Promise<PmToolResult>) {
    const generation = state.generation ?? 0;
    const key = `tool:${generation}:${message.id}:${ordinal}`;
    const active = (doc: State) => (doc.generation ?? 0) === generation && doc.turns.includes(message.id);
    if (!await mutate((doc) => {
      if (!active(doc)) return false;
      if (doc.pmEffects?.[key]) return false;
      const previous = doc.messages.find(({ id }) => id === key);
      const tool: PmToolEvent = { generation, turnId: message.id, ordinal, tool: clip(name, 80), state: 'running', summary: 'Running' };
      if (previous) previous.tool = tool;
      else doc.messages.push({ id: key, role: 'manager', text: `Tool: ${tool.tool}`, tool });
      doc.cursor++;
      return true;
    })) return { text: 'This turn is no longer active.', error: true };
    const result = await execute().catch(() => ({ text: 'Tool could not complete.', error: true } as PmToolResult));
    return mutate((doc) => {
      if (!active(doc)) return { text: 'This turn is no longer active.', error: true };
      const receipt = doc.messages.find(({ id }) => id === key)?.tool;
      if (receipt) { receipt.state = result.error ? 'failed' : 'succeeded'; receipt.summary = result.error ? clip(result.text, 240) : 'Completed; result was supplied to the Project Manager.'; if (result.resource) receipt.resource = result.resource; else delete receipt.resource; doc.cursor++; }
      return result;
    });
  }
  let consecutiveOperatorTurns = 0;
  let activeChatTurn: { id: string; generation: number; controller: AbortController } | undefined;
  async function processMessage() {
    const state = await get();
    const operator = state.turns.find((key) => !state.messages.find((item) => item.id === key)?.alert);
    const background = state.turns.find((key) => state.messages.find((item) => item.id === key)?.alert);
    const next = consecutiveOperatorTurns >= 3 ? background ?? operator : operator ?? background;
    const queued = state.messages.find((item) => item.id === next);
    if (!queued || !state.enrolled) return;
    const message = queued;
    const id = message.id;
    if (message.alert) { consecutiveOperatorTurns = 0; await processReview(state, message); return; }
    consecutiveOperatorTurns++;
    const context = message.context;
    const revision = message.revisionRequest;
    const task = revision ? state.tasks.find((item) => item.id === revision.assignmentId)
      : context && state.tasks.find((item) => context.kind === 'task' ? item.id === context.id : item.run?.id === context.id || item.earlierRuns?.some((run) => run.id === context.id));
    const repositories = state.enrollments ?? [state.enrolled];
    const available = revision ? repositories.filter((row) => row.path === task?.route.repo) : repositories;
    const requestedWorkflow = revision && available.length ? requestedBuiltInWorkflow(message.text) : undefined;
    let outcome: ManagerOutcome;
    let streamingReply: string | undefined;
    let interrupted = false;
    const saved = revision ? undefined : explicitBrief(message.text);
    if (requestedWorkflow) outcome = { kind: 'reply', reply: `Operator requested /${requestedWorkflow}.` };
    else if (saved) outcome = { kind: 'reply', reply: `Saved to the project brief for future launches: ${saved}` };
    else try {
      const question = message.answerTo && state.pmQuestions?.[message.answerTo];
      const operatorText = question ? `${question.initiating ? `Initiating request: ${question.initiating}\n\n` : ''}Answer to your question: ${question.text}\n\nOperator reply: ${message.text}` : message.text;
      const prompt: ProjectMessage = revision ? { ...message, context: { kind: 'task', id: revision.assignmentId },
        text: `Revise only the existing assignment for ${task?.route.repo}. Use revise_route with one assignment for that repo. Omit dependsOn: ESF preserves the existing dependencies and combined review separately. Fetch the current requirements and preserve them unless the operator asks to change them. Feedback: ${operatorText}` }
        : { ...message, text: operatorText };
      if (!available.length) throw new Error('Assignment repository unavailable');
      const capabilities = (state.capabilities?.entries ?? []).map(({ id, kind, name, version, status }) => ({ id, kind, name, version, status }));
      const liveReply = randomUUID();
      const controller = new AbortController();
      const generation = state.generation ?? 0;
      streamingReply = liveReply;
      activeChatTurn = { id, generation, controller };
      try {
        outcome = await turn({ message: prompt, history: [], task: options.turn ? task : undefined,
          repo: available[0], repos: available, brief: state.brief, capabilities, generation, signal: controller.signal,
          onTextDelta: async (text) => {
          await mutate((current) => {
            if (!current.turns.includes(id) || (current.generation ?? 0) !== (state.generation ?? 0)) return;
            const index = current.messages.findIndex((item) => item.id === liveReply);
            if (!text) {
              if (index >= 0) { current.messages.splice(index, 1); current.cursor++; }
              return;
            }
            const replyText = clip(text, 2000);
            if (index >= 0) current.messages[index].text = replyText;
            else current.messages.push({ id: liveReply, role: 'manager', text: replyText, ...(context ? { context } : {}) });
            current.cursor++;
          });
        },
          executeTool: async (name, args, ordinal) => actionTools.some((tool) => tool.name === name) ? commitAction(name, args, ordinal) : toolReceipt(state, message, name, ordinal, async () => {
            const latest = await get();
            return readManagerTool({ tasks: revision ? latest.tasks.filter((row) => row.id === revision.assignmentId) : latest.tasks,
              messages: latest.messages, turns: latest.turns.filter((key) => key !== id), capabilities: latest.capabilities?.entries }, name, args);
          }) });
      } finally {
        interrupted = controller.signal.aborted;
        if (activeChatTurn?.controller === controller) activeChatTurn = undefined;
      }
    } catch {
      const latest = await get();
      const committed = latest.messages.some(({ tool }) => tool?.turnId === id && tool.state === 'succeeded' && actionTools.some(({ name }) => name === tool.tool));
      outcome = { kind: 'reply', reply: interrupted ? 'The Project Manager response was interrupted.' : committed
        ? 'An action was recorded before the Project Manager lost its model connection. Check the tool receipt before sending another request.'
        : 'The Project Manager could not process that message. Check Pi’s selected model and sign-in, then send it again.' };
    }
    await mutate((current) => {
      if (!current.turns.includes(id) || !current.enrolled || (current.generation ?? 0) !== (state.generation ?? 0)) return;
      const streaming = current.messages.findIndex((item) => item.id === streamingReply);
      if (streaming >= 0 && !interrupted) current.messages.splice(streaming, 1);
      current.turns = current.turns.filter((key) => key !== id);
      applyOutcome(current, outcome);
    });

    function commitAction(name: string, args: Record<string, unknown>, ordinal: number): Promise<PmToolResult> {
      const generation = state.generation ?? 0;
      const key = `tool:${generation}:${id}:${ordinal}`;
      const digest = fingerprint(JSON.stringify([name, args]));
      return mutate((current) => {
        if (!current.turns.includes(id) || (current.generation ?? 0) !== generation || !current.enrolled) return { text: 'This turn is no longer active.', error: true };
        const effects = current.pmEffects ??= {};
        const previous = effects[key];
        if (previous) return previous.digest === digest ? copy(previous.result) : { text: 'This tool ordinal was already used for a different action.', error: true };
        const failure = (text: string): PmToolResult => ({ text, error: true });
        let result: PmToolResult;
        const before = current.tasks.length;
        const start = current.messages.length;
        if (name === 'ask_operator' && messageText(args.question)) {
          const supplied = args.resource as Partial<ResourceRef> | undefined;
          const resource = supplied && (supplied.kind === 'task' || supplied.kind === 'run') && typeof supplied.id === 'string' &&
            current.tasks.some((item) => (!revision || item.id === revision.assignmentId) && (supplied.kind === 'task' ? item.id === supplied.id :
              [item.run, ...(item.earlierRuns ?? [])].some((run) => run?.id === supplied.id))) ? { kind: supplied.kind, id: supplied.id } : undefined;
          const revising = !revision || current.tasks.some((item) => item.id === revision.assignmentId && item.route.revision === revision.revision && item.route.revising && !item.manualStop);
          if (!revising || (args.resource !== undefined && !resource)) result = failure('The question resource is no longer in scope.');
          else {
            const question = reply(current, args.question, resource ?? context, undefined, true);
            const stored = current.pmQuestions![question.id];
            stored.initiating = message.text;
            if (revision) stored.revisionRequest = copy(revision);
            result = { text: `Question ${question.id} · awaiting-answer`, park: true };
          }
        } else if (name === 'start_run' && !revision) {
          const row = current.tasks.find((item) => item.id === args.assignmentId);
          const parent = row && current.tasks.find((item) => item.id === (row.parentId ?? row.id));
          if (!row || !parent || parent.manualStop || parent.cancelRequestedAt !== undefined || row.status !== 'approved' || row.route.choice !== 'approve' || row.manualStop || row.cancelRequestedAt !== undefined || row.run ||
            (row.route.revision ?? 0) !== args.expectedRouteRevision) result = failure('Assignment is not eligible at that route revision.');
          else {
            row.launchIntent ??= key;
            result = { text: `Launch intent ${row.launchIntent} · ${pendingHandoffs(current, row).length ? 'waiting for dependencies' : 'queued'}`, resource: { kind: 'task', id: row.id } };
          }
        } else if (!revision && (name === 'start_task' || name === 'extend_task') && !current.messages.some((item) => item.tool?.turnId === id && item.tool.state === 'succeeded' && ['start_task', 'extend_task'].includes(item.tool.tool))) {
          const candidate = { ...args, kind: name === 'start_task' ? 'task' : 'extend' } as Extract<ManagerOutcome, { kind: 'task' | 'extend'; assignments: unknown }>;
          if (!Array.isArray(args.assignments) || !parseAssignments(candidate, available, name === 'extend_task' && task ? group(current, task.parentId ?? task.id).map((row) => row.route.repo) : [], current.capabilities?.entries)) result = failure('Invalid task or assignment details.');
          else {
            applyOutcome(current, candidate);
            const added = current.tasks.slice(before);
            const first = added[0];
            for (const row of added) row.launchIntent = key;
            result = first ? { text: `Task ${first.parentId ?? first.id} · ${first.status}\nAssignments: ${added.map((row) => row.id).join(', ')}`,
              resource: { kind: 'task', id: first.parentId ?? first.id } } : failure(current.messages[start]?.text ?? 'No task was created.');
          }
        } else if (revision && name === 'revise_route') {
          const candidate = { kind: 'task' as const, title: task?.title ?? 'Revision', instruction: task?.taskInstruction ?? task?.instruction ?? 'Revision', assignments: [args.assignment as ProposedAssignment], integrationRequired: false };
          const row = current.tasks.find((item) => item.id === revision.assignmentId && item.route.revision === revision.revision && item.route.revising && !item.manualStop && item.status === 'needs-approval');
          if (!row || !parseAssignments(candidate, available, [], current.capabilities?.entries)) result = failure('Invalid assignment revision.');
          else { applyOutcome(current, candidate); result = { text: 'Assignment revised.', park: true, resource: { kind: 'task', id: row.id } }; }
        } else if (!revision && name === 'propose_capability' && messageText(args.reply) && /\b(?:propose|create|add|draft|revise|update)\b/i.test(message.text) && /\b(?:capability|skill|workflow|tool|agent)\b/i.test(message.text)) {
          applyOutcome(current, { kind: 'capability-proposal', reply: args.reply, proposal: args.proposal });
          result = current.messages[start]?.capabilityId ? { text: `Capability ${current.messages[start].capabilityId} · pending operator review` }
            : failure(current.messages[start]?.text ?? 'Proposal rejected.');
        } else result = failure('The action is invalid or not available in this turn.');
        current.messages.push(copy({ id: key, role: 'manager' as const, text: `Tool: ${name}`, context: result.resource,
          tool: { generation, turnId: message.id, ordinal, tool: name, state: result.error ? 'failed' as const : 'succeeded' as const, summary: clip(result.text, 240), resource: result.resource } }));
        effects[key] = { digest, result: copy(result) };
        if (result.park) current.turns = current.turns.filter((item) => item !== id);
        trackNotifications(current);
        current.cursor++;
        return result;
      });
    }

    function applyOutcome(current: State, outcome: ManagerOutcome) {
      if (!current.enrolled) return;
      const registry = current.capabilities ??= emptyRegistry();
      const routeSelection = (workflow: string) => {
        const custom = builtIn(workflow) ? undefined : enabled(registry, workflow, 'workflow');
        return { workflow: builtIn(workflow) ? workflow : 'b' as const,
          customWorkflow: custom && { id: custom.id, name: custom.name, version: custom.version } };
      };
      if (revision) {
        const row = current.tasks.find((item) => item.id === revision.assignmentId && item.route.revision === revision.revision);
        if (row && !row.manualStop && row.status === 'needs-approval') {
          row.route.revising = false;
          const revised = outcome.kind === 'task' && 'assignments' in outcome && !outcome.integrationRequired
            ? parseAssignments(outcome, available, [], registry.entries)?.[0] : undefined;
          const workflow = requestedWorkflow ?? revised?.workflow;
          if (workflow) {
            if (revised) {
              row.instruction = revised.instruction;
              if (revised.requirements) row.requirements = revised.requirements;
            }
            const selection = routeSelection(workflow);
            if (row.route.workflow !== selection.workflow || row.route.customWorkflow?.id !== selection.customWorkflow?.id ||
              row.route.customWorkflow?.version !== selection.customWorkflow?.version) delete row.route.specialists;
            row.route.reason = revised?.reason ?? `Operator requested /${workflow}.`;
            delete row.route.customWorkflow;
            Object.assign(row.route, copy(selection));
            delete row.blocker;
            reply(current, `Revised ${row.route.repo}. ${row.route.reason}`, context);
          } else {
            row.blocker = 'The Project Manager did not produce a valid revision. Send new feedback before approving.';
            reply(current, 'reply' in outcome ? outcome.reply : row.blocker, context);
          }
        }
        trackNotifications(current);
        current.cursor++;
        return;
      }
      if (saved) saveBrief(current, [current.brief?.text, saved].filter(Boolean).join('\n').slice(0, 5000));
      if (outcome.kind === 'capability-proposal') {
        try {
          const proposal = projectProposal(outcome.proposal, randomUUID());
          installCapability(registry, proposal);
          reply(current, messageText(outcome.reply) ? outcome.reply : `Review ${proposal.name} before enabling it.`, context, undefined, undefined, proposal.id);
        } catch (error) { reply(current, error instanceof TypeError || error instanceof ActionConflict ? error.message : 'Invalid capability proposal.', context); }
      } else if (!('reply' in outcome)) {
        const repos = current.enrollments ?? [current.enrolled];
        const parent = outcome.kind === 'extend' && task ? current.tasks.find((row) => row.id === (task.parentId ?? task.id)) : undefined;
        if (outcome.kind === 'extend' && (!parent || parent.manualStop || current.landings[parent.id] || current.batches?.[parent.id] ||
          group(current, parent.id).some((row) => row.manualStop || ['done', 'verifying', 'merge-blocked'].includes(row.status)))) {
          reply(current, 'The task cannot add scope now. Start a separate task or wait for pending landing work to settle.', context);
          current.cursor++; return;
        }
        const existing = parent ? group(current, parent.id) : [];
        const proposals = parseAssignments(outcome, repos, existing.map((row) => row.route.repo), registry.entries);
        if (!proposals) { reply(current, 'The proposed routing plan is invalid or a selected repo is no longer enrolled.', context); current.cursor++; return; }
        const number = parent?.number ?? current.tasks.filter((row) => !row.parentId).length + 1;
        const ids = new Map([...existing.map((row) => [row.route.repo, row.id] as const), ...proposals.map(({ repo }) => [repo, randomUUID()] as const)]);
        const taskId = parent?.id ?? ids.get(proposals[0].repo)!;
        const integrationRequired = !!parent?.integrationRequired || 'integrationRequired' in outcome && outcome.integrationRequired;
        const scenario = ('scenario' in outcome ? outcome.scenario : undefined) ?? parent?.scenario;
        if (integrationRequired && (ids.size < 2 || !validScenario(scenario, [...ids.keys()]))) {
          reply(current, 'Combined review needs at least two affected repos and a reproducible HTTP scenario with expected output. Please describe the interaction to check.', context);
          current.cursor++; return;
        }
        const pinnedScenario: Scenario | undefined = integrationRequired && scenario ? { entry: scenario.entry, instructions: scenario.instructions,
          checks: scenario.checks.map<Scenario['checks'][number]>((check) => {
            const { repo, path, requirement } = check;
            return 'kind' in check ? { repo, path, requirement, kind: check.kind } : { repo, path, requirement, contains: check.contains };
          }) } : undefined;
        if (parent) { parent.taskInstruction = outcome.instruction; parent.integrationRequired = integrationRequired; parent.scenario = pinnedScenario; }
        const automatic = current.routingMode === 'automatic';
        for (const proposal of proposals) {
          const id = ids.get(proposal.repo)!;
          const route: RouteProposal = { repo: proposal.repo, target: repos.find((repo) => repo.path === proposal.repo)!.target,
            ...routeSelection(proposal.workflow), reason: proposal.reason, choice: automatic ? 'approve' : null,
            revision: 'assignments' in outcome ? 1 : undefined };
          current.tasks.push(copy({ id, number, title: outcome.title, instruction: proposal.instruction, taskInstruction: outcome.instruction,
            messageId: message.id, route, requirements: proposal.requirements, parentId: id === taskId ? undefined : taskId, integrationRequired,
            scenario: id === taskId ? pinnedScenario : undefined,
            dependsOn: proposal.dependsOn?.map((dep) => ids.get(dep)!), manualStop: false, decision: null,
            status: automatic ? 'approved' : 'needs-approval' }));
        }
        if (parent) conversationUpdate(current, parent, 'scope', `Added ${proposals.map((row) => row.repo).join(', ')} to Task #${number}. Existing approvals are unchanged.`);
        else reply(current, automatic ? `Task #${number} was routed automatically.` : `Task #${number} needs routing approval.`, { kind: 'task', id: taskId }, taskId);
      } else if (outcome.reply) reply(current, outcome.reply, context, undefined, outcome.kind === 'clarify' || undefined);
      trackNotifications(current);
      current.cursor++;
    }
  }

  const updateTask = (id: string, fn: (task: ProjectTask, state: State) => void) => mutate((state) => {
    const task = state.tasks.find((item) => item.id === id);
    if (!task) return;
    const before = JSON.stringify(task);
    const phase = task.run?.phase;
    const activity = task.run?.activity?.phase;
    const status = task.status;
    fn(task, state);
    if (JSON.stringify(task) !== before) {
      if (!task.manualStop && status !== task.status && ['waiting-for-design', 'waiting-for-check', 'blocked', 'merge-blocked'].includes(task.status)) {
        conversationUpdate(state, task, task.status.includes('blocked') ? 'blocker' : 'decision', `Task #${task.number} · ${task.route.repo}: ${task.blocker ?? (task.status === 'waiting-for-design' ? 'design approval needed' : 'check approval needed')}.`);
      } else if (!task.manualStop && task.run && (activity !== task.run.activity?.phase || phase !== task.run.phase) && task.run.phase !== 'feature-ready') {
        conversationUpdate(state, task, phase ? 'phase' : 'workflow', `Task #${task.number} · ${task.route.repo}: ${task.run.activity?.phase ?? task.run.phase}.`);
      }
      trackNotifications(state);
      state.cursor++;
    }
  });

  async function refreshAccess(state?: State) {
    const latest = await accessPolicy.snapshot();
    if (state && JSON.stringify(state.access) === JSON.stringify(latest)) return;
    await mutate((doc) => {
      if (!doc.access || (doc.access.revision < latest.revision)) { doc.access = latest; trackNotifications(doc); doc.cursor++; }
    });
  }

  async function finishCancellation(id: string) {
    const state = await get();
    const rows = group(state, id);
    for (const row of rows) {
      const intent = row.run && state.runs[row.run.id];
      if (intent?.launchAt && !await cancelProjectRun(options.state, row.run!.id, intent.resumeAt ?? intent.launchAt)) return;
    }
    const landing = state.landings[id];
    const observed = rows.length > 1 ? await observedBatchLandings(options.state, id)
      : landing?.intended && landing.candidate ? [{ repo: rows[0].route.repo, receipt: await observeLandedCandidate(landing.candidate) }] : [];
    await updateTask(id, (parent, doc) => {
      const current = group(doc, id);
      for (const { repo, receipt } of observed) {
        const row = current.find((entry) => entry.route.repo === repo);
        if (row && receipt) { row.merge = { ...row.merge, receipt: row.merge?.receipt ?? receipt }; row.status = 'done'; }
      }
      settleCancellation(parent, current, now());
      reply(doc, `Task #${parent.number} ${cancelled(parent) ? 'was cancelled. Already-landed revisions and unmerged work were kept.' : 'had already landed when cancellation settled.'}`, { kind: 'task', id }, id);
    });
  }

  let maintenance: { at: number; result: Promise<ExpiryReport> } | undefined;
  function expireArtifacts(at: Date): Promise<ExpiryReport> {
    if (maintenance) return +at <= maintenance.at ? maintenance.result : maintenance.result.then(() => expireArtifacts(at));
    const result = maintain(at).finally(() => { maintenance = undefined; });
    maintenance = { at: +at, result };
    return result;
  }
  async function maintain(at: Date): Promise<ExpiryReport> {
    const state = await get();
    const total: ExpiryReport = { expired: [], retained: [] };
    const retiredCandidates = new Map<string, string[]>();
    const terminalRows = state.tasks.filter((row) => !row.parentId && terminalTime(row, group(state, row.id)) !== undefined);
    if (terminalRows.some((row) => +at >= expiryDates(terminalTime(row, group(state, row.id))!).large)) {
      for (const entry of await readdir(options.state)) {
        if (!/^merge-[a-f0-9-]{36}$/.test(entry)) continue;
        const candidate = await canonicalOwnedDirectory(join(options.state, entry)).then((dir) => readJson(join(dir, 'candidate.json')) as Promise<MergeCandidate | undefined>).catch(() => undefined);
        if (candidate?.state === options.state && `merge-${candidate.id}` === entry) {
          retiredCandidates.set(candidate.runId, [...retiredCandidates.get(candidate.runId) ?? [], entry]);
        }
      }
    }
    for (const parent of state.tasks.filter((row) => !row.parentId)) {
      const rows = group(state, parent.id);
      const finished = terminalTime(parent, rows);
      if (finished === undefined || jobs.has(`cancel:${parent.id}`) || jobs.has(`batch:${parent.id}`) || rows.some((row) => jobs.has(row.id))) continue;
      const ages = expiryDates(finished);
      const workspaces = new Map<string, NonNullable<NonNullable<ProjectTask['run']>['workspaceStatus']>>();
      const files: Artifact[] = [...state.retentionRetry?.[parent.id] ?? []];
      for (const row of rows) for (const run of [...row.earlierRuns ?? [], ...row.run ? [row.run] : []]) {
        const workspace = state.runs[run.id]?.spec?.workspace;
        if (workspace) {
          const presence = await workspacePresence(workspace.worktree);
          const receipt = row.run?.id === run.id && row.merge?.receipt;
          const value = presence === 'present' && !cancelled(parent) && run.commit && receipt
            ? await removeMergedWorkspace({ root: options.root, state: options.state, id: run.id, repo: row.route.repo, feature: run.commit, receipt, workspace })
            : presence;
          workspaces.set(run.id, value === 'missing' && run.workspaceStatus === 'removed' ? 'removed' : value);
        }
        if (!uuid.test(run.id)) continue;
        const dir = `runs/${run.id}`;
        if (!workspace) workspaces.set(run.id, await workspacePresence(join(options.state, dir, 'checkout')));
        if (+at >= ages.large) for (const entry of retiredCandidates.get(run.id) ?? []) files.push({ tier: 'large', path: entry, directory: true });
        for (const [tier, names] of [['large', ['diagnostic.log', 'activity.json']], ['standard', ['agents.json', 'agent-control.json', 'status.json', 'intent.json', 'decision', 'design-decision', 'custom-sequence.json', 'custom-check-started.json']]] as const) {
          for (const name of names) files.push({ tier, path: `${dir}/${name}` });
        }
        if (+at >= ages.large && workspace && run.nativeRunId && /^run-[a-z0-9]+-[a-f0-9]{8}$/.test(run.nativeRunId)) {
          const native = `acache/workflow-runs/${run.nativeRunId}`;
          const mirror = await canonicalOwnedDirectory(join(options.state, dir, 'checkout-source')).catch(() => undefined);
          if (mirror && await git(mirror, 'ls-tree', 'HEAD', '--', native).catch(() => 'unknown') === '') {
            files.push({ tier: 'large', path: `${dir}/private-repo/${native}/activity.jsonl` },
              { tier: 'standard', path: `${dir}/private-repo/${native}`, directory: true });
          }
        }
      }
      const candidates = [...(state.batches?.[parent.id]?.candidates ?? []), ...rows.flatMap((row) => state.landings[row.id]?.candidate ?? []),
        ...(parent.reviews ?? []).flatMap((review) => state.reviewSpecs?.[review.id]?.candidates ?? [])];
      for (const candidate of new Map(candidates.map((entry) => [entry.id, entry])).values()) {
        if (candidate.state === options.state && /^[a-f0-9-]{36}$/.test(candidate.id)) files.push({ tier: 'large', path: `merge-${candidate.id}`, directory: true });
      }
      files.push({ tier: 'large', path: `landing-${parent.id}.json` });
      if (+at >= ages.large) for (const review of parent.reviews ?? []) await preview.stopPreview(review.id).catch(() => {});
      const manifest = new Map(files.map((file) => [file.path, file]));
      const report = await expireFiles(options.state, [...manifest.values()], finished, at);
      total.expired.push(...report.expired); total.retained.push(...report.retained);
      if (+at >= ages.standard && !parent.detailsExpired) await accessPolicy.expireTask(parent.id);
      await mutate((doc) => {
        const current = group(doc, parent.id);
        const task = current[0];
        if (!task) return;
        const before = JSON.stringify(current);
        const archiveHistory = +at >= ages.standard && !task.detailsExpired;
        if (report.retained.length) (doc.retentionRetry ??= {})[parent.id] = report.retained.map((path) => manifest.get(path)!);
        else if (doc.retentionRetry) delete doc.retentionRetry[parent.id];
        task.terminalAt = finished;
        if (+at >= ages.large) {
          task.reviews = task.reviews?.map((review) => expireReview(review, finished, at));
          if (doc.batches) delete doc.batches[parent.id];
          for (const review of task.reviews ?? []) if (doc.reviewSpecs) delete doc.reviewSpecs[review.id];
        }
        for (const row of current) {
          for (const run of [...row.earlierRuns ?? [], ...row.run ? [row.run] : []]) {
            run.workspaceStatus = workspaces.get(run.id) ?? run.workspaceStatus;
            if (+at < ages.standard) continue;
            delete run.agents; delete run.handoff; delete run.nativeHandoff; delete run.design; delete run.evidence;
            delete run.sequence; delete run.detail; delete run.files; delete run.checkApproval; delete run.nativeChecks;
            const spec = doc.runs[run.id]?.spec;
            if (doc.runs[run.id]) doc.runs[run.id] = spec ? { spec: { ...spec, project: { request: '', commands: {}, required: [] } } } : {};
          }
          if (+at >= ages.large && !row.logsExpired) {
            row.logsExpired = true;
            for (const run of [...row.earlierRuns ?? [], ...row.run ? [row.run] : []]) {
              for (const agent of run.agents ?? []) for (const entry of agent.transcript) {
                if (entry.kind === 'tool' && entry.text.includes('\n')) entry.text = `${entry.text.split('\n')[0]}\nLog expired`;
              }
            }
            for (const check of row.merge?.evidence?.checks ?? []) check.output = '';
            if (doc.landings[row.id]?.evidence) for (const check of doc.landings[row.id].evidence!.checks) check.output = '';
          }
          if (+at >= ages.standard && !row.detailsExpired) {
            row.detailsExpired = true;
            delete row.incoming; delete row.agentControls; delete row.designDecision; delete row.repairs; delete row.repair; delete row.reviewingSavedFeature;
            delete row.scenario; delete row.requirements; delete row.taskInstruction; delete row.blocker;
            row.instruction = ''; row.route.reason = ''; delete row.route.feedback; row.decision = null;
            if (row.merge) { delete row.merge.evidence; delete row.merge.review; }
            delete doc.landings[row.id];
          }
        }
        if (archiveHistory) {
          const ids = new Set(current.flatMap((row) => [row.messageId, row.id, row.run?.id, ...(row.earlierRuns ?? []).map((run) => run.id)]));
          const activeTurns = new Set(doc.turns);
          doc.messages = doc.messages.filter((message) => activeTurns.has(message.id) ||
            (!ids.has(message.id) && !ids.has(message.taskId ?? '') && !ids.has(message.context?.id ?? '') && !ids.has(message.revisionRequest?.assignmentId ?? '')));
        }
        if (JSON.stringify(current) !== before) doc.cursor++;
      });
    }
    return total;
  }

  let nextEnrollmentScan = 0;
  let nextMaintenance = 0;
  let nextNotificationScan = 0;
  const jobs = new Map<string, Promise<unknown>>();
  function startJob(id: string, job: () => Promise<unknown>) {
    if (!jobs.has(id)) jobs.set(id, job().catch(() => { console.error('ESF could not persist the workflow update'); }).finally(() => { jobs.delete(id); }));
  }
  async function work() {
    let state = await get();
    await refreshAccess(state);
    if (Date.now() >= nextEnrollmentScan) {
      nextEnrollmentScan = Date.now() + 1200;
      const enrollments = await readEnrollments(options.root, options.state);
      const enrolled = enrollments[0];
      const keys = enrollments.map(({ path, target }) => `${path}:${target}`);
      // Older approved briefs were generated from the first repo only.
      const approved = state.briefScope ?? (state.brief ? keys.slice(0, 1) : []);
      const coverageChanged = JSON.stringify(keys) !== JSON.stringify(state.briefDraftScope ?? approved);
      if (coverageChanged || JSON.stringify(state.enrollments) !== JSON.stringify(enrollments)) {
        const added = enrollments.filter((_, index) => !approved.includes(keys[index]));
        const sections = coverageChanged && await Promise.all(added.map(async ({ path, target, commit }) =>
          `### ${path} (${target})\n\n${await draftBrief(await canonicalRepo(options.root, path), commit)}`));
        const append = sections && sections.length ? `\n\n## Repository guidance to review\n\n${sections.join('\n\n')}` : '';
        const brief = state.brief?.text ?? '';
        const draft = append && brief.length + 120 < 5000 ? `${brief}${append.slice(0, 5000 - brief.length)}`.trim() : undefined;
        await mutate((current) => {
          current.enrollments = enrollments;
          if (enrolled) current.enrolled = enrolled; else delete current.enrolled;
          if (coverageChanged && current.brief?.revision === state.brief?.revision) {
            if (current.brief && !current.briefScope) current.briefScope = approved;
            if (draft) current.briefDraft = draft; else delete current.briefDraft;
            current.briefDraftScope = keys;
            if (current.brief && added.length) reply(current, draft
              ? `New repo guidance for ${added.map(({ path }) => path).join(', ')} is ready in Settings → Project brief. Your approved brief has not changed.`
              : `Review the project brief for newly enrolled ${added.map(({ path }) => path).join(', ')}. The approved brief is too long to append a draft automatically.`);
          }
          current.cursor++;
        });
        state = await get();
      }
    }
    if (state.appearance && state.appearanceWritten !== undefined && state.appearanceWritten !== JSON.stringify(state.appearance)) {
      const appearance = state.appearance;
      await writeAppearance(options.root, appearance);
      await mutate((doc) => { doc.appearanceWritten = JSON.stringify(appearance); });
    }
    if (options.notify && Date.now() >= nextNotificationScan) {
      nextNotificationScan = Date.now() + 2000;
      for (const reminder of await dueNotifications(new Date(now()))) options.notify(reminder);
    }
    if (state.brief && state.briefWritten !== state.brief.revision) {
      const brief = state.brief;
      await writeBrief(options.root, brief);
      await mutate((current) => { current.briefWritten = brief.revision; });
    }
    for (const parent of state.tasks.filter((row) => !row.parentId && row.cancelRequestedAt !== undefined && !cancelled(row))) {
      if (!jobs.has(`batch:${parent.id}`) && group(state, parent.id).every((row) => !jobs.has(row.id))) {
        startJob(`cancel:${parent.id}`, () => finishCancellation(parent.id));
      }
    }
    if (Date.now() >= nextMaintenance) {
      nextMaintenance = Date.now() + 15_000;
      void expireArtifacts(new Date(now())).catch(() => console.error('ESF could not reconcile expired artifacts'));
    }
    const awaitingReview = new Set(Object.values(state.pmReviews ?? {}).filter((request) => !request.verdict && reviewEligible(state, request))
      .map(({ assignmentId }) => assignmentId));
    const batches = state.tasks.filter((row) => !row.parentId).filter((row) => {
      const rows = group(state, row.id);
      return rows.length > 1 && rows.every((item) => !awaitingReview.has(item.id) && !item.manualStop && ['feature-ready', 'verifying', 'done'].includes(item.status));
    }).filter((row) => group(state, row.id).some((item) => item.status !== 'done'));
    const idle = state.tasks.filter((row) => row.run && row.agentControls?.slot === false && row.status === 'running' &&
      row.run.agents?.some((agent) => agent.state === 'paused') && row.run.agents.every((agent) => agent.state === 'finished' || agent.slotReleased));
    const idleIds = new Set(idle.map(({ id }) => id));
    const active = state.tasks.filter((task) => task.run && !idleIds.has(task.id) && !awaitingReview.has(task.id) && ['running', 'stopping', 'waiting-for-design', 'waiting-for-check', 'verifying'].includes(task.status) &&
      !(task.run.phase === 'feature-ready' && group(state, task.parentId ?? task.id).length > 1));
    const ready = state.tasks.filter((task) => !jobs.has(task.id) && !task.manualStop && !awaitingReview.has(task.id) &&
      (task.status === 'approved' || task.status === 'feature-ready' && group(state, task.parentId ?? task.id).length === 1))
      .sort((a, b) => (a.priority ?? 0) - (b.priority ?? 0));
    const limit = state.limit ?? 3;
    const inUse = new Set([...active.map(({ id }) => id), ...[...jobs.keys()].filter((id) => !idleIds.has(id))]).size;
    const wakes = idle.filter((row) => !jobs.has(row.id) && Object.values(row.agentControls!.roles).some((control) => control?.resumeRequested))
      .slice(0, Math.max(0, limit - inUse));
    if (wakes.length) await mutate((doc) => {
      for (const { id } of wakes) {
        const row = doc.tasks.find((candidate) => candidate.id === id);
        if (!row || row.manualStop || row.agentControls?.slot !== false) continue;
        row.agentControls.slot = true;
        for (const control of Object.values(row.agentControls.roles)) if (control?.resumeRequested) { control.pause = false; control.resumeRequested = false; }
        doc.cursor++;
      }
    });
    const reserved = inUse + wakes.length;
    const batch = reserved < limit ? batches.find((row) => !jobs.has(`batch:${row.id}`)) : undefined;
    const selected = selectReadyRuns(ready.map((task) => ({ id: task.id,
      eligible: pendingHandoffs(state, task).length === 0 })), reserved + Number(!!batch), limit);
    const items = [...active, ...idle, ...ready.filter((row) => selected.includes(row.id))].filter((row) =>
      state.tasks.find((parent) => parent.id === (row.parentId ?? row.id))?.cancelRequestedAt === undefined);
    for (const item of items) startJob(item.id, async () => {
      const landing = item.run?.phase === 'feature-ready';
      try { if (landing) await advanceLanding(item.id); else await advance(item.id); }
      catch (error) {
        const reason = error instanceof ActionConflict || error instanceof DirtyTarget || error instanceof RepoBusy ? error.message
          : landing ? 'A local landing step could not be confirmed. Retry merge will reconcile the exact revision before doing anything else.'
            : 'The workflow could not be safely prepared or reconciled. The local target was not updated.';
        await updateTask(item.id, (task, doc) => {
          task.status = landing ? 'merge-blocked' : 'blocked';
          task.blocker = reason;
          if (!landing && task.run) {
            const intent = doc.runs[task.run.id];
            if (intent?.continuation && !intent.launchAt) task.run.phase = 'blocked';
          }
        });
        if (options.testProvider && !(error instanceof DirtyTarget)) console.error(error);
      }
    });
    if (batch) startJob(`batch:${batch.id}`, () => advanceBatch(batch.id).catch((error) => updateTask(batch.id, (row) => {
      row.status = 'merge-blocked'; row.blocker = error instanceof ActionConflict ? error.message : 'The batch could not be safely reconciled. Retry merge to inspect its pinned revisions.';
    })));
  }

  const enrollmentFor = (state: State, repo: string) => state.enrollments?.find((row) => row.path === repo);
  async function advance(taskId: string) {
    const state = await get();
    const task = state.tasks.find((item) => item.id === taskId);
    if (!task || task.status === 'stopped') return;
    const enrolled = enrollmentFor(state, task.route.repo);
    if (!enrolled) throw new ActionConflict('The assignment repo is no longer validly enrolled');
    if (!task.run) {
      if (task.status !== 'approved' || task.manualStop) return;
      const id = randomUUID();
      await updateTask(taskId, (current, doc) => {
        if (current.status !== 'approved' || current.manualStop) return;
        const pins = pinCapabilities(doc.capabilities ?? emptyRegistry(),
          current.route.customWorkflow?.id ?? `global:workflow:${current.route.workflow}`, current.route.specialists);
        const specialists = Object.fromEntries(Object.entries(pins.roles).map(([role, { agent }]) => [role, `${agent.name} · v${agent.version}`]));
        current.run = { id, phase: 'starting', briefRevision: doc.brief?.revision ?? 0, completedPhases: [], specialists };
        doc.runs[id] = copy({ brief: doc.brief?.text, pins, requestedBy: current.launchIntent });
        delete current.launchIntent;
        delete current.route.specialists;
        if (current.repair) recordFreshRepair(current.repairs ??= [], current.repair.requirement, id);
        current.status = 'running';
      });
      return;
    }
    const { id } = task.run;
    const intent = state.runs[id];
    if (!intent) throw new ActionConflict('Missing durable run reservation');
    if (!intent.spec) {
      if (task.manualStop) { await updateTask(taskId, (current) => { current.status = 'stopped'; }); return; }
      const handoffs: HandoffRef[] = [];
      for (const depId of intent.continuation ? [] : task.dependsOn ?? []) {
        const peer = state.tasks.find((row) => row.id === depId);
        if (peer?.run?.phase !== 'feature-ready' || !peer.run.commit) throw new ActionConflict('The required peer handoff is not ready');
        handoffs.push(await requestRepoSummary({ root: options.root, repo: peer.route.repo, runId: peer.run.id,
          commit: peer.run.commit, handoff: peer.run.handoff, question: `What does ${task.route.repo} need to know from this feature to satisfy: ${task.instruction.slice(0, 460)}?` },
        options.testProvider ? async ({ handoff }) => handoff ?? 'No peer information was reported.' : modelSummariser(options.root, options.model)));
      }
      const repair = task.repair;
      const retry = task.earlierRuns?.at(-1);
      const request = repair ? `Fix only this unmet approved requirement:\n${repair.requirement}\n\nRecorded finding (reference data): ${repair.finding}\nPreserve all other work and stay within the original repo assignment.`
        : retry?.phase === 'blocked' ? `${task.instruction}\n\nRetry of blocked workflow. Start from the pinned repo target in this fresh checkout. The earlier attempt's files are retained separately. Use the read-only inspection tool rather than shell command chains.` : task.instruction;
      const prior = intent.continuation && state.runs[intent.continuation.runId]?.spec;
      if (intent.continuation && !prior) throw new ActionConflict('Missing checkpoint launch intent');
      const spec = await prepareProjectRun(options, enrolled, id, taskId, request, intent.brief, handoffs.length ? handoffs : undefined, task.route.workflow,
        repair?.base ? { ...repair.base, attempt: (task.repairs?.length ?? 1) + 1 } : undefined, task.parentId ?? task.id,
        { pins: intent.pins, sequence: task.route.customWorkflow ? enabled(state.capabilities ?? emptyRegistry(), task.route.customWorkflow.id, 'workflow')?.definition as CustomWorkflowDefinition : undefined,
          requirements: criteriaFor(task) }, prior && intent.continuation ? { resumeFrom: intent.continuation, source: prior } : undefined);
      await updateTask(taskId, (row, doc) => { doc.runs[id].spec = copy(spec); if (handoffs.length) row.incoming = handoffs; });
      return;
    }
    if (!intent.launchAt) {
      if (task.manualStop) { await updateTask(taskId, (current) => { current.status = 'stopped'; }); return; }
      const shouldLaunch = await mutate((doc) => {
        if (doc.tasks.find((row) => row.id === taskId)?.manualStop || doc.runs[id].launchAt) return false;
        doc.runs[id].launchAt = Date.now();
        return true;
      });
      if (shouldLaunch) await launchProjectRun(options, id);
      return;
    }
    if (task.agentControls) await relayAgentControls(options.state, id, task.agentControls);
    const observation = await observeProjectRun(options.state, id);
    const startTime = intent.resumeAt ?? intent.launchAt;
    if (!observation && Date.now() - startTime < 8500) return;
    if (!observation || !observation.live && (observation.owner || observation.phase === 'waiting-for-check')) {
      // Only a checkpoint before any approved command may be respawned.
      // In-flight build/check side effects with no receipt stay blocked.
      const recoverCustom = !!intent.spec.project.sequence && !!observation?.sequence && !observation.sequence.pendingWrite &&
        !observation.customCheckStarted && !intent.relayed;
      if (recoverCustom || (!intent.continuation && !intent.spec.project.sequence && task.route.workflow === 'b' && observation?.phase === 'waiting-for-check' && observation.nativeRunId && !intent.relayed)) {
        if (task.manualStop) { await updateTask(taskId, (current) => { current.status = 'stopped'; }); return; }
        if (intent.resumeAt && Date.now() - intent.resumeAt < 8500) return;
        if (!intent.resumeAt) {
          await mutate((doc) => { doc.runs[id].resumeAt = Date.now(); });
          await launchProjectRun(options, id, recoverCustom ? undefined : observation?.nativeRunId);
          return;
        }
      }
      await updateTask(taskId, (current) => {
        current.status = 'blocked';
        current.blocker = 'The worker disappeared before a durable result. ESF did not repeat an uncertain action.';
        if (current.run?.id === id) {
          current.run.phase = 'blocked';
          current.run.checkpoint = intent.relayed ? undefined : observation?.checkpoint;
        }
      });
      return;
    }
    const { owner: _owner, live: _live, customCheckStarted: _customCheckStarted, ...run } = observation;
    if ((run.phase === 'waiting-for-check' || run.sequence) && observation.live && intent.resumeAt) {
      await mutate((doc) => { delete doc.runs[id].resumeAt; });
    }
    if (task.manualStop && run.phase === 'waiting-for-check' && !intent.relayed && task.route.workflow === 'b') {
      await suspendProjectRun(observation);
    }
    if (!task.manualStop && run.phase === 'waiting-for-design' && task.designDecision && run.design?.digest === task.designDecision.digest) {
      await relayDesignChoice(options.state, id, task.designDecision.digest, task.designDecision.choice);
    }
    if (task.manualStop && run.phase === 'verified') {
      await updateTask(taskId, (current) => { current.status = 'stopped'; });
      return;
    }
    let published: Awaited<ReturnType<typeof publishProjectFeature>> | undefined;
    if (run.phase === 'waiting-for-check' && task.decision && (!task.manualStop || intent.relayed)) {
      const relay = await mutate((doc) => {
        const row = doc.tasks.find((entry) => entry.id === taskId)!;
        if (row.manualStop && !doc.runs[id].relayed) return false;
        doc.runs[id].relayed = true;
        return true;
      });
      if (relay) await relayProjectChoice(options.state, id, task.decision);
    }
    if (run.phase === 'verified' && run.commit) {
      if (task.decision !== 'approve') throw new ActionConflict('Feature lacks the required quality check approval');
      published = await publishProjectFeature(options, enrolled, id, intent.spec, run.commit);
    }
    if (run.phase === 'verified' && run.unchangedRepairBase) {
      const base = run.unchangedRepairBase;
      const retained = task.earlierRuns?.find((item) => item.id === base.runId && item.commit === base.commit);
      const repo = await canonicalRepo(options.root, enrolled.path);
      if (task.decision !== 'approve' || !retained || !savedFeature(state, task, retained) ||
        intent.spec.repairBase?.runId !== base.runId || intent.spec.repairBase.commit !== base.commit ||
        await git(repo, 'rev-parse', '--verify', `refs/heads/esf/${base.runId}`).catch(() => undefined) !== base.commit) {
        throw new ActionConflict('The verified repair base no longer matches an approved saved feature');
      }
      await updateTask(taskId, (current, doc) => {
        if (current.run?.id !== id || current.manualStop || current.cancelRequestedAt !== undefined) return;
        finishFreshRepair(current.repairs ?? [], id, 'passed', 'Required checks passed on the unchanged published base.');
        restoreSavedFeature(current, retained, { ...current.run, ...run });
        reply(doc, `Task #${current.number}: ${current.route.repo} re-verified saved feature ${base.commit.slice(0, 8)} without additional changes.`,
          { kind: 'task', id: current.parentId ?? current.id });
      });
      return;
    }
    await updateTask(taskId, (current, doc) => {
      if (!current.run) return;
      const completedPhases = new Set(current.run.completedPhases);
      if (run.nativeRunId && ['waiting-for-check', 'checking', 'verified'].includes(run.phase)) completedPhases.add(`${run.nativeRunId}:build`);
      if (published && run.nativeRunId) completedPhases.add(`${run.nativeRunId}:quality`);
      for (const agent of run.agents ?? []) if (current.route.workflow !== 'b' && agent.state === 'finished') completedPhases.add(`${run.id}:${agent.role}:${agent.phase}`);
      current.run = copy({ ...run, nativeRunId: run.nativeRunId ?? current.run.nativeRunId,
        phase: published ? 'feature-ready' as const : run.phase, briefRevision: current.run.briefRevision, specialists: current.run.specialists,
        completedPhases: [...completedPhases], files: published?.files,
        evidence: published && run.nativeChecks ? normaliseHandoff({ workflow: run.sequence ? 'pbr' : current.route.workflow, revision: published.commit,
          requirements: criteriaFor(current), completed: true, required: intent.spec!.project.required,
          checks: run.nativeChecks, handoffs: run.nativeHandoff ? [run.nativeHandoff] : run.handoff ? [{ phase: 'build', summary: run.handoff }] : [] }) : undefined });
      const agents = run.agents?.filter(({ state }) => state !== 'finished') ?? [];
      if (current.agentControls?.slot && run.phase === 'build' && agents.length && agents.every(({ state, role }) =>
        state === 'paused' && current.agentControls?.roles[role]?.pause)) current.agentControls.slot = false;
      if (published) {
        current.status = current.manualStop ? 'stopped' : 'feature-ready';
        conversationUpdate(doc, current, 'handoff', `${current.route.repo} has a feature commit for Task #${current.number}. Its local target is unchanged.`);
      } else if (run.phase === 'blocked' || run.phase === 'rejected') {
        current.status = 'blocked'; current.blocker = run.detail ?? 'The workflow did not complete.';
        if (run.sequence?.blocked) {
          const parentId = current.parentId ?? current.id;
          const findings = run.sequence.results.filter((result) => result.round === run.sequence!.round).flatMap((result) => result.findings);
          reply(doc, `Task #${current.number} needs a repair decision. ${findings.map((f) => `${f.requirement}: ${f.detail}`).join('; ').slice(0, 1200)}`, { kind: 'task', id: parentId }, parentId);
        }
        if (current.repair && !run.sequence?.blocked && run.phase === 'blocked' && !current.manualStop) queueRepair(current, doc, current.repair.requirement, current.blocker);
      } else if (current.manualStop) {
        current.status = (run.phase === 'waiting-for-check' && !doc.runs[id].relayed ||
          run.phase === 'waiting-for-design' && !current.designDecision || current.agentControls?.slot === false) ? 'stopped' : 'stopping';
      } else current.status = run.phase === 'waiting-for-check' || run.phase === 'waiting-for-design' ? run.phase : 'running';
    });
  }

  function restoreSavedFeature(row: ProjectTask, retained: NonNullable<ProjectTask['run']>, failed = row.run!) {
    if (failed.id !== retained.id) row.earlierRuns = [...(row.earlierRuns ?? []).filter((item) => item.id !== retained.id), copy(failed)];
    row.run = copy(retained);
    delete row.repair; delete row.blocker; delete row.agentControls; delete row.merge;
    row.reviewingSavedFeature = true;
    row.status = 'feature-ready';
  }

  function queueRepair(row: ProjectTask, doc: State, requirement: string, finding: string, receipt?: string) {
    if (!row.run || !criteriaFor(row).includes(requirement)) return;
    const prior = row.repair;
    const attempts = row.repairs ??= [];
    finishFreshRepair(attempts, row.run.id, prior?.requirement === requirement ? 'failed' : 'passed', finding);
    const parentId = row.parentId ?? row.id;
    if (repairEscalated(attempts, requirement)) {
      row.status = 'blocked';
      row.blocker = `Three fresh fixes failed for ${row.route.repo}: ${requirement}. Latest finding: ${finding}`;
      reply(doc, row.blocker, { kind: 'task', id: parentId }, parentId);
      return;
    }
    const base = row.run.phase === 'feature-ready' && row.run.commit ? { runId: row.run.id, commit: row.run.commit } : prior?.base;
    row.earlierRuns = [...(row.earlierRuns ?? []), copy(row.run)];
    row.repair = copy({ requirement, finding, base });
    delete row.run; delete row.agentControls; delete row.designDecision; delete row.merge; delete row.blocker;
    row.decision = null;
    row.status = 'approved';
    if (receipt) row.launchIntent = receipt;
    reply(doc, `Task #${row.number}: queued a focused fix in ${row.route.repo}. ${finding}`, { kind: 'task', id: parentId }, parentId);
  }

  const reviewEligible = (doc: State, request: ReviewRequest) => {
    const row = doc.tasks.find(({ id }) => id === request.assignmentId);
    const parent = row && doc.tasks.find(({ id }) => id === (row.parentId ?? row.id));
    const enrollment = enrollmentFor(doc, request.repo);
    if (!row || !parent || !enrollment || enrollment.target !== request.target || row.route.repo !== request.repo || row.route.target !== request.target ||
      row.run?.id !== request.runId || row.run?.commit !== request.featureCommit || row.run?.phase !== 'feature-ready' ||
      row.manualStop || parent.manualStop || row.cancelRequestedAt !== undefined || parent.cancelRequestedAt !== undefined ||
      !['feature-ready', 'verifying'].includes(row.status)) return;
    if (request.evidenceStage === 'checked' && doc.landings[row.id]?.evidence?.candidate !== request.candidate) return;
    return row;
  };
  const postReview = (doc: State, request: ReviewRequest) => {
    if (doc.turns.some((id) => doc.messages.find((message) => message.id === id)?.alert?.reviewId === request.id)) return;
    const id = randomUUID();
    doc.messages.push({ id, role: 'manager', text: `Feature ready for Project Manager review · ${request.id}`,
      context: { kind: 'run', id: request.runId }, alert: { kind: 'review_requested', reviewId: request.id } });
    doc.turns.push(id);
    doc.cursor++;
  };

  let activeReviewTurn: { generation: number; controller: AbortController } | undefined;
  async function processReview(state: State, message: ProjectMessage) {
    const reviewId = message.alert!.reviewId;
    const request = state.pmReviews?.[reviewId];
    const task = request && reviewEligible(state, request);
    const generation = state.generation ?? 0;
    const active = (doc: State) => !closed && (doc.generation ?? 0) === generation && doc.turns.includes(message.id);
    const unavailable = { accept: false, reason: 'The Project Manager could not establish the requirements from pinned evidence. No automatic repair was queued.' };
    const repos = state.enrollments ?? (state.enrolled ? [state.enrolled] : []);
    const repo = request && await canonicalRepo(options.root, request.repo).catch(() => undefined);
    const pinsCurrent = async () => !!request && !!repo && await targetOid(repo, request.target).catch(() => undefined) === request.targetCommit &&
      await git(repo, 'rev-parse', '--verify', `refs/heads/esf/${request.runId}`).catch(() => undefined) === request.featureCommit;
    if (request && task?.run?.handoff && !request.verdict && repo && state.enrolled && await pinsCurrent()) {
      const source: ReviewContext = { repo, base: request.baseCommit, revision: request.featureCommit, requirements: criteriaFor(task), input: undefined };
      const evidence = await openPinnedReview(source).catch(() => undefined);
      const capabilities = state.capabilities?.entries;
      const controller = new AbortController();
      if (evidence && active(await get())) try {
        activeReviewTurn = { generation, controller };
        const received = { requirements: 0, diff: 0 };
        const completedReadRound = { requirements: Infinity, diff: Infinity };
        const inspectedRound = new Map<string, number>();
        await turn({ message: { ...message, text: `Review requested: ${request.id}\nPinned run: ${request.runId}. Use the review evidence tools and submit a verdict.` },
          history: [], repo: state.enrolled, repos, brief: state.brief, capabilities, generation, signal: controller.signal,
          executeTool: async (name, args, ordinal, round = 0) => toolReceipt(state, message, name, ordinal, async () => {
            if (!reviewTools.some((tool) => tool.name === name)) {
              const latest = await get();
              return readManagerTool({ tasks: latest.tasks, messages: latest.messages, turns: latest.turns.filter((id) => id !== message.id), capabilities: latest.capabilities?.entries }, name, args);
            }
            const fail = (text: string) => ({ text, error: true });
            if (args.reviewId !== request.id || !reviewEligible(await get(), request)) return fail('Review is not active for that pinned run.');
            const resource = { kind: 'run' as const, id: request.runId };
            if (name === 'get_review_evidence') {
              const offset = args.offset ?? 0;
              if (typeof offset !== 'number' || !Number.isInteger(offset) || offset < 0) return fail('Invalid evidence offset.');
              let text: string;
              switch (args.section) {
                case 'requirements': text = `${task.instruction}\n${source.requirements.map((item) => `- ${item}`).join('\n')}`; break;
                case 'checks': text = [task.run?.handoff, ...(task.run?.evidence ?? []).map(requirementLine),
                  `Native checks at ${request.featureCommit}`, ...(task.run?.nativeChecks ?? []).map(checkLine),
                  ...(task.merge?.evidence ? [`Verified checks at ${task.merge.evidence.candidate}`, ...task.merge.evidence.checks.map(checkLine)] : [])].filter(Boolean).join('\n'); break;
                case 'diff': text = evidence.diff; break;
                case 'paths': text = evidence.paths.join('\n'); break;
                default: return fail('Unknown evidence section.');
              }
              if ((args.section === 'requirements' || args.section === 'diff') && offset === received[args.section]) {
                received[args.section] += evidencePageSize;
                if (received[args.section] >= text.length) completedReadRound[args.section] = Math.min(completedReadRound[args.section], round);
              }
              return { text: renderEvidenceSection(args.section, request.featureCommit, text, offset), resource };
            }
            if (name === 'inspect_review_files') {
              if (!Array.isArray(args.paths) || !args.paths.length || args.paths.length > 8) return fail('Provide up to eight repository-relative paths.');
              // Keep one path per call so the model receives the inspected source;
              // larger blobs are truncated before they can ground a finding.
              const files = await evidence.inspect(args.paths.slice(0, 1));
              for (const { path } of files) inspectedRound.set(path, round);
              const rendered = files.map(({ path, baseline, feature }) => `### ${path}\nBaseline:\n${clip(baseline ?? '(unavailable)', 1700)}\nFeature:\n${clip(feature ?? '(unavailable)', 3700)}`).join('\n');
              return { text: `${rendered || 'No additional source available.'}${args.paths.length > 1 ? '\nRequest the remaining paths individually.' : ''}`, resource };
            }
            if (typeof args.accept !== 'boolean' || !messageText(args.reason, 1600) || completedReadRound.requirements >= round || completedReadRound.diff >= round) return fail('Read the pinned requirements and diff before submitting a reasoned verdict.');
            if (!await pinsCurrent()) return fail('Published feature or target changed.');
            const verdict = validatePinnedVerdict(args, source.requirements, evidence.files.filter(({ path }) => (inspectedRound.get(path) ?? Infinity) < round)
              .map((file) => ({ ...file, feature: file.feature?.slice(0, 3700) })));
            return mutate((doc) => {
              const latest = doc.pmReviews?.[reviewId];
              if (!active(doc) || !latest || latest.verdict || !reviewEligible(doc, latest)) return fail('Review has already settled or been superseded.');
              const receiptId = `tool:${generation}:${message.id}:${ordinal}`;
              latest.verdict = verdict;
              latest.receipt = receiptId;
              const receipt = doc.messages.find(({ id }) => id === receiptId)?.tool;
              if (receipt) { receipt.state = 'succeeded'; receipt.summary = 'Verdict recorded; existing landing gates still apply.'; receipt.resource = resource; }
              doc.cursor++;
              return { text: 'Verdict recorded; existing landing gates still apply.', park: true, resource };
            });
          }) });
      } catch { /* Without a validated verdict, block safely. */ }
      finally { if (activeReviewTurn?.controller === controller) activeReviewTurn = undefined; }
    }
    await mutate((doc) => {
      if (!active(doc)) return;
      const current = doc.pmReviews?.[reviewId];
      if (current && reviewEligible(doc, current)) current.verdict ??= unavailable;
      doc.turns = doc.turns.filter((key) => key !== message.id);
      doc.cursor++;
    });
  }

  async function inspectFeature(task: ProjectTask, assignment: { root: string; enrollment: RepoEnrollment; runId: string; featureCommit: string }, evidenceStage: ReviewRequest['evidenceStage'] = 'feature'): Promise<(FeatureReview & { receipt?: string }) | undefined> {
    const repo = await canonicalRepo(assignment.root, assignment.enrollment.path);
    if (await git(repo, 'rev-parse', '--verify', `refs/heads/esf/${assignment.runId}`).catch(() => undefined) !== assignment.featureCommit) {
      throw new ActionConflict('The published feature ref no longer matches the reviewed revision.');
    }
    const target = await targetOid(repo, assignment.enrollment.target);
    const common = await git(repo, 'merge-base', target, assignment.featureCommit);
    if (fixtureReview) return fixtureReview(task, await git(repo, 'diff', '--no-ext-diff', '--no-textconv', common, assignment.featureCommit));
    const request: ReviewRequest = { id: randomUUID(), assignmentId: task.id, runId: assignment.runId, repo: assignment.enrollment.path,
      target: assignment.enrollment.target, featureCommit: assignment.featureCommit, baseCommit: common, targetCommit: target,
      evidenceStage, candidate: evidenceStage === 'checked' ? task.merge?.evidence?.candidate : undefined };
    return mutate((doc) => {
      if (!reviewEligible(doc, request)) return;
      const reviews = doc.pmReviews ??= {};
      const found = Object.values(reviews).find((row) => row.assignmentId === request.assignmentId && row.runId === request.runId &&
        row.featureCommit === request.featureCommit && row.baseCommit === request.baseCommit && row.targetCommit === request.targetCommit &&
        row.evidenceStage === request.evidenceStage && row.candidate === request.candidate);
      if (found?.verdict) return { ...copy(found.verdict), receipt: found.receipt };
      const active = found ?? (reviews[request.id] = copy(request));
      postReview(doc, active);
      return undefined;
    });
  }

  async function advanceLanding(taskId: string) {
    const state = await get();
    const task = state.tasks.find((item) => item.id === taskId);
    if (!task || !task.run?.commit || task.run.phase !== 'feature-ready' ||
      !['feature-ready', 'verifying', 'stopping'].includes(task.status)) return;
    if (task.integrationRequired) throw new ActionConflict('This task requires a multi-repo candidate tuple and combined review.');
    const enrolled = enrollmentFor(state, task.route.repo);
    if (!enrolled) throw new ActionConflict('The assignment repo is no longer validly enrolled');
    const landing = state.landings[taskId];
    if (task.manualStop && !landing?.intended) {
      await updateTask(taskId, (row) => { row.status = 'stopped'; });
      return;
    }
    const assignment = { root: options.root, state: options.state, enrollment: enrolled, runId: task.run.id, featureCommit: task.run.commit };
    if (!landing) {
      const report = await inspectFeature(task, assignment);
      if (!report) return;
      await updateTask(taskId, (row, doc) => {
        if (row.manualStop || row.cancelRequestedAt !== undefined || row.run?.id !== assignment.runId || row.run?.commit !== assignment.featureCommit) return;
        if (group(doc, taskId).length !== 1) return;
        if (!row.reviewingSavedFeature && !report.accept && report.unmet && criteriaFor(row).includes(report.unmet)) { queueRepair(row, doc, report.unmet, report.reason, report.receipt); return; }
        if (report.accept && row.run && row.repairs) finishFreshRepair(row.repairs, row.run.id, 'passed');
        doc.landings[taskId] = { reviewed: report.accept, moved: 0 };
        row.merge = { review: report.reason };
        row.status = report.accept ? 'verifying' : 'blocked';
        if (!report.accept) row.blocker = report.reason;
      });
      return;
    }
    if (!landing.reviewed && !landing.npmTest) throw new ActionConflict('Project Manager did not accept the feature handoff');
    if (!landing.candidate) {
      const candidate = await prepareCandidate(assignment);
      await updateTask(taskId, (row, doc) => {
        doc.landings[taskId].candidate = candidate;
        row.status = row.manualStop ? 'stopped' : 'verifying';
      });
      return;
    }
    if (!landing.evidence) {
      const evidence = await verifyCandidate(landing.candidate, { npmTest: landing.npmTest });
      await updateTask(taskId, (row, doc) => {
        doc.landings[taskId].evidence = evidence;
        row.merge = { ...row.merge, evidence };
        if (!evidence.passed) {
          row.status = 'merge-blocked';
          row.blocker = 'The exact local merge candidate failed a required check. No target was changed.';
        } else row.status = row.manualStop ? 'stopped' : 'verifying';
      });
      return;
    }
    if (!landing.evidence.passed) return;
    if (!landing.reviewed) {
      const report = await inspectFeature(task, assignment, 'checked');
      if (!report) return;
      await updateTask(taskId, (row, doc) => {
        if (row.manualStop || row.cancelRequestedAt !== undefined || row.run?.id !== assignment.runId || row.run?.commit !== assignment.featureCommit ||
          doc.landings[taskId]?.evidence?.candidate !== landing.evidence?.candidate) return;
        doc.landings[taskId].reviewed = report.accept;
        row.merge = { ...row.merge, review: report.reason };
        row.status = report.accept ? 'verifying' : 'blocked';
        if (!report.accept) row.blocker = report.reason;
      });
      return;
    }
    const admitted = await mutate((doc) => {
      const row = doc.tasks.find((item) => item.id === taskId)!;
      const intent = doc.landings[taskId];
      if (row.cancelRequestedAt !== undefined || row.manualStop && !intent.intended) return false;
      intent.intended = true;
      return true;
    });
    if (!admitted) return;
    try {
      const receipt = await landCandidate({ ...landing.candidate, evidence: landing.evidence });
      await updateTask(taskId, (row, doc) => {
        row.status = 'done';
        row.merge = { ...row.merge, receipt };
        delete row.blocker;
        row.terminalAt = now();
        conversationUpdate(doc, row, 'outcome', `Task #${row.number} is done. Verified revision ${receipt.commit} landed on local ${receipt.target}.`);
      });
    } catch (error) {
      if (!(error instanceof MovedTarget)) throw error;
      await updateTask(taskId, (row, doc) => {
        doc.landings[taskId] = { reviewed: !landing.npmTest, npmTest: landing.npmTest, moved: landing.moved + 1 };
        row.merge = row.merge?.review ? { review: row.merge.review } : {};
        row.status = row.manualStop ? 'stopped' : landing.moved < 2 ? 'verifying' : 'merge-blocked';
        if (row.status === 'merge-blocked') row.blocker = 'The local target kept moving. Retry merge when the branch is stable.';
      });
    }
  }

  const applyingBatches = new Set<string>();
  async function advanceBatch(taskId: string) {
    const state = await get();
    const rows = group(state, taskId);
    if (rows.length < 2 || !rows.every((row) => !row.manualStop && row.run?.commit &&
      row.run.phase === 'feature-ready' && ['feature-ready', 'verifying', 'done'].includes(row.status))) return;
    const prior = state.batches?.[taskId];
    const assignments = rows.map((row) => {
      const enrollment = enrollmentFor(state, row.route.repo);
      if (!enrollment) throw new ActionConflict(`${row.route.repo} is no longer validly enrolled`);
      return { root: options.root, state: options.state, enrollment, runId: row.run!.id, featureCommit: row.run!.commit! };
    });
    const mayContinue = async () => group(await get(), taskId).every((row) => !row.manualStop);
    if (!prior) {
      for (const [index, row] of rows.entries()) {
        if (!await mayContinue()) return;
        if (row.merge?.review) continue;
        const report = await inspectFeature(row, assignments[index]);
        if (!report) return;
        await updateTask(row.id, (item, doc) => {
          if (item.manualStop || item.cancelRequestedAt !== undefined || doc.tasks.find(({ id }) => id === taskId)?.cancelRequestedAt !== undefined ||
            item.run?.id !== row.run?.id || item.run?.commit !== row.run?.commit) return;
          if (!item.reviewingSavedFeature && !report.accept && report.unmet && criteriaFor(item).includes(report.unmet)) { queueRepair(item, doc, report.unmet, report.reason, report.receipt); return; }
          if (report.accept && item.repairs && item.run && !rows.some((row) => row.integrationRequired)) finishFreshRepair(item.repairs, item.run.id, 'passed');
          item.merge = { review: report.reason };
          item.status = report.accept ? 'verifying' : 'blocked';
          if (!report.accept) item.blocker = report.reason;
        });
        return;
      }
      if (!await mayContinue()) return;
      const verified = await prepareLandingBatch({ state: options.state, taskId, assignments, integrationRequired: rows.some((row) => row.integrationRequired), mayContinue });
      await updateTask(taskId, (item, doc) => {
        if (group(doc, taskId).some((row) => row.manualStop)) return;
        if (verified.kind === 'blocked') {
          const failure = verified.failure && group(doc, taskId).find((row) => row.route.repo === verified.failure!.repo);
          if (failure && verified.failure) failure.merge = { ...failure.merge, evidence: verified.failure.evidence };
          item.status = 'merge-blocked'; item.blocker = verified.blocker; return;
        }
        (doc.batches ??= {})[taskId] = copy(verified);
        for (const row of group(doc, taskId)) {
          row.merge = { ...row.merge, evidence: verified.candidates.find((candidate) => candidate.enrollment.path === row.route.repo)!.evidence };
          row.status = 'verifying';
        }
        doc.cursor++;
      });
      return;
    }
    if (prior.integrationRequired && (!prior.integration || !verifyReviewTuple(prior.integration, candidateRefs(prior.candidates)))) {
      const scenario = rows[0].scenario;
      if (!scenario) throw new ActionConflict('No integration review scenario is available.');
      if (!await mayContinue()) return;
      const spec = { taskId, candidates: prior.candidates, scenario };
      // The existing batch job reserves one project execution slot.
      const reviewId = randomUUID();
      await updateTask(taskId, (parent) => { parent.activeReview = { id: reviewId, ready: false }; });
      const review = await startIntegrationReview(spec, { id: reviewId, onReady: async (launch) => {
        const detach = await preview.attachReview(reviewId, launch).catch(() => undefined);
        if (detach) {
          try { await updateTask(taskId, (parent) => { parent.activeReview = { id: reviewId, ready: true }; }); }
          catch (error) { await detach(); throw error; }
        }
        return detach;
      } });
      await updateTask(taskId, (parent, doc) => {
        delete parent.activeReview;
        parent.reviews = copy([...(parent.reviews ?? []), review]);
        doc.reviewSpecs = copy({ ...doc.reviewSpecs, [review.id]: spec });
        const current = group(doc, taskId);
        if (verifyReviewTuple(review, candidateRefs(prior.candidates))) {
          doc.batches![taskId].integration = copy(review);
          for (const row of current) if (row.repairs && row.run) finishFreshRepair(row.repairs, row.run.id, 'passed');
          return;
        }
        if (current.some((row) => row.manualStop)) return;
        const failed = review.findings.filter((finding) => !finding.passed);
        const row = failed.length === 1 && current.find((item) => item.route.repo === failed[0].repo && item.status !== 'done' &&
          criteriaFor(item).includes(failed[0].requirement));
        if (row && !current.some((item) => item.merge?.receipt || item.reviewingSavedFeature)) {
          delete doc.batches![taskId];
          queueRepair(row, doc, failed[0].requirement, `${failed[0].expected}. Observed: ${failed[0].observed}.`);
        } else {
          parent.status = 'merge-blocked';
          parent.blocker = review.error ?? 'Combined review failed. No further targets were updated.';
        }
      });
      return;
    }
    if (!await mayContinue()) return;
    applyingBatches.add(taskId);
    try {
      if (group(await get(), taskId).some((row) => row.manualStop)) return;
      const progress = await landBatch(prior, { mayLand: async () =>
        group(await get(), taskId).find((row) => row.id === taskId)?.cancelRequestedAt === undefined });
      const moveCount = state.batchMoves?.[taskId] ?? 0;
      const replacements = progress.staleRepos?.length && moveCount < 2 && await mayContinue() ? await prepareLandingBatch({ state: options.state, taskId, mayContinue,
        assignments: assignments.filter(({ enrollment }) => progress.staleRepos!.includes(enrollment.path)),
        integrationRequired: rows.some((row) => row.integrationRequired) }) : undefined;
      await updateTask(taskId, (parent, doc) => {
        if (progress.reverify) (doc.batchMoves ??= {})[taskId] = moveCount + 1;
        if (replacements?.kind === 'verified') {
          doc.batches![taskId] = copy({ ...prior, integration: undefined, candidates: prior.candidates.map((candidate) =>
            replacements.candidates.find((replacement) => replacement.enrollment.path === candidate.enrollment.path) ?? candidate) });
        }
        const currentRows = group(doc, taskId);
        for (const row of currentRows) {
          const receipt = progress.landed.find(({ repo }) => row.route.repo === repo)?.receipt ?? (!progress.observed ? row.merge?.receipt : undefined);
          if (receipt) { row.merge = { ...row.merge, receipt }; row.status = 'done'; }
          else {
            if (row.merge) delete row.merge.receipt;
            row.status = replacements?.kind === 'verified' ? 'verifying' : 'merge-blocked';
            const fresh = replacements?.kind === 'verified' ? replacements.candidates.find((candidate) => candidate.enrollment.path === row.route.repo)?.evidence
              : replacements?.kind === 'blocked' && replacements.failure?.repo === row.route.repo ? replacements.failure.evidence : undefined;
            if (fresh) row.merge = { ...row.merge, evidence: fresh };
            else if (progress.staleRepos?.includes(row.route.repo) && row.merge) delete row.merge.evidence;
          }
          delete row.blocker;
        }
        parent.partial = progress.status !== 'done' && currentRows.some((row) => row.merge?.receipt);
        if (replacements?.kind === 'blocked') parent.blocker = replacements.blocker;
        else if (progress.blocker && replacements?.kind !== 'verified') parent.blocker = progress.blocker;
        if (progress.status === 'done') {
          parent.terminalAt = now();
          conversationUpdate(doc, parent, 'outcome', `Task #${parent.number} is done. All verified revisions landed locally.`);
        }
        doc.cursor++;
      });
    } finally { applyingBatches.delete(taskId); }
  }

  let worker: Promise<void> | undefined;
  let chatting: Promise<void> | undefined;
  let closed = false;
  const tick = () => {
    if (closed) return;
    worker ??= work().catch(() => { console.error('ESF could not reconcile project state'); }).finally(() => { worker = undefined; });
    chatting ??= processMessage().catch(() => { console.error('ESF could not persist the Project Manager turn'); }).finally(() => { chatting = undefined; });
  };
  await work().catch(() => { console.error('ESF could not initialise the project state'); });
  const timer = setInterval(tick, 180);
  tick();
  return {
    async snapshot() { return projectView(await get()); },
    async listCapabilities(scope: CapabilityScope) { return listCapabilities((await get()).capabilities ?? emptyRegistry(), scope); },
    previewCapability(input: unknown) { return importProjectCapability(options.root, input); },
    createCapability(input: Record<string, unknown>, requestId: string) {
      const { name, kind, text, needs, path } = input;
      if (!capabilitySlug(name) || (kind !== 'agent' && kind !== 'skill')) throw new TypeError('Only agents and skills can be created directly');
      const definition = guidance(text, needs);
      return admit(requestId, { name, kind, definition, path }, (state, id) => installCapability(state.capabilities ??= emptyRegistry(),
        { id, name, kind, definition, scope: 'project', source: typeof path === 'string' ? 'Local Markdown preview' : 'Operator', status: 'enabled', version: 1 }));
    },
    async copyCapability(source: string, name: string, requestId: string) {
      if (!capabilitySlug(name)) throw new TypeError('Choose a project capability name');
      const global = listCapabilities(emptyRegistry(), 'global').find((c) => c.id === source && c.kind === 'agent');
      if (!global) throw new ActionConflict('Select a built-in agent to copy');
      const prompt = global.name === 'planner' ? 'planner-simple' : global.name;
      const text = await readFile(new URL(`../../dist/worker/agents/${prompt}.md`, import.meta.url), 'utf8');
      return admit(requestId, { source, name }, (doc, id) => installCapability(doc.capabilities ??= emptyRegistry(),
        { ...global, id, name, scope: 'project', source: `Copy of ${global.name}`, definition: { text, needs: [] } }));
    },
    approveCapability(input: CapabilityDecision, requestId: string) {
      return admit(requestId, { capabilityDecision: input }, (state) => approveCapability(state.capabilities ??= emptyRegistry(), input));
    },
    assignRole(input: RoleAssignment, requestId: string) {
      return admit(requestId, { roleAssignment: input }, (state) => assignRole(state.capabilities ??= emptyRegistry(), input));
    },
    specialise(id: string, role: AgentRole, agent: string | null, expectedRevision: number | undefined, requestId: string) {
      return admit(requestId, { id, role, agent, expectedRevision }, (state) => {
        const task = state.tasks.find((row) => row.id === id);
        if (!task || task.status !== 'needs-approval' || task.manualStop || task.route.revising || task.route.choice) throw new ActionConflict('Routing is not open for this assignment');
        requireRoutingRevision(task.route.revision, expectedRevision);
        const overrides = { ...task.route.specialists };
        if (agent === null) delete overrides[role]; else overrides[role] = agent;
        pinCapabilities(state.capabilities ?? emptyRegistry(), task.route.customWorkflow?.id ?? `global:workflow:${task.route.workflow}`, overrides);
        task.route.specialists = overrides;
        task.route.revision = (task.route.revision ?? 0) + 1;
      });
    },
    async decideAccess(id: string, choice: AccessChoice, note?: string) {
      const permission = (await accessPolicy.snapshot()).requests.find((row) => row.id === id);
      const state = await get();
      if (!permission || !group(state, permission.request.task).some((row) => row.route.repo === permission.request.repo && !row.manualStop &&
        ['running', 'waiting-for-check', 'waiting-for-design'].includes(row.status))) throw new ActionConflict('The requesting workflow is not active');
      const result = await accessPolicy.decide(id, choice, note);
      await refreshAccess();
      return result;
    },
    async revokeAccess(id: string) { await accessPolicy.revoke(id); await refreshAccess(); },
    async startPreview(id: string) {
      const state = await get();
      const expired = state.tasks.some((task) => task.reviews?.some((review) => {
        if (review.id !== id) return false;
        const finished = terminalTime(task, group(state, task.id));
        return review.previewExpired || (finished !== undefined && now() >= expiryDates(finished).large);
      }));
      if (expired) throw new ActionConflict('Preview no longer available');
      const spec = state.reviewSpecs?.[id];
      const review = spec && state.tasks.find((row) => row.id === spec.taskId)?.reviews?.find((row) => row.id === id);
      if (!spec || !review) throw new ActionConflict('No matching integration review');
      return preview.startPreview(review, spec);
    },
    stopPreview: preview.stopPreview,
    previewStatus: preview.status,
    async eventsSince(cursor: number) {
      const state = await get();
      const change = cursor !== state.cursor;
      return { reset: change, snapshots: change ? [{ cursor: state.cursor, messages: [], task: null, project: projectView(state) }] : [] };
    },
    async clearChat(requestId: string, expectedGeneration: number) {
      if (!Number.isSafeInteger(expectedGeneration) || expectedGeneration < 0) throw new TypeError('Invalid conversation generation');
      const receipt = await admit(requestId, { kind: 'chat.clear', expectedGeneration }, (doc) => {
        if ((doc.generation ?? 0) !== expectedGeneration) throw new ActionConflict('Conversation changed. Refresh now and try again.');
        if (doc.turns.some((id) => !doc.messages.find((item) => item.id === id)?.alert)) throw new ActionConflict('Wait for the Project Manager to finish the queued message before clearing.');
        doc.generation = expectedGeneration + 1;
        doc.messages = [];
        doc.turns = [];
        doc.pmEffects = {};
        doc.pmQuestions = Object.fromEntries(Object.entries(doc.pmQuestions ?? {}).filter(([, question]) => question.awaitingAnswer));
        for (const review of Object.values(doc.pmReviews ?? {})) if (!review.verdict && reviewEligible(doc, review)) postReview(doc, review);
      }, true);
      if (activeReviewTurn && activeReviewTurn.generation < (receipt.generation ?? 0)) activeReviewTurn.controller.abort();
      return receipt;
    },
    async interruptChat(requestId: string, expectedGeneration: number) {
      if (!requestKey.test(requestId)) throw new TypeError('Invalid request ID');
      if (!Number.isSafeInteger(expectedGeneration) || expectedGeneration < 0) throw new TypeError('Invalid conversation generation');
      const active = activeChatTurn;
      if (active && active.generation !== expectedGeneration) throw new ActionConflict('Conversation changed. Refresh now and try again.');
      const receipt = await admit(requestId, { kind: 'chat.interrupt', expectedGeneration, turnId: active?.id ?? null }, (doc) => {
        if ((doc.generation ?? 0) !== expectedGeneration || active && activeChatTurn !== active) throw new ActionConflict('The Project Manager response already finished.');
        const turnId = active?.id ?? doc.turns.find((id) => !doc.messages.find((message) => message.id === id)?.alert);
        if (!turnId || !doc.turns.includes(turnId)) throw new ActionConflict('The Project Manager is not responding to this conversation.');
        if (!active) {
          doc.turns = doc.turns.filter((id) => id !== turnId);
          reply(doc, 'The Project Manager response was interrupted.', doc.messages.find((message) => message.id === turnId)?.context);
        }
      });
      active?.controller.abort(new Error('Project Manager response interrupted by operator.'));
      return receipt;
    },
    submitChat(input: ProjectChat) {
      if (!messageText(input.text)) throw new TypeError('Enter a project chat message');
      const text = input.text.trim();
      const answerTo = input.answerTo;
      if (answerTo !== undefined && !uuid.test(answerTo)) throw new TypeError('Invalid question reference');
      const context = input.context && copy(input.context);
      if (context && (!uuid.test(context.id) || !['task', 'run'].includes(context.kind) ||
        context.agent !== undefined && (context.kind !== 'run' || !isAgentRole(context.agent)))) throw new TypeError('Invalid chat context');
      return admit(input.requestId, { kind: 'chat', text, context, answerTo, expectedGeneration: input.expectedGeneration }, (state, id) => {
        if ((input.expectedGeneration ?? 0) !== (state.generation ?? 0)) throw new ActionConflict('Conversation changed. Refresh before sending.');
        if (!state.enrolled) throw new ActionConflict('Enrol a repo before assigning project work');
        if (context && !state.tasks.some((item) => context.kind === 'task' ? item.id === context.id : [item.run, ...item.earlierRuns ?? []].some((run) =>
          run?.id === context.id && (!context.agent || run.agents?.some((agent) => agent.role === context.agent))))) throw new ActionConflict('Chat context no longer exists');
        const question = answerTo ? state.pmQuestions?.[answerTo] : undefined;
        if (answerTo && !question?.awaitingAnswer) throw new ActionConflict('That question is no longer waiting for a reply');
        if (question) {
          question.awaitingAnswer = false;
          const posted = state.messages.find(({ id }) => id === question.id);
          if (posted) posted.awaitingAnswer = false;
        }
        state.messages.push(copy({ id, role: 'operator' as const, text, context: question ? question.context : context, answerTo, revisionRequest: question?.revisionRequest }));
        state.turns.push(id);
      });
    },
    async routeTask(id: string) {
      const task = (await get()).tasks.find((item) => item.id === id);
      if (!task) throw new ActionConflict('Unknown project task');
      return copy(task.route);
    },
    decide(input: DecisionAction) {
      return admit(input.requestId, input, (state) => {
        const task = state.tasks.find((item) => input.kind === 'route.resolve' ? item.id === input.id : item.run?.id === input.id);
        if (!task || task.manualStop) throw new ActionConflict('A decision is not pending for this task');
        if (input.kind === 'route.resolve') {
          requireRoutingRevision(task.route.revision, input.expectedRevision);
          if (task.status !== 'needs-approval' || task.route.choice || task.route.revising || (task.blocker && input.choice === 'approve')) throw new ActionConflict('Routing approval is not pending');
          task.route.choice = input.choice;
          task.status = input.choice === 'approve' ? 'approved' : 'blocked';
          if (input.choice === 'reject') task.blocker = 'The operator rejected routing. No workflow started.';
        } else {
          if (task.status !== 'waiting-for-check' || task.decision) throw new ActionConflict('The quality check decision is not pending');
          if (task.run?.checkApproval && Date.now() >= task.run.checkApproval.expiresAt) throw new ActionConflict('Check approval expired');
          task.decision = input.choice;
        }
      });
    },
    decideDesign(id: string, digest: string, choice: Choice, requestId: string) {
      return admit(requestId, { kind: 'design.resolve', id, digest, choice }, (state) => {
        const row = state.tasks.find((item) => item.run?.id === id);
        if (!row || row.manualStop || row.status !== 'waiting-for-design' || row.designDecision || row.run?.design?.digest !== digest) throw new ActionConflict('This design decision is no longer pending');
        row.designDecision = { digest, choice };
      });
    },
    controlAgent(runId: string, role: AgentRole, action: 'pause' | 'resume' | 'instruct', requestId: string, text?: string) {
      return admit(requestId, { kind: 'agent.control', runId, role, action, text }, (state, id) => {
        const row = state.tasks.find((item) => item.run?.id === runId);
        const agent = row?.run?.agents?.find((item) => item.role === role);
        if (!row || row.route.customWorkflow || row.manualStop || !agent || agent.state === 'finished' || !['running', 'waiting-for-check'].includes(row.status)) throw new ActionConflict('The agent is no longer active');
        row.agentControls ??= { slot: true, roles: {} };
        row.agentControls.roles[role] ??= {};
        const control = row.agentControls.roles[role]!;
        if (action === 'pause') {
          if (control.pause || agent.state !== 'working') throw new ActionConflict('The agent is already pausing or paused');
          control.pause = true;
        } else {
          if (!control.pause || agent.state !== 'paused') throw new ActionConflict('Wait for the agent to pause');
          if (action === 'resume') {
            if (control.resumeRequested) throw new ActionConflict('Resumption is already queued');
            if (row.agentControls.slot) control.pause = false; else control.resumeRequested = true;
          } else {
            if (!messageText(text, 1000) || control.resumeRequested) throw new ActionConflict('An instruction must be saved before requesting resume');
            control.instructions ??= [];
            if (control.instructions.filter((entry) => !agent.delivered.includes(entry.id)).length >= 10) throw new ActionConflict('Too many instructions are queued for this agent');
            while (control.instructions.length >= 20) control.instructions.shift();
            control.instructions.push({ id, text: text.trim() });
          }
        }
      });
    },
    reviseAssignment(id: string, expectedRevision: number, feedback: string, requestId: string) {
      if (!messageText(feedback, 1200)) throw new TypeError('Enter feedback about this routing row');
      return admit(requestId, { kind: 'route.revise', id, expectedRevision, feedback }, (state, messageId) => {
        const task = state.tasks.find((row) => row.id === id);
        if (!task || !task.route.revision) throw new ActionConflict('Routing row is unavailable');
        requireRoutingRevision(task.route.revision, expectedRevision);
        if (task.status !== 'needs-approval' || task.route.choice || task.route.revising || task.manualStop) throw new ActionConflict('This route cannot be revised');
        task.route.revision++;
        task.route.revising = true;
        task.route.feedback = feedback.trim();
        state.messages.push({ id: messageId, role: 'operator', text: task.route.feedback, context: { kind: 'task', id: task.parentId ?? task.id },
          revisionRequest: { assignmentId: id, revision: task.route.revision } });
        state.turns.push(messageId);
      });
    },
    applyTaskControl(id: string, action: TaskControl, requestId = randomUUID() as string) {
      return admit(requestId, { kind: 'task.control', id, action }, (state) => {
        const task = state.tasks.find((item) => item.id === id);
        if (!task) throw new ActionConflict('Unknown project task');
        if (task.parentId) throw new ActionConflict('Control the parent task instead');
        const rows = group(state, id);
        if (action === 'cancel') { requestCancellation(task, rows, now()); return; }
        if (task.cancelRequestedAt !== undefined || applyingBatches.has(id)) throw new ActionConflict('Task control is not available while cancellation or landing settles');
        const pending = rows.filter((row) => action === 'stop' ? ['needs-approval', 'approved', 'running', 'waiting-for-design', 'waiting-for-check', 'feature-ready', 'verifying'].includes(row.status)
          : row.status === 'stopped');
        if (action === 'restart' && rows.some((row) => row.status === 'stopping')) throw new ActionConflict('Wait for the task to stop before restarting');
        if (!pending.length) throw new ActionConflict('No pending work can be controlled');
        for (const row of pending) {
          changeTaskControl(row, action);
          if (rows.length > 1 && action === 'stop' && row.run?.phase === 'feature-ready') row.status = 'stopped';
        }
      });
    },
    approveRepositoryTests(id: string, runId: string, requestId: string) {
      return admit(requestId, { kind: 'landing.npm-test', id, runId }, (state) => {
        const task = state.tasks.find((item) => item.id === id);
        const landing = state.landings[id];
        if (!task || task.parentId || task.manualStop || task.integrationRequired || group(state, id).length !== 1 ||
          task.status !== 'blocked' || task.run?.id !== runId || task.run.phase !== 'feature-ready' || !task.run.commit ||
          !landing || landing.reviewed || landing.intended) throw new ActionConflict('No blocked, saved feature is eligible for repository test approval');
        state.landings[id] = { reviewed: false, npmTest: true, moved: 0 };
        task.status = 'verifying';
        delete task.blocker;
        delete task.merge;
      });
    },
    async resumeWorkflow(id: string, runId: string, checkpointId: string, requestId: string) {
      if (![id, runId].every((value) => uuid.test(value)) || !requestKey.test(requestId)) throw new TypeError('Invalid checkpoint selection');
      const action = { kind: 'workflow.resume', id, runId, checkpointId };
      const select = (doc: State) => {
        const row = doc.tasks.find((item) => item.id === id);
        const intent = doc.runs[runId];
        const checkpoint = row?.run?.checkpoint;
        if (!row || !canReviewSaved(doc, row) || row.run?.id !== runId || row.run.phase !== 'blocked' || row.run.commit ||
          row.repair || row.merge || !checkpoint || checkpoint.id !== checkpointId || !intent?.spec || intent.relayed ||
          checkpoint.base !== intent.spec.workspace.base || intent.spec.assignmentId !== id || intent.spec.workflow !== row.route.workflow ||
          intent.spec.project.repo !== row.route.repo || intent.spec.project.sequence || jobs.has(id)) {
          throw new ActionConflict('No matching checkpoint is available for a safe resume');
        }
        const enrolled = enrollmentFor(doc, row.route.repo);
        if (!enrolled || enrolled.target !== row.route.target) throw new ActionConflict('The assignment target is no longer validly enrolled');
        return { row, checkpoint, source: intent.spec, enrolled };
      };
      const before = await get();
      if (!before.admissions[`request:${requestId}`]) {
        const { source, checkpoint, enrolled } = select(before);
        const repo = await canonicalRepo(options.root, enrolled.path);
        if (await targetOid(repo, enrolled.target) !== checkpoint.base) throw new ActionConflict('The target changed since the checkpoint; start a fresh run instead');
        const observation = await observeProjectRun(options.state, runId);
        if (!observation?.nativeRunId || observation.live || observation.checkpoint?.id !== checkpointId) throw new ActionConflict('The checkpoint is no longer available');
        await loadPhaseCheckpoint(projectRunDir(options.state, runId), runId, source, checkpointId, observation.nativeRunId)
          .catch(() => { throw new ActionConflict('Checkpoint contents no longer match the saved revision'); });
      }
      return admit(requestId, action, (doc, newRun) => {
        const { row, source, checkpoint } = select(doc);
        const run = row.run!;
        row.earlierRuns = [...(row.earlierRuns ?? []), copy(run)];
        row.run = { id: newRun, phase: 'starting', briefRevision: run.briefRevision, completedPhases: [...run.completedPhases], specialists: run.specialists };
        doc.runs[newRun] = copy({ continuation: { runId, checkpointId }, pins: source.project.pins, brief: source.project.brief });
        delete row.blocker; delete row.agentControls; delete row.designDecision;
        row.decision = null;
        row.status = 'approved';
        const phase = checkpoint.next === 'checks' ? 'required checks' : checkpoint.next === 'test' ? 'test verification' : checkpoint.next;
        conversationUpdate(doc, row, 'workflow', `Task #${row.number} · ${row.route.repo}: resuming at ${phase}. Outstanding checks need a new approval.`);
      });
    },
    async reviewSavedWorkflow(id: string, runId: string, savedRunId: string, commit: string, requestId: string) {
      if (![id, runId, savedRunId].every((value) => uuid.test(value)) || !oid.test(commit) || !requestKey.test(requestId)) throw new TypeError('Invalid saved feature selection');
      const action = { kind: 'workflow.review-saved', id, runId, savedRunId, commit };
      const select = (doc: State) => {
        const row = doc.tasks.find((item) => item.id === id);
        const parent = row?.parentId ?? id;
        const retained = row && [row.run, ...(row.earlierRuns ?? [])].find((item) => item?.id === savedRunId && item.commit === commit);
        if (!row || row.run?.id !== runId || !retained || !canReviewSaved(doc, row) || !savedFeature(doc, row, retained) ||
          jobs.has(id) || jobs.has(`batch:${parent}`) || applyingBatches.has(parent)) throw new ActionConflict('No matching saved feature is eligible for re-review');
        const enrolled = enrollmentFor(doc, row.route.repo);
        if (!enrolled || enrolled.target !== row.route.target) throw new ActionConflict('The assignment target is no longer validly enrolled');
        return { row, parent, retained, enrolled };
      };
      const before = await get();
      if (!before.admissions[`request:${requestId}`]) {
        const { enrolled } = select(before);
        const repo = await canonicalRepo(options.root, enrolled.path);
        if (await git(repo, 'rev-parse', '--verify', `refs/heads/esf/${savedRunId}`).catch(() => undefined) !== commit) {
          throw new ActionConflict('The saved feature ref moved or is no longer available');
        }
      }
      return admit(requestId, action, (doc) => {
        const { row, parent, retained } = select(doc);
        restoreSavedFeature(row, retained);
        delete doc.landings[parent];
        reply(doc, `Task #${row.number}: re-reviewing ${row.route.repo} at ${commit.slice(0, 8)} without rerunning the workflow.`, { kind: 'task', id: parent }, parent);
      });
    },
    retryWorkflow(id: string, runId: string, requestId: string) {
      return admit(requestId, { kind: 'workflow.retry', id, runId }, (state) => {
        const task = state.tasks.find((row) => row.id === id);
        if (!task || task.status !== 'blocked' || task.manualStop || task.route.choice !== 'approve' || task.repair ||
          task.run?.id !== runId || task.run.phase !== 'blocked' || task.run.commit || task.merge || state.landings[id] ||
          state.batches?.[task.parentId ?? task.id]) throw new ActionConflict('No matching failed workflow is eligible for a fresh run');
        task.earlierRuns = copy([...(task.earlierRuns ?? []), task.run]);
        delete task.run; delete task.blocker; delete task.designDecision; delete task.agentControls;
        task.decision = null;
        task.status = 'approved';
        const parentId = task.parentId ?? id;
        reply(state, `Task #${task.number}: queued a fresh ${task.route.repo} workflow. The earlier run and its isolated checkout were retained.`, { kind: 'task', id: parentId }, parentId);
        state.cursor++;
      });
    },
    retryMerge(id: string, requestId = randomUUID() as string, scenario?: unknown) {
      return admit(requestId, { kind: 'merge.retry', id, ...(scenario !== undefined ? { scenario } : {}) }, (state) => {
        const task = state.tasks.find((item) => item.id === id);
        if (!task || task.parentId || task.cancelRequestedAt !== undefined) throw new ActionConflict('No local merge is waiting for retry');
        const rows = group(state, id);
        if (rows.length > 1) {
          const pending = rows.filter((row) => row.status === 'merge-blocked');
          if (!pending.length) throw new ActionConflict('No local merge is waiting for retry');
          const batch = state.batches?.[id];
          if (scenario !== undefined) {
            if (!task.integrationRequired || batch?.integration || rows.some((row) => row.merge?.receipt) || !validScenario(scenario, rows.map((row) => row.route.repo))) {
              throw new ActionConflict('A replacement scenario requires valid checks and no existing integration proof or landing receipt');
            }
            task.scenario = copy(scenario);
          }
          for (const row of pending) { row.status = 'verifying'; row.manualStop = false; }
          // A batch that never passed required integration could not have
          // written a landing intent. Repin it to the current targets.
          if (batch?.integrationRequired && !batch.integration && rows.every((row) => !row.merge?.receipt)) delete state.batches![id];
          if (state.batchMoves) delete state.batchMoves[id];
          delete task.blocker;
          return;
        }
        if (scenario !== undefined || task.status !== 'merge-blocked' || task.run?.phase !== 'feature-ready') throw new ActionConflict('No local merge is waiting for retry');
        const landing = state.landings[id];
        if (landing && !landing.evidence?.passed) {
          state.landings[id] = { reviewed: landing.reviewed && !landing.npmTest, npmTest: landing.npmTest, moved: 0 };
          task.merge = task.merge?.review ? { review: task.merge.review } : {};
        }
        task.manualStop = false;
        task.status = 'verifying';
        delete task.blocker;
      });
    },
    settings(requestId: string, limit: number, routingMode: RoutingMode) {
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 32 || !['automatic', 'review-first'].includes(routingMode)) throw new TypeError('Invalid execution settings');
      return admit(requestId, { kind: 'execution.settings', limit, routingMode }, (state) => { state.limit = limit; state.routingMode = routingMode; });
    },
    moveToFront(id: string, requestId: string) {
      return admit(requestId, { kind: 'queue.prioritize', id }, (state) => {
        const row = state.tasks.find((item) => item.id === id);
        if (!row || row.status !== 'approved' || row.manualStop) throw new ActionConflict('Only approved queued work can be reprioritised');
        row.priority = Math.min(0, ...state.tasks.map((item) => item.priority ?? 0)) - 1;
      });
    },
    async updateBrief(input: BriefChange) {
      return mutate((state) => { if (!state.enrolled) throw new ActionConflict('Enrol a repo before saving a brief'); state.cursor++; return copy(saveBrief(state, input.text)); });
    },
    approveDraft(requestId: string, expected: string) {
      return admit(requestId, { kind: 'brief.approve', expected }, (state) => {
        if (!state.briefDraft || state.briefDraft !== expected) throw new ActionConflict('The project brief draft changed; review the latest draft');
        state.briefScope = state.briefDraftScope ?? [];
        saveBrief(state, state.briefDraft);
      });
    },
    expireArtifacts,
    dueNotifications,
    markCompletionViewed(id: string, requestId = randomUUID() as string) {
      return admit(requestId, { kind: 'completion.viewed', id }, (doc) => {
        const parent = doc.tasks.find((row) => row.id === id && !row.parentId);
        if (!parent || !group(doc, id).every((row) => row.status === 'done' && row.merge?.receipt)) throw new ActionConflict('No completed task summary');
        parent.completionViewedAt ??= now();
      });
    },
    saveAppearance(requestId: string, input: unknown) {
      const appearance = parseAppearance(input);
      return admit(requestId, { kind: 'appearance.settings', appearance }, (doc) => {
        doc.appearance = appearance;
        doc.appearanceWritten = '';
      });
    },
    async close() {
      closed = true;
      clearInterval(timer);
      activeReviewTurn?.controller.abort();
      await Promise.all([worker, chatting]);
      await Promise.all(jobs.values());
      await maintenance?.result;
      await preview.close();
      await harness.close(background);
    },
  };
}
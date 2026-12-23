import { useEffect, useRef, useState } from 'react';
import type { ProjectMessage, ProjectSnapshot, ProjectTask } from '../../src/tasks/manager.js';
import { workflowLabel } from './CapabilitySettings.js';
import type { Go, SendAction } from './ProjectManagerDrawer.js';

import type { SetupProposal } from '../../src/bootstrap/onboard-repo.js';
import { SetupApproval, type Api } from './Setup.js';

export const taskRows = (task: ProjectTask) => task.assignments ?? [task];
export const taskLink = (task: ProjectTask) => `/tasks/${task.parentId ?? task.id}`;

export function RouteApproval({ row, send, disabled }: { row: ProjectTask; send: SendAction; disabled: boolean }) {
  const [editing, setEditing] = useState(false);
  const [feedback, setFeedback] = useState('');
  if (row.status !== 'needs-approval' || row.manualStop) return null;
  const input = { id: row.id, expectedRevision: row.route.revision };
  return <>
    <div className="actions">
      <button disabled={disabled || row.route.revising} onClick={() => void send('route.resolve', { ...input, choice: 'approve' })}>Approve &amp; start</button>
      <button className="secondary" disabled={disabled || row.route.revising} onClick={() => void send('route.resolve', { ...input, choice: 'reject' })}>Reject route</button>
      {row.route.revision && <button className="secondary" disabled={disabled || row.route.revising} onClick={() => setEditing(!editing)}>Ask for changes</button>}
    </div>
    {row.route.revising && <p>Project Manager is revising this row.</p>}
    {row.route.feedback && <p>Routing feedback: {row.route.feedback}</p>}
    {editing && <form onSubmit={async (event) => {
      event.preventDefault();
      if (await send('route.revise', { ...input, feedback })) { setFeedback(''); setEditing(false); }
    }}>
      <label>Routing feedback<textarea maxLength={1200} required value={feedback} onChange={(event) => setFeedback(event.target.value)} /></label>
      <button disabled={disabled || !feedback.trim()}>Send feedback</button>
    </form>}
  </>;
}

function pendingWorkflowApproval(row: ProjectTask) {
  if (!row.run || row.manualStop) return undefined;
  if (row.status === 'waiting-for-design' && row.run.design && !row.designDecision) return 'design';
  if (row.status === 'waiting-for-check' && !row.decision) return 'check';
}

export function WorkflowApproval({ row, send, disabled }: { row: ProjectTask; send: SendAction; disabled: boolean }) {
  const run = row.run;
  const pending = pendingWorkflowApproval(row);
  if (!run || !pending) return null;
  const design = run.design;
  if (pending === 'design' && design) return <div className="decision">
    <h3>Approve the proposed design?</h3><p>{design.summary}</p>
    <details><summary>Inspect static mockup source</summary><pre>{design.source}</pre></details>
    <p>Design fingerprint <code>{design.digest.slice(0, 12)}</code></p>
    <div className="actions">{(['approve', 'reject'] as const).map((choice) => <button key={choice} className={choice === 'reject' ? 'secondary' : undefined} disabled={disabled}
      onClick={() => void send('design.resolve', { id: run.id, digest: design.digest, choice })}>{choice === 'approve' ? 'Approve design' : 'Reject design'}</button>)}</div>
  </div>;
  return <div className="decision">
    <h3>Run the required checks?</h3>
    <p>Allow these required commands in the isolated {row.route.repo} checkout for this run, including any workflow retries. This does not approve a landing.</p>
    {run.checkApproval ? <>
      <ul aria-label="Commands awaiting approval">{run.checkApproval.checks.map(({ name, command }) =>
        <li key={name}><strong>{name}</strong><pre>{command}</pre></li>)}</ul>
      <p>Approve before <time dateTime={new Date(run.checkApproval.expiresAt).toISOString()}>{new Date(run.checkApproval.expiresAt).toLocaleTimeString()}</time>. No checks run if approval expires.</p>
    </> : <p>This older worker did not report its command list. Check the enrolled quality profile before approving.</p>}
    <div className="actions">
      <button disabled={disabled} onClick={() => void send('decision.resolve', { id: run.id, choice: 'approve' })}>Approve checks</button>
      <button className="secondary" disabled={disabled} onClick={() => void send('decision.resolve', { id: run.id, choice: 'reject' })}>Reject checks</button>
    </div>
  </div>;
}

const needsRepositoryTests = (task: ProjectTask) => !task.assignments && !task.parentId && !task.integrationRequired && !task.manualStop &&
  task.status === 'blocked' && task.merge?.review && task.run?.phase === 'feature-ready' && task.run.commit;

export function LandingAttention({ task, send, disabled }: { task: ProjectTask; send: SendAction; disabled: boolean }) {
  if (task.status === 'merge-blocked') return <button disabled={disabled} onClick={() => void send('merge.retry', { id: task.id })}>Retry merge</button>;
  if (!needsRepositoryTests(task)) return null;
  return <div className="decision">
    <h3>Verify the saved feature</h3>
    <p>Approve <code>npm test</code> on this exact candidate with offline, lockfile-pinned dependencies. If the tests and landing review pass, ESF will land the verified revision on local <code>{task.route.target}</code>. The Builder won’t run again.</p>
    <button disabled={disabled} onClick={() => void send('landing.npm-test', { id: task.id, runId: task.run!.id })}>Approve &amp; run npm test</button>
  </div>;
}

export function BriefApproval({ brief, briefDraft, send, disabled }: Pick<ProjectSnapshot, 'brief' | 'briefDraft'> & { send: SendAction; disabled: boolean }) {
  if (!briefDraft) return null;
  return <>
    <h3>{brief ? 'Proposed brief update' : 'Draft brief'}</h3>
    <p>Nothing changes until you approve. The draft does not block work.</p>
    <details><summary>Read proposed brief</summary><pre>{briefDraft}</pre></details>
    <button className="secondary" disabled={disabled} onClick={() => void send('brief.approve', { draft: briefDraft })}>{brief ? 'Approve brief update' : 'Approve brief'}</button>
  </>;
}

function Question({ message, send, disabled, generation }: { message: ProjectMessage; send: SendAction; disabled: boolean; generation: number }) {
  const [answer, setAnswer] = useState('');
  return <form onSubmit={(event) => { event.preventDefault(); void send('chat.submit', { answerTo: message.id, text: answer.trim(), expectedGeneration: generation }); }}>
    <h3>Project Manager needs your input</h3><p>{message.text}</p>
    <label>Reply to Project Manager<textarea required maxLength={2000} value={answer} onChange={(event) => setAnswer(event.target.value)} /></label>
    <button disabled={disabled || !answer.trim()}>Send reply</button>
  </form>;
}

export function ApprovalQueue({ state, go, send, api, disabled, focusApproval, showEmpty = false }: { state: ProjectSnapshot; go: Go; send: SendAction; api: Api; disabled: boolean; focusApproval?: string; showEmpty?: boolean }) {
  const [showAll, setShowAll] = useState(false);
  const [setup, setSetup] = useState<SetupProposal>();
  const [enrolling, setEnrolling] = useState(false);
  const [setupError, setSetupError] = useState('');
  const approvedSetup = useRef<string | undefined>(undefined);
  useEffect(() => {
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      try {
        const { proposal } = await api<{ proposal?: SetupProposal }>('setup/pending');
        if (!stopped) setSetup(proposal?.id === approvedSetup.current ? undefined : proposal);
      } catch { /* The live dashboard connection reports connection errors. */ }
      if (!stopped) timer = setTimeout(poll, 2500);
    };
    void poll();
    return () => { stopped = true; clearTimeout(timer); };
  }, [api]);
  async function approveSetup() {
    if (!setup) return;
    setEnrolling(true); setSetupError('');
    try {
      await api('setup/enrol', { proposalId: setup.id });
      approvedSetup.current = setup.id;
      setSetup(undefined);
    } catch (error) { setSetupError((error as Error).message); }
    finally { setEnrolling(false); }
  }
  const pending = state.tasks.flatMap((task) => taskRows(task).flatMap((row) => {
    const kind = pendingWorkflowApproval(row) ?? (row.status === 'needs-approval' && !row.manualStop && !row.route.revising ? 'route' : undefined);
    if (!kind) return [];
    const key = kind === 'route' ? `route:${row.id}:${row.route.revision ?? 0}` : kind === 'design'
      ? `design:${row.run?.id}:${row.run?.design?.digest}` : `check:${row.run?.id}`;
    return [{ row, kind, key, since: state.pendingSince?.[key] ?? Number.MAX_SAFE_INTEGER }] as const;
  })).sort((a, b) => a.since - b.since);
  const landings = state.tasks.filter((task) => needsRepositoryTests(task) || task.status === 'merge-blocked');
  const questions = (state.questions ?? []).filter(({ id }) => !focusApproval || focusApproval === id);
  const labels = { route: 'routing', design: 'design', check: 'check' } as const;
  const since = (key: string) => state.pendingSince?.[key] ?? Number.MAX_SAFE_INTEGER;
  const approvals = [
    ...questions.map((message) => ({ since: since(`question:${message.id}`), element: <Question key={`${message.id}:${state.generation ?? 0}`} message={message} send={send} disabled={disabled} generation={state.generation ?? 0} /> })),
    ...setup && (!focusApproval || focusApproval === setup.id) ? [{ since: since(`setup:${setup.id}`), element:
      <SetupApproval key={setup.id} proposal={setup} disabled={disabled || enrolling} enrol={() => void approveSetup()} /> }] : [],
    ...(focusApproval ? pending.filter(({ row }) => row.id === focusApproval || row.run?.id === focusApproval) : pending).map(({ row, kind, key, since }) => {
      const runPath = kind !== 'route' && row.run && `/runs/${row.run.id}`;
      return { since, element: <div className="task-row" key={key}>
        <div><a href={taskLink(row)} onClick={(event) => go(event, taskLink(row))}>#{row.number} · {row.title}</a>
          <p><code>{row.route.repo} {workflowLabel(row.route)}</code> → <code>{row.route.target}</code> · {kind === 'route' ? row.route.reason : `${labels[kind]} approval`}</p>
          {kind === 'route' ? <RouteApproval row={row} send={send} disabled={disabled} /> : <>
            <WorkflowApproval row={row} send={send} disabled={disabled} />
            {runPath && <a href={runPath} onClick={(event) => go(event, runPath)}>Open run details</a>}
          </>}
        </div>
      </div> };
    }),
  ].sort((a, b) => a.since - b.since);
  const blockers = focusApproval ? [] : landings;
  const count = approvals.length + blockers.length;
  if (!count && (focusApproval || !state.briefDraft)) return showEmpty ? <section className="approval-queue">
    <h2>Approval queue</h2><p className="quiet-note">No requests in the approval queue.</p>
  </section> : null;
  return <section aria-label="Waiting for you" className="approval-queue">
    <h2>Waiting for you <span className="queue-count" data-pending={count > 0}>{count}</span></h2>
    {setupError && <p className="error" role="alert">{setupError}</p>}
    {(focusApproval || showAll ? approvals : approvals.slice(0, 1)).map(({ element }) => element)}
    {!focusApproval && approvals.length > 1 && <button className="secondary" aria-expanded={showAll} onClick={() => setShowAll(!showAll)}>{showAll ? 'Show oldest request' : 'See other requests'}</button>}
    {blockers.map((task) => <div className="task-row" key={task.id}><div>
      <a href={taskLink(task)} onClick={(event) => go(event, taskLink(task))}>#{task.number} · {task.title}</a>
      {task.blocker && <p>{task.blocker}</p>}
      <LandingAttention task={task} send={send} disabled={disabled} />
    </div></div>)}
    {!focusApproval && state.briefDraft && <div className="brief-notice"><BriefApproval brief={state.brief} briefDraft={state.briefDraft} send={send} disabled={disabled} /></div>}
  </section>;
}

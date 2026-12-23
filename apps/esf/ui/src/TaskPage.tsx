import { useState } from 'react';
import type { ProjectMessage, ProjectTask } from '../../src/tasks/manager.js';
import type { Go, SendAction } from './ProjectManagerDrawer.js';
import { LandingAttention, RouteApproval, WorkflowApproval } from './ApprovalQueue.js';
import { OneRunSpecialist, workflowLabel } from './CapabilitySettings.js';
import type { Capability } from '../../src/project/capabilities.js';
import { PhaseGraph } from './PhaseGraph.js';
import { ReviewPage } from './ReviewPage.js';
import type { Api } from './Setup.js';

export const taskStatus: Record<ProjectTask['status'], string> = {
  'needs-approval': 'Needs approval', approved: 'Approved · waiting to start', running: 'Running',
  'waiting-for-design': 'Needs design approval', 'waiting-for-check': 'Needs check approval', stopping: 'Stop requested', stopped: 'Stopped', blocked: 'Blocked', 'feature-ready': 'Feature ready',
  verifying: 'Verifying local merge', 'merge-blocked': 'Merge blocked', done: 'Done', cancelling: 'Cancellation requested', cancelled: 'Cancelled',
};

export function TaskPage({ task, messages, send, disabled, go, api, capabilities = [] }: { task: ProjectTask; messages: ProjectMessage[]; send: SendAction; disabled: boolean; go: Go; api: Api; capabilities?: Capability[] }) {
  if (task.assignments) {
    const awaiting = task.assignments.filter((row) => row.status === 'needs-approval').length;
    return <article><p className="eyebrow">Task #{task.number}</p><h1>{task.title}</h1>
      <p role="status"><strong>{task.status === 'cancelled' && task.partial ? 'Cancelled · partial merge retained' : task.partial && task.status !== 'cancelling' ? 'Partial merge' : taskStatus[task.status]}</strong>
        {awaiting > 0 && task.status !== 'needs-approval' && ` · ${awaiting} approval pending`}</p>
      {task.status === 'done' && <a href="#completion">Open completion summary</a>}
      {task.terminalAt !== undefined && <p>Finished <time dateTime={new Date(task.terminalAt).toISOString()}>{new Date(task.terminalAt).toLocaleString()}</time></p>}
      {task.instruction && <p>{task.instruction}</p>}{task.blocker && <p className="error">{task.blocker}</p>}
      <TaskControls task={task} send={send} disabled={disabled} />
      <ReviewPage task={task} api={api} disabled={disabled} go={go} />
      <h2>Routing plan</h2>
      {task.assignments.map((row) => <section key={row.id} aria-label={`${row.route.repo} assignment`}>
        <h3><code>{row.route.repo} {workflowLabel(row.route)}</code> → <code>{row.route.target}</code></h3>
        <p>{row.route.reason}</p><p>{row.status === 'done' ? 'Landed' : row.status === 'approved'
          ? row.queueReason ?? 'Waiting for capacity' : taskStatus[row.status]}</p>
        {row.id !== task.id && row.blocker && <p className="error">{row.blocker}</p>}
        <OneRunSpecialist row={row} entries={capabilities} send={send} disabled={disabled} />
        <RouteApproval row={row} send={send} disabled={disabled} />
        {row.run && <a href={`/runs/${row.run.id}`} onClick={(event) => go(event, `/runs/${row.run!.id}`)}>Open run</a>}
        <RunEvidence task={row} send={send} disabled={disabled} />
        <RepairHistory task={row} go={go} />
        <LandingEvidence task={row} />
      </section>)}
      {task.status === 'done' && <section id="completion"><h2>Completion summary</h2><p>All verified revisions landed on their configured local targets.</p>
        <ul>{task.assignments.flatMap((row) => row.merge?.receipt ? [<li key={row.id}><code>{row.route.repo} → {row.merge.receipt.target} · {row.merge.receipt.commit}</code></li>] : [])}</ul>
      </section>}
      <TaskConversation task={task} messages={messages} />
    </article>;
  }
  const run = task.run;
  return <article>
    <p className="eyebrow">Task #{task.number} · {task.route.repo}</p>
    <h1>{task.title}</h1>
    <p role="status"><strong>{taskStatus[task.status]}</strong></p>
    {task.status === 'done' && <a href="#completion">Open completion summary</a>}
    {task.terminalAt !== undefined && <p>Finished <time dateTime={new Date(task.terminalAt).toISOString()}>{new Date(task.terminalAt).toLocaleString()}</time></p>}
    {task.instruction && <p>{task.instruction}</p>}
    {task.blocker && <p className="error">{task.blocker}</p>}
    <TaskControls task={task} send={send} disabled={disabled} />
    <section aria-label="Routing plan">
      <h2>Routing plan</h2>
      <p><code>{task.route.repo}</code> · <code>{workflowLabel(task.route)}</code> → <code>{task.route.target}</code></p>
      <p>{task.route.reason}</p>
      <OneRunSpecialist row={task} entries={capabilities} send={send} disabled={disabled} />
      <RouteApproval row={task} send={send} disabled={disabled} />
    </section>
    {run && <section aria-label="Workflow run"><h2>Workflow run</h2>
      <a href={`/runs/${run.id}`} onClick={(event) => go(event, `/runs/${run.id}`)}>Open run</a>
      <RunEvidence task={task} send={send} disabled={disabled} /></section>}
    <RepairHistory task={task} go={go} />
    <LandingEvidence task={task} standalone />
    <TaskConversation task={task} messages={messages} />
  </article>;
}

function TaskControls({ task, send, disabled }: { task: ProjectTask; send: SendAction; disabled: boolean }) {
  const rows = task.assignments ?? [task];
  const [confirm, setConfirm] = useState(false);
  const terminal = ['done', 'cancelled', 'cancelling'].includes(task.status);
  const canStop = !terminal && rows.some((row) => !row.manualStop && ['needs-approval', 'approved', 'running', 'waiting-for-design', 'waiting-for-check', 'feature-ready', 'verifying'].includes(row.status));
  const canRestart = !terminal && rows.some((row) => row.status === 'stopped') && rows.every((row) => row.status !== 'stopping');
  return <div className="actions">
    {canStop && <button className="secondary" disabled={disabled} onClick={() => void send('task.control', { id: task.id, action: 'stop' })}>Stop</button>}
    {canRestart && <button disabled={disabled} onClick={() => void send('task.control', { id: task.id, action: 'restart' })}>Restart</button>}
    {!terminal && !confirm && <button className="secondary" disabled={disabled} onClick={() => setConfirm(true)}>Cancel task</button>}
    {!terminal && confirm && <section aria-label="Confirm task cancellation">
      <p>Cancel pending work permanently? Already-landed revisions stay landed. ESF keeps unmerged worktrees and does not undo or delete your work.</p>
      <button autoFocus disabled={disabled} onClick={() => void send('task.control', { id: task.id, action: 'cancel' })}>Confirm cancellation</button>
      <button className="secondary" onClick={() => setConfirm(false)}>Keep task</button>
    </section>}
    {!terminal && <LandingAttention task={task} send={send} disabled={disabled} />}
  </div>;
}

export function RunEvidence({ task, send, disabled }: { task: ProjectTask; send: SendAction; disabled: boolean }) {
  const run = task.run;
  if (!run) return null;
  return <>
      <p>Run <code data-testid="run-id">{run.id}</code> · phase <strong>{run.phase}</strong></p>
      {run.activity && <p><strong>Last reported:</strong> {run.activity.phase} · <time dateTime={new Date(run.activity.at).toISOString()}>{new Date(run.activity.at).toLocaleTimeString()}</time></p>}
      {run.workspaceStatus && <p>{({ present: 'Worktree retained', retained: 'Worktree retained for inspection', missing: 'Retained worktree is no longer present', removed: 'Verified merged worktree cleaned up' })[run.workspaceStatus]}</p>}
      {task.detailsExpired && <p>Transcript, handoff and decision history expired.</p>}
      <p>Brief: {run.briefRevision ? `revision ${run.briefRevision}` : 'No approved brief at launch'}</p>
      {Object.entries(run.specialists ?? {}).map(([role, name]) => <p key={role}>Pinned {role}: {name}</p>)}
      {task.incoming?.map((handoff) => <details key={handoff.runId}><summary>Peer handoff · {handoff.repo} @ {handoff.commit.slice(0, 8)}</summary>
        <p>{handoff.question}</p><p>{handoff.answer}</p>
      </details>)}
      {run.sequence && <PhaseGraph definition={run.sequence.definition} state={run.sequence} />}
      <WorkflowApproval row={task} send={send} disabled={disabled} />
      {!!task.savedFeatures?.length && <div className="actions">
        {task.savedFeatures.map(({ runId, commit }) => <button key={runId} className="secondary" disabled={disabled}
          onClick={() => void send('workflow.review-saved', { id: task.id, runId: run.id, savedRunId: runId, commit })}>
          Re-review saved feature · {task.route.repo} · {commit.slice(0, 8)} · run {runId.slice(0, 8)}
        </button>)}
        <p>Reuses the saved commit without rerunning the Builder. Candidate and required integration checks still apply.</p>
      </div>}
      {task.status === 'blocked' && !task.manualStop && !task.repair && !task.merge && task.route.choice === 'approve' && run.phase === 'blocked' && !run.commit &&
        <div className="actions">
          {run.checkpoint && <button disabled={disabled} onClick={() => void send('workflow.resume', { id: task.id, runId: run.id, checkpointId: run.checkpoint!.id })}>Resume from {run.checkpoint.next === 'checks' ? 'required checks' : run.checkpoint.next === 'test' ? 'test verification' : run.checkpoint.next}</button>}
          <button className="secondary" disabled={disabled} onClick={() => void send('workflow.retry', { id: task.id, runId: run.id })}>Start fresh · {task.route.repo}</button>
          <p>{run.checkpoint ? `Resume restores work saved against ${run.checkpoint.base.slice(0, 8)}. Incomplete edits are not carried forward, and outstanding checks still require approval.`
            : 'No verified checkpoint is available for this run. Starting fresh keeps the earlier checkout for inspection.'}</p>
        </div>}
      {run.phase === 'feature-ready' && <div className="evidence">
        <h3>Feature ready</h3><p>{task.status === 'done' ? 'The workflow passed its required checks.' : 'Workflow checks passed. The local target is not yet confirmed landed.'}</p>
        <p>Feature revision <code data-testid="feature-commit">{run.commit}</code></p>
        <p>Changed: {run.files?.join(', ')}</p>
        {run.handoff && <details><summary>{run.nativeHandoff?.phase === 'review' ? 'Reviewer' : run.nativeHandoff?.phase === 'test' ? 'Tester' : 'Builder'} handoff</summary><pre>{run.handoff}</pre></details>}
        {run.evidence?.map((item) => <details key={item.requirement}><summary>Native workflow checks</summary>
          <p>Requirements: {item.requirement}</p><p>Reported against <code>{item.revision}</code>. Local landing checks are separate.</p>
          <ul>{item.checks.map((check) => <li key={check.name}>{check.name} · {check.exitCode === 0 ? 'Passed' : 'Failed'}</li>)}</ul>
        </details>)}
      </div>}
  </>;
}

export function LandingEvidence({ task, standalone = false }: { task: ProjectTask; standalone?: boolean }) {
  if (!task.merge) return null;
  return <section aria-label="Local landing evidence" id={standalone && task.status === 'done' ? 'completion' : undefined}>
      <h3>{task.merge.receipt ? standalone ? 'Completion summary' : 'Local revision' : 'Local landing evidence'}</h3>
      {task.merge.review && <p>{task.merge.review}</p>}
      {task.merge.receipt && <p>Landed on local <code>{task.merge.receipt.target}</code> at <code data-testid="landed-revision">{task.merge.receipt.commit}</code></p>}
      {task.merge.evidence && <>
        <p>{task.merge.evidence.passed ? 'Required candidate checks passed' : 'Required candidate checks failed'} · <code>{task.merge.evidence.candidate}</code></p>
        {task.merge.evidence.checks.map((check) => <details key={check.name}>
          <summary>{check.name} · {check.exitCode === 0 ? 'Passed' : 'Failed'}</summary>
          <pre>{check.command}{'\n'}{task.logsExpired ? 'Log expired' : check.output || 'No output'}</pre>
        </details>)}
      </>}
    </section>;
}

function RepairHistory({ task, go }: { task: ProjectTask; go: Go }) {
  if (!task.repair && !task.earlierRuns?.length) return null;
  return <section><h3>{task.repair || task.repairs?.length ? 'Focused repairs' : 'Earlier workflow attempts'}</h3>
    {task.repair && <p>{task.repair.requirement} · {task.repair.finding}</p>}
    <ol>{task.earlierRuns?.map((run) => {
      const path = `/runs/${run.id}`;
      const attempt = task.repairs?.find(({ runId }) => runId === run.id);
      return <li key={run.id}><a href={path} onClick={(event) => go(event, path)}>Earlier run <code>{run.id.slice(0, 8)}</code></a>
        {attempt && ` · ${attempt.result}${attempt.finding ? ` · ${attempt.finding}` : ''}`}</li>;
    })}</ol>
  </section>;
}

function TaskConversation({ task, messages }: { task: ProjectTask; messages: ProjectMessage[] }) {
  if (task.detailsExpired) return <section aria-label="Task conversation"><h2>Task conversation</h2><p>Transcript expired.</p></section>;
  return <section aria-label="Task conversation"><h2>Task conversation</h2><ol>
      {messages.filter((message) => message.id === task.messageId || message.taskId === task.id ||
        message.context?.kind === 'task' && message.context.id === task.id).map((message) => <li key={message.id}>{message.text}</li>)}
    </ol></section>;
}

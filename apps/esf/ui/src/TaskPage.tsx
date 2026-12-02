import type { ProjectMessage, ProjectTask } from '../../src/tasks/manager.js';
import type { Go, SendAction } from './ProjectManagerDrawer.js';
import { RouteApproval } from './ApprovalQueue.js';

export const taskStatus: Record<ProjectTask['status'], string> = {
  'needs-approval': 'Needs approval', approved: 'Approved · waiting to start', running: 'Running',
  'waiting-for-check': 'Needs check approval', stopping: 'Stop requested', stopped: 'Stopped', blocked: 'Blocked', 'feature-ready': 'Feature ready',
  verifying: 'Verifying local merge', 'merge-blocked': 'Merge blocked', done: 'Done',
};

export function TaskPage({ task, messages, send, disabled, go }: { task: ProjectTask; messages: ProjectMessage[]; send: SendAction; disabled: boolean; go: Go }) {
  if (task.assignments) {
    const awaiting = task.assignments.filter((row) => row.status === 'needs-approval').length;
    return <article><p className="eyebrow">TASK #{task.number}</p><h1>{task.title}</h1>
      <p role="status"><strong>{task.partial && task.status !== 'done' ? 'Partial merge' : taskStatus[task.status]}</strong>
        {awaiting > 0 && task.status !== 'needs-approval' && ` · ${awaiting} approval pending`}</p>
      <p>{task.instruction}</p>{task.blocker && <p className="error">{task.blocker}</p>}
      <TaskControls task={task} send={send} disabled={disabled} />
      <h2>Routing plan</h2>
      {task.assignments.map((row) => <section key={row.id} aria-label={`${row.route.repo} assignment`}>
        <h3><code>{row.route.repo} /{row.route.workflow}</code> → <code>{row.route.target}</code></h3>
        <p>{row.route.reason}</p><p>{row.status === 'done' ? 'Landed' : row.status === 'approved'
          ? row.dependsOn?.some((id) => !task.assignments!.some((dep) => dep.id === id && dep.run?.phase === 'feature-ready'))
            ? 'Approved · waiting for handoff' : 'Waiting for capacity' : taskStatus[row.status]}</p>
        {row.id !== task.id && row.blocker && <p className="error">{row.blocker}</p>}
        <RouteApproval row={row} send={send} disabled={disabled} />
        {row.run && <a href={`/runs/${row.run.id}`} onClick={(event) => go(event, `/runs/${row.run!.id}`)}>Open run</a>}
        <RunEvidence task={row} send={send} disabled={disabled} />
        <LandingEvidence task={row} />
      </section>)}
      {task.status === 'done' && <section><h2>Completion summary</h2><p>All verified revisions landed on their configured local targets.</p></section>}
      <TaskConversation task={task} messages={messages} />
    </article>;
  }
  const run = task.run;
  return <article>
    <p className="eyebrow">TASK #{task.number} / {task.route.repo}</p>
    <h1>{task.title}</h1>
    <p role="status"><strong>{taskStatus[task.status]}</strong></p>
    <p>{task.instruction}</p>
    {task.blocker && <p className="error">{task.blocker}</p>}
    <TaskControls task={task} send={send} disabled={disabled} />
    <section aria-label="Routing plan">
      <h2>Routing plan</h2>
      <p><code>{task.route.repo}</code> · <code>/{task.route.workflow}</code> → <code>{task.route.target}</code></p>
      <p>{task.route.reason}</p>
      <RouteApproval row={task} send={send} disabled={disabled} />
    </section>
    {run && <section aria-label="Workflow run"><h2>Workflow run</h2><RunEvidence task={task} send={send} disabled={disabled} /></section>}
    <LandingEvidence task={task} standalone />
    <TaskConversation task={task} messages={messages} />
  </article>;
}

function TaskControls({ task, send, disabled }: { task: ProjectTask; send: SendAction; disabled: boolean }) {
  const rows = task.assignments ?? [task];
  const canStop = rows.some((row) => !row.manualStop && ['needs-approval', 'approved', 'running', 'waiting-for-check', 'feature-ready', 'verifying'].includes(row.status));
  const canRestart = rows.some((row) => row.status === 'stopped') && rows.every((row) => row.status !== 'stopping');
  return <div className="actions">
    {canStop && <button className="secondary" disabled={disabled} onClick={() => void send('task.control', { id: task.id, action: 'stop' })}>Stop</button>}
    {canRestart && <button disabled={disabled} onClick={() => void send('task.control', { id: task.id, action: 'restart' })}>Restart</button>}
    {task.status === 'merge-blocked' && <button disabled={disabled} onClick={() => void send('merge.retry', { id: task.id })}>Retry merge</button>}
  </div>;
}

export function RunEvidence({ task, send, disabled }: { task: ProjectTask; send: SendAction; disabled: boolean }) {
  const run = task.run;
  if (!run) return null;
  return <>
      <p>Run <code data-testid="run-id">{run.id}</code> · phase <strong>{run.phase}</strong></p>
      {run.activity && <p><strong>Last reported:</strong> {run.activity.phase} · <time dateTime={new Date(run.activity.at).toISOString()}>{new Date(run.activity.at).toLocaleTimeString()}</time></p>}
      <p>Brief: {run.briefRevision ? `revision ${run.briefRevision}` : 'No approved brief at launch'}</p>
      {task.incoming?.map((handoff) => <details key={handoff.runId}><summary>Peer handoff · {handoff.repo} @ {handoff.commit.slice(0, 8)}</summary>
        <p>{handoff.question}</p><p>{handoff.answer}</p>
      </details>)}
      {task.status === 'waiting-for-check' && !task.decision && <div className="decision">
        <h3>Run the required checks?</h3>
        <p>The Builder has handed off its change. These commands run inside the isolated workflow workspace.</p>
        <div className="actions">
          <button disabled={disabled} onClick={() => void send('decision.resolve', { id: run.id, choice: 'approve' })}>Approve checks</button>
          <button className="secondary" disabled={disabled} onClick={() => void send('decision.resolve', { id: run.id, choice: 'reject' })}>Reject checks</button>
        </div>
      </div>}
      {run.phase === 'feature-ready' && <div className="evidence">
        <h3>Feature ready</h3><p>{task.status === 'done' ? 'The workflow passed its required checks.' : 'Workflow checks passed. The local target is not yet confirmed landed.'}</p>
        <p>Feature revision <code data-testid="feature-commit">{run.commit}</code></p>
        <p>Changed: {run.files?.join(', ')}</p>
        {run.handoff && <details><summary>Builder handoff</summary><pre>{run.handoff}</pre></details>}
        {run.evidence?.map((item) => <details key={item.requirement}><summary>Native workflow checks</summary>
          <p>Requirements: {item.requirement}</p><p>Reported against <code>{item.revision}</code>. Local landing checks are separate.</p>
          <ul>{item.checks.map((check) => <li key={check.name}>{check.name} · {check.exitCode === 0 ? 'Passed' : 'Failed'}</li>)}</ul>
        </details>)}
      </div>}
  </>;
}

export function LandingEvidence({ task, standalone = false }: { task: ProjectTask; standalone?: boolean }) {
  if (!task.merge) return null;
  return <section aria-label="Local landing evidence">
      <h3>{task.merge.receipt ? standalone || task.taskInstruction === undefined ? 'Completion summary' : 'Local revision' : 'Local landing evidence'}</h3>
      {task.merge.review && <p>{task.merge.review}</p>}
      {task.merge.receipt && <p>Landed on local <code>{task.merge.receipt.target}</code> at <code data-testid="landed-revision">{task.merge.receipt.commit}</code></p>}
      {task.merge.evidence && <>
        <p>{task.merge.evidence.passed ? 'Required candidate checks passed' : 'Required candidate checks failed'} · <code>{task.merge.evidence.candidate}</code></p>
        {task.merge.evidence.checks.map((check) => <details key={check.name}>
          <summary>{check.name} · {check.exitCode === 0 ? 'Passed' : 'Failed'}</summary>
          <pre>{check.command}{'\n'}{check.output || 'No output'}</pre>
        </details>)}
      </>}
    </section>;
}

function TaskConversation({ task, messages }: { task: ProjectTask; messages: ProjectMessage[] }) {
  return <section aria-label="Task conversation"><h2>Task conversation</h2><ol>
      {messages.filter((message) => message.id === task.messageId || message.taskId === task.id ||
        message.context?.kind === 'task' && message.context.id === task.id).map((message) => <li key={message.id}>{message.text}</li>)}
    </ol></section>;
}

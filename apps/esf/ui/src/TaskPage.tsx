import type { ProjectMessage, ProjectTask } from '../../src/tasks/manager.js';
import type { SendAction } from './ProjectManagerDrawer.js';

export const taskStatus: Record<ProjectTask['status'], string> = {
  'needs-approval': 'Needs approval', approved: 'Approved · waiting to start', running: 'Running',
  'waiting-for-check': 'Needs check approval', stopping: 'Stop requested', stopped: 'Stopped', blocked: 'Blocked', 'feature-ready': 'Feature ready',
  verifying: 'Verifying local merge', 'merge-blocked': 'Merge blocked', done: 'Done',
};

export function TaskPage({ task, messages, send, disabled }: { task: ProjectTask; messages: ProjectMessage[]; send: SendAction; disabled: boolean }) {
  const run = task.run;
  const canStop = !task.manualStop && ['needs-approval', 'approved', 'running', 'waiting-for-check', 'feature-ready', 'verifying'].includes(task.status);
  return <article>
    <p className="eyebrow">TASK #{task.number} / {task.route.repo}</p>
    <h1>{task.title}</h1>
    <p role="status"><strong>{taskStatus[task.status]}</strong></p>
    <p>{task.instruction}</p>
    {task.blocker && <p className="error">{task.blocker}</p>}
    <div className="actions">
      {canStop && <button className="secondary" disabled={disabled} onClick={() => void send('task.control', { id: task.id, action: 'stop' })}>Stop</button>}
      {task.status === 'stopped' && <button disabled={disabled} onClick={() => void send('task.control', { id: task.id, action: 'restart' })}>Restart</button>}
      {task.status === 'merge-blocked' && <button disabled={disabled} onClick={() => void send('merge.retry', { id: task.id })}>Retry merge</button>}
    </div>
    <section aria-label="Routing plan">
      <h2>Routing plan</h2>
      <p><code>{task.route.repo}</code> · <code>/{task.route.workflow}</code> → <code>{task.route.target}</code></p>
      <p>{task.route.reason}</p>
      {task.status === 'needs-approval' && <div className="actions">
        <button disabled={disabled} onClick={() => void send('route.resolve', { id: task.id, choice: 'approve' })}>Approve & start</button>
        <button className="secondary" disabled={disabled} onClick={() => void send('route.resolve', { id: task.id, choice: 'reject' })}>Reject route</button>
      </div>}
    </section>
    {run && <section aria-label="Workflow run">
      <h2>Workflow run</h2>
      <p>Run <code data-testid="run-id">{run.id}</code> · phase <strong>{run.phase}</strong></p>
      <p>Brief: {run.briefRevision ? `revision ${run.briefRevision}` : 'No approved brief at launch'}</p>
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
      </div>}
    </section>}
    {task.merge && <section aria-labelledby="landing-heading">
      <h2 id="landing-heading">{task.merge.receipt ? 'Completion summary' : 'Local landing evidence'}</h2>
      {task.merge.review && <p>{task.merge.review}</p>}
      {task.merge.receipt && <p>Landed on local <code>{task.merge.receipt.target}</code> at <code data-testid="landed-revision">{task.merge.receipt.commit}</code></p>}
      {task.merge.evidence && <>
        <p>{task.merge.evidence.passed ? 'Required candidate checks passed' : 'Required candidate checks failed'} · <code>{task.merge.evidence.candidate}</code></p>
        {task.merge.evidence.checks.map((check) => <details key={check.name}>
          <summary>{check.name} · {check.exitCode === 0 ? 'Passed' : 'Failed'}</summary>
          <pre>{check.command}{'\n'}{check.output || 'No output'}</pre>
        </details>)}
      </>}
    </section>}
    <section aria-label="Task conversation"><h2>Task conversation</h2><ol>
      {messages.filter((message) => message.id === task.messageId || message.taskId === task.id ||
        message.context?.kind === 'task' && message.context.id === task.id).map((message) => <li key={message.id}>{message.text}</li>)}
    </ol></section>
  </article>;
}

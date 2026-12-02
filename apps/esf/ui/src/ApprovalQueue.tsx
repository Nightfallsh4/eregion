import { useState } from 'react';
import type { ProjectTask } from '../../src/tasks/manager.js';
import type { Go, SendAction } from './ProjectManagerDrawer.js';

export const taskRows = (task: ProjectTask) => task.assignments ?? [task];
export const taskLink = (task: ProjectTask) => `/tasks/${task.parentId ?? task.id}`;

export function RouteApproval({ row, send, disabled }: { row: ProjectTask; send: SendAction; disabled: boolean }) {
  const [editing, setEditing] = useState(false);
  const [feedback, setFeedback] = useState('');
  if (row.status !== 'needs-approval') return null;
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

export function ApprovalQueue({ tasks, go, send, disabled }: { tasks: ProjectTask[]; go: Go; send: SendAction; disabled: boolean }) {
  const [showAll, setShowAll] = useState(false);
  const pending = tasks.flatMap((task) => taskRows(task).filter((row) => row.status === 'needs-approval'));
  if (!pending.length) return null;
  return <section aria-label="Waiting for you" className="decision">
    <h2>Waiting for you · {pending.length}</h2>
    {(showAll ? pending : pending.slice(0, 1)).map((row) => <div className="task-row" key={row.id}>
      <div><a href={taskLink(row)} onClick={(event) => go(event, taskLink(row))}>#{row.number} · {row.title}</a>
        <p><code>{row.route.repo} /{row.route.workflow}</code> · {row.route.reason}</p><RouteApproval row={row} send={send} disabled={disabled} />
      </div>
    </div>)}
    {pending.length > 1 && <button className="secondary" aria-expanded={showAll} onClick={() => setShowAll(!showAll)}>{showAll ? 'Show oldest request' : 'See other requests'}</button>}
  </section>;
}

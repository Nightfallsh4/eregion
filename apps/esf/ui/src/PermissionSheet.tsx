import { useState } from 'react';
import type { AccessDecisionRef, AccessSnapshot, Operation } from '../../src/execution/access-policy.js';
import type { ProjectTask } from '../../src/tasks/manager.js';
import type { SendAction } from './ProjectManagerDrawer.js';

function Scope({ operation }: { operation: Operation }) {
  if (operation.kind === 'http') return <><code>{operation.method} {operation.origin}</code> · any path on this origin, no redirects. The response is returned to the requesting agent.</>;
  if (operation.kind === 'connect') return <>Connection to <code>{operation.host}:{operation.port}</code> · no HTTP method restriction.</>;
  return <><code>{operation.source}</code> · {operation.mode === 'file' ? 'read-only projected dotenv file' : operation.mode === 'command' ? 'command environment only' : 'direct agent read'}
    {operation.command && <> · check <code>{operation.command}</code>{operation.commandDigest && <> @ <code>{operation.commandDigest.slice(0, 12)}</code></>}</>}
    {' · names: '}<code>{operation.keys.join(', ')}</code></>;
}

export function PermissionSheet({ access, tasks, send, disabled, grants = false }: {
  access?: AccessSnapshot; tasks: ProjectTask[]; send: SendAction; disabled: boolean; grants?: boolean;
}) {
  const pending = access?.requests.filter((item) => !item.choice && tasks.some((task) => task.id === item.request.task &&
    (task.assignments ?? [task]).some((row) => row.route.repo === item.request.repo && !row.manualStop &&
      ['running', 'waiting-for-check', 'waiting-for-design'].includes(row.status)))) ?? [];
  if (!pending.length && !grants) return null;
  return <section aria-label="Tool permissions">
    <h2>Tool permissions</h2>
    {pending.map((item) => <Permission key={item.id} item={item} task={tasks.find((task) => task.id === item.request.task)!} send={send} disabled={disabled} />)}
    {grants && <><h3>Active grants</h3>{access?.grants.length ? <ul>{access.grants.map((grant) => <li key={grant.id}>
      <strong>{grant.repo}</strong> · {grant.task ? <>Task <code>{grant.task}</code></> : 'Remembered for this project'} · <Scope operation={grant.operation} />
      <button className="secondary" disabled={disabled} onClick={() => void send('access.revoke', { id: grant.id })}>Revoke</button>
    </li>)}</ul> : <p>No active grants.</p>}</>}
  </section>;
}

function Permission({ item, task, send, disabled }: { item: AccessDecisionRef; task: ProjectTask; send: SendAction; disabled: boolean }) {
  const [remember, setRemember] = useState(false);
  const [note, setNote] = useState('');
  const { request } = item;
  const decide = (choice: 'task' | 'project' | 'reject') => send('access.resolve', { id: item.id, choice, ...(choice === 'reject' && note.trim() ? { note: note.trim() } : {}) });
  return <div className="decision">
    <h3>Task #{task.number} · {request.repo}</h3>
    <p>{request.requester} · {request.phase} · {request.reason}</p>
    <p>Requested scope: <Scope operation={request.operation} /></p>
    {remember ? <div><p>Lasting grant: all future tasks in this project, only for <strong>{request.repo}</strong> and the exact scope above. Revoke it in Settings.</p>
      <button disabled={disabled} onClick={() => void decide('project')}>Confirm project grant</button>
      <button className="secondary" disabled={disabled} onClick={() => setRemember(false)}>Back</button></div> :
      <div className="actions"><button disabled={disabled} onClick={() => void decide('task')}>Allow for this task</button>
        <button className="secondary" disabled={disabled} onClick={() => setRemember(true)}>Remember for project</button></div>}
    <label>Rejection note (optional) <input value={note} maxLength={1000} onChange={(event) => setNote(event.currentTarget.value)} /></label>
    <button className="secondary" disabled={disabled} onClick={() => void decide('reject')}>Reject access</button>
  </div>;
}

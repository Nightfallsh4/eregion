import type { ProjectTask } from '../../src/tasks/manager.js';
import { taskRows, taskLink } from './ApprovalQueue.js';
import type { Go, SendAction } from './ProjectManagerDrawer.js';

export function Workflows({ tasks, evidence, go, send, disabled }: { tasks: ProjectTask[]; evidence?: boolean; go: Go; send: SendAction; disabled: boolean }) {
  const assignments = tasks.flatMap(taskRows);
  const finished = new Set(assignments.filter((row) => row.run?.phase === 'feature-ready').map(({ id }) => id));
  const rows = assignments.filter((row) => evidence ? row.run?.phase === 'feature-ready' : row.run || row.status === 'approved')
    .sort((a, b) => Number(!!b.run) - Number(!!a.run) || (!a.run && !b.run ? (a.priority ?? 0) - (b.priority ?? 0) : 0));
  return <section><h2>{evidence ? 'Verified workflow outputs' : 'Parent tasks and runs'}</h2>
    {!rows.length ? <p>No workflows to show.</p> : <table className="workflows">
      <thead><tr><th scope="col">Parent task</th><th scope="col">Repo · Workflow</th><th scope="col">Current phase</th><th scope="col">Run</th></tr></thead>
      <tbody>{rows.map((row) => {
        const path = row.run && `/runs/${row.run.id}`;
        const dependencyPending = row.dependsOn?.some((id) => !finished.has(id));
        return <tr key={row.id}>
          <td><a href={taskLink(row)} onClick={(event) => go(event, taskLink(row))}>#{row.number} · {row.title}</a></td>
          <td><code>{row.route.repo} /{row.route.workflow}</code></td>
          <td>{row.run?.phase ?? (dependencyPending ? 'Waiting for handoff' : 'Waiting for capacity')}</td>
          <td>{path ? <a href={path} onClick={(event) => go(event, path)}>Open run</a>
            : <button className="secondary" disabled={disabled} onClick={() => void send('queue.prioritize', { id: row.id })}>Move to front</button>}</td>
        </tr>;
      })}</tbody>
    </table>}
  </section>;
}

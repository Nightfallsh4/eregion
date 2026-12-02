import type { ProjectTask } from '../../src/tasks/manager.js';
import { taskLink } from './ApprovalQueue.js';
import type { Go, SendAction } from './ProjectManagerDrawer.js';
import { LandingEvidence, RunEvidence, taskStatus } from './TaskPage.js';

export function RunPage({ row, go, send, disabled }: { row: ProjectTask; go: Go; send: SendAction; disabled: boolean }) {
  const parent = taskLink(row);
  return <article>
    <p className="eyebrow">WORKFLOW / <a href={parent} onClick={(event) => go(event, parent)}>Task #{row.number} · {row.title}</a></p>
    <h1>{row.route.repo} /{row.route.workflow}</h1>
    <p role="status">{row.status === 'done' ? 'Landed' : taskStatus[row.status]}</p>
    {row.blocker && <p className="error">{row.blocker}</p>}
    <RunEvidence task={row} send={send} disabled={disabled} />
    <LandingEvidence task={row} />
  </article>;
}

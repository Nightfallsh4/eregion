import { useEffect, useRef, useState } from 'react';
import type { ProjectSnapshot } from '../../src/tasks/manager.js';
import { ApprovalQueue, taskLink, taskRows } from './ApprovalQueue.js';
import { taskStatus } from './TaskPage.js';
import { workflowLabel } from './CapabilitySettings.js';
import type { Go, SendAction } from './ProjectManagerDrawer.js';
import type { Api } from './Setup.js';

export type FloorFeedback = { text: string; taskId?: string; tone: 'accepted' | 'changed' | 'rejected' };
export function FactoryFloor({ state, api, send, go, disabled, feedback, effects, catchup }:  {
  state: ProjectSnapshot; api: Api; send: SendAction; go: Go; disabled: boolean; feedback?: FloorFeedback;
  effects: ReadonlyMap<string, number>; catchup: boolean;
}) {
  const [filter, setFilter] = useState('All');
  const assigned = state.tasks.flatMap(taskRows);
  const active = assigned.filter((row) => row.agentControls?.slot !== false && ['running', 'waiting-for-design', 'waiting-for-check', 'stopping', 'verifying'].includes(row.status) && row.run?.phase !== 'feature-ready').length;
  const reviews = state.tasks.filter((task) => task.activeReview).length;
  const landed = state.tasks.filter((task) => task.status === 'done').length;
  const pending = (task: ProjectSnapshot['tasks'][number]) => taskRows(task).filter((row) => !row.manualStop &&
    (row.status === 'needs-approval' && !row.route.revising || row.status === 'waiting-for-design' && !row.designDecision || row.status === 'waiting-for-check' && !row.decision)).length;
  const permissionCount = state.access?.requests.filter(({ choice, request }) => !choice && state.tasks.some((task) => task.id === request.task &&
    taskRows(task).some((row) => row.route.repo === request.repo && !row.manualStop && ['running', 'waiting-for-design', 'waiting-for-check'].includes(row.status)))).length ?? 0;
  const pendingGroups = state.tasks.filter(pending).length + (state.questions?.length ?? 0) + permissionCount + Number(!!state.pendingSetupId) +
    (state.capabilities?.entries.filter(({ status }) => status === 'pending').length ?? 0);
  const stations = [[pendingGroups, 'Awaiting decision', 'decision'], [active, 'Active workflows', 'active'], [reviews, 'Integration review', 'active'], [landed, 'Tasks landed', 'done']] as const;
  const lastCounts = useRef<number[]>([]);
  const [stationEffects, setStationEffects] = useState<Record<number, number>>({});
  useEffect(() => {
    const counts = [pendingGroups, active, reviews, landed];
    const changed = counts.flatMap((count, i) => lastCounts.current[i] !== undefined && lastCounts.current[i] !== count ? [[i, state.cursor]] : []);
    lastCounts.current = counts;
    if (!catchup && changed.length) setStationEffects((before) => ({ ...before, ...Object.fromEntries(changed) }));
  }, [pendingGroups, active, reviews, landed, catchup, state.cursor]);
  const queue = assigned.filter((row) => row.status === 'approved' && !row.manualStop).sort((a, b) => (a.priority ?? 0) - (b.priority ?? 0));
  const filters = ['All', 'Needs approval', 'Running', 'Done'];
  return <>
    <div className="floor-head"><div><p className="eyebrow">PROJECT OPERATIONS / LOCAL ONLY</p><h1>Factory floor</h1></div>
      <a className="badge" href="/settings/execution" onClick={(event) => go(event, '/settings/execution')}>{state.routingMode === 'automatic' ? 'Automatic routing' : 'Review first routing'}</a></div>
    <ol className="stations" aria-label="Production stations">
      {stations.map(([count, label, signal], index) => <li key={label} data-signal={signal}>
        {stationEffects[index] !== undefined && <span aria-hidden="true" className="floor-sweep" key={stationEffects[index]} />}
        <span className="station-number">0{index + 1}</span><strong>{count}</strong><span>{label}</span></li>)}
    </ol>
    <div className="floor-columns">
      <div className="floor-approvals">
        <ApprovalQueue state={state} api={api} go={go} send={send} disabled={disabled} />
        {!pendingGroups && <p className="quiet-note">No routing or workflow approvals waiting.</p>}
      </div>
      <section className="floor-execution"><h2>Project execution</h2>
        <p className="capacity"><strong>{active + reviews} / {state.limit ?? 3}</strong> project slots in use</p>
        <p><a href="/settings/execution" onClick={(event) => go(event, '/settings/execution')}>Change project limit</a> · <a href="/workflows" onClick={(event) => go(event, '/workflows')}>Open launch queue</a></p>
        <h3>Launch queue</h3>
        {!queue.length ? <p className="quiet-note">No approved work waiting.</p> : <ol className="launch-queue">{queue.map((row) => <li key={row.id}>
          <a href={taskLink(row)} onClick={(event) => go(event, taskLink(row))}>#{row.number} · {row.title}</a>
          <p><code>{row.route.repo} {workflowLabel(row.route)}</code> · {row.queueReason ?? 'Waiting for capacity'}</p>
          <button className="secondary" disabled={disabled || !!row.queueReason} onClick={() => void send('queue.prioritize', { id: row.id })}>Move to front</button>
        </li>)}</ol>}
        <p className="quiet-note">{state.enrollments?.length ?? 0} enrolled repos · Assign work in Project Manager chat.</p>
      </section>
    </div>
    <section className="floor-tasks"><header><h2>Tasks</h2><div className="actions" aria-label="Filter tasks">{filters.map((label) =>
      <button key={label} className="secondary" aria-pressed={filter === label} onClick={() => setFilter(label)}>{label}</button>)}</div></header>
      {state.tasks.filter((task) => filter === 'All' || filter === 'Needs approval' && pending(task) || filter === 'Running' && ['running', 'verifying', 'stopping', 'cancelling'].includes(task.status) || filter === 'Done' && task.status === 'done').map((task) => {
        const count = pending(task);
        const effect = effects.get(task.id);
        return <div key={task.id} className="task-row floor-task" data-effect={feedback?.taskId === task.id ? feedback.tone : effect ? 'changed' : undefined}>
          {effect !== undefined && <span aria-hidden="true" key={effect} className="floor-sweep" />}
          <div><a href={taskLink(task)} onClick={(event) => go(event, taskLink(task))}>#{task.number} · {task.title}</a>
            <p>{taskRows(task).map((row) => <span key={row.id} className="station-label"><code>{row.route.repo}</code> {row.merge?.receipt ? `→ ${row.merge.receipt.target}` : row.run?.activity?.phase ?? row.queueReason ?? row.run?.phase ?? workflowLabel(row.route)}</span>)}</p></div>
          <span className="badge" data-status={task.status} data-testid="task-status">{task.partial ? `${taskStatus[task.status]} · partial merge` : task.status === 'approved' ? taskRows(task)[0]?.queueReason ?? 'Waiting for capacity' : taskStatus[task.status]}
            {count > 0 && task.status !== 'needs-approval' && ` · ${count} approval pending`}</span>
        </div>;
      })}
      {!state.tasks.length && <p>No tasks yet.</p>}
    </section>
  </>;
}
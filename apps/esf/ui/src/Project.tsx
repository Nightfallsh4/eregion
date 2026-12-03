import { useEffect, useRef, useState } from 'react';
import type { ProjectSnapshot } from '../../src/tasks/manager.js';
import { Setup, type Api } from './Setup.js';
import { TaskPage, taskStatus } from './TaskPage.js';
import { ApprovalQueue, taskRows } from './ApprovalQueue.js';
import { Workflows } from './Workflows.js';
import { PermissionSheet } from './PermissionSheet.js';
import { RunPage } from './RunPage.js';
import { ProjectManagerDrawer, type Go, type SendAction } from './ProjectManagerDrawer.js';

export function Project({ state, api, send, disabled, connectionError }: { state: ProjectSnapshot; api: Api; send: SendAction; disabled: boolean; connectionError: string }) {
  const [path, setPath] = useState(location.pathname);
  const [open, setOpen] = useState(false);
  const toggle = useRef<HTMLButtonElement>(null);
  const runRoute = /^\/runs\/([\w-]+)(?:\/agents\/([\w-]+))?$/.exec(path);
  const assigned = state.tasks.flatMap(taskRows);
  const runRow = runRoute && assigned.find((row) => row.run?.id === runRoute[1] || row.earlierRuns?.some((run) => run.id === runRoute[1]));
  const earlier = Boolean(runRow && runRow.run?.id !== runRoute?.[1]);
  const run = runRow && (earlier ? { ...runRow, run: runRow.earlierRuns?.find((item) => item.id === runRoute?.[1]), agentControls: undefined } : runRow);
  const agent = run?.run?.agents?.find((item) => item.role === runRoute?.[2]);
  const task = state.tasks.find((item) => path === `/tasks/${item.id}` || run && item.id === (run.parentId ?? run.id));
  const setup = path === '/setup' || (!state.enrolled && path === '/');
  const settings = path === '/settings' || path === '/settings/execution';
  const active = assigned.filter((row) => row.agentControls?.slot !== false && ['running', 'waiting-for-design', 'waiting-for-check', 'stopping'].includes(row.status)).length;
  const isRuns = path === '/workflows';
  const isEvidence = path === '/evidence';
  const title = task?.title ?? (setup ? 'Setup' : settings ? 'Settings' : isRuns ? 'Workflows' : isEvidence ? 'Evidence' : 'Overview');
  useEffect(() => {
    const update = () => setPath(location.pathname);
    addEventListener('popstate', update);
    return () => removeEventListener('popstate', update);
  }, []);
  useEffect(() => { document.title = `Eregion Software Factory · ${title}`; }, [title]);
  const go: Go = (event, page) => {
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    if (location.pathname !== page) history.pushState(null, '', page);
    setPath(page);
  };
  return <>
    <header className="top project-top"><strong>Eregion Software Factory</strong>
      <nav aria-label="Project pages">{[['/', 'Overview'], ['/workflows', 'Workflows'], ['/evidence', 'Evidence'], ['/settings', 'Settings']].map(([page, label]) =>
        <a key={page} href={page} aria-current={path === page ? 'page' : undefined} onClick={(event) => go(event, page)}>{label}</a>)}</nav>
      <button ref={toggle} aria-expanded={open} aria-controls="project-manager" onClick={() => setOpen(!open)}>Project Manager</button>
    </header>
    <div className={`project-layout${open ? ' with-drawer' : ''}`}>
      <main>
        {connectionError && <p className="error" role="alert">{connectionError}</p>}
        {!settings && !setup && <PermissionSheet access={state.access} tasks={task ? [task] : state.tasks} send={send} disabled={disabled} />}
        {setup ? <Setup api={api} onEnrolled={() => {}} /> : run ? <RunPage row={run} agentId={runRoute?.[2]} earlier={earlier} go={go} send={send} disabled={disabled} />
          : task ? <TaskPage task={task} messages={state.messages} send={send} disabled={disabled} go={go} api={api} /> : settings ? <>
          <p className="eyebrow">SETTINGS / PROJECT</p><h1>Settings</h1>
          <section><h2>Execution and repos</h2>
            <form key={`${state.limit}-${state.routingMode}`} onSubmit={(event) => {
              event.preventDefault(); const data = new FormData(event.currentTarget);
              void send('execution.settings', { limit: Number(data.get('limit')), routingMode: data.get('routingMode') });
            }}>
              <label>Workflow limit <input name="limit" type="number" min={1} max={32} required defaultValue={state.limit ?? 3} /></label>
              <label>Routing mode <select name="routingMode" defaultValue={state.routingMode ?? 'review-first'}>
                <option value="review-first">Review first</option><option value="automatic">Automatic</option>
              </select></label>
              <button disabled={disabled}>Save execution settings</button>
            </form>
            <ul>{state.enrollments?.map((repo) => <li key={repo.path}><code>{repo.path}</code> → <code>{repo.target}</code></li>)}</ul>
            <a href="/setup" onClick={(event) => go(event, '/setup')}>Repository setup</a>
          </section>
          <PermissionSheet access={state.access} tasks={state.tasks} send={send} disabled={disabled} grants />
          <section><h2>Project brief</h2>{state.brief ? <><p>Approved revision {state.brief.revision}</p><pre>{state.brief.text}</pre></> : state.briefDraft ? <>
            <p>The draft is optional and does not block work.</p><pre>{state.briefDraft}</pre><button disabled={disabled} onClick={() => void send('brief.approve')}>Approve brief</button>
          </> : <p>Enrol a repository to draft a brief.</p>}</section>
        </> : (path === '/' || isRuns || isEvidence) ? <>
          <p className="eyebrow">LOCAL ONLY / {state.routingMode === 'automatic' ? 'AUTOMATIC' : 'REVIEW FIRST'}</p>
          <h1>{isRuns ? 'Workflows' : isEvidence ? 'Evidence' : 'Factory floor'}</h1>
          {isRuns || isEvidence ? <Workflows tasks={state.tasks} evidence={isEvidence} go={go} send={send} disabled={disabled} /> : <>
            <ApprovalQueue tasks={state.tasks} go={go} send={send} disabled={disabled} />
            <section><h2>Project execution</h2>
              <p>Active workflows: {active} / {state.limit ?? 3} · <a href="/settings/execution" onClick={(event) => go(event, '/settings/execution')}>Change project limit</a> · <a href="/workflows" onClick={(event) => go(event, '/workflows')}>Open launch queue</a></p>
              <p>{state.enrollments?.length ?? 0} enrolled repos · Assign work in Project Manager chat.</p>
            </section>
            <section><h2>Project tasks</h2>
              {state.tasks.map((item) => <div key={item.id} className="task-row">
                <a href={`/tasks/${item.id}`} onClick={(event) => go(event, `/tasks/${item.id}`)}>#{item.number} · {item.title}</a>
                <span>{item.partial && item.status !== 'done' ? 'Partial merge' : taskStatus[item.status]}</span>
              </div>)}
              {!state.tasks.length && <p>No tasks yet.</p>}
            </section>
          </>}
        </> : <><h1>Task not found</h1><a href="/" onClick={(event) => go(event, '/')}>Back to Overview</a></>}
      </main>
      <ProjectManagerDrawer open={open} close={() => { setOpen(false); toggle.current?.focus(); }} messages={state.messages}
        context={run?.run ? { kind: 'run', id: run.run.id, agent: agent?.role } : task ? { kind: 'task', id: task.id } : undefined}
        contextLabel={agent && run ? `${run.route.repo} workflow · ${agent.role} conversation` : task ? `Task #${task.number} · ${task.title}` : undefined}
        send={send} disabled={disabled || !state.enrolled} go={go} />
    </div>
  </>;
}

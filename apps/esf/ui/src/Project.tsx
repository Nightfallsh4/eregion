import { useEffect, useRef, useState, type CSSProperties } from 'react';
import type { ProjectSnapshot } from '../../src/tasks/manager.js';
import { Setup, type Api } from './Setup.js';
import { TaskPage, taskStatus } from './TaskPage.js';
import { ApprovalQueue, BriefApproval, taskRows } from './ApprovalQueue.js';
import { Workflows } from './Workflows.js';
import { CapabilitySettings } from './CapabilitySettings.js';
import { PermissionSheet } from './PermissionSheet.js';
import { RunPage } from './RunPage.js';
import { ProjectManagerDrawer, type Go, type SendAction } from './ProjectManagerDrawer.js';
import { ConversationSidebar, useSidebarWidth } from './ConversationSidebar.js';

export function Project({ state, api, send, disabled, connectionError }: { state: ProjectSnapshot; api: Api; send: SendAction; disabled: boolean; connectionError: string }) {
  const [path, setPath] = useState(location.pathname);
  const [open, setOpen] = useState(false);
  const toggle = useRef<HTMLButtonElement>(null);
  const sizing = useSidebarWidth();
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
      <button ref={toggle} aria-expanded={open} aria-controls="conversation-sidebar" onClick={() => setOpen(!open)}>Project Manager</button>
    </header>
    <div className={`project-layout${open ? ' with-drawer' : ''}`} style={{ '--drawer-width': `${sizing.width}px` } as CSSProperties}>
      <main>
        {connectionError && <p className="error" role="alert">{connectionError}</p>}
        {!settings && !setup && <PermissionSheet access={state.access} tasks={task ? [task] : state.tasks} send={send} disabled={disabled} />}
        {setup ? <Setup api={api} onEnrolled={() => {}} /> : run ? <RunPage row={run} agentId={runRoute?.[2]} earlier={earlier} go={go} send={send} disabled={disabled} />
          : task ? <TaskPage task={task} messages={state.messages} send={send} disabled={disabled} go={go} api={api} capabilities={state.capabilities?.entries} /> : settings ? <>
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
          <CapabilitySettings registry={state.capabilities ?? { entries: [], roles: [] }} global={state.globalCapabilities ?? []} api={api} send={send} disabled={disabled} />
          <PermissionSheet access={state.access} tasks={state.tasks} send={send} disabled={disabled} grants />
          <section><h2>Project brief</h2>
            {state.brief && <><p>Approved revision {state.brief.revision}</p><pre>{state.brief.text}</pre></>}
            <BriefApproval brief={state.brief} briefDraft={state.briefDraft} send={send} disabled={disabled} />
            {!state.briefDraft && !state.brief && <p>Enrol a repository to draft a brief.</p>}
          </section>
        </> : (path === '/' || isRuns || isEvidence) ? <>
          <p className="eyebrow">LOCAL ONLY / {state.routingMode === 'automatic' ? 'AUTOMATIC' : 'REVIEW FIRST'}</p>
          <h1>{isRuns ? 'Workflows' : isEvidence ? 'Evidence' : 'Factory floor'}</h1>
          {isRuns || isEvidence ? <Workflows tasks={state.tasks} evidence={isEvidence} go={go} send={send} disabled={disabled} /> : <>
            <ApprovalQueue state={state} api={api} go={go} send={send} disabled={disabled} />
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
      <ConversationSidebar open={open} label="Project Manager" sizing={sizing} close={() => { toggle.current?.focus(); setOpen(false); }}>
        <ProjectManagerDrawer open={open} messages={state.messages} registry={state.capabilities}
          context={run?.run ? { kind: 'run', id: run.run.id, agent: agent?.role } : task ? { kind: 'task', id: task.id } : undefined}
          contextLabel={agent && run ? `${run.route.repo} workflow · ${agent.role} conversation` : task ? `Task #${task.number} · ${task.title}` : undefined}
          send={send} disabled={disabled || !state.enrolled} go={go} />
      </ConversationSidebar>
    </div>
  </>;
}

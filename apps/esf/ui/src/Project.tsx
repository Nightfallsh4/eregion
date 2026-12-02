import { useEffect, useRef, useState } from 'react';
import type { ProjectSnapshot } from '../../src/tasks/manager.js';
import { Setup, type Api } from './Setup.js';
import { TaskPage, taskStatus } from './TaskPage.js';
import { ProjectManagerDrawer, type Go, type SendAction } from './ProjectManagerDrawer.js';

export function Project({ state, api, send, disabled, connectionError }: { state: ProjectSnapshot; api: Api; send: SendAction; disabled: boolean; connectionError: string }) {
  const [path, setPath] = useState(location.pathname);
  const [open, setOpen] = useState(false);
  const toggle = useRef<HTMLButtonElement>(null);
  const task = state.tasks.find((item) => path === `/tasks/${item.id}` || (!!item.run && path === `/runs/${item.run.id}`));
  const setup = path === '/setup' || (!state.enrolled && path === '/');
  const settings = path === '/settings';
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
        {setup ? <Setup api={api} onEnrolled={() => {}} /> : task ? <TaskPage task={task} messages={state.messages} send={send} disabled={disabled} /> : settings ? <>
          <p className="eyebrow">SETTINGS / PROJECT</p><h1>Settings</h1>
          <section><h2>Execution and repos</h2><p>Review first · `/b` · One enrolled repository</p><a href="/setup" onClick={(event) => go(event, '/setup')}>Repository setup</a></section>
          <section><h2>Project brief</h2>{state.brief ? <><p>Approved revision {state.brief.revision}</p><pre>{state.brief.text}</pre></> : state.briefDraft ? <>
            <p>The draft is optional and does not block work.</p><pre>{state.briefDraft}</pre><button disabled={disabled} onClick={() => void send('brief.approve')}>Approve brief</button>
          </> : <p>Enrol a repository to draft a brief.</p>}</section>
        </> : (path === '/' || isRuns || isEvidence) ? <>
          <p className="eyebrow">PHASE 2 / REVIEW FIRST / LOCAL ONLY</p>
          <h1>{isRuns ? 'Workflows' : isEvidence ? 'Evidence' : 'Factory floor'}</h1>
          {!state.enrolled ? <p><a href="/setup" onClick={(event) => go(event, '/setup')}>Set up a repository</a> to get started.</p> : <p><code>{state.enrolled.path}</code> → <code>{state.enrolled.target}</code> · Assign a small task in Project Manager chat.</p>}
          <section><h2>{isRuns ? 'Parent tasks and runs' : isEvidence ? 'Verified workflow outputs' : 'Project tasks'}</h2>
            {state.tasks.filter((item) => isRuns ? item.run : isEvidence ? item.run?.phase === 'feature-ready' : true).map((item) => <div key={item.id} className="task-row">
              <a href={`/tasks/${item.id}`} onClick={(event) => go(event, `/tasks/${item.id}`)}>#{item.number} · {item.title}</a>
              <span>{taskStatus[item.status]}{item.run && isRuns ? ` · ${item.run.phase}` : ''}</span>
            </div>)}
            {!state.tasks.length && <p>No tasks yet.</p>}
          </section>
        </> : <><h1>Task not found</h1><a href="/" onClick={(event) => go(event, '/')}>Back to Overview</a></>}
      </main>
      <ProjectManagerDrawer open={open} close={() => { setOpen(false); toggle.current?.focus(); }} messages={state.messages}
        context={task ? { kind: 'task', id: task.id } : undefined} contextLabel={task ? `Task #${task.number} · ${task.title}` : undefined}
        send={send} disabled={disabled || !state.enrolled} go={go} />
    </div>
  </>;
}

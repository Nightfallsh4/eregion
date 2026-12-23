import { useEffect, useRef, useState, type CSSProperties } from 'react';
import type { ProjectSnapshot } from '../../src/tasks/manager.js';
import { defaultAppearance, palettes } from '../../src/project/appearance.js';
import { Setup, type Api } from './Setup.js';
import { TaskPage } from './TaskPage.js';
import { ApprovalQueue, BriefApproval, taskRows } from './ApprovalQueue.js';
import { Workflows } from './Workflows.js';
import { CapabilitySettings } from './CapabilitySettings.js';
import { PermissionSheet } from './PermissionSheet.js';
import { ReviewPage } from './ReviewPage.js';
import { RunPage } from './RunPage.js';
import { ProjectManagerDrawer, type Go, type SendAction } from './ProjectManagerDrawer.js';
import { ConversationSidebar } from './ConversationSidebar.js';
import { useDrawerResize } from './useDrawerResize.js';
import { FactoryFloor, type FloorFeedback } from './FactoryFloor.js';
import { AppearanceSettings, paletteStyle } from './AppearanceSettings.js';

const pageIcon = {
  '/': 'M3 3h4v4H3z M9 3h4v4H9z M3 9h4v4H3z M9 9h4v4H9z',
  '/workflows': 'M3 3h3v3H3z M10 10h3v3h-3z M4.5 6v5.5H10 M10 3h3m-1.5-1.5v3',
  '/evidence': 'M4 2.5h5l3 3V13.5H4z M9 2.5v3h3 M6 9l1.5 1.5L10 8',
  '/settings': 'M3 4h10M3 8h10M3 12h10 M6 2.5v3m4 1v3m-4 1v3',
};

const decisions: Record<string, [string, string, string]> = {
  'route.resolve': ['Routing approved', 'Routing rejected', 'Routing updated'], 'route.revise': ['', '', 'Routing revision requested'],
  'design.resolve': ['Design approved', 'Design rejected', 'Design decision saved'], 'decision.resolve': ['Checks approved', 'Checks rejected', 'Check decision saved'],
  'access.resolve': ['Permission approved', 'Permission rejected', 'Permission decision saved'],
  'capability.resolve': ['Capability approved', 'Capability rejected', 'Capability decision saved'],
  'task.control': ['', '', 'Task control accepted'], 'landing.npm-test': ['Repository checks approved', '', 'Repository checks approved'],
  'appearance.settings': ['', '', 'Project settings saved'],
};

export function Project({ state, api, send: sendAction, disabled, connectionError, catchup = false }: { state: ProjectSnapshot; api: Api; send: SendAction; disabled: boolean; connectionError: string; catchup?: boolean }) {
  const [path, setPath] = useState(location.pathname);
  const [open, setOpen] = useState(false);
  const [feedback, setFeedback] = useState<FloorFeedback>();
  const [effects, setEffects] = useState(new Map<string, number>());
  const [navHeight, setNavHeight] = useState(64);
  const toggle = useRef<HTMLButtonElement>(null);
  const header = useRef<HTMLElement>(null);
  const sizing = useDrawerResize();
  const appearance = state.appearance ?? defaultAppearance;
  const palette = appearance.theme === 'Custom' ? appearance.custom : palettes[appearance.theme];
  const runRoute = /^\/runs\/([\w-]+)(?:\/agents\/([\w-]+))?$/.exec(path);
  const approvalId = /^\/approvals\/([\w-]+)$/.exec(path)?.[1];
  const reviewId = /^\/reviews\/([\w-]+)$/.exec(path)?.[1];
  const assigned = state.tasks.flatMap(taskRows);
  const runRow = runRoute && assigned.find((row) => row.run?.id === runRoute[1] || row.earlierRuns?.some((run) => run.id === runRoute[1]));
  const earlier = Boolean(runRow && runRow.run?.id !== runRoute?.[1]);
  const run = runRow && (earlier ? { ...runRow, run: runRow.earlierRuns?.find((item) => item.id === runRoute?.[1]), agentControls: undefined } : runRow);
  const agent = run?.run?.agents?.find((item) => item.role === runRoute?.[2]);
  const access = approvalId ? state.access?.requests.find((request) => request.id === approvalId) : undefined;
  const capability = approvalId ? state.capabilities?.entries.find(({ id }) => id === approvalId) : undefined;
  const approvalRow = approvalId ? assigned.find((row) => row.id === approvalId || row.run?.id === approvalId) : undefined;
  const task = state.tasks.find((item) => path === `/tasks/${item.id}` || run && item.id === (run.parentId ?? run.id) ||
    reviewId && (item.activeReview?.id === reviewId || item.reviews?.some(({ id }) => id === reviewId)) ||
    approvalId && (item.id === (approvalRow?.parentId ?? approvalRow?.id) || item.id === access?.request.task));
  const setup = path === '/setup' || (!state.enrolled && !state.tasks.length && path === '/');
  const settings = path === '/settings' || path.startsWith('/settings/') || !!capability;
  const isRuns = path === '/workflows';
  const isEvidence = path === '/evidence';
  const overview = path === '/';
  const completionId = !run && !reviewId && !approvalId && task?.status === 'done' && task.completionViewedAt === undefined ? task.id : undefined;
  const title = approvalId ? 'Approval' : reviewId ? 'Integration review' : run ? (agent ? `${agent.role} conversation` : `${run.route.repo} workflow`) :
    task?.title ?? (setup ? 'Setup' : settings ? 'Settings' : isRuns ? 'Workflows' : isEvidence ? 'Evidence' : 'Overview');
  useEffect(() => {
    const update = () => { setPath(location.pathname); setFeedback(undefined); };
    addEventListener('popstate', update);
    return () => removeEventListener('popstate', update);
  }, []);
  useEffect(() => { document.title = `${appearance.title} · ${title}`; }, [title, appearance.title]);
  useEffect(() => {
    const element = header.current;
    if (!element) return;
    const observer = new ResizeObserver(() => setNavHeight(element.getBoundingClientRect().height));
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  const previous = useRef(new Map<string, string>());
  useEffect(() => {
    const next = new Map(state.tasks.map((item) => [item.id, `${item.status}|${taskRows(item).map((row) => `${row.status}:${row.run?.phase}:${row.run?.activity?.phase}`).join('|')}`]));
    const changed = [...next].filter(([id, value]) => previous.current.has(id) && previous.current.get(id) !== value);
    previous.current = next;
    if (catchup || connectionError || !changed.length) return;
    setEffects((last) => new Map([...last, ...changed.map(([id]) => [id, state.cursor] as const)]));
  }, [state.cursor, state.tasks, catchup, connectionError]);
  useEffect(() => {
    const summary = document.getElementById('completion');
    if (summary && location.hash === '#completion') summary.scrollIntoView({ block: 'start' });
  }, [path, task?.status]);
  useEffect(() => {
    if (!completionId || connectionError) return;
    const summary = document.getElementById('completion');
    if (!summary) return;
    let seen = false;
    let intersecting = false;
    const viewed = () => {
      if (!intersecting || seen || document.visibilityState !== 'visible') return;
      seen = true;
      void api('actions', { requestId: `completion-view-${completionId}`, kind: 'completion.viewed', input: { id: completionId } }).catch(() => { seen = false; });
    };
    const observer = new IntersectionObserver(([entry]) => { intersecting = entry.isIntersecting; viewed(); }, { threshold: 0.01 });
    observer.observe(summary);
    document.addEventListener('visibilitychange', viewed);
    return () => { observer.disconnect(); document.removeEventListener('visibilitychange', viewed); };
  }, [api, completionId, connectionError]);
  const go: Go = (event, page) => {
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    if (location.pathname !== page) {
      history.pushState(null, '', page); setFeedback(undefined);
      window.scrollTo(0, 0);
    }
    setPath(page);
  };
  const send: SendAction = async (kind, input) => {
    const ok = await sendAction(kind, input);
    const labels = decisions[kind];
    if (ok && labels) {
      const action = input as { id?: string; choice?: string } | undefined;
      const id = action?.id;
      const row = id && assigned.find((item) => item.id === id || item.run?.id === id);
      const choice = action?.choice;
      const tone = choice === 'reject' ? 'rejected' : choice ? 'accepted' : 'changed';
      setFeedback({ tone, text: labels[tone === 'rejected' ? 1 : tone === 'accepted' ? 0 : 2] || labels[2],
        taskId: row ? row.parentId ?? row.id : state.access?.requests.find((item) => item.id === id)?.request.task });
    }
    return ok;
  };
  const closeDrawer = () => { toggle.current?.focus(); setOpen(false); };
  return <div className="project-shell" style={{ ...paletteStyle(palette), '--nav-height': `${navHeight}px`, '--drawer-width': `${sizing.width}px` } as CSSProperties}>
    <a className="skip-link" href="#main-content">Skip to content</a>
    <header ref={header} className="top project-top">
      <strong className="project-brand"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 20V9l6 3V6l6 3V3l6 3v14H3Zm4-3h2m3 0h2m3 0h2" /></svg>{appearance.title}</strong>
      <nav aria-label="Project pages"><span className="nav-label" aria-hidden="true">Workspace</span>
        {([['/', 'Overview', !settings && !setup && (overview || !!task && !run && !reviewId || !!approvalId)], ['/workflows', 'Workflows', isRuns || !!run],
          ['/evidence', 'Evidence', isEvidence || !!reviewId], ['/settings', 'Settings', settings || setup]] as const).map(([page, label, current]) =>
          <a key={page} href={page} aria-current={current ? 'page' : undefined} onClick={(event) => go(event, page)}>
            <svg viewBox="0 0 16 16" aria-hidden="true"><path d={pageIcon[page]} /></svg>{label}
          </a>)}
      </nav>
      <button className="manager-toggle secondary" ref={toggle} aria-expanded={open} aria-controls="conversation-sidebar" onKeyDown={(event) => { if (event.key === 'Escape' && open) closeDrawer(); }}
        onClick={() => setOpen(!open)}><svg viewBox="0 0 16 16" aria-hidden="true"><path d="M2.5 3h11v8H7l-3 2.5V11H2.5z M5 6h6m-6 2.5h4" /></svg>Project Manager</button>
    </header>
    <div className={`project-layout${open ? ' with-drawer' : ''}${sizing.dragging ? ' resizing' : ''}`}>
      <main id="main-content" tabIndex={-1}>
        {connectionError && <p className="error reconnecting" role="alert">{connectionError}</p>}
        <div role={overview || approvalId ? 'status' : undefined} aria-live="polite" className={feedback ? 'decision-feedback' : 'sr-only'} data-tone={feedback?.tone}>{feedback?.text}</div>
        {!settings && !setup && <PermissionSheet access={approvalId && state.access ? { ...state.access, requests: access ? [access] : [] } : state.access}
          tasks={task ? [task] : state.tasks} send={send} disabled={disabled} />}
        {setup ? <><Setup api={api} onEnrolled={() => {}} />
          <AppearanceSettings key={JSON.stringify(appearance)} appearance={appearance} send={send} disabled={disabled} /></>
          : run ? <RunPage row={run} agentId={runRoute?.[2]} earlier={earlier} go={go} send={send} disabled={disabled} />
          : reviewId && task ? <article><p className="eyebrow"><a href={`/tasks/${task.id}`} onClick={(event) => go(event, `/tasks/${task.id}`)}>Task #{task.number} · {task.title}</a></p>
            <ReviewPage task={task} api={api} disabled={disabled} reviewId={reviewId} /></article>
          : task && !approvalId ? <TaskPage key={task.id} task={task} messages={state.messages} send={send} disabled={disabled} go={go} api={api} capabilities={state.capabilities?.entries} />
          : settings ? <>
          <h1>Settings</h1>
          <AppearanceSettings key={JSON.stringify(appearance)} appearance={appearance} send={send} disabled={disabled} />
          <section id="execution"><h2>Execution and repos</h2>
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
        </> : approvalId ? <>
          <h1>Operator approval</h1>
          {task && <p><a href={`/tasks/${task.id}`} onClick={(event) => go(event, `/tasks/${task.id}`)}>Task #{task.number} · {task.title}</a></p>}
          {!access && <ApprovalQueue state={state} api={api} go={go} send={send} disabled={disabled} focusApproval={approvalId} />}
          <p>Resolved requests do not require another response. <a href="/" onClick={(event) => go(event, '/')}>Back to Factory Floor</a></p>
        </> : overview ? <FactoryFloor {...{ state, api, send, go, disabled, feedback, effects }} />
          : isRuns || isEvidence ? <><h1>{isRuns ? 'Workflows' : 'Evidence'}</h1>
            <Workflows tasks={state.tasks} evidence={isEvidence} go={go} send={send} disabled={disabled} />
            {isEvidence && <section><h2>Integration reviews</h2>{state.tasks.flatMap((item) => (item.reviews ?? []).map((review) =>
              <div className="task-row" key={review.id}><a href={`/reviews/${review.id}`} onClick={(event) => go(event, `/reviews/${review.id}`)}>Task #{item.number} · {item.title}</a>
                <span>{review.verdict}{review.previewExpired ? ' · Preview no longer available' : ''}</span></div>))}</section>}
          </> : <><h1>Resource not found</h1><a href="/" onClick={(event) => go(event, '/')}>Back to Overview</a></>}
      </main>
      <ConversationSidebar open={open} label="Project Manager" sizing={sizing} close={closeDrawer}>
        <ProjectManagerDrawer open={open} messages={state.conversation ?? state.messages} questions={state.questions ?? []} generation={state.generation ?? 0} responding={state.responding === true} registry={state.capabilities}
          context={run?.run ? { kind: 'run', id: run.run.id, agent: agent?.role } : task ? { kind: 'task', id: task.id } : undefined}
          contextLabel={run ? `${run.route.repo} workflow${agent ? ` · ${agent.role} conversation` : ''} · Task #${run.number}` : task ? `Task #${task.number} · ${task.title}` : undefined}
          send={send} disabled={disabled || !state.enrolled} go={go} />
      </ConversationSidebar>
    </div>
  </div>;
}
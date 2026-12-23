import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { fixtureRequest, type Choice, type DecisionAction, type Snapshot } from '../../src/contracts.js';
import { DemoRun } from './DemoRun.js';
import { followEvents } from './events.js';
import { Project } from './Project.js';

const pairingKey = 'eregion-esf-pairing-verifier';
async function api<T>(path: string, body?: unknown, csrf?: string): Promise<T> {
  const response = await fetch(`/api/v1/${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...(csrf ? { 'X-ESF-CSRF': csrf } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error ?? 'Dashboard request failed');
  return data;
}

export function App() {
  const [state, setState] = useState<{ snapshot: Snapshot; csrf: string; mode: 'fixture' | 'project' }>();
  const csrf = state?.csrf;
  const projectApi = useCallback(<T,>(path: string, body?: unknown) => api<T>(path, body, csrf), [csrf]);
  const [draft, setDraft] = useState('');
  const [error, setError] = useState('');
  const [sending, setSending] = useState(false);
  const [connected, setConnected] = useState(false);
  const [catchup, setCatchup] = useState(false);
  const retry = useRef<{ key: string; id: string }>(null);

  useEffect(() => {
    const stream = new AbortController();
    const ticket = /^#[\w-]{43}$/.test(location.hash) ? location.hash.slice(1) : undefined;
    if (ticket) history.replaceState(null, '', location.pathname);
    void (async () => {
      let csrf = localStorage.getItem(pairingKey);
      if (ticket) {
        ({ csrf } = await api<{ csrf: string }>('pair', { ticket }));
        localStorage.setItem(pairingKey, csrf);
      }
      if (!csrf) throw new Error('Open the pairing link printed by the launcher');
      const { snapshot, mode } = await api<{ snapshot: Snapshot; mode: 'fixture' | 'project' }>('snapshot', undefined, csrf);
      if (stream.signal.aborted) return;
      setState({ csrf, snapshot, mode });
      let reconnecting = false;
      await followEvents({ csrf, cursor: snapshot.cursor, signal: stream.signal, reportConnection(connected) {
        if (!connected) reconnecting = true;
        setConnected(connected);
      }, receive(next, reset) {
          setCatchup(reconnecting);
          reconnecting = false;
          setState((previous) => previous && (reset || next.cursor >= previous.snapshot.cursor) ? { ...previous, snapshot: next } : previous);
        },
      });
    })().catch((err: Error) => { if (!stream.signal.aborted) setError(err.message); });
    return () => { stream.abort(); };
  }, []);

  async function sendAction(kind: string, input?: unknown) {
    if (!state || sending || !connected) return false;
    const key = JSON.stringify({ kind, input });
    if (retry.current?.key !== key) retry.current = { key, id: crypto.randomUUID() };
    setSending(true);
    setError('');
    try {
      await api('actions', { requestId: retry.current.id, kind, input }, state.csrf);
      retry.current = null;
      const current = await api<{ snapshot: Snapshot }>('snapshot', undefined, state.csrf);
      setState((previous) => previous && previous.snapshot.cursor > current.snapshot.cursor ? previous : { ...current, csrf: state.csrf, mode: state.mode });
      return true;
    } catch (err) { setError((err as Error).message); return false; }
    finally { setSending(false); }
  }
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (draft.trim() && await sendAction('chat.submit', { text: draft })) setDraft('');
  }
  function decide(kind: DecisionAction['kind'], id: string, choice: Choice) {
    void sendAction(kind, { id, choice });
  }

  if (state?.mode === 'project' && state.snapshot.project) return <Project state={state.snapshot.project}
    api={projectApi} send={sendAction} disabled={!connected || sending} catchup={catchup}
    connectionError={error || (!connected ? 'Reconnecting. No task actions can be accepted while offline.' : '')} />;

  if (!state) return <main><h1>Eregion Software Factory</h1>{error ? <p role="alert" className="error">{error}</p> : <p role="status">Connecting to ESF…</p>}</main>;

  return <>
    <header className="top"><strong>Eregion Software Factory</strong><span className="badge">Phase 1 · Local only</span></header>
    <main>
      <p className="eyebrow">Disposable fixture</p>
      <h1>Factory floor</h1>
      <p>One disposable repository. Feature branch only; nothing lands on <code>dev</code>.</p>
      {error && <p className="error" role="alert">{error}</p>}
      {state ? <>
        {!connected && <p className="reconnecting" role="status">Reconnecting to the fixture service. No decision is accepted while offline.</p>}
        {state.snapshot.task && <DemoRun task={state.snapshot.task} disabled={!connected || sending} decide={decide} />}
        <section aria-labelledby="manager">
          <h2 id="manager">Project Manager</h2>
          <ol className="chat-history" aria-label="Chat history">{state.snapshot.messages.map((message) => <li key={message.id}>{message.text}</li>)}</ol>
          {state.snapshot.task ? <p>This demo accepts one task per fixture.</p> : <form onSubmit={submit}>
            <p id="sample">Try: <q>{fixtureRequest}</q></p>
            <label htmlFor="message">Message</label>
            <textarea id="message" aria-describedby="sample" value={draft} onChange={(event) => setDraft(event.currentTarget.value)} required maxLength={2000} />
            <button disabled={!connected || sending || !draft.trim()}>Send</button>
          </form>}
        </section>
      </> : !error && <p role="status">Connecting to ESF…</p>}
    </main>
  </>;
}

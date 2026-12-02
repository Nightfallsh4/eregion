import { useEffect, useRef, useState, type FormEvent } from 'react';
import { fixtureRequest, type Action, type Choice, type DecisionAction, type Snapshot } from '../../src/contracts.js';
import { DemoRun } from './DemoRun.js';

async function api<T>(path: string, body?: unknown, csrf?: string): Promise<T> {
  const response = await fetch(`/api/v1/${path}`, body === undefined ? undefined : {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...(csrf ? { 'X-ESF-CSRF': csrf } : {}) },
    body: JSON.stringify(body),
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error ?? 'Dashboard request failed');
  return data;
}

export function App() {
  const [state, setState] = useState<{ snapshot: Snapshot; csrf: string }>();
  const [draft, setDraft] = useState('');
  const [error, setError] = useState('');
  const [sending, setSending] = useState(false);
  const [connected, setConnected] = useState(false);
  const retry = useRef<{ key: string; id: string }>(null);

  useEffect(() => {
    let disposed = false;
    let events: EventSource | undefined;
    const ticket = location.hash.slice(1);
    if (ticket) history.replaceState(null, '', location.pathname);
    void (async () => {
      if (ticket) await api('pair', { ticket });
      const initial = await api<{ snapshot: Snapshot; csrf: string }>('snapshot');
      if (disposed) return;
      setState(initial);
      events = new EventSource('/api/v1/events');
      events.onopen = () => setConnected(true);
      events.onerror = () => setConnected(false);
      const receive = (event: MessageEvent<string>) => {
        const snapshot = JSON.parse(event.data) as Snapshot;
        setState((previous) => previous && snapshot.cursor >= previous.snapshot.cursor ? { ...previous, snapshot } : previous);
      };
      events.addEventListener('snapshot', receive as EventListener);
      events.addEventListener('reset', receive as EventListener);
    })().catch((err: Error) => { if (!disposed) setError(err.message); });
    return () => { disposed = true; events?.close(); };
  }, []);

  async function sendAction(kind: Action['kind'], input: Action['input']) {
    if (!state || sending || !connected) return false;
    const key = JSON.stringify({ kind, input });
    if (retry.current?.key !== key) retry.current = { key, id: crypto.randomUUID() };
    setSending(true);
    setError('');
    try {
      await api('actions', { requestId: retry.current.id, kind, input }, state.csrf);
      retry.current = null;
      const current = await api<{ snapshot: Snapshot; csrf: string }>('snapshot');
      setState((previous) => previous && previous.snapshot.cursor > current.snapshot.cursor ? previous : current);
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

  return <>
    <header className="top"><strong>Eregion Software Factory</strong><span className="badge">Phase 1 · Local only</span></header>
    <main>
      <p className="eyebrow">DISPOSABLE FIXTURE / DEV</p>
      <h1>Factory floor</h1>
      <p>One disposable repository. Feature branch only; nothing lands on <code>dev</code>.</p>
      {error && <p className="error" role="alert">{error}</p>}
      {state ? <>
        {!connected && <p className="reconnecting" role="status">Reconnecting to the fixture service. No decision is accepted while offline.</p>}
        {state.snapshot.task && <DemoRun task={state.snapshot.task} disabled={!connected || sending} decide={decide} />}
        <section aria-labelledby="manager">
          <h2 id="manager">Project Manager</h2>
          <ol aria-label="Chat history">{state.snapshot.messages.map((message) => <li key={message.id}>{message.text}</li>)}</ol>
          {state.snapshot.task ? <p>This demo accepts one task per fixture.</p> : <form onSubmit={submit}>
            <p id="sample">Try: <q>{fixtureRequest}</q></p>
            <label htmlFor="message">Message</label>
            <textarea id="message" aria-describedby="sample" value={draft} onChange={(event) => setDraft(event.currentTarget.value)} required maxLength={2000} />
            <button disabled={!connected || sending || !draft.trim()}>Send</button>
          </form>}
        </section>
      </> : !error && <p role="status">Connecting to the fixture service…</p>}
    </main>
  </>;
}

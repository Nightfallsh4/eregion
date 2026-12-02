import { useEffect, useState, type FormEvent } from 'react';
import type { Action, Snapshot } from '../../src/contracts.js';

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
  async function refresh() { setState(await api('snapshot')); }

  useEffect(() => {
    const ticket = location.hash.slice(1);
    if (ticket) history.replaceState(null, '', location.pathname);
    void (async () => {
      if (ticket) await api('pair', { ticket });
      await refresh();
    })().catch((err: Error) => setError(err.message));
  }, []);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!state || !draft.trim() || sending) return;
    setSending(true);
    setError('');
    try {
      const action: Action = { requestId: crypto.randomUUID(), kind: 'chat.submit', input: { text: draft } };
      await api('actions', action, state.csrf);
      setDraft('');
      await refresh();
    } catch (err) { setError((err as Error).message); }
    finally { setSending(false); }
  }

  return <>
    <header className="top"><strong>Eregion Software Factory</strong><span className="badge">Phase 1 · Local only</span></header>
    <main>
      <p className="eyebrow">DISPOSABLE FIXTURE / DEV</p>
      <h1>Factory floor</h1>
      <p>One disposable repository. Feature branch only; nothing lands on <code>dev</code>.</p>
      {error && <p className="error" role="alert">{error}</p>}
      {state ? <section aria-labelledby="manager">
        <h2 id="manager">Project Manager</h2>
        <ol aria-label="Chat history">{state.snapshot.messages.map((message) => <li key={message.id}>{message.text}</li>)}</ol>
        <form onSubmit={submit}>
          <label htmlFor="message">Message</label>
          <textarea id="message" value={draft} onChange={(event) => setDraft(event.currentTarget.value)} required maxLength={2000} />
          <button disabled={sending || !draft.trim()}>Send</button>
        </form>
      </section> : !error && <p role="status">Connecting to the fixture service…</p>}
    </main>
  </>;
}

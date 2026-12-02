import { useState, type FormEvent, type MouseEvent } from 'react';
import type { ProjectMessage, ResourceRef } from '../../src/tasks/manager.js';

export type SendAction = (kind: string, input?: unknown) => Promise<boolean>;
export type Go = (event: MouseEvent<HTMLAnchorElement>, path: string) => void;

export function ProjectManagerDrawer({ open, close, messages, context, contextLabel, send, disabled, go }: {
  open: boolean; close: () => void; messages: ProjectMessage[]; context?: ResourceRef; contextLabel?: string;
  send: SendAction; disabled: boolean; go: Go;
}) {
  const [draft, setDraft] = useState('');
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (draft.trim() && await send('chat.submit', { text: draft, context })) setDraft('');
  }
  return <aside id="project-manager" className="manager-drawer" hidden={!open} aria-labelledby="project-manager-title" onKeyDown={(event) => { if (event.key === 'Escape') close(); }}>
    <div className="drawer-heading"><h2 id="project-manager-title">Project Manager</h2><button className="secondary" onClick={close}>Close</button></div>
    <ol className="chat-history" aria-label="Project conversation">
      {messages.map((message) => <li key={message.id}>
        <small>{message.role === 'operator' ? 'You' : 'Project Manager'}</small><p>{message.text}</p>
        {message.taskId && <a href={`/tasks/${message.taskId}`} onClick={(event) => go(event, `/tasks/${message.taskId}`)}>Open task</a>}
      </li>)}
    </ol>
    <form onSubmit={submit}>
      <p className="eyebrow" id="message-context">{contextLabel ? `Viewing: ${contextLabel}` : 'Viewing: Project'}</p>
      <label htmlFor="project-message">Message</label>
      <textarea id="project-message" aria-describedby="message-context" required maxLength={2000} value={draft} onChange={(event) => setDraft(event.target.value)} />
      <button disabled={disabled || !draft.trim()}>Send</button>
    </form>
  </aside>;
}

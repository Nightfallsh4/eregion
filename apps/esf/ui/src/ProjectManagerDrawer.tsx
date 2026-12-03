import { useLayoutEffect, useRef, useState, type FormEvent, type MouseEvent } from 'react';
import type { ProjectMessage, ResourceRef } from '../../src/tasks/manager.js';
import { useConversationView } from './ConversationSidebar.js';

export type SendAction = (kind: string, input?: unknown) => Promise<boolean>;
export type Go = (event: MouseEvent<HTMLAnchorElement>, path: string) => void;

export function ProjectManagerDrawer({ open, messages, context, contextLabel, send, disabled, go }: {
  open: boolean; messages: ProjectMessage[]; context?: ResourceRef; contextLabel?: string;
  send: SendAction; disabled: boolean; go: Go;
}) {
  const [draft, setDraft] = useState('');
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!disabled && draft.trim() && await send('chat.submit', { text: draft, context })) setDraft('');
  }
  const view = useConversationView('manager');
  const visible = messages.slice(messages.findIndex(({ id }) => id === view.boundary) + 1);
  const history = useRef<HTMLOListElement>(null);
  const [following, setFollowing] = useState(true);
  const lastId = visible.at(-1)?.id;
  useLayoutEffect(() => {
    const list = history.current;
    if (open && following && list) list.scrollTop = list.scrollHeight;
  }, [open, following, lastId, view.boundary]);
  return <div className="conversation-pane" hidden={!open}>
    <div className="actions conversation-history-tools">
      <button className="secondary" disabled={!visible.length} onClick={() => view.clear(messages.at(-1)!.id)}>Clear conversation</button>
      {view.boundary && <button className="secondary" onClick={view.restore}>Restore history</button>}
    </div>
    {view.boundary && <p className="conversation-hint">Earlier messages are hidden in this browser. Task history is unchanged.</p>}
    <ol ref={history} className="chat-history" aria-label="Project conversation" onScroll={(event) => {
      const list = event.currentTarget;
      if (open) setFollowing(list.scrollHeight - list.clientHeight - list.scrollTop < 24);
    }}>
      {visible.map((message) => <li key={message.id}>
        <small>{message.role === 'operator' ? 'You' : 'Project Manager'}</small><p>{message.text}</p>
        {message.taskId && <a href={`/tasks/${message.taskId}`} onClick={(event) => go(event, `/tasks/${message.taskId}`)}>Open task</a>}
      </li>)}
    </ol>
    {!following && <button className="secondary" onClick={() => setFollowing(true)}>Jump to latest</button>}
    <form onSubmit={submit}>
      <p className="eyebrow" id="message-context">{contextLabel ? `Viewing: ${contextLabel}` : 'Viewing: Project'}</p>
      <label htmlFor="project-message">Message</label>
      <textarea id="project-message" aria-describedby="message-context message-shortcuts" required maxLength={2000} value={draft}
        onChange={(event) => setDraft(event.target.value)} onKeyDown={(event) => {
          if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing) return;
          event.preventDefault();
          if (!event.repeat && !disabled && draft.trim()) event.currentTarget.form?.requestSubmit();
        }} />
      <small id="message-shortcuts">Enter to send · Shift+Enter for a new line</small>
      <button disabled={disabled || !draft.trim()}>Send</button>
    </form>
  </div>;
}

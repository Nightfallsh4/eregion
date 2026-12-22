import { useLayoutEffect, useRef, useState, type FormEvent, type MouseEvent } from 'react';
import type { ProjectMessage, ResourceRef } from '../../src/tasks/manager.js';
import { CapabilityCard } from './CapabilitySettings.js';
import type { CapabilityRegistry } from '../../src/project/capabilities.js';
import { useConversationView } from './ConversationSidebar.js';

export type SendAction = (kind: string, input?: unknown) => Promise<boolean>;
export type Go = (event: MouseEvent<HTMLAnchorElement>, path: string) => void;

export function ProjectManagerDrawer({ open, messages, context, contextLabel, send, disabled, go, registry }: {
  open: boolean; messages: ProjectMessage[]; context?: ResourceRef; contextLabel?: string;
  send: SendAction; disabled: boolean; go: Go; registry?: CapabilityRegistry;
}) {
  const [draft, setDraft] = useState('');
  const [selectedQuestion, setSelectedQuestion] = useState<string>();
  const [skippedQuestion, setSkippedQuestion] = useState<string>();
  const composer = useRef<HTMLTextAreaElement>(null);
  const view = useConversationView('manager');
  const visible = messages.slice(messages.findIndex(({ id }) => id === view.boundary) + 1);
  const latest = visible.at(-1);
  const autoAnswer = latest?.awaitingAnswer && latest.id !== skippedQuestion &&
    (!context || latest.context?.kind === context.kind && latest.context.id === context.id) ? latest : undefined;
  const question = selectedQuestion ? messages.find((message) => message.id === selectedQuestion && message.awaitingAnswer) : autoAnswer;
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!disabled && draft.trim() && await send('chat.submit', { text: draft, context, answerTo: question?.id })) {
      setDraft('');
      setSelectedQuestion(undefined);
    }
  }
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
      {visible.map((message) => {
        const entry = registry?.entries.find((c) => c.id === message.capabilityId);
        return <li key={message.id}>
        <small>{message.role === 'operator' ? 'You' : 'Project Manager'}</small><p>{message.text}</p>
        {message.awaitingAnswer && <button type="button" className="secondary" disabled={disabled} onClick={() => {
          setSelectedQuestion(message.id); composer.current?.focus();
        }}>Reply to this question</button>}
        {message.taskId && <a href={`/tasks/${message.taskId}`} onClick={(event) => go(event, `/tasks/${message.taskId}`)}>Open task</a>}
        {entry && registry && <CapabilityCard {...{ entry, registry, send, disabled }} />}
      </li>; })}
    </ol>
    {!following && <button className="secondary" onClick={() => setFollowing(true)}>Jump to latest</button>}
    <form onSubmit={submit}>
      <p className="eyebrow" id="message-context">{contextLabel ? `Viewing: ${contextLabel}` : 'Viewing: Project'}</p>
      {question && <div id="message-question" className="conversation-hint">
        <p>Replying to: {question.text}</p>
        <button type="button" className="secondary" onClick={() => {
          setSelectedQuestion(undefined); setSkippedQuestion(latest?.id); composer.current?.focus();
        }}>Send a new message instead</button>
      </div>}
      <label htmlFor="project-message">Message</label>
      <textarea ref={composer} id="project-message" aria-describedby={`message-context message-shortcuts${question ? ' message-question' : ''}`} required maxLength={2000} value={draft}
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

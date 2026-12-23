import { useLayoutEffect, useRef, useState, type FormEvent, type MouseEvent } from 'react';
import type { ProjectMessage, ResourceRef } from '../../src/tasks/manager.js';
import { CapabilityCard } from './CapabilitySettings.js';
import type { CapabilityRegistry } from '../../src/project/capabilities.js';

export type SendAction = (kind: string, input?: unknown) => Promise<boolean>;
export type Go = (event: MouseEvent<HTMLAnchorElement>, path: string) => void;

export function ProjectManagerDrawer({ open, messages, questions, generation, responding, context, contextLabel, send, disabled, go, registry }: {
  open: boolean; messages: ProjectMessage[]; questions: ProjectMessage[]; generation: number; responding: boolean; context?: ResourceRef; contextLabel?: string;
  send: SendAction; disabled: boolean; go: Go; registry?: CapabilityRegistry;
}) {
  const [draft, setDraft] = useState('');
  const [selectedQuestion, setSelectedQuestion] = useState<string>();
  const [skippedQuestion, setSkippedQuestion] = useState<string>();
  const composer = useRef<HTMLTextAreaElement>(null);
  const latest = messages.findLast((message) => !message.tool);
  useLayoutEffect(() => { setSelectedQuestion(undefined); setSkippedQuestion(undefined); }, [generation]);
  const preservedQuestions = questions.filter(({ id }) => !messages.some((message) => message.id === id));
  const autoAnswer = latest?.awaitingAnswer && latest.id !== skippedQuestion &&
    (!context || latest.context?.kind === context.kind && latest.context.id === context.id) ? latest : undefined;
  const question = selectedQuestion ? questions.find((message) => message.id === selectedQuestion && message.awaitingAnswer) : autoAnswer;
  async function clear() {
    if (disabled || !window.confirm('Clear the Project Manager conversation for all tabs? Tasks, approvals, and pending questions will remain.')) return;
    if (await send('chat.clear', { expectedGeneration: generation })) setDraft('');
  }
  async function interrupt() {
    if (!disabled && responding) await send('chat.interrupt', { expectedGeneration: generation });
  }
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (draft === '/clear') { await clear(); return; }
    if (!disabled && draft.trim() && await send('chat.submit', { text: draft, context, answerTo: question?.id, expectedGeneration: generation })) {
      setDraft('');
      setSelectedQuestion(undefined);
    }
  }
  const history = useRef<HTMLOListElement>(null);
  const [following, setFollowing] = useState(true);
  const last = messages.at(-1);
  useLayoutEffect(() => {
    const list = history.current;
    if (open && following && list) list.scrollTop = list.scrollHeight;
  }, [open, following, last?.id, last?.text, generation]);
  return <div className="conversation-pane">
    <div className="actions conversation-history-tools">
      <button className="secondary" disabled={disabled || !messages.length} onClick={() => void clear()}>Clear conversation</button>
      {responding && <button className="secondary" disabled={disabled} onClick={() => void interrupt()}>Interrupt</button>}
    </div>
    {preservedQuestions.map(({ id, text }) => <p className="conversation-hint" key={id}>
      Pending question: {text} <button type="button" className="secondary" disabled={disabled} onClick={() => { setSelectedQuestion(id); composer.current?.focus(); }}>Reply to this question</button>
    </p>)}
    <ol ref={history} className="chat-history" aria-label="Project conversation" onScroll={(event) => {
      const list = event.currentTarget;
      if (open) setFollowing(list.scrollHeight - list.clientHeight - list.scrollTop < 24);
    }}>
      {messages.map((message) => {
        const entry = registry?.entries.find((c) => c.id === message.capabilityId);
        return <li key={message.id}>
        <small>{message.role === 'operator' ? 'You' : message.alert ? 'Project event' : 'Project Manager'}</small>
        {message.tool ? <details><summary>{message.tool.tool} · {message.tool.state}</summary><p>{message.tool.summary}</p></details> : <p>{message.text}</p>}
        {message.awaitingAnswer && <button type="button" className="secondary" disabled={disabled} onClick={() => {
          setSelectedQuestion(message.id); composer.current?.focus();
        }}>Reply to this question</button>}
        {message.tool?.resource && <a href={`/${message.tool.resource.kind}s/${message.tool.resource.id}`} onClick={(event) => go(event, `/${message.tool!.resource!.kind}s/${message.tool!.resource!.id}`)}>Open {message.tool.resource.kind}</a>}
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
      <small id="message-shortcuts">Enter to send · Shift+Enter for a new line · /clear to reset conversation</small>
      <button disabled={disabled || !draft.trim()}>Send</button>
    </form>
  </div>;
}

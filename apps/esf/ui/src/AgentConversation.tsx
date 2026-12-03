import { useState } from 'react';
import type { AgentControl, AgentView } from '../../src/execution/agent-session.js';
import type { SendAction } from './ProjectManagerDrawer.js';
import { useConversationView } from './ConversationSidebar.js';

export function agentStatus(agent: AgentView, control?: AgentControl) {
  if (agent.state === 'finished') return 'Finished phase';
  if (control?.resumeRequested) return 'Resume requested · waiting for capacity';
  if (control?.pause && agent.state !== 'paused') return 'Pause requested';
  return agent.state === 'paused' ? 'Paused' : 'Working';
}

export function AgentConversation({ agent, control, runId, canControl, disabled, send }: {
  agent: AgentView; control?: AgentControl; runId: string; canControl: boolean; disabled: boolean; send: SendAction;
}) {
  const [instruction, setInstruction] = useState('');
  const action = (action: 'pause' | 'resume' | 'instruct', text?: string) => send('agent.control', { runId, role: agent.role, action, text });
  const paused = agent.state === 'paused' && control?.pause && !control.resumeRequested;
  const view = useConversationView(`${runId}:${agent.role}`);
  const visible = agent.transcript.filter((item) => view.boundary === null || item.at > Number(view.boundary));
  return <div className="agent-pane">
    <div className="actions conversation-history-tools">
      <button className="secondary" disabled={!visible.length} onClick={() => view.clear(String(agent.transcript.at(-1)!.at))}>Clear conversation</button>
      {view.boundary && <button className="secondary" onClick={view.restore}>Restore history</button>}
    </div>
    {view.boundary && <p className="conversation-hint">Earlier entries are hidden in this browser. The run evidence is unchanged.</p>}
    <p role="status">{agentStatus(agent, control)} · {agent.phase}</p>
    {canControl && control?.pause !== true && agent.state === 'working' && <button disabled={disabled} onClick={() => void action('pause')}>Pause agent</button>}
    {canControl && paused && <>
      <form onSubmit={async (event) => { event.preventDefault(); if (await action('instruct', instruction)) setInstruction(''); }}>
        <label>Instruction<textarea value={instruction} onChange={(event) => setInstruction(event.target.value)} maxLength={1000} required /></label>
        <button disabled={disabled || !instruction.trim()}>Send instruction</button>
      </form>
      <p>Sending an instruction does not resume the agent.</p>
      <button disabled={disabled} onClick={() => void action('resume')}>Resume</button>
    </>}
    {control?.instructions?.filter(({ id }) => !agent.delivered.includes(id)).map(({ id, text }) => <p key={id}>Queued instruction: {text}</p>)}
    {!visible.length && <p>{view.boundary ? 'No new messages.' : 'No messages reported yet.'}</p>}
    {visible.length > 0 && !view.boundary && !visible.some(({ kind }) => kind === 'prompt') && <p className="conversation-hint">Older runs may not have captured prompts or handoffs separately.</p>}
    <ol className="chat-history" aria-label={`${agent.role} transcript`}>{visible.map((entry, index) => {
      const [label, ...output] = entry.text.split('\n');
      return <li key={`${entry.at}-${index}`}>
        <small><time dateTime={new Date(entry.at).toISOString()}>{new Date(entry.at).toLocaleTimeString()}</time></small>
        {entry.kind === 'tool' ? <details><summary>{label} · {entry.outcome} · {entry.durationMs ?? 0} ms</summary>
          <pre>{output.join('\n') || 'No output retained for this tool.'}</pre></details>
          : entry.kind === 'prompt' || entry.kind === 'handoff-sent' || entry.kind === 'handoff-received'
            ? <details><summary>{entry.kind === 'prompt' ? 'Prompt given' : entry.kind === 'handoff-sent' ? 'Handoff sent' : 'Handoff received'}{entry.label && ` · ${entry.label}`}</summary>
              <pre>{entry.text}</pre></details>
            : <p><strong>{entry.kind === 'instruction' ? 'Operator instruction: ' : 'Agent reply: '}</strong>{entry.text}</p>}
      </li>;
    })}</ol>
  </div>;
}

import { useState } from 'react';
import type { AgentControl, AgentView } from '../../src/execution/agent-session.js';
import type { SendAction } from './ProjectManagerDrawer.js';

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
  return <section aria-label={`${agent.role} conversation`}>
    <h2>{agent.role} conversation</h2>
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
    {!agent.transcript.length && <p>No messages reported yet.</p>}
    <ol className="chat-history">{agent.transcript.map((entry, index) => {
      const [label, ...output] = entry.text.split('\n');
      return <li key={`${entry.at}-${index}`}>
        <small><time dateTime={new Date(entry.at).toISOString()}>{new Date(entry.at).toLocaleTimeString()}</time></small>
        {entry.kind === 'tool' ? <details><summary>{label} · {entry.outcome} · {entry.durationMs ?? 0} ms</summary>
          <pre>{output.join('\n') || 'No output retained for this tool.'}</pre></details>
          : <p>{entry.kind === 'instruction' && <strong>Operator instruction: </strong>}{entry.text}</p>}
      </li>;
    })}</ol>
  </section>;
}

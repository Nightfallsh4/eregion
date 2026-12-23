import type { ProjectTask } from '../../src/tasks/manager.js';
import { taskLink } from './ApprovalQueue.js';
import type { Go, SendAction } from './ProjectManagerDrawer.js';
import { LandingEvidence, RunEvidence, taskStatus } from './TaskPage.js';
import { workflowLabel } from './CapabilitySettings.js';
import { AgentConversation, agentStatus } from './AgentConversation.js';

export function RunPage({ row, go, send, disabled, agentId, earlier }: { row: ProjectTask; go: Go; send: SendAction; disabled: boolean; agentId?: string; earlier?: boolean }) {
  const parent = taskLink(row);
  const runPath = `/runs/${row.run?.id}`;
  const agent = row.run?.agents?.find(({ role }) => role === agentId);
  const phaseList = [...(row.route.workflow.startsWith('d') ? ['Design'] : []), ...(row.route.workflow === 'b' ? [] : ['Plan']),
    'Build', ...(row.route.workflow.endsWith('t') ? ['Test'] : row.route.workflow.endsWith('r') ? ['Review'] : []), 'Required checks'];
  return <article>
    <p className="eyebrow">Workflow · <a href={parent} onClick={(event) => go(event, parent)}>Task #{row.number} · {row.title}</a></p>
    <h1>{row.route.repo} {workflowLabel(row.route)}</h1>
    <p role="status">{earlier ? 'Earlier run' : row.status === 'done' ? 'Landed' : taskStatus[row.status]}</p>
    {row.blocker && <p className="error">{row.blocker}</p>}
    {agentId ? <>
      <a href={runPath} onClick={(event) => go(event, runPath)}>Back to run</a>
      {agent && row.run ? <section aria-label={`${agent.role} conversation`}>
        <h2>{agent.role} conversation</h2>
        <AgentConversation key={`${row.run.id}:${agent.role}`} agent={agent} control={row.agentControls?.roles[agent.role]}
          runId={row.run.id} canControl={!earlier && !row.manualStop && ['running', 'waiting-for-check'].includes(row.status)} disabled={disabled} send={send} />
      </section> : <p>{row.detailsExpired ? 'Agent transcript expired.' : 'This agent conversation is not available.'}</p>}
    </> : <>
      <section><h2>{row.run?.activity && Date.now() - row.run.activity.at <= 30_000 && !row.terminalAt && !earlier ? 'Happening now' : 'Last reported'}</h2><p>{row.run?.phase} {row.run?.activity ? `· ${row.run.activity.phase}` : ''}</p>
        {!row.route.customWorkflow && <p>Workflow stages: {phaseList.join(' → ')}</p>}
        {!!row.run?.completedPhases.length && <details><summary>Completed checkpoints</summary><ul>{row.run.completedPhases.map((stage) => <li key={stage}><code>{stage}</code></li>)}</ul></details>}
        <RunEvidence task={row} send={send} disabled={disabled || !!earlier} />
      </section>
      {!!row.run?.agents?.length && <section><h2>Agents</h2><ul>{row.run.agents.map((agent) => {
        const path = `${runPath}/agents/${agent.role}`;
        return <li key={agent.role}><a href={path} onClick={(event) => go(event, path)}>{agent.role} conversation</a> · {agentStatus(agent, row.agentControls?.roles[agent.role])}</li>;
      })}</ul></section>}
      <LandingEvidence task={row} />
    </>}
  </article>;
}

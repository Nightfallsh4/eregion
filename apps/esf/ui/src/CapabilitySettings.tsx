import { useState } from 'react';
import type { Capability, CapabilityRegistry, Guidance, LocalImport, ProjectTool } from '../../src/project/capabilities.js';
import type { CustomWorkflowDefinition } from '../../src/project/workflow-schema.js';
import type { ProjectTask } from '../../src/tasks/manager.js';
import type { SendAction } from './ProjectManagerDrawer.js';
import type { Api } from './Setup.js';
import { PhaseGraph } from './PhaseGraph.js';

const roles = ['designer', 'planner', 'builder', 'tester', 'reviewer', 'get-docs'] as const;
type Actions = { send: SendAction; disabled: boolean };
const label = (c: Capability) => `${c.name} · v${c.version}`;
export const workflowLabel = (route: ProjectTask['route']) => route.customWorkflow ? `${route.customWorkflow.name} · v${route.customWorkflow.version}` : `/${route.workflow}`;

export function CapabilityCard({ entry, registry, send, disabled }: Actions & { entry: Capability; registry: CapabilityRegistry }) {
  const missing = entry.kind === 'agent' || entry.kind === 'skill' ? (entry.definition as Guidance | undefined)?.needs.filter((id) =>
    !registry.entries.some((c) => c.id === id && c.status === 'enabled' && (c.kind === 'skill' || entry.kind === 'agent' && c.kind === 'tool'))) ?? [] : [];
  const tool = entry.kind === 'tool' ? entry.definition as ProjectTool : undefined;
  const previous = registry.entries.find((c) => c.id === entry.replaces);
  return <article className="decision" aria-label={`${entry.name} capability`}>
    <h3>{label(entry)} · {entry.kind}</h3><p>{entry.scope === 'global' ? 'Global · read-only' : `${entry.source} · ${entry.status}`}</p>
    {previous && <details><summary>Previous definition: {label(previous)}</summary><pre>{JSON.stringify(previous.definition, null, 2)}</pre></details>}
    {tool && <p>{tool.description} · {tool.role} only · <code>{tool.method} {tool.origin}</code>. Enabling this tool does not grant access.</p>}
    {entry.kind === 'workflow' && entry.definition && <PhaseGraph definition={entry.definition as CustomWorkflowDefinition} />}
    {(entry.kind === 'agent' || entry.kind === 'skill') && entry.definition && <details open={entry.status === 'pending'}>
      <summary>Guidance and dependencies</summary><pre>{(entry.definition as Guidance).text}</pre>
      {(entry.definition as Guidance).needs.map((id) => <p key={id}>Requires {registry.entries.find((c) => c.id === id)?.name ?? id}</p>)}
    </details>}
    {!!missing.length && <p className="error">Missing enabled dependencies: {missing.map((id) => registry.entries.find((c) => c.id === id)?.name ?? id).join(', ')}</p>}
    {entry.status === 'pending' && <div className="actions">
      <button disabled={disabled || !!missing.length} onClick={() => void send('capability.resolve', { id: entry.id, choice: 'approve' })}>Enable {entry.name}</button>
      <button disabled={disabled} onClick={() => void send('capability.resolve', { id: entry.id, choice: 'reject' })}>Reject {entry.name}</button>
    </div>}
  </article>;
}

export function CapabilitySettings({ registry, global, api, send, disabled }: Actions & { registry: CapabilityRegistry; global: Capability[]; api: Api }) {
  const localAgents = registry.entries.filter((c) => c.kind === 'agent' && c.status === 'enabled');
  const all = [...global, ...registry.entries];
  const [preview, setPreview] = useState<LocalImport & { text: string }>();
  const [error, setError] = useState('');
  const [previewing, setPreviewing] = useState(false);
  return <>
    <section><h2>Agents and skills</h2><p>Create project guidance or preview a local Markdown import. A project copy never replaces a global agent.</p>
      <form onSubmit={(event) => { event.preventDefault(); const form = new FormData(event.currentTarget);
        void send('capability.create', { name: form.get('name'), kind: form.get('kind'), text: form.get('text'), needs: form.getAll('needs') }); }}>
        <label>Capability name <input name="name" required pattern="[a-z][a-z0-9-]{0,39}" /></label>
        <label>Kind <select name="kind"><option value="agent">Agent</option><option value="skill">Skill</option></select></label>
        <label>Markdown guidance<textarea name="text" maxLength={7000} required /></label>
        <label>Optional dependencies <select multiple name="needs">{registry.entries.filter((c) => c.status === 'enabled' && ['skill', 'tool'].includes(c.kind))
          .map((c) => <option key={c.id} value={c.id}>{label(c)}</option>)}</select></label>
        <button disabled={disabled}>Create project capability</button>
      </form>
      <form onSubmit={async (event) => {
        event.preventDefault(); const data = new FormData(event.currentTarget); setPreview(undefined); setError(''); setPreviewing(true);
        try { setPreview(await api('capabilities/import', { name: data.get('name'), kind: data.get('kind'), path: data.get('path') })); }
        catch (err) { setError((err as Error).message); } finally { setPreviewing(false); }
      }}>
        <label>Import name <input name="name" required pattern="[a-z][a-z0-9-]{0,39}" /></label>
        <label>Import kind <select name="kind"><option value="skill">Skill</option><option value="agent">Agent</option></select></label>
        <label>Path under .esf/imports <input name="path" required maxLength={180} /></label>
        <button disabled={disabled || previewing}>Preview local import</button>
      </form>
      {error && <p role="alert">{error}</p>}
      {preview && <div className="decision"><h3>Preview: {preview.name}</h3><pre>{preview.text}</pre>
        <button disabled={disabled} onClick={async () => { if (await send('capability.create', preview)) setPreview(undefined); }}>Import this preview</button></div>}
      <form onSubmit={(event) => { event.preventDefault(); const data = new FormData(event.currentTarget);
        void send('capability.copy', { source: data.get('source'), name: data.get('name') }); }}>
        <label>Global agent <select name="source">{global.filter((c) => c.kind === 'agent').map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}</select></label>
        <label>Project copy name <input name="name" required pattern="[a-z][a-z0-9-]{0,39}" /></label>
        <button disabled={disabled || !global.length}>Copy to this project</button>
      </form>
      {all.filter((c) => ['agent', 'skill'].includes(c.kind)).map((entry) => <CapabilityCard key={entry.id} {...{ entry, registry, send, disabled }} />)}
    </section>
    <section><h2>Workflows and roles</h2><p>Ask the Project Manager to propose workflows. Role defaults apply only to future runs.</p>
      <form onSubmit={(event) => { event.preventDefault(); const data = new FormData(event.currentTarget);
        void send('capability.assign', { workflow: data.get('workflow'), role: data.get('role'), agent: data.get('agent') || null }); }}>
        <label>Workflow <select name="workflow">{all.filter((c) => c.kind === 'workflow' && c.status === 'enabled').map((c) => <option key={c.id} value={c.id}>{label(c)}</option>)}</select></label>
        <label>Role <select name="role">{roles.map((role) => <option key={role}>{role}</option>)}</select></label>
        <label>Default agent <select name="agent"><option value="">Built-in default</option>{localAgents.map((c) => <option key={c.id} value={c.id}>{label(c)}</option>)}</select></label>
        <button disabled={disabled}>Save role default</button>
      </form>
      <ul>{registry.roles.map((a) => <li key={`${a.workflow}:${a.role}`}>{all.find((c) => c.id === a.workflow)?.name} · {a.role} → {all.find((c) => c.id === a.agent)?.name}</li>)}</ul>
      {all.filter((c) => c.kind === 'workflow').map((entry) => <CapabilityCard key={entry.id} {...{ entry, registry, send, disabled }} />)}
    </section>
    <section><h2>Project tools</h2><p>Tools are proposed in Project Manager chat. Definitions and grants are separate.</p>
      {all.filter((c) => c.kind === 'tool').map((entry) => <CapabilityCard key={entry.id} {...{ entry, registry, send, disabled }} />)}
    </section>
  </>;
}

export function OneRunSpecialist({ row, entries, send, disabled }: Actions & { row: ProjectTask; entries: Capability[] }) {
  const agents = entries.filter((c) => c.kind === 'agent' && c.status === 'enabled');
  if (!agents.length || row.status !== 'needs-approval' || row.route.revising) return null;
  return <details><summary>Choose a one-run specialist</summary>
    {Object.entries(row.route.specialists ?? {}).map(([role, id]) => <p key={role}>{role}: {agents.find((c) => c.id === id)?.name ?? id}</p>)}
    <form onSubmit={(event) => { event.preventDefault(); const data = new FormData(event.currentTarget);
      void send('route.specialist', { id: row.id, expectedRevision: row.route.revision, role: data.get('role'), agent: data.get('agent') || null }); }}>
      <label>One-run role <select name="role" defaultValue="builder">{roles.map((role) => <option key={role}>{role}</option>)}</select></label>
      <label>One-run agent <select name="agent"><option value="">Use project default</option>{agents.map((c) => <option key={c.id} value={c.id}>{label(c)}</option>)}</select></label>
      <button disabled={disabled}>Save one-run selection</button>
    </form>
  </details>;
}

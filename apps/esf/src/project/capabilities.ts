import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { ActionConflict } from '../contracts.js';
import { agentRoles, isAgentRole, type AgentRole } from '../execution/agent-session.js';
import { builtInWorkflows } from '../tasks/routing.js';
import { boundedText, capabilitySlug, type CustomWorkflowDefinition } from './workflow-schema.js';

export type CapabilityScope = 'global' | 'project' | 'all';
export type CapabilityKind = 'agent' | 'skill' | 'workflow' | 'tool';
export type CapabilityRef = string;
export type Guidance = { text: string; needs: string[] };
export type ProjectTool = { role: 'builder' | 'tester'; origin: string; method: 'GET' | 'HEAD'; description: string };
export type Capability = { id: CapabilityRef; name: string; version: number; scope: 'global' | 'project'; kind: CapabilityKind;
  status: 'pending' | 'enabled' | 'rejected'; source: string; replaces?: string; definition?: Guidance | ProjectTool | CustomWorkflowDefinition };
export type LocalImport = { kind: 'agent' | 'skill'; path: string; name: string };
export type CapabilityDecision = { id: string; choice: 'approve' | 'reject' };
export type RoleAssignment = { workflow: string; role: AgentRole; agent: string | null };
export type CapabilityRegistry = { entries: Capability[]; roles: RoleAssignment[] };
export type PinnedCapabilities = { roles: Partial<Record<AgentRole, { agent: Capability; skills: Capability[] }>>; tools: Capability[] };
export const globals: readonly Capability[] = Object.freeze([
  ...agentRoles.map((name) => ({ name, kind: 'agent' as const })), ...builtInWorkflows.map((name) => ({ name, kind: 'workflow' as const })),
].map(({ name, kind }) => Object.freeze({ id: `global:${kind}:${name}`, name, kind, scope: 'global' as const, status: 'enabled' as const, source: 'Eregion', version: 1 })));
export const emptyRegistry = (): CapabilityRegistry => ({ entries: [], roles: [] });
export const listCapabilities = (registry: CapabilityRegistry, scope: CapabilityScope = 'all') => [
  ...(scope !== 'project' ? globals : []), ...(scope !== 'global' ? registry.entries : []),
];
export const enabled = (r: CapabilityRegistry, id: string, kind: CapabilityKind) => listCapabilities(r).find((c) => c.id === id && c.kind === kind && c.status === 'enabled');
export const missingDependencies = (r: CapabilityRegistry, c: Capability) => c.kind === 'agent' || c.kind === 'skill'
  ? ((c.definition as Guidance | undefined)?.needs ?? []).filter((id) => !enabled(r, id, 'skill') && !(c.kind === 'agent' && enabled(r, id, 'tool'))) : [];

export function installCapability(r: CapabilityRegistry, entry: Capability) {
  if (r.entries.length >= 32) throw new ActionConflict('This instance has reached its capability limit');
  if (entry.replaces && !r.entries.some((c) => c.id === entry.replaces && c.name === entry.name && c.kind === entry.kind && c.status === 'enabled')) {
    throw new ActionConflict('A revision must name an enabled project definition of the same name and kind');
  }
  const peers = r.entries.filter((c) => c.kind === entry.kind && c.name === entry.name);
  if (peers.some((c) => c.status === 'pending') || peers.some((c) => c.status === 'enabled') && !entry.replaces) throw new ActionConflict('Use a different name or propose an explicit revision');
  r.entries.push({ ...entry, version: Math.max(0, ...peers.map((c) => c.version)) + 1 });
}
export function approveCapability(r: CapabilityRegistry, decision: CapabilityDecision) {
  const c = r.entries.find(({ id }) => id === decision.id);
  if (!c || c.status !== 'pending') throw new ActionConflict('Capability proposal is no longer pending');
  const missing = missingDependencies(r, c);
  if (decision.choice === 'approve' && missing.length) throw new ActionConflict(`Missing enabled dependencies: ${missing.join(', ')}`);
  c.status = decision.choice === 'approve' ? 'enabled' : 'rejected';
}
export function assignRole(r: CapabilityRegistry, a: RoleAssignment) {
  if (!enabled(r, a.workflow, 'workflow') || !isAgentRole(a.role) || a.agent !== null && !enabled(r, a.agent, 'agent')) {
    throw new ActionConflict('Select an enabled workflow and agent for a recognised role');
  }
  if (a.agent?.startsWith('global:') && a.agent !== `global:agent:${a.role}`) throw new ActionConflict('Select the built-in agent for this role or a project agent');
  r.roles = r.roles.filter((row) => row.role !== a.role || row.workflow !== a.workflow);
  if (a.agent) r.roles.push({ ...a });
}
export function pinCapabilities(r: CapabilityRegistry, workflow: string, overrides: Partial<Record<AgentRole, string>> = {}): PinnedCapabilities {
  const roles: PinnedCapabilities['roles'] = {};
  const tools = new Map<string, Capability>();
  for (const role of agentRoles) {
    const id = overrides[role] ?? r.roles.find((row) => row.workflow === workflow && row.role === role)?.agent;
    if (!id) continue;
    const agent = enabled(r, id, 'agent');
    if (!agent || agent.scope === 'global' && agent.name !== role) throw new ActionConflict(`The selected ${role} is not enabled for that role`);
    if (agent.scope === 'global') continue;
    const missing = missingDependencies(r, agent);
    if (missing.length) throw new ActionConflict(`Missing dependencies for ${agent.name}: ${missing.join(', ')}`);
    const skills = new Map<string, Capability>();
    function addSkill(skill: Capability, active = new Set<string>()) {
      if (active.has(skill.id)) throw new ActionConflict(`Cyclic skill dependency: ${skill.name}`);
      if (skills.has(skill.id)) return;
      for (const dep of (skill.definition as Guidance).needs) {
        const dependency = enabled(r, dep, 'skill');
        if (!dependency) throw new ActionConflict(`Missing dependency for ${skill.name}: ${dep}`);
        addSkill(dependency, new Set([...active, skill.id]));
      }
      skills.set(skill.id, skill);
    }
    for (const dep of (agent.definition as Guidance).needs) {
      const skill = enabled(r, dep, 'skill');
      if (skill) addSkill(skill);
      else {
        const tool = enabled(r, dep, 'tool')!;
        if ((tool.definition as ProjectTool).role !== role) throw new ActionConflict(`Tool ${tool.name} is not declared for ${role}`);
        tools.set(dep, tool);
      }
    }
    if ([agent, ...skills.values()].reduce((length, item) => length + (item.definition as Guidance).text.length + 2, 0) > 14_000) {
      throw new ActionConflict(`Pinned guidance for ${agent.name} exceeds the worker's 14,000-character limit`);
    }
    roles[role] = { agent, skills: [...skills.values()] };
  }
  return JSON.parse(JSON.stringify({ roles, tools: [...tools.values()] })) as PinnedCapabilities;
}
export const projectToolName = (c: Capability) => `esf_project_${c.name.replaceAll('-', '_')}_v${c.version}`;
export function permitsProjectTool(tool: ProjectTool, role: string | undefined, method: unknown, url: unknown) {
  if (role !== tool.role || method !== tool.method || typeof url !== 'string' || url.length > 2048) return false;
  try { const u = new URL(url); return u.origin === tool.origin && !u.username && !u.password && !u.hash; } catch { return false; }
}

/** Preview only. The operator approves the exact copied bytes, not a path to reopen later. */
export async function importProjectCapability(root: string, raw: unknown): Promise<LocalImport & { text: string }> {
  const input = raw as LocalImport | null;
  if (!input || !['agent', 'skill'].includes(input.kind) || !capabilitySlug(input.name) || typeof input.path !== 'string' || input.path.length > 180 ||
    !input.path.split('/').every((part) => /^[a-zA-Z0-9][\w.-]*$/.test(part))) throw new TypeError('Choose a relative Markdown file or folder under .esf/imports');
  const base = join(root, '.esf', 'imports');
  const path = join(base, input.path);
  try {
    if (await realpath(path) !== path) throw new Error();
    const file = (await lstat(path)).isDirectory() ? join(path, input.kind === 'agent' ? 'AGENT.md' : 'SKILL.md') : path;
    if (!file.endsWith('.md') || await realpath(file) !== file || !(await lstat(file)).isFile()) throw new Error();
    const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.nlink !== 1 || stat.size > 7000 || await realpath(`/proc/self/fd/${handle.fd}`) !== file) throw new Error();
      const buffer = Buffer.alloc(7001);
      let bytesRead = 0;
      while (bytesRead < buffer.length) {
        const part = await handle.read(buffer, bytesRead, buffer.length - bytesRead);
        if (!part.bytesRead) break;
        bytesRead += part.bytesRead;
      }
      const text = new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, bytesRead));
      if (bytesRead > 7000 || !boundedText(text, 7000) || text.includes('\0')) throw new Error();
      return { kind: input.kind, name: input.name, path: input.path, text };
    } finally { await handle.close(); }
  } catch { throw new TypeError('Import requires a bounded local Markdown file; links and paths outside .esf/imports are not allowed'); }
}

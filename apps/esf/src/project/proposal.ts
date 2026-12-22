import type { Capability, CapabilityKind, Guidance, ProjectTool } from './capabilities.js';
import { boundedText, capabilitySlug, validateCustomWorkflow } from './workflow-schema.js';

export function guidance(text: unknown, needs: unknown = []): Guidance {
  if (!boundedText(text, 7000) || text.includes('\0') || !Array.isArray(needs) || needs.length > 6 ||
    needs.some((id) => typeof id !== 'string' || !/^[a-f0-9-]{36}$/.test(id)) || new Set(needs).size !== needs.length) throw new TypeError('Expected bounded Markdown and explicit dependency IDs');
  return { text, needs: [...needs] };
}
export function projectProposal(input: unknown, id: string): Capability {
  const entry = input as { kind: CapabilityKind; name: string; definition?: unknown; replaces?: string } | null;
  if (!entry || !capabilitySlug(entry.name) || (entry.replaces !== undefined && (typeof entry.replaces !== 'string' || !/^[a-f0-9-]{36}$/.test(entry.replaces)))) throw new TypeError('Use a lower-case capability name and an optional project revision ID');
  let definition: Capability['definition'];
  switch (entry.kind) {
    case 'agent': case 'skill': {
      const raw = entry.definition as { text?: unknown; needs?: unknown } | undefined;
      definition = guidance(raw?.text, raw?.needs);
      break;
    }
    case 'workflow': definition = validateCustomWorkflow(entry.definition); break;
    case 'tool': {
      const raw = entry.definition as ProjectTool | undefined;
      if (!raw || !['builder', 'tester'].includes(raw.role) || !['GET', 'HEAD'].includes(raw.method) || !boundedText(raw.description, 400) || !boundedText(raw.origin, 300)) throw new TypeError('A tool needs a role, exact origin, GET/HEAD method and description');
      let url: URL;
      try { url = new URL(raw.origin); } catch { throw new TypeError('Expected an exact HTTP(S) origin'); }
      if (!['http:', 'https:'].includes(url.protocol) || url.origin !== raw.origin) throw new TypeError('Expected an exact HTTP(S) origin, with no path or credentials');
      definition = { origin: url.origin, role: raw.role, method: raw.method, description: raw.description };
      break;
    }
    default: throw new TypeError('Unknown project capability kind');
  }
  return { id, name: entry.name, kind: entry.kind, ...(entry.replaces ? { replaces: entry.replaces } : {}), definition, status: 'pending', version: 1, source: 'Project Manager proposal', scope: 'project' };
}

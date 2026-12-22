import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { approveCapability, assignRole, emptyRegistry, importProjectCapability, installCapability, listCapabilities, permitsProjectTool, pinCapabilities,
  type ProjectTool } from '../../src/project/capabilities.js';
import { projectProposal } from '../../src/project/proposal.js';

const workflow = 'global:workflow:b';
const agent = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const tool = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
const registryWithAgent = (needs: string[] = []) => {
  const registry = emptyRegistry();
  const row = projectProposal({ kind: 'agent', name: 'builder', definition: { text: 'Project guidance', needs } }, agent);
  installCapability(registry, row);
  return registry;
};

test('local_copy_never_overrides_global_role', () => {
  const registry = registryWithAgent();
  approveCapability(registry, { id: agent, choice: 'approve' });
  assert.deepEqual(pinCapabilities(registry, workflow).roles, {});
  assert.throws(() => approveCapability(registry, { id: 'global:agent:builder', choice: 'reject' }), /no longer pending/);
  assert.equal(listCapabilities(registry, 'global').find((c) => c.id === 'global:agent:builder')?.status, 'enabled');
  assignRole(registry, { workflow, agent, role: 'builder' });
  assert.equal(pinCapabilities(registry, workflow).roles.builder?.agent.id, agent);
  const otherEsf = emptyRegistry();
  assert.equal(listCapabilities(otherEsf, 'project').length, 0);
  assert.deepEqual(pinCapabilities(otherEsf, workflow).roles, {});
});

test('local_import_previews_and_rejects_external_path', async () => {
  const root = await mkdtemp(join(tmpdir(), 'esf-capabilities-'));
  try {
    const base = join(root, '.esf', 'imports');
    await mkdir(join(base, 'skill'), { recursive: true });
    await writeFile(join(base, 'skill', 'SKILL.md'), 'original guidance');
    await symlink(join(base, 'skill'), join(base, 'alias'));
    const input = { kind: 'skill', name: 'skill', path: 'skill' } as const;
    const preview = await importProjectCapability(root, input);
    await writeFile(join(base, 'skill', 'SKILL.md'), 'replaced in the meantime');
    assert.equal(preview.text, 'original guidance');
    for (const path of ['../x', '/etc/passwd', 'alias', 'https://example.com/file']) await assert.rejects(importProjectCapability(root, { ...input, path }), TypeError);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('proposed_tool_is_disabled_until_approved_without_granting_access', () => {
  const registry = registryWithAgent([tool]);
  const proposal = projectProposal({ kind: 'tool', name: 'status', definition: { role: 'builder', origin: 'http://127.0.0.1:1234', method: 'GET', description: 'Status' } }, tool);
  installCapability(registry, proposal);
  assert.throws(() => approveCapability(registry, { id: agent, choice: 'approve' }), /Missing enabled dependencies/);
  assert.deepEqual(pinCapabilities(registry, workflow).tools, []);
  approveCapability(registry, { id: tool, choice: 'approve' });
  approveCapability(registry, { id: agent, choice: 'approve' });
  const pins = pinCapabilities(registry, workflow, { builder: agent });
  const definition = pins.tools[0].definition as ProjectTool;
  assert.equal(pins.tools[0].id, tool);
  assert.ok(permitsProjectTool(definition, 'builder', 'GET', 'http://127.0.0.1:1234/probe'));
  assert.ok(!permitsProjectTool(definition, 'reviewer', 'GET', 'http://127.0.0.1:1234/probe'));
  assert.ok(!permitsProjectTool(definition, 'builder', 'HEAD', 'http://127.0.0.1:1234/probe'));
  assert.ok(!permitsProjectTool(definition, 'builder', 'GET', 'http://127.0.0.1:4321/probe'));
  assert.equal('grants' in registry, false);
});

test('one_run_specialist_does_not_change_default', () => {
  const registry = registryWithAgent();
  approveCapability(registry, { id: agent, choice: 'approve' });
  const launch = pinCapabilities(registry, workflow, { builder: agent });
  assert.equal(launch.roles.builder?.agent.id, agent);
  assert.deepEqual(pinCapabilities(registry, workflow).roles, {});
  assignRole(registry, { workflow, agent, role: 'builder' });
  assignRole(registry, { workflow, agent: null, role: 'builder' });
  assert.equal(launch.roles.builder?.agent.id, agent);
});

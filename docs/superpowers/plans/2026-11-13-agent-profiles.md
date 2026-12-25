# Agent Profiles and Scoped Capabilities Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add durable global/project agent profiles that scope skills and MCP access for the active assistant and independently scoped workflow subagents.

**Architecture:** Add an `agent-profiles` Eregion extension whose pure modules load/merge/persist profile definitions, build effective capability policies, and expose command/UI flows. Its runtime handler filters Pi's preloaded skill metadata before each run, blocks disallowed `/skill:` input and MCP tool calls, and passes explicit role profiles into workflow children. Existing agent prompts, workflow tool lists, MCP configuration, guardrails, and package skill discovery remain the source of truth.

**Tech Stack:** TypeScript ESM, Pi Extension API, Pi TUI, TypeBox, Node `node:test`, Bun.

**Spec:** `docs/superpowers/specs/2026-11-13-agent-profiles-design.md`

## Global Constraints

- Retain `extensions/eregion/index.ts` as Eregion's sole package entrypoint and preserve its collision-aware loading policy.
- Preserve normal Pi skill discovery and project/global same-name skill precedence; profiles filter advertisement and invocation rather than install or duplicate skills.
- Load definitions globally and from `<cwd>/.pi/agent-profiles.json`; a project profile replaces a same-named global profile, which replaces a same-named bundled profile.
- Treat globally/project-shared skills and MCPs as additive grants for every profile.
- Build custom prompts deterministically from the supplied role description; do not make a nested model request during `/create-agent`.
- Keep the selected main profile session-scoped and persist it only through Pi session entries; default new sessions to `general`.
- Enforce skill scope both in `before_agent_start` metadata filtering and `input` handling before `/skill:` expansion.
- Enforce MCP scope for direct, deferred, codemode/nested, and resource tools; do not claim it is an OS/filesystem sandbox.
- Do not narrow generic coding tools or change guardrail policy.
- Route workflow roles to explicit profile names: `designer`, `planner`, `builder`, `tester`, `reviewer`, `documentation`, and `get-docs`.
- Keep Context7 usable by `get-docs`; do not silently grant it to unrelated roles.
- For Claude Code workflow executors, append the role-profile prompt/capability instructions but document that Pi's runtime MCP gate cannot police a separate Claude process.

## Review Focus

- A project file that defines only a profile must preserve global shared assignments while replacing the global profile body; test in Task 1.
- An inactive or not-yet-connected configured MCP must still be selectable in `/create-agent`; test merged `mcp.json` catalogue loading in Task 2.
- `/skill:unassigned` must be handled before Pi expands and injects its body; test raw input interception in Task 3.
- Indirect `mcp__server__tool` invocations, including nested/codemode calls and resource-server arguments, must be rejected despite not being direct active tools; test in Task 3.
- A reused Herdr child and a headless child must both receive the same explicit role profile flag; test Pi argument construction in Task 4.

---

## File Structure

- `extensions/eregion/agent-profiles/types.ts` — profile/config/catalog/effective-policy interfaces and bundled starter constants.
- `extensions/eregion/agent-profiles/storage.ts` — validated JSON loading, global/project precedence, atomic saves, deterministic custom prompt generation, and session-selection reconstruction.
- `extensions/eregion/agent-profiles/catalog.ts` — discovered-skill and global/project/registered MCP catalogue construction plus MCP tool-name normalisation.
- `extensions/eregion/agent-profiles/policy.ts` — pure effective profile resolution, selected-tool filtering, skill-command parsing, and MCP/resource allowlist decisions.
- `extensions/eregion/agent-profiles/ui.ts` — reusable scrollable multi-select and profile detail/editor TUI flows with headless render helpers.
- `extensions/eregion/agent-profiles/index.ts` — Pi extension registration, `--agent-profile`, commands/aliases, lifecycle persistence, prompt filtering, and enforcement hooks.
- `extensions/eregion/index.ts` — collision-aware registration of the new extension.
- `extensions/eregion/resources.ts` — package-extension collision map entry for `agent-profiles`.
- `extensions/eregion/one-for-all/subagent.ts` — role-profile option, Pi/Herdr profile flag propagation, and Claude profile-prompt handoff.
- `extensions/eregion/one-for-all/{orchestrator.ts,build-orchestrator.ts,review-orchestrator.ts,documentation.ts}` — pass the canonical profile name for every role when launching children.
- `extensions/eregion/one-for-all/claude-subagent.ts` — append an exported effective profile instruction to Claude's agent prompt path; retain the documented runtime-gating limitation.
- `tests/agent-profiles-storage.test.ts` — pure persistence, precedence, prompt, and selection tests.
- `tests/agent-profiles-catalog.test.ts` — skill/MCP catalogue and normalisation tests.
- `tests/agent-profiles-policy.test.ts` — skill and MCP enforcement decisions using direct pure helpers/fake event inputs.
- `tests/agent-profiles-extension.test.ts` — command registration, aliases, lifecycle handlers, and non-TUI rendering against a minimal fake ExtensionAPI.
- `tests/subagent-tools.test.ts` — role-profile argument propagation regressions.
- `tests/workflow-execution.test.ts` — all workflow role dispatch sites and Claude instruction path regressions.

### Task 1: Define, resolve, and persist profile configuration

**Files:**
- Create: `extensions/eregion/agent-profiles/types.ts`
- Create: `extensions/eregion/agent-profiles/storage.ts`
- Test: `tests/agent-profiles-storage.test.ts`

**Interfaces:**
- Consumes: Pi `CONFIG_DIR_NAME`/`getAgentDir()` and the profile config paths from the spec.
- Produces: `AgentProfile`, `AgentProfilesDocument`, `EffectiveProfile`, `ProfileSource`, `loadProfileLayers(cwd)`, `resolveProfiles(cwd)`, `saveProfile(scope, cwd, document)`, `buildCustomProfilePrompt(name, description)`, and `restoreSelectedProfile(entries, profiles, explicitName?)`.

- [ ] **Step 1: Write failing storage/precedence tests**

```ts
test("project profiles replace global profiles while both shared assignments remain grants", () => {
  writeProfiles(globalPath, {
    version: 1,
    sharedSkills: ["using-superpowers"],
    sharedMcps: ["global-docs"],
    profiles: { builder: { description: "global", skills: ["test-driven-development"], mcps: [] } },
  });
  writeProfiles(projectPath, {
    version: 1,
    sharedSkills: ["using-worktrunk"],
    sharedMcps: ["project-docs"],
    profiles: { builder: { description: "project", skills: ["systematic-debugging"], mcps: [] } },
  });

  const builder = resolveProfiles(cwd).profiles.get("builder")!;
  assert.equal(builder.source, "project");
  assert.equal(builder.description, "project");
  assert.deepEqual(builder.skills, ["using-superpowers", "using-worktrunk", "systematic-debugging"]);
  assert.deepEqual(builder.mcps, ["global-docs", "project-docs"]);
});

test("buildCustomProfilePrompt is deterministic and includes the supplied responsibility", () => {
  assert.equal(buildCustomProfilePrompt("release-manager", "Coordinates release readiness"), expectedPrompt);
});
```

Also test bundled role fallback names/assignments, malformed JSON/schema diagnostics without throwing, atomic write/round-trip, explicit `--agent-profile` selection winning over restored session state, unknown restored selections falling back to `general`, and selecting the latest custom session entry from the active branch.

- [ ] **Step 2: Run the focused test to verify it fails**

Run: `bun test tests/agent-profiles-storage.test.ts`

Expected: FAIL because the agent-profile modules and exported resolver functions do not exist.

- [ ] **Step 3: Implement the profile data model and bundled defaults**

Create `types.ts` with a version `1` document, source/scope discriminants, the role-to-profile mapping, and exact bundled defaults from the approved spec. Model stored profile capability arrays as names only; calculate deduplicated effective arrays after precedence resolution. Include `general` and `get-docs` exactly as named in the spec.

- [ ] **Step 4: Implement strict, failure-tolerant storage and resolution in `storage.ts`**

Use `getAgentDir()/agent-profiles.json` for the global path and `join(cwd, CONFIG_DIR_NAME, "agent-profiles.json")` for the project path. Validate the version, profile names, string descriptions/prompts, and string arrays. Surface malformed files as diagnostics and keep valid lower-precedence definitions. Write through a sibling temporary file followed by `renameSync`, retaining unrelated scope files. Build custom prompts from fixed role/capability-boundary template text and never call an LLM.

- [ ] **Step 5: Run the focused test to verify it passes**

Run: `bun test tests/agent-profiles-storage.test.ts`

Expected: PASS, including precedence, shared-assignment, corrupted-file, session-restore, and deterministic-prompt assertions.

- [ ] **Step 6: Commit the configuration foundation**

```bash
git add extensions/eregion/agent-profiles/types.ts extensions/eregion/agent-profiles/storage.ts tests/agent-profiles-storage.test.ts
git commit -m "feat: add durable agent profile configuration"
```

### Task 2: Discover assignable skills and MCP servers

**Files:**
- Create: `extensions/eregion/agent-profiles/catalog.ts`
- Test: `tests/agent-profiles-catalog.test.ts`

**Interfaces:**
- Consumes: `Skill[]` from `ctx.getSystemPromptOptions().skills`, profile config paths from Task 1, extension-registered server data, and registered tool metadata from `pi.getAllTools()`.
- Produces: `buildSkillCatalog(skills)`, `loadMcpCatalog(cwd, registeredServers, tools)`, `normalizeMcpServerName(name)`, `mcpServerForTool(toolName)`, and catalogue item types used by Task 3 and Task 5.

- [ ] **Step 1: Write failing skill/MCP catalogue tests**

```ts
test("keeps Pi's already-resolved same-name skill and sorts the selectable skill catalogue", () => {
  assert.deepEqual(buildSkillCatalog([skill("builder"), skill("planner")]).map((item) => item.name), ["builder", "planner"]);
});

test("merges global and project mcp.json entries using Pi's project override semantics", () => {
  writeMcp(globalPath, { mcpServers: { docs: { url: "https://global.example/mcp", description: "global" }, old: { url: "https://old.example/mcp" } } });
  writeMcp(projectPath, { mcpServers: { docs: { enabled: false }, project: { url: "https://project.example/mcp" } } });
  const servers = loadMcpCatalog(cwd, [], []);
  assert.equal(byName(servers, "docs")!.enabled, false);
  assert.equal(byName(servers, "docs")!.description, "global");
  assert.ok(byName(servers, "project"));
});

test("maps Pi's normalized MCP tool names back to server names", () => {
  assert.equal(mcpServerForTool("mcp__dev_radius__search_docs"), "dev-radius");
});
```

Cover invalid/unknown config entries, registered Context7 server inclusion, config-versus-extension name precedence, configured but disconnected server visibility, and resource-tool server argument extraction.

- [ ] **Step 2: Run the focused test to verify it fails**

Run: `bun test tests/agent-profiles-catalog.test.ts`

Expected: FAIL because the MCP catalogue and normalization helpers do not exist.

- [ ] **Step 3: Implement catalogue loaders and normalisers**

Read only the documented global and trusted project MCP JSON sources. Preserve a global server's command/url/credentials when a project entry contains only `enabled`, `exposure`, or `toolExposure`, matching Pi's documented override rule. Combine that file-derived list with `pi.getMcpServers()` registrations such as Context7 and `mcp__*` tool metadata so a connected server can enrich, but never hide, the selectable configuration list. Never include secret environment/header values in UI text or test diagnostics.

- [ ] **Step 4: Run the focused test to verify it passes**

Run: `bun test tests/agent-profiles-catalog.test.ts`

Expected: PASS, including disabled/disconnected server visibility and normalized MCP tool/resource mapping.

- [ ] **Step 5: Commit catalogue discovery**

```bash
git add extensions/eregion/agent-profiles/catalog.ts tests/agent-profiles-catalog.test.ts
git commit -m "feat: discover assignable skills and MCP servers"
```

### Task 3: Enforce the active profile at Pi prompt and tool boundaries

**Files:**
- Create: `extensions/eregion/agent-profiles/policy.ts`
- Create: `extensions/eregion/agent-profiles/index.ts`
- Modify: `extensions/eregion/index.ts`
- Modify: `extensions/eregion/resources.ts`
- Test: `tests/agent-profiles-policy.test.ts`
- Test: `tests/agent-profiles-extension.test.ts`

**Interfaces:**
- Consumes: effective profile/catalogue functions from Tasks 1–2, Pi `before_agent_start`, `input`, `tool_call`, `mcp_servers_change`, `session_start`, and `session_tree` events.
- Produces: `isAllowedSkillCommand(text, profile)`, `filterSkills(skills, profile)`, `isAllowedMcpCall(toolName, input, profile)`, `filterDirectMcpTools(activeTools, allTools, profile)`, selected-profile session state, and registered `/create-agent`, `/switch-agent`, `/swa`, `/list-agents`, and `/la` commands.

- [ ] **Step 1: Write failing pure policy tests**

```ts
test("filters unassigned skill metadata and rejects raw skill commands before expansion", () => {
  const profile = effectiveProfile({ skills: ["writing-plans"], mcps: [] });
  assert.deepEqual(filterSkills([skill("writing-plans"), skill("test-driven-development")], profile).map((item) => item.name), ["writing-plans"]);
  assert.deepEqual(parseSkillCommand("/skill:test-driven-development fix it"), { name: "test-driven-development" });
  assert.equal(isAllowedSkillCommand("/skill:test-driven-development fix it", profile), false);
});

test("denies unassigned direct, nested/codemode, and resource MCP calls", () => {
  const profile = effectiveProfile({ skills: [], mcps: ["context7"] });
  assert.equal(isAllowedMcpCall("mcp__context7__query_docs", {}, profile), true);
  assert.equal(isAllowedMcpCall("mcp__github__delete_issue", {}, profile), false);
  assert.equal(isAllowedMcpCall("read_mcp_resource", { server: "github", uri: "x" }, profile), false);
});
```

Add tests that direct MCP tools are removed without dropping non-MCP tools, unknown MCP tools fail closed, an MCP call from a nested parent tool is denied identically, and no MCP profile assignment changes generic built-in tool access.

- [ ] **Step 2: Run focused policy tests to verify they fail**

Run: `bun test tests/agent-profiles-policy.test.ts`

Expected: FAIL because the profile policy module does not exist.

- [ ] **Step 3: Implement pure policy helpers in `policy.ts`**

Recognize only exact `/skill:<valid-name>` commands and return a handled input result for an unassigned name, leaving unrelated input alone. Filter `Skill` objects rather than paths so Pi's resource precedence stays intact. Parse `mcp__<normalized-server>__<tool>` names and resource-tool `server` fields; return deny for an unknown/malformed MCP namespace. Filter only direct MCP tools from the active list, retaining all non-MCP tool names.

- [ ] **Step 4: Write failing extension wiring tests**

```ts
test("registers agent profile commands, aliases, and profile CLI flag", () => {
  const fake = makeFakePi();
  registerAgentProfiles(fake);
  assert.ok(fake.commands.has("create-agent"));
  assert.ok(fake.commands.has("switch-agent"));
  assert.ok(fake.commands.has("swa"));
  assert.ok(fake.commands.has("list-agents"));
  assert.ok(fake.commands.has("la"));
  assert.ok(fake.flags.has("agent-profile"));
});

test("before_agent_start replaces skills and adds only the active profile section", async () => {
  // Invoke the captured handler with planner selected and assert only writing-plans is present.
});
```

Also assert unassigned `/skill:` input returns `{ action: "handled" }`, assigned commands continue, unassigned MCP `tool_call` returns `{ block: true }`, profile selection is restored from the latest custom entry after `session_tree`, and `agent-profiles` is loaded under the existing package collision policy.

- [ ] **Step 5: Implement runtime policy and Eregion registration**

In `agent-profiles/index.ts`, register `--agent-profile`, rebuild effective catalogue/state on `session_start` and `session_tree`, persist main-profile changes through `pi.appendEntry("agent-profile", { name })`, and render `agent:<name>` in the status bar. In `before_agent_start`, replace `event.systemPromptOptions.skills` with allowed items and set a structured `agent_profile` section containing the effective role prompt and capability summary. Install `input` and `tool_call` gates before Pi expansion/execution, react to `mcp_servers_change` by refreshing direct MCP tools, and apply the profile policy immediately after switches. Add `agent-profiles` to the package-extension collision map and invoke it from `extensions/eregion/index.ts` without adding a second entrypoint.

- [ ] **Step 6: Run policy and extension tests to verify they pass**

Run: `bun test tests/agent-profiles-policy.test.ts tests/agent-profiles-extension.test.ts`

Expected: PASS, including skill prompt filtering, early skill-command blocking, direct/indirect/resource MCP rejection, and all command/alias registrations.

- [ ] **Step 7: Commit active-profile enforcement**

```bash
git add extensions/eregion/agent-profiles/policy.ts extensions/eregion/agent-profiles/index.ts extensions/eregion/index.ts extensions/eregion/resources.ts tests/agent-profiles-policy.test.ts tests/agent-profiles-extension.test.ts
git commit -m "feat: enforce agent skill and MCP profiles"
```

### Task 4: Propagate role profiles through Pi, Herdr, and Claude workflow children

**Files:**
- Modify: `extensions/eregion/one-for-all/subagent.ts`
- Modify: `extensions/eregion/one-for-all/claude-subagent.ts`
- Modify: `extensions/eregion/one-for-all/orchestrator.ts`
- Modify: `extensions/eregion/one-for-all/build-orchestrator.ts`
- Modify: `extensions/eregion/one-for-all/review-orchestrator.ts`
- Modify: `extensions/eregion/one-for-all/documentation.ts`
- Modify: `tests/subagent-tools.test.ts`
- Modify: `tests/workflow-execution.test.ts`

**Interfaces:**
- Consumes: `SubagentOptions.profile`, canonical `profileForRole(role)` from Task 1, and an exported `renderProfilePrompt(cwd, profileName)` for non-Pi child executors.
- Produces: Pi CLI arguments containing `--agent-profile <canonical-name>`, identical Herdr startup arguments, and Claude append-prompt composition that includes the role profile prompt plus capability-limitation text.

- [ ] **Step 1: Write failing role-propagation tests**

```ts
test("passes the explicit profile into headless and Herdr Pi child arguments", () => {
  const args = buildPiSubagentArgs({ agentPath: "agents/builder.md", profile: "builder", effort: "high", tools: ["read"], task: "Implement" });
  assert.deepEqual(args.slice(-5), ["--tools", "read,web_search,url_context", "--agent-profile", "builder", "Task: Implement"]);
});

test("maps every workflow subagent role to an independent canonical profile", () => {
  assert.deepEqual(Object.fromEntries(SUBAGENT_ROLES.map((role) => [role, profileForRole(role)])), {
    designer: "designer", planner: "planner", builder: "builder", tester: "tester",
    reviewer: "reviewer", documentation: "documentation", getDocs: "get-docs",
  });
});
```

Extend the existing source-level workflow dispatch regression to require `profile: profileForRole(...)` at every `runSubagent` call site. Add a Claude argument/prompt test proving the builder role instructions are appended, explicitly state that MCP runtime gate is Pi-only, and ensure the Context7-capable `get-docs` profile is selected.

- [ ] **Step 2: Run focused subagent/workflow tests to verify they fail**

Run: `bun test tests/subagent-tools.test.ts tests/workflow-execution.test.ts`

Expected: FAIL because no `profile` property or `--agent-profile` flag is propagated.

- [ ] **Step 3: Add a profile to `SubagentOptions` and both Pi runners**

Require `profile: AgentProfileName` on every Eregion workflow `runSubagent` call. Add `--agent-profile`, followed by that name, to `buildPiSubagentArgs()` before the final task argument and to the equivalent Herdr `piArgs` construction. Preserve the exact existing generic `--tools` restriction and session reuse behavior.

- [ ] **Step 4: Integrate the canonical profile mapping at every workflow call site**

Use one `profileForRole(SubagentRole)` helper; do not duplicate role-name strings at individual call sites. Update PBT/DPBT design, planner, builder, tester, lint repair, verification, Get-Docs, just-build, PBR/DPBR reviewer, and documentation phase launches. Confirm `getDocs` maps to `get-docs`, not its camel-case internal role key.

- [ ] **Step 5: Give Claude children the profile prompt without making false enforcement claims**

Compose the existing agent Markdown and `renderProfilePrompt()` into a safe run-local append-system-prompt file used by both normal and interactive Claude argument builders; clean it up after the phase. Include the selected skills/MCP names and the statement that Claude Code is not protected by Pi's MCP runtime gate. Do not attempt to pass `--agent-profile` to Claude Code.

- [ ] **Step 6: Run focused tests to verify they pass**

Run: `bun test tests/subagent-tools.test.ts tests/workflow-execution.test.ts`

Expected: PASS, including headless/Herdr profile flags, every role mapping, retained tool arrays, and Claude profile-prompt composition.

- [ ] **Step 7: Commit workflow profile propagation**

```bash
git add extensions/eregion/one-for-all/subagent.ts extensions/eregion/one-for-all/claude-subagent.ts extensions/eregion/one-for-all/orchestrator.ts extensions/eregion/one-for-all/build-orchestrator.ts extensions/eregion/one-for-all/review-orchestrator.ts extensions/eregion/one-for-all/documentation.ts tests/subagent-tools.test.ts tests/workflow-execution.test.ts
git commit -m "feat: scope workflow subagents by profile"
```

### Task 5: Build the creation and profile-management user experience

**Files:**
- Create: `extensions/eregion/agent-profiles/ui.ts`
- Modify: `extensions/eregion/agent-profiles/index.ts`
- Modify: `tests/agent-profiles-extension.test.ts`

**Interfaces:**
- Consumes: effective profiles from Task 1, skill/MCP catalogues from Task 2, and profile persistence from Task 1.
- Produces: `runCreateAgentWizard(ctx, state)`, `showAgentProfiles(ctx, state)`, reusable `selectMany(...)`, headless profile renderers, and `/switch-agent` command completions.

- [ ] **Step 1: Write failing command/UI behavior tests**

```ts
test("create flow saves a reviewed deterministic prompt and selected capability names in the chosen scope", async () => {
  const result = await runCreateAgentWizard(fakeUi(["release-manager", "Coordinates releases", editedPrompt, ["writing-plans"], ["context7"], "project"]), state);
  assert.equal(result.profile.name, "release-manager");
  assert.equal(readProjectProfiles(cwd).profiles["release-manager"].systemPrompt, editedPrompt);
  assert.deepEqual(readProjectProfiles(cwd).profiles["release-manager"].skills, ["writing-plans"]);
});

test("switch aliases complete effective profile names and list output reports source and assignments", async () => {
  assert.deepEqual(command("swa").getArgumentCompletions!("b"), [{ value: "builder", label: "builder", description: "bundled" }]);
  assert.match(renderProfilesForHeadless(state), /builder.*Skills:.*test-driven-development/s);
});
```

Cover cancelled wizard steps (no write), invalid profile names, project save refusal when the project is untrusted, user confirmation before replacing a same-scope custom profile, scrolling multi-select data model, detail actions that add/remove a skill/MCP, and `/la` parity with `/list-agents`.

- [ ] **Step 2: Run focused UI/command tests to verify they fail**

Run: `bun test tests/agent-profiles-extension.test.ts`

Expected: FAIL because the creation/management functions and detailed command behaviours are not implemented.

- [ ] **Step 3: Implement the reusable TUI and headless adapters**

Use `ctx.ui.custom()` and Pi TUI `SelectList`/text components for a scrollable checkbox multi-select with searchable names, descriptions, source labels, and preselected values. Keep a deterministic, testable state reducer outside TUI code. In JSON/print modes, render profile summaries and require explicit arguments/clear diagnostics instead of opening dialogs.

- [ ] **Step 4: Implement `/create-agent` and management command actions**

Collect name and description, show the generated prompt in `ctx.ui.editor`, collect skill and MCP selections, then ask global vs trusted-project scope. Validate all selected names against the current catalog before atomically writing. The profile browser must show effective capabilities and source/override status; its detail actions must edit custom prompt/description and assignments, edit shared assignments, and confirm deletion of a global/project custom override. Do not permit deleting a bundled fallback itself.

- [ ] **Step 5: Run focused UI/command tests to verify they pass**

Run: `bun test tests/agent-profiles-extension.test.ts`

Expected: PASS, including cancellation/no-write, trusted scope selection, aliases, completions, browse/detail content, and assignment edits.

- [ ] **Step 6: Commit the profile-management UX**

```bash
git add extensions/eregion/agent-profiles/ui.ts extensions/eregion/agent-profiles/index.ts tests/agent-profiles-extension.test.ts
git commit -m "feat: add agent profile creation and management"
```

### Task 6: Verify package integration and document the operator model

**Files:**
- Modify: `README.md`
- Modify: `extensions/eregion/one-for-all/docs.md`
- Modify: `tests/skill-profiles.test.ts`
- Modify: `tests/context7-mcp.test.ts`

**Interfaces:**
- Consumes: completed extension commands/policies and workflow profile propagation from Tasks 1–5.
- Produces: user-facing command/configuration documentation and regression assertions describing scoped discovery without altering skill inventory.

- [ ] **Step 1: Write failing documentation/regression assertions**

```ts
test("default skill discovery still exposes the install catalogue while profiles control effective advertisement", () => {
  assert.ok(names(missingSkillPaths(process.cwd())).includes("frontend-design"));
  assert.match(readme, /\/create-agent|\/switch-agent|\/list-agents/);
});

test("Context7 stays registered globally but is assigned by the get-docs profile", () => {
  assert.equal(CONTEXT7_MCP_CONFIG.exposure, "direct");
  assert.ok(resolveProfiles(cwd).profiles.get("get-docs")!.mcps.includes("context7"));
});
```

- [ ] **Step 2: Run focused documentation/regression tests to verify they fail**

Run: `bun test tests/skill-profiles.test.ts tests/context7-mcp.test.ts`

Expected: FAIL until the docs and new effective-profile assertion are added.

- [ ] **Step 3: Document profiles, scopes, commands, and limits**

Add concise README and One For All documentation covering global/project config locations and precedence, shared assignments, built-in role defaults, `/create-agent`, `/switch-agent`/`/swa`, `/list-agents`/`/la`, post-creation edits, session-vs-definition persistence, and the Pi-only MCP enforcement limitation for Claude children. State that profiles assign discovered skills/MCPs and do not install them or sandbox filesystem/shell access.

- [ ] **Step 4: Run focused documentation/regression tests to verify they pass**

Run: `bun test tests/skill-profiles.test.ts tests/context7-mcp.test.ts`

Expected: PASS while retaining the full installed-skill catalogue and Context7 registration.

- [ ] **Step 5: Run complete verification**

Run: `bun run verify:package-smoke && bun run verify:unit && bun run verify:integration`

Expected: all commands exit `0`; package smoke discovers the entrypoint, unit tests include new profile cases, and workflow regressions retain existing PBT/DPBT/PBR/DPBR behavior.

- [ ] **Step 6: Commit integration documentation and tests**

```bash
git add README.md extensions/eregion/one-for-all/docs.md tests/skill-profiles.test.ts tests/context7-mcp.test.ts
git commit -m "docs: explain scoped agent profiles"
```

## Self-Review

- **Spec coverage:** Tasks 1–2 cover durable two-scope definitions, shared assignments, deterministic prompts, skill/MCP catalogues, and precedence. Task 3 covers main-assistant state and enforcement. Task 4 covers independently scoped Pi/Herdr/Claude workflow children. Task 5 supplies creation, switching, browsing, and editing UX. Task 6 documents limits and runs complete verification.
- **Step scan:** Every code task follows a failing-test → focused failing run → implementation → focused passing run cycle; committed boundaries are independently reviewable.
- **Type consistency:** `EffectiveProfile` is the shared policy input; `profileForRole(SubagentRole)` provides the only workflow role mapping; `SubagentOptions.profile` transports that mapping through both Pi runners; `renderProfilePrompt()` is the Claude-only representation.
- **Review focus:** Each listed cross-cutting risk is assigned to an explicit test in Tasks 1–4.
- **Proportion:** The plan deliberately names public helpers, files, data boundaries, and test cases but leaves implementation bodies to the executor.

# Agent Profiles and Scoped Capabilities Design

## Intent

Replace Eregion's process-wide skill catalogue with explicit, persistent agent profiles. A profile defines the role prompt, the skills advertised and invocable by that role, and the MCP servers it may call. This reduces irrelevant skill metadata in each agent context while preserving every installed skill for the roles that need it.

Profiles apply to the active main assistant and independently to workflow subagents. A current main-assistant profile is never inherited by a child: an orchestrator may launch planner, builder, tester, reviewer, documentation, or Get-Docs profiles with their own capability assignments.

## Goals

- Provide built-in, editable role profiles and persistent user-defined profiles.
- Support global profiles and project-local profiles, with project profiles overriding same-named global profiles and both overriding bundled defaults.
- Let `/create-agent` collect a name and role description, deterministically build a role-template system prompt from that description, then collect skills and MCPs from the installed/configured catalogue.
- Let `/switch-agent <name>` and `/swa <name>` make a profile active in the current session.
- Let `/list-agents` and `/la` present a scrollable profile browser with each profile's source, prompt/description, effective skills, effective MCPs, and editing actions.
- Ensure only assigned skills appear in an active agent's system prompt and that direct `/skill:<name>` requests for unassigned skills are rejected.
- Ensure only assigned MCP server tools can be called, including indirect calls made through codemode or another tool.
- Route every existing workflow role to its own profile when it starts its isolated Pi/Claude process.
- Preserve Eregion's package entrypoint, project/global same-name skill precedence, guardrails, and existing workflow role prompts.

## Non-goals

- Install arbitrary skills or MCP servers. Pi/package/MCP configuration remains the installation mechanism; profiles assign capabilities already available in the session or configuration.
- Make a profile an operating-system sandbox. An agent granted unrestricted shell or file-read tools can still inspect local files outside the profile abstraction; the profile boundary governs Pi skill routing and MCP-tool execution.
- Replace workflow topology, role prompts, model tiers, or generic built-in coding-tool permissions.
- Mutate user or project MCP configuration merely to assign a server to a profile.

## Persistence and precedence

A new `agent-profiles.json` is loaded from both Pi's global agent directory and `<project>/.pi/`. Each file contains a versioned document with `sharedSkills`, `sharedMcps`, and named `profiles`. Shared entries are granted to every effective profile. A profile contains its `description`, deterministic `systemPrompt` for custom agents (or a bundled-role reference), and explicit `skills` and `mcps` arrays.

The effective profile catalogue starts with bundled role defaults, overlays global profiles, then overlays project profiles by name. A higher-precedence profile replaces the lower definition; its effective capability set is the union of shared capability assignments from both scopes plus that profile's own lists. The browser identifies a profile as bundled, global, or project and reports when an entry shadows a lower-precedence one.

The selected main-assistant profile is session state, persisted with `pi.appendEntry()` and restored from the active session branch. New sessions default to `general`, a bundled profile with the shared assignments only. A command flag, `--agent-profile <name>`, selects an explicit profile for one process; workflow children use that flag rather than inheriting the parent selection.

## Built-in starter profiles

Bundled defaults are intentionally conservative and completely editable:

- `general`: shared assignments only.
- `orchestrator`: `dispatching-parallel-agents` and workflow/orchestration guidance.
- `brainstormer`: `brainstorming`.
- `planner`: `writing-plans`, `using-worktrunk`, and `using-eregion`.
- `builder`: `test-driven-development`, `systematic-debugging`, and `verification-before-completion`.
- `tester`: `test-driven-development`, `systematic-debugging`, and `verification-before-completion`.
- `reviewer`: `receiving-code-review`, `requesting-code-review`, and `finishing-a-development-branch`.
- `documentation`: documentation-relevant skills selected by the operator; no external MCP by default.
- `get-docs`: Context7 only, so external-library documentation retrieval remains purpose-limited.
- `designer`: `frontend-design` plus the existing task-routed UI skills as configured by the operator.

Existing workflow prompt files remain the source of each workflow role's behavioural instructions. The active-main-assistant version of a bundled role contributes the same role prompt as a structured `agent_profile` system-prompt section. Custom profiles receive a deterministic template containing the supplied responsibility description, capability boundaries, and normal Eregion/Pi rules; no nested model call is made during creation.

## Commands and interaction

`/create-agent` is an interactive wizard:

1. Request a valid profile name and a role/responsibility description.
2. Render the deterministic system prompt for review in an editor; the user may edit it before saving.
3. Show a scrollable, multi-select list of discovered skills, including their descriptions and source paths.
4. Show a scrollable, multi-select list of configured/registered MCP server names, descriptions, source, and connection state.
5. Ask whether to save globally or for the current trusted project, validate collisions/override intent, and atomically persist the profile.

`/switch-agent <name>` and `/swa <name>` validate the effective catalogue, record the new selection in session history, apply the profile tool policy immediately, and update a compact `agent:<name>` status indicator. Their argument completion lists effective profile names.

`/list-agents` and `/la` show a scrollable browser. Selecting a profile opens a detail view that shows source/override status, description, system-prompt preview, effective skills, and effective MCPs. Its actions edit the prompt/description, add/remove profile skills, add/remove profile MCPs, edit shared assignments, and delete a custom override after confirmation. Headless modes print the same information and require explicit command arguments for mutations rather than attempting a TUI dialogue.

The extension reads Pi's discovered skill list from `ctx.getSystemPromptOptions().skills`; this includes bundled, project, global, and installed package skills after normal Pi precedence resolution. It builds the MCP catalogue from configured global/project `mcp.json` entries plus extension-registered servers and registered `mcp__<server>__<tool>` namespaces, applying Pi's documented project-over-global server override rules. This gives creation a stable server list even when a configured server has not connected yet.

## Enforcement model

A new `extensions/eregion/agent-profiles/` extension owns loading, merge/validation, UI, commands, selected-profile persistence, and capability policy. It is registered only from `extensions/eregion/index.ts` under the same collision-aware package policy as other Eregion extensions.

Before every agent run, the extension sets `event.systemPromptOptions.skills` to the active profile's effective skill objects and sets/updates the `agent_profile` section. Thus only allowed skill metadata reaches the model. An `input` handler runs before Pi's skill-command expansion and handles `/skill:<name>` by rejecting a skill not in the effective list; it permits assigned skills to proceed normally.

The profile policy recognises MCP tools by Pi's `mcp__<normalized-server>__<tool>` naming convention. It removes unassigned direct MCP tools from the active tool list when they are registered, and a `tool_call` gate blocks every unassigned MCP call regardless of whether it is direct, deferred, codemode, or nested. Resource tools that name an MCP server are checked against the same allowlist. This is necessary because merely removing a direct declaration does not prevent codemode from calling a registered indirect MCP tool.

Profile selection does not narrow generic `read`, `bash`, `edit`, `write`, or third-party extension tools. Existing guardrails remain responsible for filesystem, shell, and sensitive-path permissions.

## Workflow and subagent integration

`SubagentOptions` gains a `profile` field. `buildPiSubagentArgs()`, the headless runner, and Herdr TUI process construction pass `--agent-profile <role-profile>` to every Pi child. Existing PBT/DPBT/PBR/DPBR role names are mapped explicitly: designer→`designer`, planner→`planner`, builder→`builder`, tester→`tester`, reviewer→`reviewer`, documentation→`documentation`, and getDocs→`get-docs`.

The workflow's existing `--tools` arrays remain its task-level generic-tool restrictions. Agent-profile enforcement intersects the role's capability policy with those arrays for MCP tools and filters skill metadata independently. The Get-Docs profile must include Context7 so its current Context7-only contract remains functional; planner, builder, and documentation sessions receive Context7 only if their own profile assignment permits it. Claude Code executor paths receive the profile prompt and allowlist instructions but cannot gain Pi-native runtime MCP gating; their existing provider bridge and workflow permissions remain unchanged and must be documented as that executor's limitation.

## Verification

Add focused unit tests for:

- global/project profile loading, schema validation, merge order, shared assignments, and bundled fallback profiles;
- deterministic custom prompt construction and atomic persistence;
- session restoration and `--agent-profile` precedence;
- `/create-agent`, switching aliases, completion, list/detail rendering, and non-TUI behaviour;
- skill filtering in `before_agent_start` and rejection of unassigned `/skill:` input;
- direct, deferred, codemode/nested, and resource MCP allowlist gates;
- MCP catalogue merging from global/project configuration and extension registrations;
- Pi child argument construction and every workflow-role-to-profile mapping;
- regression coverage proving the existing Context7 Get-Docs route remains permitted and unrelated roles do not receive it by default.

Run the package smoke test, complete unit suite, and workflow regression suite after implementation.

## Design calls

- The custom prompt is deterministic and reviewable rather than model-generated, avoiding an unexpected paid model turn, opaque prompt creation, and a dependency on a configured model during setup.
- Profiles are capability allowlists, not discovery filters. Skills remain installed and can be assigned later without reinstalling; the active agent simply does not receive or invoke them until assigned.
- The selection is session-scoped for main-assistant switching, while definitions are durable and layered globally/project-locally.
- The previous universal-skill-discovery design remains valid as the installation catalogue, but its process-wide advertisement behaviour is superseded by active-profile filtering.

# Claude Code Workflow-Phase Delegation Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let PBT-family workflow roles run in resumable, foreground Claude Code sessions while Pi continues to own all orchestration, quality gates, handoffs, and status UI.

**Architecture:** Add a resolved execution configuration (`pi`/`claude`) to workflow definitions and persisted run state, then dispatch at the existing `runSubagent()` seam. A dedicated Claude stream runner owns CLI process/session/event handling; a bridge turns Claude host permission requests into the existing parent Pi guardrail UI. Orchestrators stay provider-neutral by attaching a role execution context to every subagent invocation.

**Tech Stack:** TypeScript ESM, Node child processes/JSONL, TypeBox, Pi extension API/TUI, Claude Code CLI stream-json protocol, Bun test runner.

**Spec:** `docs/superpowers/specs/2026-10-26-claude-code-delegation-design.md`

## Global Constraints

- Pi alone owns workflow state transitions, phase ordering, quality gates, retry budgets, reports, and completion.
- Existing workflows default to `pi`; no existing model/effort configuration may be interpreted as Claude configuration.
- Valid executors are exactly `pi` and `claude`; valid Claude permission modes are `manual`, `plan`, and `dontAsk`.
- Reject `acceptEdits`, `auto`, and `bypassPermissions`; never pass `--dangerously-skip-permissions`.
- Claude runs foreground using print plus bidirectional stream JSON; do not use Claude `--bg`, `attach`, or worktrees.
- Use a generated Claude session UUID on the first role turn and `--resume` for every subsequent role turn and workflow resume.
- Preserve Claude’s normal user/project/local settings, `CLAUDE.md`, MCP tools, and built-in web research. Do not pass `--bare`, `--safe-mode`, or `--strict-mcp-config`.
- Do not persist raw Claude event payloads or sensitive work-document/tool content in workflow state or UI; journals must be redacted and bounded.
- Missing UI, malformed/disconnected permission protocol, timeout, cancellation, or rejected permission must deny and fail the phase; an explicitly selected provider never falls back to the other.
- Claude PBR/DPBR review is read-only first; only a passing Pi-owned final quality gate may unlock a separate same-session commit-finalization turn.
- Automated tests use a fake Claude executable only; never consume a Claude subscription or personal settings in CI.

## Review Focus

- **Old/resumed state with no executor fields:** `tests/workflow-execution.test.ts` must prove it resolves and resumes as Pi rather than changing providers.
- **A Claude stream event containing long or sensitive-looking tool input:** `tests/claude-subagent.test.ts` must prove state/progress diagnostics are redacted and capped while a valid final handoff still succeeds.
- **Concurrent Builder/Tester permission prompts:** `tests/claude-permission-bridge.test.ts` must prove a single queued Pi selector replies to the matching request and cancellation denies the other.
- **Invalid one-run provider flag or invalid project executor configuration:** `tests/workflow-execution.test.ts` must prove startup fails before spawning a child rather than silently selecting Pi.
- **Passing Claude review followed by failed Pi final quality:** `tests/claude-review-workflow.test.ts` must prove no finalize/commit turn is sent and no `HEAD` verification is attempted.

---

## File Structure

| Path | Responsibility |
| --- | --- |
| `extensions/eregion/one-for-all/execution.ts` | Executor/Claude option types, workflow/flag resolution, role-session record helpers, persisted-state compatibility. |
| `extensions/eregion/one-for-all/claude-protocol.ts` | Versioned stream-frame parsing/encoding, structured-handoff schema, stream redaction and bounded journal helpers. |
| `extensions/eregion/one-for-all/claude-subagent.ts` | Claude binary probe, foreground child lifecycle, session creation/resume, stream-to-progress conversion. |
| `extensions/eregion/global/guardrail-policy.ts` | Shared path/command classification, guardrail prompt text, and allow/deny/whitelist state changes used by Pi and Claude bridges. |
| `extensions/eregion/one-for-all/subagent.ts` | Provider-neutral dispatcher; existing Pi runner stays intact and delegates Claude selections to the new runner. |
| `extensions/eregion/one-for-all/workflows.ts` | Parse/merge/validate `execution` and `claude` workflow JSON. |
| `extensions/eregion/one-for-all/types.ts` | Persisted executor, Claude option, and role-session shapes. |
| `extensions/eregion/one-for-all/index.ts` | One-run provider flags, tool parameters, start/resume wiring, and usage text. |
| `extensions/eregion/one-for-all/{orchestrator,build-orchestrator,review-orchestrator,documentation}.ts` | Resolve execution once per run and pass a role execution context to every child invocation. |
| `extensions/eregion/one-for-all/{cleanup,state,report}.ts` | Claude local-journal cleanup and executor/session visibility in status and reports. |
| `extensions/eregion/global/{guardrails,guardrails-relay}.ts` | Consume extracted shared policy without changing Pi-child relay semantics. |
| `tests/claude-fixture.mjs` | Scripted fake Claude CLI that reads/writes recorded stream JSON frames; never authenticates. |
| `tests/{workflow-execution,claude-subagent,claude-permission-bridge,claude-review-workflow}.test.ts` | Deterministic coverage for configuration, runner/protocol, permission, and review-finalization behaviour. |
| `README.md`, `extensions/eregion/one-for-all/docs.md`, `skills/using-eregion/reference/{workflows,extensions}.md` | Public configuration, flags, safety, session/resume, and cleanup documentation. |

### Task 1: Define and resolve workflow execution configuration

**Files:**
- Create: `extensions/eregion/one-for-all/execution.ts`
- Modify: `extensions/eregion/one-for-all/types.ts`
- Modify: `extensions/eregion/one-for-all/workflows.ts`
- Test: `tests/workflow-execution.test.ts`

**Interfaces:**
- Produces `SubagentExecutor`, `ClaudeExecutionOptions`, `ResolvedExecution`, `AgentSessionRecord`, `resolveExecution(definition, overrides)`, and `executionForRole(state, role)`.
- `WorkflowDefinition` gains optional parsed `execution`, `claude`, and `configurationError` fields.
- `WorkflowState` gains optional `agentExecutors`, `claudeOptions`, `agentSessions`, and `claudeCliVersion` fields, all readable when absent.

- [ ] **Step 1: Write failing execution-resolution tests**

```ts
assert.deepEqual(resolveExecution(definition({ execution: { default: "claude", tester: "pi" } })), {
  executors: { planner: "claude", builder: "claude", tester: "pi", /* every role */ },
  claude: { builder: { permissionMode: "manual" }, /* every Claude role */ },
});
assert.match(loadWorkflowDefinitions(cwd).find((item) => item.id === "pbt-simple")!.configurationError!, /execution\.builder.*claude|pi/i);
assert.throws(() => resolveExecution(definition(), { default: "invalid" as any }), /provider/i);
```

Include project override inheritance, command override precedence, rejection of `acceptEdits`/`auto`/`bypassPermissions`, and an old `WorkflowState` resolving entirely to `pi`.

- [ ] **Step 2: Run the new tests to verify they fail**

Run: `bun test tests/workflow-execution.test.ts`

Expected: FAIL because execution configuration and resolver exports do not exist.

- [ ] **Step 3: Implement typed configuration parsing and resolution**

Create `execution.ts` with all role names sourced from `SUBAGENT_ROLES`; normalize only supported executor and Claude settings; fill omitted executor values with `pi` and omitted Claude permission mode with `manual`. Add `parseExecutionConfiguration()` to `workflows.ts`, merge a project override field-by-field with the bundled definition, and preserve an explicit validation error for startup rather than ignoring malformed values. Do not modify `SubagentModels`, `SubagentEfforts`, or their precedence.

- [ ] **Step 4: Persist-compatible state support**

Add the optional fields in `types.ts`; implement `executionForRole(state, role)` so old state returns Pi and new state returns the recorded executor/options/session. Keep actual state writes for the orchestrator wiring task.

- [ ] **Step 5: Run the configuration tests**

Run: `bun test tests/workflow-execution.test.ts`

Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add extensions/eregion/one-for-all/execution.ts extensions/eregion/one-for-all/types.ts extensions/eregion/one-for-all/workflows.ts tests/workflow-execution.test.ts
git commit -m "feat: add workflow executor configuration"
```

### Task 2: Capture the Claude CLI protocol contract and implement the foreground runner

**Files:**
- Create: `extensions/eregion/one-for-all/claude-protocol.ts`
- Create: `extensions/eregion/one-for-all/claude-subagent.ts`
- Create: `tests/claude-fixture.mjs`
- Test: `tests/claude-subagent.test.ts`

**Interfaces:**
- Produces `probeClaudeCli(options)`, `buildClaudeSubagentArgs(options)`, and `runClaudeSubagent(options): Promise<AgentResult>`.
- `runClaudeSubagent` consumes an executor role/options, a prior `AgentSessionRecord | undefined`, and `onSession(record)` callback; it emits existing `ProgressEvent`s and returns JSON handoff text in `AgentResult.output`.
- `claude-protocol.ts` exports frame parser/encoder functions and `phaseHandoffJsonSchema()`.

- [ ] **Step 1: Perform the manual protocol capture in a disposable repository**

Run a harmless, manually approved Claude command against the installed version with print, stream JSON, host permission prompting, structured output, a harmless tool event, denied permission request, and `--resume`. Save **redacted** stdin/stdout fixtures only under the test fixture directory; record the CLI version in a comment. Do not capture work-document contents, credentials, or real project paths.

Expected: a documented 2.1.310-compatible frame sample from which the parser can distinguish assistant/tool/result/permission/control frames.

- [ ] **Step 2: Write failing fake-CLI runner tests**

Use `CLAUDE_CODE_BIN` to invoke `tests/claude-fixture.mjs`. Assert first turn includes a UUID `--session-id`, later turn uses the same `--resume` ID, agent prompt file is appended, normal Claude settings are not disabled, and no dangerous bypass flag occurs. Assert assistant/tool frames become progress events; a structured final handoff becomes `AgentResult.output`; abort/timeout/malformed final output fail without Pi fallback; journal text is redacted/truncated.

- [ ] **Step 3: Run the runner tests to verify they fail**

Run: `bun test tests/claude-subagent.test.ts`

Expected: FAIL because the protocol and runner modules do not exist.

- [ ] **Step 4: Implement the isolated stream protocol adapter**

In `claude-protocol.ts`, define strict discriminated parsing for only the captured frame shapes; ignore safely bounded unknown informational frames, but reject malformed terminal/control frames. Encode prompt and control-response frames, generate the phase handoff JSON Schema from the existing `PhaseHandoff` contract, redact known credential/token fields recursively, and cap journal/UI strings before writing `claude-<role>.events.jsonl`.

- [ ] **Step 5: Implement `runClaudeSubagent`**

Locate `CLAUDE_CODE_BIN` or `claude`, probe `--version` and required flags before spawning, then use `spawn()` with `shell: false`, the target cwd, print/stream/host-permission/structured-output options, and `--session-id` or `--resume`. Read the agent markdown path through Claude’s append-system-prompt-file flag. Preserve normal settings by omitting bare/safe/strict switches. Apply the existing SIGTERM then SIGKILL timeout/abort policy, update `onSession` before and after each turn, and never attempt to authenticate or fall back to Pi.

- [ ] **Step 6: Run the runner tests**

Run: `bun test tests/claude-subagent.test.ts`

Expected: PASS.

- [ ] **Step 7: Commit**

```bash
git add extensions/eregion/one-for-all/claude-protocol.ts extensions/eregion/one-for-all/claude-subagent.ts tests/claude-fixture.mjs tests/claude-subagent.test.ts
git commit -m "feat: add streaming Claude Code subagent runner"
```

### Task 3: Bridge Claude permission requests through Pi guardrails

**Files:**
- Create: `extensions/eregion/global/guardrail-policy.ts`
- Modify: `extensions/eregion/global/guardrails.ts`
- Modify: `extensions/eregion/global/guardrails-relay.ts`
- Modify: `extensions/eregion/one-for-all/claude-protocol.ts`
- Modify: `extensions/eregion/one-for-all/claude-subagent.ts`
- Test: `tests/claude-permission-bridge.test.ts`
- Test: `tests/guardrails.test.ts`
- Test: `tests/guardrails-relay.test.ts`

**Interfaces:**
- Produces `classifyGuardrailRequest(request, cwd)`, `renderGuardrailPrompt(request)`, and `applyGuardrailChoice(choice, request, cwd)` from `guardrail-policy.ts`.
- `runClaudeSubagent` receives `permissionContext`, `permissionWorkflow`, role, phase, and an abort signal, and writes a matching protocol control response for each permission request.

- [ ] **Step 1: Write failing bridge/policy tests**

Test a Claude native read/edit/bash request against a sensitive/outside path, a normal native tool request, reject, stop, selector cancellation, no UI, protocol mismatch, child abort, and two parallel requests. Assert all unanswerable cases emit a deny response and fail the phase. Assert existing Pi tool interception and relay tests still cover session/project/global whitelist choices.

- [ ] **Step 2: Run permission tests to verify they fail**

Run: `bun test tests/claude-permission-bridge.test.ts tests/guardrails.test.ts tests/guardrails-relay.test.ts`

Expected: FAIL because no shared policy or Claude response bridge exists.

- [ ] **Step 3: Extract shared guardrail policy without changing existing semantics**

Move path inspection, bash classification, prompt rendering, and allow-once/session/whitelist updates from `guardrails.ts` into `guardrail-policy.ts`. Keep the existing Pi extension and socket relay as thin consumers of those exports; retain the current queue in `selectGuardrailPermission()` so Pi-child and Claude requests serialize together.

- [ ] **Step 4: Implement host-control permission handling**

Map captured Claude permission frames to a sanitized shared-policy request. Always show a queued parent prompt for a Claude request; use shared classification to enrich/guard file and bash operations. Return the protocol’s exact allow/deny control frame only for the correlated request ID. Treat invalid payloads, unavailable selector, timeout, unknown choice, and stop as denial; abort the current phase for “Reject and stop execution.” Do not persist raw request payloads or grant durable Claude policy changes.

- [ ] **Step 5: Run regression tests**

Run: `bun test tests/claude-permission-bridge.test.ts tests/guardrails.test.ts tests/guardrails-relay.test.ts`

Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add extensions/eregion/global/guardrail-policy.ts extensions/eregion/global/guardrails.ts extensions/eregion/global/guardrails-relay.ts extensions/eregion/one-for-all/claude-protocol.ts extensions/eregion/one-for-all/claude-subagent.ts tests/claude-permission-bridge.test.ts tests/guardrails.test.ts tests/guardrails-relay.test.ts
git commit -m "feat: bridge Claude permissions through Pi guardrails"
```

### Task 4: Dispatch every ordinary workflow role through its resolved executor

**Files:**
- Modify: `extensions/eregion/one-for-all/subagent.ts`
- Modify: `extensions/eregion/one-for-all/orchestrator.ts`
- Modify: `extensions/eregion/one-for-all/build-orchestrator.ts`
- Modify: `extensions/eregion/one-for-all/documentation.ts`
- Modify: `extensions/eregion/one-for-all/cleanup.ts`
- Modify: `extensions/eregion/one-for-all/state.ts`
- Modify: `extensions/eregion/one-for-all/report.ts`
- Test: `tests/workflow-execution.test.ts`
- Test: `tests/get-docs-orchestration.test.ts`
- Test: `tests/get-docs-pbt-integration.test.ts`
- Test: `tests/get-docs-cleanup.test.ts`

**Interfaces:**
- `SubagentOptions` gains `execution: ResolvedRoleExecution` and `onSession(record)`; `runSubagent()` dispatches to Pi or Claude.
- Each runner persists its resolved execution map/options before first phase and passes `executionForRole(state, role)` to Designer, Planner, Builder, Tester, Get-Docs, and Documentation turns.

- [ ] **Step 1: Extend failing workflow tests**

Assert a mixed PBT workflow configuration sends Builder/Planner/Get-Docs through the fake Claude runner while Tester remains Pi, preserves the initial parallel Build/Test barrier, persists session records before repair turns, and reuses a Claude Builder session after stop/resume. Assert configured Claude `/b` and `--docs` route both Builder and Documentation appropriately; cleanup removes only local Claude journals and never deletes an external session.

- [ ] **Step 2: Run the affected tests to verify they fail**

Run: `bun test tests/workflow-execution.test.ts tests/get-docs-orchestration.test.ts tests/get-docs-pbt-integration.test.ts tests/get-docs-cleanup.test.ts`

Expected: FAIL because ordinary orchestrators only construct Pi child options.

- [ ] **Step 3: Make `runSubagent()` provider-neutral**

Keep `runSubagentHeadless`/Herdr as the Pi path. Dispatch `execution.executor === "claude"` to `runClaudeSubagent`; reject Herdr for Claude rather than creating a misleading Pi tab. Supply a single callback that updates `state.agentSessions` and atomically `saveState()` whenever Claude allocates or completes a session.

- [ ] **Step 4: Wire resolved execution into PBT/DPBT, just-build, Get-Docs, and final documentation**

At new-run creation resolve execution once, write `agentExecutors`, resolved non-secret Claude options, and probe version to state; on resume use persisted fields. Add a local `subagentExecution(role)` helper in each orchestrator so every existing `runSubagent` call receives the correct role context, including planner/build Get-Docs mediator continuations, tester authoring/verification/repair, design, and docs. Leave all quality command execution in Pi.

- [ ] **Step 5: Surface and clean state safely**

Add executor/session summaries to `summarizeState`, `inspectState`, and final report without session transcript content. Extend cleanup to remove `claude-*.events.jsonl` journals but retain state session IDs and never invoke a Claude deletion command.

- [ ] **Step 6: Run workflow regression tests**

Run: `bun test tests/workflow-execution.test.ts tests/get-docs-orchestration.test.ts tests/get-docs-pbt-integration.test.ts tests/get-docs-cleanup.test.ts tests/workflow-ui.test.ts`

Expected: PASS.

- [ ] **Step 7: Commit**

```bash
git add extensions/eregion/one-for-all/subagent.ts extensions/eregion/one-for-all/orchestrator.ts extensions/eregion/one-for-all/build-orchestrator.ts extensions/eregion/one-for-all/documentation.ts extensions/eregion/one-for-all/cleanup.ts extensions/eregion/one-for-all/state.ts extensions/eregion/one-for-all/report.ts tests/workflow-execution.test.ts tests/get-docs-orchestration.test.ts tests/get-docs-pbt-integration.test.ts tests/get-docs-cleanup.test.ts tests/workflow-ui.test.ts
git commit -m "feat: route workflow roles through configured executors"
```

### Task 5: Add command/tool provider overrides and preserve them on resume

**Files:**
- Modify: `extensions/eregion/one-for-all/index.ts`
- Modify: `extensions/eregion/one-for-all/orchestrator.ts`
- Modify: `extensions/eregion/one-for-all/build-orchestrator.ts`
- Modify: `extensions/eregion/one-for-all/review-orchestrator.ts`
- Test: `tests/workflow-execution.test.ts`
- Test: `tests/workflow-ui.test.ts`

**Interfaces:**
- Command parser returns `{ request, interactive, documentationRequested, executionOverrides, valid }`.
- `pbt_start` schema gains optional `provider` and optional provider field for every supported role.
- `startDefinition()` accepts resolved overrides; resume deliberately passes none and uses persisted state.

- [ ] **Step 1: Write failing command and tool tests**

Assert `/pbt --provider claude --provider-tester pi add feature` strips only recognized flags from the request, supports the same flags for `/dpbt`, `/pbr`, `/dpbr`, `/b`, and `/flow`, and rejects unknown/invalid provider flags with usage text. Assert `pbt_start` has matching TypeBox parameters and persisted execution wins if a resumed workflow definition later changes.

- [ ] **Step 2: Run the command tests to verify they fail**

Run: `bun test tests/workflow-execution.test.ts tests/workflow-ui.test.ts`

Expected: FAIL because parser/tool schemas do not expose provider overrides.

- [ ] **Step 3: Implement flag parsing and start wiring**

Recognize `--provider <pi|claude>` and `--provider-<role> <pi|claude>` as token pairs, retain existing `--interactive`, `--docs`, and request parsing, and update all usage/catalog help strings. Map tool parameters to the same override object. Resolve at new-run creation only; do not allow resume flags to replace a stored topology.

- [ ] **Step 4: Run command/UI regression tests**

Run: `bun test tests/workflow-execution.test.ts tests/workflow-ui.test.ts`

Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add extensions/eregion/one-for-all/index.ts extensions/eregion/one-for-all/orchestrator.ts extensions/eregion/one-for-all/build-orchestrator.ts extensions/eregion/one-for-all/review-orchestrator.ts tests/workflow-execution.test.ts tests/workflow-ui.test.ts
git commit -m "feat: add one-run workflow provider overrides"
```

### Task 6: Enforce Claude’s two-turn PBR/DPBR review and commit protocol

**Files:**
- Modify: `extensions/eregion/one-for-all/review-orchestrator.ts`
- Modify: `extensions/eregion/one-for-all/prompts.ts`
- Modify: `extensions/eregion/one-for-all/handoffs.ts`
- Modify: `extensions/eregion/one-for-all/types.ts`
- Test: `tests/claude-review-workflow.test.ts`
- Test: `tests/review-workflow.test.ts`
- Test: `tests/subagent-tools.test.ts`

**Interfaces:**
- Add `buildReviewFinalizeTask(review: PhaseHandoff): string`.
- A Claude `review` handoff reports pass/fail and evidence but no commit SHA; a `review-finalize` handoff returns the commit SHA.
- Pi-provider reviewer behaviour stays under its existing plan-only commit exception.

- [ ] **Step 1: Write failing review-sequencing tests**

Use fake execution callbacks to assert Claude Reviewer first runs under `plan`, returns pass without a commit, Pi runs every final-review quality command, then the same Claude session receives exactly one finalize task under manual bridged permission. Assert failed quality, failed review, malformed finalize output, denied staging/commit, and SHA/HEAD mismatch all complete without a commit success. Assert Pi Reviewer still receives its existing plan-only exception.

- [ ] **Step 2: Run review tests to verify they fail**

Run: `bun test tests/claude-review-workflow.test.ts tests/review-workflow.test.ts tests/subagent-tools.test.ts`

Expected: FAIL because review currently commits during the initial review turn.

- [ ] **Step 3: Split only the Claude review path**

Resolve and persist review execution like every other role. For Claude, force first review options to `permissionMode: "plan"`, update the review prompt to forbid commit and omit `commitSha`, validate the passing review, run Pi’s final quality gate, then resume the same `agentSessions.reviewer` session with `buildReviewFinalizeTask()`. Permit only the final stage/commit request through the manual bridge, validate the returned SHA, and independently compare it with `git HEAD`. Retain the current one-turn Pi reviewer path unchanged.

- [ ] **Step 4: Run review regression tests**

Run: `bun test tests/claude-review-workflow.test.ts tests/review-workflow.test.ts tests/subagent-tools.test.ts`

Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add extensions/eregion/one-for-all/review-orchestrator.ts extensions/eregion/one-for-all/prompts.ts extensions/eregion/one-for-all/handoffs.ts extensions/eregion/one-for-all/types.ts tests/claude-review-workflow.test.ts tests/review-workflow.test.ts tests/subagent-tools.test.ts
git commit -m "feat: gate Claude reviewer commits after Pi quality checks"
```

### Task 7: Document the supported operation and run full verification

**Files:**
- Modify: `README.md`
- Modify: `extensions/eregion/one-for-all/docs.md`
- Modify: `skills/using-eregion/reference/workflows.md`
- Modify: `skills/using-eregion/reference/extensions.md`
- Test: `tests/documentation.test.ts`

**Interfaces:**
- Documents the `execution`/`claude` JSON shape, role names, command/tool flags, session/resume/cleanup behaviour, foreground limitation, and permission bridge guarantees.

- [ ] **Step 1: Write failing documentation assertions**

Extend documentation tests to require an executable JSON configuration example, all one-run override flags, explicit Pi-default/backward-compatibility language, no-bypass/fail-closed permission statement, Claude session resumption, and the PBR/DPBR two-turn commit gate.

- [ ] **Step 2: Run documentation test to verify it fails**

Run: `bun test tests/documentation.test.ts`

Expected: FAIL because the public references do not mention Claude execution.

- [ ] **Step 3: Update operator and architecture documentation**

Document mixed-role selection and per-project overrides; distinguish Pi models/efforts from Claude model/effort; show command and `pbt_start` use; explain why Claude is foreground and why cleanup cannot delete its global transcript. State that normal Claude settings/MCP/work docs are intentionally retained and all unanswerable bridge permissions deny.

- [ ] **Step 4: Run the complete test suite and static smoke checks**

Run: `bun test tests/*.test.ts && git diff --check`

Expected: all tests PASS and no whitespace errors.

- [ ] **Step 5: Run the manual disposable-repository smoke test**

Use a temporary Git repository and explicit `--provider claude` to verify: visible progress, one safe bridged permission decision, valid handoff, same-session repair/resume, and cleanup preserving state. Do not run against a work project or record sensitive data.

Expected: Pi displays Claude phase progress; the persisted run contains a Claude session ID; resume reuses it; no bypass flag is present.

- [ ] **Step 6: Commit**

```bash
git add README.md extensions/eregion/one-for-all/docs.md skills/using-eregion/reference/workflows.md skills/using-eregion/reference/extensions.md tests/documentation.test.ts
git commit -m "docs: document Claude Code workflow delegation"
```

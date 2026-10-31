# Claude Phase Lifecycle Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Persist every Claude phase as an explicit state machine and enforce exactly-once prompt submission for host-streamed and interactive Herdr execution.

**Architecture:** Add a pure, persistence-backed Claude phase-turn ledger to `WorkflowState`; it creates immutable per-attempt records, validates lifecycle transitions, hashes tasks, and returns either a submit permit or recovery instruction. Thread that lifecycle through the common Claude runner, where it guards the two real submission sites. Keep the existing per-role `agentSessions` checkpoint as a companion record, and use `requireHandoff()` to mark the runner-produced handoff as validated only after the workflow contract accepts it.

**Tech Stack:** TypeScript ESM, Node built-ins (`crypto`, `node:test`, filesystem), Bun test runner, Claude stream-json fixture, Herdr fixtures, Worktrunk worktree.

**Spec:** `docs/superpowers/specs/2026-10-30-claude-phase-lifecycle-design.md`

## Global Constraints

- Persist raw task/prompt text, Claude transcript content, permission payloads, relay endpoints, and relay credentials nowhere in `state.json`; persist only SHA-256 task hashes and bounded diagnostic strings.
- Lifecycle states are exactly `created`, `terminal-ready`, `Claude-started`, `phase-prompt-submitted`, `waiting-for-permission`, `waiting-for-workspace-trust`, `working`, `handoff-written`, `handoff-validated`, `completed`, `failed`, and `stopped`.
- `completed`, `failed`, and `stopped` are terminal; no transition may leave a terminal state.
- A `phaseTurnId` may have a submission count of only one. Retrying creates a new record and records timestamp/reason plus the prior turn ID.
- A matching role, phase, executor mode, and task hash with a non-terminal submitted turn must never send another prompt; it must poll/recover the recorded turn or stop it explicitly when recovery is impossible.
- Executor modes are named exactly `host-streamed` and `interactive-herdr`.
- Preserve existing Pi-native execution behaviour and fixture-only verification; `bun run verify:all` must not require Claude credentials or Herdr.

## Review Focus

- **Interrupted host process:** test that a persisted non-terminal host-streamed turn becomes an explicitly diagnosed `stopped` record and does not write the original prompt again.
- **Interactive workspace trust:** test that a blocked Herdr agent is polled until idle and produces one `agent prompt` invocation, with a `waiting-for-workspace-trust` transition.
- **Stale Herdr identity:** test that an absent recorded agent/pane without a valid nonce-bound handoff is `stopped`, not restarted and re-prompted.
- **Handoff contract failure:** test that malformed or phase-invalid output transitions from `handoff-written` to `failed`, rather than being reported as a completed turn.
- **Legacy/Pi-only state:** test that runs without a ledger remain readable and that Pi-only workflows do not create Claude phase records.

---

### Task 1: Define and persist the phase-turn domain model

**Files:**
- Modify: `extensions/eregion/one-for-all/types.ts`
- Create: `extensions/eregion/one-for-all/claude-phase-lifecycle.ts`
- Modify: `extensions/eregion/one-for-all/state.ts`
- Test: `tests/claude-phase-lifecycle.test.ts`

**Interfaces:**
- Consumes: `WorkflowState`, `saveState(cwd, state, pi, mirrorToSession?)`, and `SubagentRole`.
- Produces: `ClaudePhaseTurn`, `ClaudePhaseTurnState`, `ClaudeExecutorMode`, `ClaudePhaseLifecycle`, `createClaudePhaseLifecycle(state, persist)`, and `taskHash(task)`.

- [ ] **Step 1: Write failing unit tests for lifecycle records and transition validation**

```ts
test("creates one hash-addressed host-streamed turn and permits exactly one submission", () => {
  const lifecycle = createClaudePhaseLifecycle(state, persist);
  const prepared = lifecycle.prepare({ role: "builder", phase: "build-1", task: "implement it", mode: "host-streamed" });
  assert.equal(prepared.action, "submit");
  lifecycle.transition(prepared.turn.phaseTurnId, "phase-prompt-submitted");
  assert.throws(() => lifecycle.transition(prepared.turn.phaseTurnId, "phase-prompt-submitted"), /submission/i);
});

test("returns recovery for a matching submitted non-terminal turn", () => {
  // Persist the first submitted turn, recreate the lifecycle, and prepare the same input.
  assert.equal(lifecycle.prepare(input).action, "recover");
});
```

Also cover SHA-256 determinism, terminal transition rejection, retry linkage/reason/timestamp, and legacy state without `claudePhaseTurns`.

- [ ] **Step 2: Run the new lifecycle tests to verify they fail**

Run: `bun test tests/claude-phase-lifecycle.test.ts`

Expected: FAIL because the lifecycle module and `WorkflowState.claudePhaseTurns` do not exist.

- [ ] **Step 3: Implement the state types and pure lifecycle module**

Add `claudePhaseTurns?: Record<string, ClaudePhaseTurn>` to `WorkflowState`. In `claude-phase-lifecycle.ts`, use `createHash("sha256")` for task hashes; generate `phaseTurnId` with `randomUUID()`; validate all declared transition edges; bound reason strings/history; and expose `prepare`, `transition`, and `attachSession` methods. `prepare` must find non-terminal submitted matches by role, phase, task hash, and executor mode and return `{ action: "recover", turn }`; otherwise it creates a fresh `created → terminal-ready` record and persists it. Each mutation invokes the injected persistence callback, which the integration layer will back with atomic `saveState()`.

- [ ] **Step 4: Run the lifecycle tests to verify they pass**

Run: `bun test tests/claude-phase-lifecycle.test.ts`

Expected: PASS.

- [ ] **Step 5: Commit the domain model**

```bash
git add extensions/eregion/one-for-all/types.ts extensions/eregion/one-for-all/claude-phase-lifecycle.ts extensions/eregion/one-for-all/state.ts tests/claude-phase-lifecycle.test.ts
git commit -m "feat: persist Claude phase lifecycle records"
```

### Task 2: Guard host-streamed Claude prompt submission

**Files:**
- Modify: `extensions/eregion/one-for-all/subagent.ts`
- Modify: `extensions/eregion/one-for-all/claude-subagent.ts`
- Modify: `extensions/eregion/one-for-all/types.ts`
- Modify: `extensions/eregion/one-for-all/handoffs.ts`
- Test: `tests/claude-subagent.test.ts`
- Test: `tests/claude-phase-lifecycle.test.ts`

**Interfaces:**
- Consumes: `ClaudePhaseLifecycle.prepare(input)`, `transition(id, state, details?)`, and `AgentResult`.
- Produces: optional `SubagentOptions.claudeLifecycle`, an `AgentResult` handoff-validation hook, and host lifecycle transitions around the stream-json runner.

- [ ] **Step 1: Write failing runner tests for host exactly-once and handoff states**

Extend the Claude fixture to count received user prompt frames. Assert that the first call transitions through `Claude-started`, `phase-prompt-submitted`, `working`, and `handoff-written`, and that `requireHandoff()` completes it through `handoff-validated` and `completed`. Recreate a lifecycle with the persisted submitted record, invoke the same host task again, and assert the fixture receives no second prompt and the result reports recovery/stoppage rather than replay.

- [ ] **Step 2: Run the focused runner tests to verify they fail**

Run: `bun test tests/claude-subagent.test.ts tests/claude-phase-lifecycle.test.ts`

Expected: FAIL because `runClaudeSubagent()` has no lifecycle guard and sends every stdin frame.

- [ ] **Step 3: Implement host lifecycle callbacks at the real submission boundary**

Add an optional Claude-only lifecycle field to `SubagentOptions`, pass it through `runSubagent()`, and have `runClaudeSubagent()` prepare a `host-streamed` turn before spawning. Attach the active Claude session checkpoint to the turn. Immediately before `child.stdin.write(encodeClaudeUserPrompt(options.task))`, transition to `phase-prompt-submitted`; this is the only code path that increments submission count.

Map stream control requests to `waiting-for-permission`, normal progress to `working`, structured result capture to `handoff-written`, and timeout/abort/spawn/permission errors to `failed` or `stopped` with a bounded reason. When `prepare()` returns recovery for a host turn, do not spawn/send the task; mark a no-longer-recoverable foreground record `stopped` with an explicit parent/process-loss reason and return a failing/stopped `AgentResult`.

Add an optional non-persisted handoff-validation callback to `AgentResult`. Update `requireHandoff()` to invoke it only after its existing parse/phase/iteration validation succeeds, and to mark the turn failed before rethrowing when validation fails.

- [ ] **Step 4: Run the focused runner tests to verify they pass**

Run: `bun test tests/claude-subagent.test.ts tests/claude-phase-lifecycle.test.ts`

Expected: PASS, including exactly one fixture prompt and terminal diagnostic data.

- [ ] **Step 5: Commit the host guard**

```bash
git add extensions/eregion/one-for-all/subagent.ts extensions/eregion/one-for-all/claude-subagent.ts extensions/eregion/one-for-all/types.ts extensions/eregion/one-for-all/handoffs.ts tests/claude-subagent.test.ts tests/claude-phase-lifecycle.test.ts
git commit -m "fix: guard Claude host phase prompt replay"
```

### Task 3: Recover interactive Herdr phases without re-prompting

**Files:**
- Modify: `extensions/eregion/one-for-all/claude-subagent.ts`
- Modify: `extensions/eregion/one-for-all/claude-interactive.ts`
- Test: `tests/workflow-execution.test.ts`
- Test: `tests/claude-interactive-hook.test.ts`
- Test: `tests/claude-phase-lifecycle.test.ts`

**Interfaces:**
- Consumes: `ClaudePhaseLifecycle` interactive turn metadata, `herdrAgentGet`, `herdrAgentPromptWait`, and `readClaudeInteractiveHandoff(handoffPath, nonce)`.
- Produces: nonce/path/Herdr identity updates on the durable turn and a recover-or-poll interactive runner branch.

- [ ] **Step 1: Write failing interactive tests for trust, persisted handoff, and stale recovery**

Update the Herdr fixture test to inject a lifecycle and assert one `agent prompt` call while the turn visits `waiting-for-workspace-trust`, then reaches a validated/completed handoff. Add a resume fixture with a previously submitted live agent and handoff path/nonce; assert it polls `agent get` and reads the existing handoff without `agent prompt`. Add a missing-agent/no-handoff case and assert terminal `stopped` with a stale-resource reason and no prompt/start call.

- [ ] **Step 2: Run the interactive tests to verify they fail**

Run: `bun test tests/workflow-execution.test.ts tests/claude-interactive-hook.test.ts tests/claude-phase-lifecycle.test.ts`

Expected: FAIL because interactive execution always constructs fresh artifacts and calls `herdr agent prompt`.

- [ ] **Step 3: Implement interactive phase preparation, polling, and lifecycle transitions**

Prepare the `interactive-herdr` turn before creating a tab. Persist session ID, Herdr agent/tab/pane IDs, handoff path, and nonce as soon as each becomes known. Transition to `Claude-started` only after `herdr agent start` succeeds and to `phase-prompt-submitted` immediately before `herdrAgentPromptWait()`.

For a recovery decision, first try the recorded nonce-bound handoff; otherwise poll the recorded live Herdr agent. A blocked agent transitions to `waiting-for-workspace-trust`; a live/idle agent transitions to `working` and is polled until it writes the recorded handoff. Never create a replacement tab or call `herdrAgentPromptWait()` for that submitted turn. If no recoverable agent and no valid handoff remain, transition to `stopped` with the recorded coordinates intact.

Retain non-secret handoff coordinates in the ledger while keeping hook settings and relay credentials ephemeral. Change interactive cleanup only so it never erases the diagnostic ledger or a handoff that must still be polled; preserve existing permission-hook fail-closed behaviour between phases.

- [ ] **Step 4: Run the interactive tests to verify they pass**

Run: `bun test tests/workflow-execution.test.ts tests/claude-interactive-hook.test.ts tests/claude-phase-lifecycle.test.ts`

Expected: PASS, including trust polling, nonce validation, and zero replay prompts.

- [ ] **Step 5: Commit interactive recovery**

```bash
git add extensions/eregion/one-for-all/claude-subagent.ts extensions/eregion/one-for-all/claude-interactive.ts tests/workflow-execution.test.ts tests/claude-interactive-hook.test.ts tests/claude-phase-lifecycle.test.ts
git commit -m "fix: recover submitted interactive Claude phases"
```

### Task 4: Wire all workflow callers and expose diagnostics

**Files:**
- Modify: `extensions/eregion/one-for-all/orchestrator.ts`
- Modify: `extensions/eregion/one-for-all/build-orchestrator.ts`
- Modify: `extensions/eregion/one-for-all/review-orchestrator.ts`
- Modify: `extensions/eregion/one-for-all/documentation.ts`
- Modify: `extensions/eregion/one-for-all/get-docs.ts`
- Modify: `extensions/eregion/one-for-all/state.ts`
- Modify: `extensions/eregion/one-for-all/report.ts`
- Test: `tests/workflow-execution.test.ts`
- Test: `tests/claude-review-workflow.test.ts`
- Test: `tests/get-docs-orchestration.test.ts`

**Interfaces:**
- Consumes: `createClaudePhaseLifecycle(state, persist)` and `SubagentOptions.claudeLifecycle`.
- Produces: one shared lifecycle per workflow state, persisted through each orchestration callback, plus state/report summaries of the latest Claude turns.

- [ ] **Step 1: Write failing workflow integration tests for shared persistence and observability**

Assert a Claude `/b` run persists a completed phase-turn containing task hash, mode, submission count, session ID, and terminal timestamps. Assert a resumed run feeds the same durable lifecycle to the Builder and does not replay a non-terminal turn. Add source/behaviour tests that documentation, Get-Docs, PBT/DPBT, and review orchestration pass the lifecycle alongside their existing executor/session callbacks. Assert `summarizeState()` and `buildFinalReport()` render state, hash prefix, mode, submission count, and non-secret identity/reason fields without raw task or nonce values.

- [ ] **Step 2: Run the workflow integration tests to verify they fail**

Run: `bun test tests/workflow-execution.test.ts tests/claude-review-workflow.test.ts tests/get-docs-orchestration.test.ts`

Expected: FAIL because workflow callers do not construct/pass a phase lifecycle and reports lack phase-turn diagnostics.

- [ ] **Step 3: Construct one lifecycle from each workflow state and use it for all Claude children**

Create a small orchestration helper if needed so every existing `progress(...)`/`runSubagent(...)` call receives the same lifecycle instance backed by `saveState(cwd, state, pi, false)` and the existing UI/progress update path. Ensure `recordAgentSession()` additionally attaches new session/Herdr values to an active matching phase turn without altering legacy `agentSessions` semantics.

Add concise summaries/reports for the most recent turn per role, showing only hash prefix, state, mode, submission count, session/Herdr IDs, timestamps, and retry/resume/terminal reason. Keep absent ledgers compatible with historical state files and avoid creating them for Pi-only roles.

- [ ] **Step 4: Run the workflow integration tests to verify they pass**

Run: `bun test tests/workflow-execution.test.ts tests/claude-review-workflow.test.ts tests/get-docs-orchestration.test.ts`

Expected: PASS.

- [ ] **Step 5: Commit the orchestration and observability wiring**

```bash
git add extensions/eregion/one-for-all/orchestrator.ts extensions/eregion/one-for-all/build-orchestrator.ts extensions/eregion/one-for-all/review-orchestrator.ts extensions/eregion/one-for-all/documentation.ts extensions/eregion/one-for-all/get-docs.ts extensions/eregion/one-for-all/state.ts extensions/eregion/one-for-all/report.ts tests/workflow-execution.test.ts tests/claude-review-workflow.test.ts tests/get-docs-orchestration.test.ts
git commit -m "feat: expose durable Claude phase lifecycle state"
```

### Task 5: Document, inspect, and verify the completed feature

**Files:**
- Modify: `extensions/eregion/one-for-all/docs.md`
- Modify: `README.md` only if its workflow status/inspect documentation already links to Claude diagnostics
- Test: `tests/verification-environment.test.ts` only if the canonical integration command needs the new lifecycle test named explicitly

**Interfaces:**
- Consumes: persisted `WorkflowState.claudePhaseTurns` and state/report output from Task 4.
- Produces: user-facing diagnosis guidance and full offline verification.

- [ ] **Step 1: Write failing documentation/verification assertions where the repository convention supports them**

Add a focused assertion that the package documentation names phase turn state and exactly-once recovery. If `tests/verification-environment.test.ts` enumerates integration tests, add `tests/claude-phase-lifecycle.test.ts` to its expected command and package script expectation.

- [ ] **Step 2: Run the focused documentation/verification test to verify it fails**

Run: `bun test tests/verification-environment.test.ts`

Expected: FAIL only when the test is updated to require the new lifecycle test/documentation reference.

- [ ] **Step 3: Document lifecycle diagnosis and include its fixture suite in integration verification**

Describe the state sequence, task hash/submission-count diagnosis, interactive handoff correlation, and the distinction between recoverable interactive polling and explicitly stopped foreground turns. Update the integration verification command only if the suite is not already selected by its canonical test group.

- [ ] **Step 4: Run all required verification**

Run: `bun run verify:all`

Expected: PASS with package smoke, full unit suite, and deterministic Claude/Herdr integration fixtures.

- [ ] **Step 5: Commit documentation and verification updates**

```bash
git add extensions/eregion/one-for-all/docs.md README.md package.json tests/verification-environment.test.ts
git commit -m "docs: describe Claude phase lifecycle diagnostics"
```

## Self-Review

- **Spec coverage:** Task 1 defines every required durable field and valid states; Task 2 enforces host-streamed exactly-once submission and handoff validation; Task 3 covers Herdr identity, nonce/path, trust recovery, and stale-resource stoppage; Task 4 wires every Claude caller and exposes data; Task 5 documents and fully verifies it.
- **Step scan:** Each task begins with a focused failing test, has a specified implementation boundary, runs its own verification, and ends in an isolated commit.
- **Type consistency:** `ClaudePhaseTurn`, `ClaudePhaseTurnState`, `ClaudeExecutorMode`, `ClaudePhaseLifecycle`, and `claudeLifecycle` are introduced once in Task 1/2 and consumed under the same names thereafter.
- **Review Focus:** Host interruption is covered in Task 2; trust recovery and stale Herdr resources in Task 3; handoff contract failure in Task 2; legacy/Pi-only behaviour in Tasks 1 and 4.
- **Proportion:** The plan specifies interfaces, transition ownership, and verification without prescribing the internal implementation bodies.

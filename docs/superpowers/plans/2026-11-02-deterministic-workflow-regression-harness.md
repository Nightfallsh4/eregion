# Deterministic Workflow Regression Harness Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add one named Bun release gate that always executes the deterministic workflow, permission, interactive-handoff, and executor-contract regression suites together.

**Architecture:** `package.json` owns the named command interface. `verify:integration` becomes a compatibility alias for the release gate, so `verify:all` reaches the exact same curated suite through its existing composition. The verification-environment test pins this manifest contract, while the README and development reference expose the command to contributors.

**Tech Stack:** Bun 1.4.0, Node test runner (`bun test`), npm package scripts, Markdown.

**Spec:** `docs/superpowers/specs/2026-11-02-deterministic-workflow-regression-harness-design.md`

## Global Constraints

- Add `verify:workflow-regression`; it must invoke exactly the eight fixture suites in the approved design, in their recorded order.
- `verify:integration` must remain available and delegate to `bun run verify:workflow-regression`.
- `verify:all` remains the sole CI and quality-profile completion command.
- The release gate must stay offline and use no real Claude login, provider request, or Herdr installation.
- Do not add an LLM skill or duplicate existing test cases.

## Review Focus

- **Manifest drift:** `verify:integration` must invoke the named release gate rather than a second inline test list; pin it in `tests/verification-environment.test.ts`.
- **Scenario omission:** the command must include all eight approved fixture suites, including the relay and executor suites absent from the previous integration list while retaining the prior Claude runner, phase-lifecycle, and review suites; pin its exact command string in `tests/verification-environment.test.ts`.
- **Canonical-gate regression:** `verify:all` must still compose smoke, unit, and integration verification in its existing order; retain its exact assertion in `tests/verification-environment.test.ts`.
- **Discoverability gap:** both contributor documents must name and describe `verify:workflow-regression`; extend the guidance assertions in `tests/verification-environment.test.ts`.
- **Determinism regression:** run the named target directly and confirm its fixture-only test suite passes without a real Claude or Herdr dependency.

---

### Task 1: Publish and lock the workflow regression release gate

**Files:**
- Modify: `tests/verification-environment.test.ts:8-23, 47-50`
- Modify: `package.json:10-14`
- Modify: `README.md:411-416`
- Modify: `skills/profiles/eregion-core/using-eregion/reference/development.md:61-64`

**Interfaces:**
- Produces: `bun run verify:workflow-regression`, a deterministic Bun command that runs `claude-permission-bridge`, `guardrails-relay`, `claude-subagent`, `claude-phase-lifecycle`, `claude-interactive-hook`, `claude-interactive-reuse`, `workflow-execution`, and `claude-review-workflow` in that order.
- Produces: `bun run verify:integration`, retained as an alias that delegates to `bun run verify:workflow-regression`.
- Consumes: the existing `verify:all` composition and the five existing fixture suites; no production interface changes.

- [ ] **Step 1: Write the failing manifest-and-guidance contract assertions in `tests/verification-environment.test.ts`**

Add the expected exact script value:

```ts
assert.equal(
  scripts["verify:workflow-regression"],
  "bun test tests/claude-permission-bridge.test.ts tests/guardrails-relay.test.ts tests/claude-subagent.test.ts tests/claude-phase-lifecycle.test.ts tests/claude-interactive-hook.test.ts tests/claude-interactive-reuse.test.ts tests/workflow-execution.test.ts tests/claude-review-workflow.test.ts",
);
assert.equal(scripts["verify:integration"], "bun run verify:workflow-regression");
```

Extend the documented command list to require `verify:workflow-regression` in both guidance files. Retain the existing exact `verify:all` assertion.

- [ ] **Step 2: Run the manifest-contract test to verify it fails**

Run: `bun test tests/verification-environment.test.ts`

Expected: FAIL because `verify:workflow-regression` does not yet exist and `verify:integration` still contains its inline test list.

- [ ] **Step 3: Implement the release-gate command and documentation**

In `package.json`, add `verify:workflow-regression` with the exact eight-file `bun test` invocation from Step 1, in the approved order. Change `verify:integration` to `bun run verify:workflow-regression`, preserving `verify:all` unchanged.

Add `verify:workflow-regression` to the README and development-reference verification command lists, describing it as the deterministic workflow/permission/handoff/executor release gate and preserving the existing integration compatibility wording.

- [ ] **Step 4: Run the manifest-contract test to verify it passes**

Run: `bun test tests/verification-environment.test.ts`

Expected: PASS.

- [ ] **Step 5: Run the named release gate directly**

Run: `bun run verify:workflow-regression`

Expected: PASS; all five fixture suites run without a real Claude login, provider call, or Herdr installation.

- [ ] **Step 6: Run the canonical completion gate**

Run: `bun run verify:all`

Expected: PASS; package smoke, complete unit suite, and the compatibility integration alias all succeed.

- [ ] **Step 7: Commit the task**

```bash
git add package.json tests/verification-environment.test.ts README.md \
  skills/profiles/eregion-core/using-eregion/reference/development.md \
  docs/superpowers/specs/2026-11-02-deterministic-workflow-regression-harness-design.md \
  docs/superpowers/plans/2026-11-02-deterministic-workflow-regression-harness.md
git commit -m "test: add deterministic workflow regression gate"
```

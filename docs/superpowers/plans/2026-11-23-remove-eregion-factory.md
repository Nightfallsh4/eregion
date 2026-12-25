# Remove Eregion Factory Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Remove all Eregion Software Factory product code and supporting material while preserving ordinary Pi package functionality and unrelated working-tree changes.

**Architecture:** First decouple One For All's ordinary workflow types and execution paths from Factory contracts and isolated-worker behavior. Then remove Factory-owned package assets and references, docs, tests, and fixtures; finally verify retained workflows, package metadata, and repository cleanliness boundaries.

**Tech Stack:** TypeScript, Bun, Pi Coding Agent, Biome, Node.js test runner via `bun test`.

**Spec:** `docs/superpowers/specs/2026-11-23-factory-removal-design.md`

## Global Constraints

- Preserve ordinary `/b`, PBT/DPBT, PBR/DPBR, Claude delegation, Get-Docs, project setup, quality setup, package skills, themes, and non-Factory tests.
- Preserve pre-existing worktree changes, especially `extensions/eregion/index.ts`, `extensions/eregion/resources.ts`, `extensions/eregion/global/openai-usage.ts`, `tests/openai-usage.test.ts`, and unrelated untracked docs.
- Remove all Factory product code, scripts, package entrypoints, agents/prompts, user docs, Factory-only tests/fixtures, and Factory historical plans/specs.
- Do not delete external user data under `$HOME`; remove only repository-owned files in scope.

## Review Focus

- Normal workflow clarification/resume behavior previously used Factory validation helpers: pin equivalent generic validation with focused non-Factory tests.
- Pi, Claude, and Herdr subagents must keep their ordinary execution, cancellation, permission-relay, and output behavior after removing isolated Factory execution: run their retained regression tests.
- Persisted ordinary workflow state must remain readable, while Factory-only state must no longer be emitted: test ordinary state round-trips and existing resume tests.
- README/package cleanup must not remove unrelated feature documentation or exports: inspect retained headings, package manifest, and registry.
- User changes in this already-dirty checkout must not be reset or staged: inspect Git status before and after each deletion phase; do not use broad cleanup/reset commands.

---

### Task 1: Decouple generic clarification validation from Factory contracts

**Files:**
- Create: `extensions/eregion/one-for-all/clarifications.ts`
- Modify: `extensions/eregion/one-for-all/orchestrator.ts`
- Modify: `extensions/eregion/one-for-all/review-orchestrator.ts`
- Modify: `extensions/eregion/one-for-all/types.ts`
- Test: add focused `tests/clarifications.test.ts`

**Interfaces:**
- Produces generic `WorkflowClarificationQuestion`, `validWorkflowQuestions(unknown)`, and `validWorkflowAnswers(questions, answers)` for ordinary workflow clarification validation.

- [ ] Add tests for well-formed question lists, duplicate/invalid IDs, bounds, complete answers, free-form-disabled options, and invalid/oversized answers.
- [ ] Run `bun test tests/clarifications.test.ts` and confirm the missing module/API causes failure.
- [ ] Implement generic validators matching the behavior needed by normal workflow prompts, using workflow-owned types and no Factory import.
- [ ] Replace imports/calls in planner and review orchestrators; preserve their user-facing error semantics without Factory wording.
- [ ] Run the focused tests plus `bun test tests/review-workflow.test.ts tests/plan-handoff.test.ts tests/review-handoff.test.ts`.

### Task 2: Remove Factory state and persistence branches from ordinary workflows

**Files:**
- Modify: `extensions/eregion/one-for-all/types.ts`
- Modify: `extensions/eregion/one-for-all/state.ts`
- Modify: `extensions/eregion/one-for-all/progress.ts`
- Modify: relevant workflow state/resume tests (`tests/workflow-ui.test.ts`, `tests/workflow-execution.test.ts`, and any tests identified by imports)

**Interfaces:**
- `WorkflowState` contains only ordinary workflow data; no Factory checkpoint or repository key.
- `DesignReviewState` contains ordinary design-review data; no Factory-only preview digest/URL/open timestamp fields unless independently used by normal UI (verify usages before removal).

- [ ] Find all references to `state.factory`, Factory contract types, and Factory-only design properties outside Factory sources and tests.
- [ ] Add or adapt ordinary workflow state tests to assert normal state persistence and progress handling.
- [ ] Remove Factory imports/state fields and secure Factory-only atomic persistence branches; preserve ordinary run migration/resume and progress JSONL behavior.
- [ ] Run affected state, workflow UI, design review, and execution tests.

### Task 3: Remove Factory invocation paths from PBT/DPBT and build/review orchestration

**Files:**
- Modify: `extensions/eregion/one-for-all/orchestrator.ts`
- Modify: `extensions/eregion/one-for-all/build-orchestrator.ts`
- Modify: `extensions/eregion/one-for-all/review-orchestrator.ts`
- Modify: `extensions/eregion/one-for-all/prompts.ts`
- Modify: retained workflow tests that currently pass a Factory invocation only; delete Factory-only test files in Task 6 instead.

**Interfaces:**
- `runWorkflow(...)`, `runBuildWorkflow(...)`, and `runReviewWorkflow(...)` retain their ordinary workflow APIs and no Factory invocation parameter.
- `prompts.ts` retains ordinary Context7-backed Get-Docs prompts; no Factory planner guidance or offline-worker wording.

- [ ] Enumerate call sites and references for each optional Factory argument before changing signatures.
- [ ] Remove Factory-only workflow-mode restrictions, checkpoint/resume validation, model and quality overrides, agent path changes, isolated phase executor wiring, Factory preview state, and Factory activity callbacks.
- [ ] Preserve ordinary `/b`, PBT/DPBT, PBR/DPBR, design review, Get-Docs, quality gates, and normal resume behavior.
- [ ] Remove `withFactoryPlannerGuidance`; restore planner tasks to their ordinary task string.
- [ ] Run focused retained build/review/workflow, design, Get-Docs, and quality tests.

### Task 4: Remove Factory isolated-phase support from the shared subagent runner

**Files:**
- Modify: `extensions/eregion/one-for-all/subagent.ts`
- Modify: retained subagent and workflow execution tests (`tests/subagent-tools.test.ts`, `tests/workflow-execution.test.ts`, `tests/claude-subagent.test.ts`, `tests/claude-permission-bridge.test.ts`, `tests/guardrails-relay.test.ts`)

**Interfaces:**
- `SubagentOptions` includes only normal Pi, Claude, Herdr, plan-only, agent-profile, and guardrail-relay behavior.
- No imports from `extensions/eregion/factory/` remain in One For All.

- [ ] Locate every Factory-only profile, worker entrypoint, isolated executor, review environment, design path, and output-stream branch in `subagent.ts`.
- [ ] Remove Factory-only members and branches while preserving ordinary Pi JSON subprocess invocation, Herdr TUI invocation, Claude delegation, scoped permission relay, abort handling, and handoff collection.
- [ ] Adapt only retained tests that directly exercised shared code; remove tests whose sole purpose was Factory phase execution with Factory assets in Task 6.
- [ ] Run retained subagent, Claude, permission bridge, guardrail relay, and workflow execution tests.
- [ ] Confirm `grep -R '../factory/' extensions/eregion/one-for-all` returns no matches.

### Task 5: Remove Factory package entrypoints and user-facing documentation

**Files:**
- Modify: `package.json`
- Modify: `README.md`
- Modify: `.pi/guardrails.json`
- Delete: Factory-only agent and prompt files listed in the spec
- Delete: Factory-only service/updater scripts listed in the spec
- Delete: `docs/factory-local-pilot.md`, `docs/factory-pi-broker.md`

- [ ] Remove the `factory` package script without changing unrelated scripts, dependencies, package resource registration, or version.
- [ ] Remove Factory sections from README by heading boundaries; preserve installation, workflows, Claude, Get-Docs, quality, guardrail, authentication, development, and agent-profile documentation.
- [ ] Remove only Factory worktree paths from `.pi/guardrails.json`; preserve all other local allowlist entries.
- [ ] Delete Factory-only agents, Factory-only prompts, coordinator/broker/updater service scripts, and the two Factory walkthroughs.
- [ ] Check README headings/links and parse `package.json` plus `.pi/guardrails.json` as valid JSON.

### Task 6: Remove Factory implementation, tests, fixtures, and historical Factory planning docs

**Files:**
- Delete: all files in `extensions/eregion/factory/`
- Delete: all files in `scripts/factory/`
- Delete: `tests/factory-*.test.ts`
- Delete: Factory-only `tests/fixtures/factory-*` entries and `tests/fixtures/factory-service.ts`
- Delete: Factory-only historical plans/specs under `docs/superpowers/` listed in the design

- [ ] Before deletion, enumerate matching paths and compare to the approved design; preserve any shared fixture demonstrated to serve non-Factory tests.
- [ ] Delete the Factory source tree, Factory scripts, Factory-prefixed tests, and only Factory-only fixture trees/files.
- [ ] Delete `docs/superpowers/plans/2026-11-19-eregion-software-factory/`, `docs/superpowers/plans/2026-11-21-eregion-factory-upgrade/`, `docs/superpowers/plans/2026-11-23-factory-hosted-pi-workers.md`, and `docs/superpowers/specs/2026-11-23-factory-hosted-pi-worker-design.md`.
- [ ] Retain the approved removal design and this implementation plan as change records.
- [ ] Search source, package metadata, docs, agents, prompts, scripts, and tests for Factory entrypoints/imports; resolve genuine leftovers without deleting generic uses of “factory” (e.g. local variables in UI factories).

### Task 7: Run retained verification and inspect final diff

**Files:** all retained touched source/tests/docs.

- [ ] Run `bun run format:check` and `bun run lint`.
- [ ] Run `bun run typecheck`.
- [ ] Run `bun run verify:unit` after Factory tests are removed; investigate and fix only removal-related failures.
- [ ] Run `bun run verify:workflow-regression` and `bun run verify:package-smoke`.
- [ ] Verify `package.json` has no `factory` script; no source imports `extensions/eregion/factory`; no Factory service/CLI docs remain; ordinary non-Factory features and extension registrations remain.
- [ ] Review `git diff --stat` and `git status --short`; ensure no pre-existing unrelated user work was removed, rewritten, or staged.

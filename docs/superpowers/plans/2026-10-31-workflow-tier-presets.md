# Workflow Tier Presets Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add reusable model-and-effort tier policies with per-workflow defaults and one-run `--tier` overrides.

**Architecture:** A tier catalog in `workflows/tiers.json` supplies complete `models` and `efforts` role maps. `workflows.ts` loads, validates, merges, and resolves that catalog for each workflow before the existing orchestrators launch their unchanged phase topology. Command/tool parsing selects an optional tier, and persisted run state retains the selected name for resume.

**Tech Stack:** TypeScript ESM, Bun/node:test, TypeBox, Pi extension APIs, JSON workflow definitions.

**Spec:** `docs/superpowers/specs/2026-10-31-workflow-tier-presets-design.md`

## Global Constraints

- Tiers control only Pi role model and reasoning-effort maps; they do not change runners, quality gates, Pi/Claude executor selection, or Claude configuration.
- Bundled document roles `documentation` and `getDocs` use `openai/gpt-5.6-luna` in every tier.
- Environment role overrides retain precedence over effective tier maps.
- Legacy workflow definitions that omit `tier` retain their direct `models`/`efforts` behavior.
- `b` defaults to `fast`; all bundled PBT/DPBT/PBR/DPBR variants default to `standard`.

## Review Focus

- An unknown configured or requested tier must fail before any workflow run or child agent starts; cover in Task 1 and Task 2.
- A `--tier` token must not leak into a Builder/Planner request; cover all command parsing paths in Task 2.
- Project-tier partial overrides must retain unspecified bundled role values; cover merging in Task 1.
- A resumed run must retain its stored tier selection rather than adopt a changed workflow default; cover dispatch/resume in Task 2.
- The distinct `getDocs` and `documentation` roles must both resolve Luna for all bundled tiers; cover the complete role maps in Task 1.

---

### Task 1: Add tier catalog loading and effective workflow configuration

**Files:**
- Create: `workflows/tiers.json`
- Modify: `workflows/b.json`
- Modify: `workflows/pbt-simple.json`
- Modify: `workflows/pbt-interactive.json`
- Modify: `workflows/dpbt.json`
- Modify: `workflows/dpbt-interactive.json`
- Modify: `workflows/pbr-simple.json`
- Modify: `workflows/pbr-interactive.json`
- Modify: `workflows/dpbr.json`
- Modify: `workflows/dpbr-interactive.json`
- Modify: `extensions/eregion/one-for-all/workflows.ts`
- Modify: `tests/workflow-effort.test.ts`

**Interfaces:**
- Produces `WorkflowTier` containing `name`, `models`, and `efforts`, plus exported tier catalog/effective-config resolution helpers consumed by `index.ts`.
- Extends `WorkflowDefinition` with optional `tier?: string`.
- Consumes existing `SubagentModels`, `SubagentEfforts`, and `parseSubagentEffort` contracts.

- [ ] **Step 1: Write failing tier-catalog tests in `tests/workflow-effort.test.ts`**

Assert all bundled tier maps exactly match the approved role matrix, including Luna for both document roles; assert bundled workflow defaults (`b` fast, every other bundled workflow standard); assert a project `.pi/workflows/tiers.json` merges partial same-tier maps and adds a new tier; assert a legacy project workflow with direct `models`/`efforts` and no `tier` retains those maps; assert unknown tiers are reported as unresolved rather than silently falling back.

- [ ] **Step 2: Run the focused test file and verify it fails**

Run: `bun test tests/workflow-effort.test.ts`

Expected: FAIL because no tier catalog/resolver or tier defaults exist.

- [ ] **Step 3: Create `workflows/tiers.json` and migrate bundled workflow JSON files**

Create the three approved policies using `openai/gpt-5.6-luna`, `openai/gpt-5.6-terra`, and `openai/gpt-6.1-sol`. Add `tier: "fast"` to `b`; add `tier: "standard"` to every other bundled workflow. Remove their duplicated top-level `models` and `efforts` maps so the tier is the active bundled baseline; do not alter runner, phase, loop, executor, or quality settings.

- [ ] **Step 4: Implement tier parsing, merging, and resolution in `extensions/eregion/one-for-all/workflows.ts`**

Add the `WorkflowTier` interface and helpers that load bundled `workflows/tiers.json`, merge `.pi/workflows/tiers.json` over it by role map, and resolve an effective `{ tier, models, efforts }` from a `WorkflowDefinition` plus an optional requested tier. Parse workflow `tier` strings, preserve direct legacy maps for definitions without a tier, and expose an explicit error/result for an unknown requested or configured tier. Preserve existing models/efforts inheritance only for legacy no-tier project overrides.

- [ ] **Step 5: Run the focused tier tests and verify they pass**

Run: `bun test tests/workflow-effort.test.ts`

Expected: PASS.

- [ ] **Step 6: Commit the catalog/resolver change**

```bash
git add workflows extensions/eregion/one-for-all/workflows.ts tests/workflow-effort.test.ts
git commit -m "feat: add workflow tier policies"
```

### Task 2: Apply explicit tiers at command/tool startup and persist selections

**Files:**
- Modify: `extensions/eregion/one-for-all/index.ts`
- Modify: `extensions/eregion/one-for-all/types.ts`
- Modify: `extensions/eregion/one-for-all/orchestrator.ts`
- Modify: `extensions/eregion/one-for-all/build-orchestrator.ts`
- Modify: `extensions/eregion/one-for-all/review-orchestrator.ts`
- Modify: `tests/workflow-ui.test.ts`

**Interfaces:**
- Consumes Task 1's effective tier resolver.
- Extends `WorkflowState` with optional `tier?: string`.
- Extends slash-command parsing and `WorkflowStartParams` with an optional tier selector.
- Produces orchestrator startup calls supplied with effective tier `models` and `efforts` and records the selected name for new runs.

- [ ] **Step 1: Write failing dispatch tests in `tests/workflow-ui.test.ts`**

For `/pbt`, `/dpbt`, `/pbr`, `/dpbr`, `/b`, and `/flow`, assert `--tier critical` is accepted with existing flags, removed from the request, and stored on the created run. Assert the start tool exposes `tier` and applies it. Assert an unknown, duplicate, or missing `--tier` value reports command usage and creates no run. Add a resume fixture proving a stored tier is supplied instead of the workflow default.

- [ ] **Step 2: Run the focused UI test file and verify it fails**

Run: `bun test tests/workflow-ui.test.ts`

Expected: FAIL because command parsing and state do not recognise `tier`.

- [ ] **Step 3: Add the tier option to command and tool parsing in `extensions/eregion/one-for-all/index.ts`**

Add `tier?: string` to `WorkflowStartParams`. Extend `parseStartFlags()` to accept exactly one `--tier <name>` token and return it independently of provider flags. Resolve the selected tier before `startDefinition()` dispatches any runner; pass its model/effort maps and selected name to the PBT, build, and review startup paths. Use the same resolver in `pbt_start`. Reject resolution failures through existing command/tool error paths before creating a run. Update usage strings and `/pbts` help to show `[--tier <name>]`.

- [ ] **Step 4: Persist and reuse the tier across all orchestrators and resume paths**

Add optional `tier` to `WorkflowState`. Add a final optional tier parameter to `runWorkflow`, `runBuildWorkflow`, and `runReviewWorkflow`; initialize it on new state without overwriting it on resume. Thread the value through every command and tool resume path. When resuming, resolve `state.tier` before the workflow definition default and pass the effective maps into the orchestrator, retaining current executor-resume behavior.

- [ ] **Step 5: Run focused dispatch and tier tests and verify they pass**

Run: `bun test tests/workflow-ui.test.ts tests/workflow-effort.test.ts`

Expected: PASS.

- [ ] **Step 6: Commit the command and persistence change**

```bash
git add extensions/eregion/one-for-all/index.ts extensions/eregion/one-for-all/types.ts extensions/eregion/one-for-all/orchestrator.ts extensions/eregion/one-for-all/build-orchestrator.ts extensions/eregion/one-for-all/review-orchestrator.ts tests/workflow-ui.test.ts tests/workflow-effort.test.ts
git commit -m "feat: select workflow tiers per run"
```

### Task 3: Document tier configuration and use

**Files:**
- Modify: `README.md`
- Modify: `extensions/eregion/one-for-all/docs.md`

**Interfaces:**
- Consumes the tier JSON schema and command interface from Tasks 1–2.
- Produces user-facing configuration, precedence, and invocation guidance.

- [ ] **Step 1: Update README workflow guidance**

Document the three bundled policies, per-workflow defaults, the two Luna document roles, and examples of `--tier` on direct and generic commands. State that workflow phase topology and quality gates are unchanged by a tier. Include the recommended fast/standard/critical task categories from the approved design.

- [ ] **Step 2: Update One For All technical documentation**

Describe `workflows/tiers.json` and project `.pi/workflows/tiers.json` merge behavior, `tier` on workflow definitions, complete-policy precedence, tool support, state persistence, and role environment-variable precedence. Replace the obsolete claim that every workflow defaults to high effort.

- [ ] **Step 3: Run documentation and regression verification**

Run: `bun test tests/workflow-effort.test.ts tests/workflow-ui.test.ts && bun run verify:integration`

Expected: PASS.

- [ ] **Step 4: Commit documentation**

```bash
git add README.md extensions/eregion/one-for-all/docs.md
git commit -m "docs: describe workflow tiers"
```

### Task 4: Run package-level verification

**Files:**
- No source changes expected.

**Interfaces:**
- Consumes the completed tier catalog, dispatch, persistence, and documentation changes.

- [ ] **Step 1: Run the complete package gate**

Run: `bun run verify:all`

Expected: PASS, including package smoke, unit tests, and the workflow-regression integration suite.

- [ ] **Step 2: Inspect the final worktree status and diff**

Run: `git status --short && git diff --check && git diff --stat`

Expected: only the planned implementation, test, and documentation files are modified; no whitespace errors.

## Self-Review

- **Spec coverage:** Task 1 implements all model/effort policies, central and project configuration, defaults, and legacy compatibility. Task 2 implements every requested command/tool override, validation, no-request leakage, and run persistence. Task 3 covers documented operation and task-selection guidance. The explicit non-goals preclude quality/executor/topology changes.
- **Step scan:** Each implementation task begins with a named regression test and a failing run, gives the exact changed interface/file, then verifies the smallest affected suite before committing.
- **Type consistency:** `WorkflowDefinition.tier` and `WorkflowState.tier` are optional strings; Task 1 resolves effective `SubagentModels`/`SubagentEfforts`, and Task 2 passes only those existing contracts to each orchestrator.
- **Review Focus:** All five listed failure modes are assigned to Task 1 or Task 2 test steps.
- **Proportion:** The plan specifies interfaces and approved policy values without pre-writing implementation bodies.

# ESF Run Recovery Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Recover a saved feature without a Builder rerun and resume ESF runs from verified phase checkpoints without silently replaying work.

**Architecture:** Admit saved-feature review separately from worker relaunch and reuse the existing landing gates. Record host-owned phase checkpoints bound to the durable assignment and launch intent. Restore a verified checkpoint into an isolated workspace with a new attempt identity and explicit next phase.

**Tech Stack:** TypeScript, Node, Git, Bubblewrap, Pi Durable, React, Node test runner.

**Spec:** `docs/superpowers/specs/2026-12-22-esf-run-recovery-design.md`

## Worktree verification

Implemented and tested in `esf-run-recovery`; no deployment or Task #13 recovery was attempted. `npm test` passed 110/110 and the phase-3 Playwright spec passed 7/7. Checkpoint rejection, artifact replacement, replay prevention, and concurrent admission are covered in the real-worker routing tests rather than a separate checkpoint unit-test file. `RunPage.tsx` inherits the controls through the shared `RunEvidence` component. Independent review before deployment remains outstanding.

## Global Constraints

Do not bypass the current candidate and integration gates, change a target during admission, start overlapping workers, silently fall back to a fresh run, or infer a checkpoint from a log line. Preserve older records and sibling features. Do not replay uncertain external effects, approved checks without a new approval, or a landing intent. Use an isolated implementation worktree with the already-verified ESF fixes available; don't overwrite unrelated changes in either existing checkout.

## Review Focus

- Old API feature ref moved after an action was rendered → reject and leave both assignments untouched.
- Multi-repo task already has a landing intent → reject recovery, even if the selected assignment is blocked.
- Duplicate or competing recovery requests → one admitted intent and at most one worker.
- Captured phase payload is stale, missing, altered or belongs to another run → refuse and preserve earlier artifacts.
- Worker interrupted during a write or check → don't carry unknown edits into a replay or reuse an old approval.

### Task 1: Re-review a retained feature

**Files:** Modify `apps/esf/src/tasks/manager.ts`, `apps/esf/src/service.ts`, `apps/esf/ui/src/TaskPage.tsx`; test `apps/esf/tests/phase3/routing.test.ts`.

**Interface:** Add `workflow.review-saved` with `{ id, runId, savedRunId, commit }`; expose eligible saved revision(s) per blocked assignment in the task view. `runId` identifies the current failed attempt, `savedRunId` the retained successful run. No user-supplied arbitrary Git ref.

- [x] Add a two-repo fixture with a published API feature, a later blocked API repair and an existing app feature. Assert a stale request and a moved API feature ref return 409. A valid request must preserve the app commit and API repair history, review the selected API commit without launching a worker, and still require the existing batch evidence.
- [ ] Run `npm test -- --test-name-pattern='re-review saved' tests/phase3/routing.test.ts` in `apps/esf`; expect the new action to fail before implementation.
- [x] Validate source run against durable assignment, its approved pins, exact published commit and enrolled repo's `refs/heads/esf/<savedRunId>`. Revalidate current failed run and clear only non-intended stale review bookkeeping in the admission transaction. Restore the prior feature observation, retain the failed attempt, and send it through the existing single or batch landing paths. Never let restoration clear a landing intent or mark a failed repair passed.
- [x] Add **Re-review saved feature** with repo, short commit and a note about candidate/integration checks. Keep fresh work actions distinct. Verify the focused test green and verify TypeScript.

### Task 2: Recognize an unchanged, verified repair base

**Files:** Modify `apps/esf/runtime/workflow.ts`, `apps/esf/src/execution/worker-host.ts`, `apps/esf/src/contracts.ts`, `apps/esf/src/tasks/manager.ts`, and the hosted finalization branch in `extensions/eregion/one-for-all/review-orchestrator.ts`; test `apps/esf/tests/phase3/routing.test.ts`.

**Interface:** A distinct worker terminal result reports `unchangedRepairBase`, not a newly published feature commit. The pinned run intent must identify the earlier published base and the manager reuses Task 1's validation and transition.

- [ ] Add a fixture in which an approved API repair makes no edits, while Reviewer and all required checks pass. Assert no dummy commit or new feature ref, no additional automatic repair, and re-review at the same exact base. Assert no reuse on ordinary no-op runs, failed checks, or a base whose publication no longer matches.
- [ ] Build the worker and run the focused fixture; expect the old no-changes blocker.
- [x] Require a valid pinned repair-base identity, a completed native review/test handoff where applicable, actual required receipts, and no tracked or unignored deliverable changes before emitting the terminal result. Keep the existing no-changes failure for other attempts. Run the fixture green.

### Task 3: Capture and resume verified phase boundaries

**Files:** Add `apps/esf/src/execution/run-checkpoint.ts`; modify `apps/esf/src/execution/{project-runner,worker-host}.ts`, `apps/esf/src/tasks/manager.ts`, `apps/esf/runtime/workflow.ts`, and the native workflow orchestration hooks used by ESF; test `apps/esf/tests/phase3/run-checkpoint.test.ts` and `apps/esf/tests/phase3/routing.test.ts`.

**Interface:** Versioned host-owned checkpoint binds `{ assignmentId, runId, nativeRunId, workspaceRevision, workflow, nextPhase }` and the exact run intent including pins, required settings, and artifact identity. Add `workflow.resume` with `{ id, runId, checkpointId }`; snapshot exposes verified continuation or a specific reason it is unavailable. A native resume option must name its phase explicitly, not derive it from `state.phase` in a mutable workspace.

- [x] Specify the first durable boundaries in tests: accepted plan → build; accepted build → review or test verification (paired PBT also requires completed test authoring); finished workflow work → outstanding required checks when the native engine can reuse the prior handoff. Assert resumed agents do not re-run earlier phases and a new check request is shown where needed. Test an interrupted writer, a started check, a replaced checkpoint artifact, and simultaneous resume requests. Existing custom-phase recovery remains restricted to its validated journal and pre-check boundary.
- [ ] Run the new checkpoint/resume tests before wiring host recording; expect no checkpoint or resume action.
- [x] Capture only at explicit accepted handoff barriers. Export tracked changes and reserved plan artifacts out of the sandbox into a bounded immutable checkpoint, then record its identity in host-owned state before the next phase. Validate the exact artifact and run intent again at consumption. Restore from the pinned base and validated snapshot, not the failed worker's mutable checkout. Preserve the previous attempt, issue a new launch intent and lease, reset pending operator decisions, and start only the phase specified by the checkpoint. Refuse unsupported paths rather than restarting implicitly. Test both build and post-build continuation with the actual worker.
- [ ] Run both phase-3 checkpoint and routing suites and check the prior `/b` and custom checkpoint recovery tests.

### Task 4: Expose and verify recovery end to end

**Files:** Modify `apps/esf/ui/src/{TaskPage,RunPage}.tsx`, browser tests under `apps/esf/tests/browser/`, and `docs/esf/pilot.md`.

- [x] Add UI assertions for **Resume from {phase}**, clear copy about reusing or discarding partial work, a reason when a blocked run cannot resume, and **Start fresh** as a separate action. Re-review must not imply landing approval.
- [ ] Add the controls using the server's capability state; preserve existing loading and duplicate-click protections. Document unsupported old runs, phase boundaries and the distinction between retrying checks and redoing implementation. Run the browser regression and `cd apps/esf && npm test` after rebuilding worker assets; verify no ESF regression or type errors. Review the full change before any live deployment.

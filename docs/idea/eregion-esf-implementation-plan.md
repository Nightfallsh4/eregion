# Eregion Software Factory Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Ship the smallest real, safe ESF proof first, then reach the standalone multi-repo product through six working versions that the operator can try independently.

**Architecture:** A local per-project Node service uses Pi Durable for tasks, decisions, and recovery and adapts the existing Eregion runners for built-in workflows. Worktrunk and rootless isolation separate repo work; trusted service components own credentials, authorisations, and local target updates. One React application grows from the proof-of-concept screen to the approved Factory Floor UI.

**Tech Stack:** Linux, systemd user services, Node, TypeScript, Bun tooling, Pi and `@earendil-works/pi-durable` (SQLite), Git, Worktrunk, Bubblewrap, React, Vite, Server-Sent Events. Use Node for production and tests of the Node SQLite adapter; retain Eregion's existing Bun checks.

**Spec:** [Product design](eregion-software-factory.md) · [Technical and architectural plan](eregion-esf-technical-plan.md) · [UI design plan](eregion-esf-ui-design-plan.md). Read all three before implementation. Later details in the technical/UI plans refine the original design.

## Global Constraints

- Linux only; browser, API, and previews are loopback-only. A live browser tab is never a prerequisite for execution. Login recovery, not pre-login recovery. No root, no silent unisolated fallback.
- Use the current Eregion repo; preserve ordinary `/b`, `/pbt`, `/pbr`, `/dpbt`, and `/dpbr` behaviour. Reuse base Pi sign-ins without exposing operator credentials to workers. Do not revive the earlier Factory.
- Chat is task intake. Per-repo Review first is the default; Automatic never overrides isolation or guarded permissions. Incomplete, stopped, and partially merged tasks are not Done. Only the configured local `dev` or `main` counts; no push or PR.
- Worktrunk workspace separation and private Git history are release gates from Phase 1. Plaintext credentials, other checkouts, and the shared Git object store must not enter workers. Security gates are not features to defer until polish.
- Three fresh failed fix workflows for the same unmet requirement trigger escalation. Resume and same-run repair rounds don't count. Default capacity is three active repo workflows per project, with one slot per integration review; no ESF-wide device cap.
- Large artifacts expire after 14 days; other task artifacts after three calendar months. Pending approvals/decisions and unopened completion summaries notify after three minutes. These ship in Phase 6; disclose their absence in earlier versions.
- HQ, First Mate, calendar, Notion, laptop-wide scheduling, keyring/secret manager, remote access, and orchestration of supporting databases/caches/queues are outside this plan. Do not implement product code during approval of this document.

## Review Focus

1. Same launch request after a worker started but before ESF received the acknowledgment: reconcile the same run; never start two (Task 1.2).
2. Two tabs act on different revisions of one repo assignment: stale actions fail without changing the current row (Task 3.1).
3. Second target is already dirty before a two-repo landing: neither ref moves; a later external interruption must surface a partial merge, never fake Done (Task 3.3).
4. A browser tab serving a preview tries to call the dashboard, or a project grant is used outside its authority: both are rejected without disclosing secrets (Tasks 4.1–4.2).
5. A cancelled task outlives its artifacts: its unmerged worktree and minimal record survive expiry, including when artifact paths resolve outside the storage root (Task 6.1).

## Release sequencing and feedback gates

| Phase | Working version to put in front of the operator | Deliberate limit for that version |
| --- | --- | --- |
| 1. Real proof of concept | Send one known task in browser chat → approve it → finish a real `/b` workflow in an isolated fixture worktree → inspect the run and feature commit. Restart during a browser decision and resume the same run. | One disposable repo, one active run, feature branch only. No onboarding, automatic merge, multi-repo work, or final visual polish. |
| 2. Single-repo daily use | Run `/esf-setup` in a real project, enrol one repo, assign a small task in chat, stop or restart pending work, and land it on its verified local target. | `/b` only; one enrolled repo at a time. Use a project with locally available dependencies. No integration runner or general network grants. |
| 3. Multi-repo coordination | Complete one task spanning independently verifiable changes in multiple repos, using the five built-ins, partial routing approval, parallel work, evidence, and a guarded landing batch. | If a task needs combined integration proof, block it and explain why; don't merge it yet. |
| 4. Integrated multi-repo pilot | Review app and API candidates together, inspect a real local preview, and merge both only after correct combined evidence. | Test service startup from approved `.pi/quality.json` profiles; no extra infrastructure orchestration. |
| 5. Project-specific workflows | Add local capabilities and run a custom sequence with parallel review and bounded repair in a real repo, without affecting another ESF. | Core UI remains usable; remaining polish and lifecycle automation come next. |
| 6. Standalone v1 | Use the approved dark Factory Floor UI daily with resizable chat, notifications, cancellation, retention, and automatic safe cleanup. Re-run the real multi-repo pilot. | HQ and other deferred features remain out. |

**All six are operator-testable releases.** At the end of each phase, build it, run the new and previous phase gates, ship launch instructions and current limits in `docs/esf/pilot.md`, and show a live demo. Record feedback and either adjust the next slice or pause. Do **not** start the next phase until the current build works and the operator agrees to proceed. If a gate fails, fix it or explicitly revise scope first. A UI mockup, schema-only milestone, or test with a fake runner does not count as a working release. The independent Phase 1 real-run demonstration is deliberately required before any general onboarding build.

## File map and verification conventions

| Location | Ownership |
| --- | --- |
| `apps/esf/src/contracts.ts`, `durable-store.ts` | Shared records, request and event IDs, Pi Durable orchestration and persistence. |
| `apps/esf/src/service.ts`, `http/`, `bootstrap/` | Loopback API and pairing, SSE, fixture CLI; later user service registration and repo onboarding. |
| `apps/esf/src/execution/` | Worktrunk, sandbox, private Git view, Pi adapter, mediated access, scheduling, candidate verification and merge. |
| `apps/esf/src/project/`, `tasks/`, `review/` | Portable settings and brief, capability registry, routing and retry policy, integration review and preview. |
| `apps/esf/ui/` | Vite entry, route components, browser API client and shared shell. Don't copy prototype JS into the application. |
| `extensions/eregion/one-for-all/`, `extensions/eregion/index.ts` | Narrow reusable workflow adapter hooks and `/esf-setup` registration; no app UI or task policies. |
| `apps/esf/tests/`, `apps/esf/tests/browser/` | Node tests, disposable Git/Worktrunk fixtures, and Playwright browser tests; no dependency on the operator's real repos. |
| `docs/esf/pilot.md` | Future user-facing runbook, phase limits, smoke checklist, and feedback log. Not part of this planning-only change. |

Task 1.1 establishes `bun --cwd apps/esf run test <path>` (Node test runner via `tsx`), `bun --cwd apps/esf run build`, `bun --cwd apps/esf run test:browser`, and `bun --cwd apps/esf run verify:phase <n>`. The phase command builds and runs all Node and browser suites through phase `n` against fresh disposable data. Keep fixtures deterministic without provider credentials; in addition, a human Phase 1 demo runs the real Pi workflow with normal provider sign-in. Root `bun run verify:workflow-regression` remains a separate gate for phases that alter Eregion workflow code. Stage only assigned paths at each commit. Test assertions below specify behaviour; implementers supply fixture plumbing in the named suites. All commands below are future execution steps, not commands run while writing this plan.

---

## Phase 1 — Prove one safe, real workflow from the browser

**Scope freeze:** one preconfigured disposable Git repo with a local `dev` target, one required fixture check, and a single `/b` run. The demo request is “Change the demo status label from Ready to Available” in `status.txt`. The visible result is that exact file diff, a passing executable check, and the feature commit. No general repo discovery, merge, custom workflow, integration preview, configurable permission policies, or full task console. Workflow completion reads **Feature ready**, never **Done**. Give the operator one working browser screen rather than perfecting six empty pages.

### Task 1.1: Durable fixture service and minimal browser shell

**Files:** Create `apps/esf/package.json`, `apps/esf/tsconfig.json`, `apps/esf/playwright.config.ts`, `apps/esf/scripts/verify-phase.ts`, `apps/esf/src/contracts.ts`, `apps/esf/src/durable-store.ts`, `apps/esf/src/service.ts`, `apps/esf/src/bootstrap/demo.ts`, `apps/esf/src/http/pairing.ts`, `apps/esf/ui/vite.config.ts`, `apps/esf/ui/index.html`, `apps/esf/ui/src/main.tsx`, `apps/esf/ui/src/App.tsx`, and `apps/esf/tests/phase1/service.test.ts`.

**Interfaces:** `openEsfStore(path: string): Promise<EsfStore>`; `EsfStore.admit(input: Action): Promise<ActionReceipt>`; `EsfStore.snapshot(): Promise<Snapshot>`; `startEsf(config: InstanceConfig): Promise<EsfService>`. `Action` has `requestId`, `kind`, and typed input; `ActionReceipt` returns a stable ID and `cursor`. Establish the snapshot/action API and same-origin pairing now; SSE follows in 1.3.

- [ ] **Prepare the test harness:** Declare Node, TypeScript, `tsx` and Playwright scripts in the app package so the first red command runs the Node test loader. Select and record the tested Pi/Pi Durable version combination. Do not implement the service before the red test.
- [ ] **Red:** In `service.test.ts`, write `reopen_recovers_the_same_receipt` (`assert.deepEqual(await reopened.admit(action), firstReceipt)`), `same_key_different_payload_is_conflict` (`assert.equal(response.status, 409)`), and `unpaired_or_cross_origin_mutation_is_rejected` (assert denial and no durable state change).
- [ ] **Verify red:** `bun --cwd apps/esf run test tests/phase1/service.test.ts`; expect missing ESF service/contract, not a broken test harness.
- [ ] **Implement:** Linux preflight and a fixture-only launcher with version checks, per-demo Node SQLite/Pi Durable state, single-use pairing and a minimal dark React page served by Node. The demo accepts only a disposable fixture it created or registered through the fixture launcher, not any arbitrary path. Establish the build/test/phase scripts; do not add general `/esf-setup` yet.
- [ ] **Verify green:** Run the same test and `bun --cwd apps/esf run build`; both pass and the launcher prints a usable loopback URL.
- [ ] **Commit:** `feat(esf): start a paired durable fixture service`.

### Task 1.2: Isolated Worktrunk execution and one real `/b` bridge

**Files:** Create `apps/esf/src/execution/workspace.ts`, `sandbox.ts`, `pi-adapter.ts`, `provider-access.ts`, `apps/esf/tests/phase1/execution.test.ts`; modify `extensions/eregion/one-for-all/index.ts`, `subagent.ts`, and `extensions/eregion/global/guardrails-relay.ts` only as needed for a narrow, opt-in adapter.

**Interfaces:** `prepareWorkspace(input: WorkspaceRequest): Promise<Workspace>`; `PiWorkflowAdapter.start(id: RunId, spec: RunSpec): Promise<RunRef>`; `PiWorkflowAdapter.inspect(id: RunId): Promise<RunObservation | null>`; `PiWorkflowAdapter.resume(id: RunId): Promise<RunRef>`; `EsfStore.reserveRun(spec: RunSpec): Promise<RunId>`. `RunSpec` identifies `assignmentId`, `attempt`, the pinned `workflow`, and the exact `workspace` including its starting commit. `reserveRun` is idempotent per assignment/attempt. Refuse to start without the matching reservation; `RunRef` never grants filesystem access.

- [ ] **Red:** Add `lost_launch_ack_does_not_spawn_again` (`assert.equal(spawnCount, 1); assert.equal(resumed.id, reserved.id)`); `workspace_only_sees_base_history_and_own_commits` (assert approved base lookup succeeds, unrelated commit lookup and sibling repo reads fail, shared refs/credentials stay unavailable); and `feature_commit_publishes_only_to_assigned_ref` (feature advances, another branch and target remain unchanged). Test absent Bubblewrap or incompatible Pi fails closed.
- [ ] **Verify red:** `bun --cwd apps/esf run test tests/phase1/execution.test.ts`; expect missing bridge or failed isolation/recovery assertions.
- [ ] **Implement:** Real Worktrunk checkout, rootless sandbox, private base-reachable Git view, scoped trusted feature publication, and background `/b` through existing Pi. Reuse the operator's provider auth via trusted mediation; no direct worker egress or home mount. Reserve before spawn, attach real run/session state, and reconcile at restart. If normal `/b` cannot work inside the boundary, stop the phase for review; don't label a relaxed mode working.
- [ ] **Verify green:** Run the execution suite and `bun run verify:workflow-regression`. Verify the real bridge can run against the fixture without receiving the provider credential file or changing the local target.
- [ ] **Commit:** `feat(esf): run and recover an isolated Worktrunk workflow`.

### Task 1.3: First live task, browser decision, and feedback checkpoint

**Files:** Create `apps/esf/src/tasks/demo-task.ts`, `apps/esf/src/http/events.ts`, `apps/esf/ui/src/DemoRun.tsx`, `apps/esf/tests/browser/phase1.spec.ts`, `docs/esf/pilot.md`; modify `apps/esf/src/service.ts` and `apps/esf/ui/src/App.tsx`.

**Interfaces:** `submitChat(input: ChatSubmission): Promise<ActionReceipt>`; `decide(input: DecisionAction): Promise<ActionReceipt>`; SSE `GET /api/v1/events` with committed event IDs and `Last-Event-ID`. Bridge one fixed in-run `fixture.beforeQualityCheck` decision into the durable queue: the runner asks before the fixture check, the browser decides, and denial prevents executing that check. This tests the real decision bridge rather than an unrelated UI toast. Do not give Phase 1 arbitrary network or out-of-scope shell permissions.

- [ ] **Red:** Add browser `fixture_task_recovers_during_pending_decision`: send the known task in chat, approve routing, restart ESF while the run waits for the in-run decision, approve it once, then assert the same run ID, positive check/feature result, **Feature ready**, and unchanged local target. Also test reject leaves the guarded action unexecuted.
- [ ] **Verify red:** `bun --cwd apps/esf run test:browser tests/browser/phase1.spec.ts`; expect absent controls or missing live state.
- [ ] **Implement:** One working screen with chat, route approval, the guarded decision, run phase/status, and final check/commit evidence. Stream events after durable write; reconnect with cursor or snapshot fallback. Expose only accepted fixture actions. Document build, demo command (`bun --cwd apps/esf run demo`), the sample request, clean exit, and scope limits.
- [ ] **Verify green:** `bun --cwd apps/esf run verify:phase 1`. With the operator, complete the same flow with the **real** `/b` runner and normal Pi sign-in, restart once, and inspect the local feature commit and unchanged target. Demonstrate that the browser can be closed without silently accepting a decision.
- [ ] **Commit and checkpoint:** `feat(esf): ship browser-to-workflow proof of concept`. Ask whether the one-run experience is useful and whether its progress and recovery are understandable. **Pause here for feedback.**

## Phase 2 — A working standalone ESF for one real repo

### Task 2.1: `/esf-setup`, portable instance, and actual repo onboarding

**Files:** Create `apps/esf/src/bootstrap/instance.ts`, `user-service.ts`, `onboard-repo.ts`, `apps/esf/src/project/config.ts`, `apps/esf/ui/src/Setup.tsx`, `apps/esf/tests/phase2/onboarding.test.ts`; modify `extensions/eregion/index.ts` and the `/pbt-lint-setup` command bridge in `extensions/eregion/one-for-all/index.ts`.

**Interfaces:** `ensureInstance(root: string): Promise<InstanceAddress>`; `discoverRepos(root: ProjectRoot): Promise<RepoCandidate[]>`; `proposeRepoSetup(input: RepoSetupRequest): Promise<SetupProposal>`; `enrolRepo(input: SetupApproval): Promise<RepoEnrollment>`.

- [ ] **Red:** Add `setup_reuses_url_and_only_enrols_after_target_commit` (same root, same address; no browser auto-launch; profile and approved support file are on `dev` before enrolment); `bad_profile_is_repaired_existing_valid_checks_preserved`; and `failed_checks_or_outside_path_never_enrol` (including a linked checkout and a symlink that escapes the project root).
- [ ] **Verify red:** `bun --cwd apps/esf run test tests/phase2/onboarding.test.ts` fails on missing onboarding behaviour.
- [ ] **Implement:** User service starts/resumes at sign-in. `/esf-setup` prints stable paired address only when ready. Use relative portable config plus host-local instance state. Discovery and selection are explicit; this phase supports one enrolled repo. Run `/pbt-lint-setup` visibly in a temporary worktree when needed; collect merge target and optional startup metadata, validate its shape without starting the service, run required checks, show the plain-language proposal, and land only the approved setup delta. Leave failed repos unenrolled.
- [ ] **Verify green:** Run the onboarding suite and root workflow regression; manually rerun `/esf-setup` without changing instance ID or URL. Copy portable config to a clean root in a fixture and confirm no live state is adopted.
- [ ] **Commit:** `feat(esf): onboard a real repository from Pi and browser`.

### Task 2.2: Real Project Manager, brief, and resumable task controls

**Files:** Create `apps/esf/src/tasks/manager.ts`, `task-controls.ts`, `apps/esf/src/project/brief.ts`, `apps/esf/ui/src/TaskPage.tsx`, `ProjectManagerDrawer.tsx`, `apps/esf/tests/phase2/task-manager.test.ts`; replace fixture-only handling in `apps/esf/src/service.ts` when running an enrolled instance.

**Interfaces:** `submitChat` accepts `{requestId, text, context?: ResourceRef}`; `routeTask(id: TaskId): Promise<RouteProposal>`; `applyTaskControl(id: TaskId, action: 'stop' | 'restart'): Promise<ActionReceipt>`; `updateBrief(input: BriefChange): Promise<BriefRevision>`.

- [ ] **Red:** Add `unclear_intent_asks_before_creating_task`; `chat_context_is_captured_on_send`; `brief_does_not_gate_first_run_and_applies_to_next_launch`; and `manual_stop_is_not_resumed_by_sign_in` (completed phase IDs stay identical after explicit restart).
- [ ] **Verify red:** `bun --cwd apps/esf run test tests/phase2/task-manager.test.ts` fails on the missing real task admission/controls.
- [ ] **Implement:** Real background Pi Durable Project Manager; a minimal project-wide sidebar reachable from each shipped page; task page with route decision, phase, conversation, and handoff. Draft an optional brief from repo guidance and let explicit “remember this for the project” save it. Pin brief revision per run. Support Stop/Restart for pending work only. Keep `/b` limited to appropriate small tasks and explain that other runner types aren't shipped yet.
- [ ] **Verify green:** Run the task-manager suite. Close/reopen the browser with an unresolved decision and confirm the same task and run remain addressable.
- [ ] **Commit:** `feat(esf): accept and recover real tasks through project chat`.

### Task 2.3: First verified local landing

**Files:** Create `apps/esf/src/execution/merge-candidate.ts`, `local-landing.ts`, `apps/esf/tests/phase2/local-landing.test.ts`, `apps/esf/tests/browser/phase2.spec.ts`; modify task detail and `docs/esf/pilot.md`.

**Interfaces:** `prepareCandidate(assignment: RepoAssignment): Promise<MergeCandidate>`; `verifyCandidate(candidate: MergeCandidate): Promise<QualityEvidence>`; `landCandidate(candidate: VerifiedCandidate): Promise<MergeReceipt>`; `retryMerge(id: TaskId): Promise<ActionReceipt>`.

- [ ] **Red:** Add `feature_success_is_not_done_until_exact_candidate_verified_and_landed`; `dirty_target_waits_for_explicit_retry` (cleaning it alone never advances the target); and `target_moved_rechecks_candidate` (proof references the candidate that actually lands). In `phase2.spec.ts`, `onboard_assign_and_land_one_repo` asserts the repo is enrolled, a small chat task is approved and merged, and the completion summary shows its local revision.
- [ ] **Verify red:** `bun --cwd apps/esf run test tests/phase2/local-landing.test.ts` fails on missing recheck/landing guards.
- [ ] **Implement:** Fresh required checks on the exact proposed local merge result and guarded ref/checkout update; never stash/discard user edits. Show explicit **Retry merge**, the final local revision, and the completion summary. No remote Git actions.
- [ ] **Verify green:** `bun --cwd apps/esf run verify:phase 2`. Use `/esf-setup` in a real disposable working project, enrol one repo, assign a `/b` change, and demonstrate completed local merge. Reboot/sign in or restart the user service to verify persisted state.
- [ ] **Commit and checkpoint:** `feat(esf): complete single-repo work on the verified local target`. Show onboarding clicks, failure output, and local merge evidence; **wait for feedback before multi-repo work**.

## Phase 3 — A working multi-repo factory for independent repo changes

### Task 3.1: Multi-repo routing, partial approval, and scheduling

**Files:** Create `apps/esf/src/tasks/routing.ts`, `apps/esf/src/execution/scheduler.ts`, `apps/esf/ui/src/ApprovalQueue.tsx`, `Workflows.tsx`, `apps/esf/tests/phase3/routing.test.ts`; modify onboarding and task pages to support multiple repos.

**Interfaces:** `reviseAssignment(id: AssignmentId, expectedRevision: number, feedback: string): Promise<RouteProposal>`; `approveAssignment(id: AssignmentId, expectedRevision: number): Promise<ActionReceipt>`; `selectReadyRuns(queue: ReadyQueue, activeSlots: number, limit: number): RunId[]`; `claimSlot(owner: RunId | ReviewId): Promise<SlotClaim | null>`; `releaseSlot(claim: SlotClaim): Promise<void>`; `moveToFront(id: RunId): Promise<ActionReceipt>`.

- [ ] **Red:** Add `api_starts_web_waits_for_own_approval`; `stale_tab_cannot_approve_revised_row` (`assert.equal(response.status, 409)` and no dispatch); `new_repo_keeps_independent_approved_run`; and `priority_cannot_bypass_dependency_or_limit` (default three, limit lowered without preemption, fully idle pause releases a slot). Browser assertions include later approval actionable despite oldest-first display.
- [ ] **Verify red:** `bun --cwd apps/esf run test tests/phase3/routing.test.ts` fails on missing multi-repo/queue state.
- [ ] **Implement:** Enrol selected repos independently. Route per repo, retain reasons in Review first and Automatic, support row-specific feedback and revisions, durable queue/dependencies, and editable limit. Show named and linked parent task on every run row. Phase 3 still blocks work needing combined integration proof.
- [ ] **Verify green:** Run routing tests. Start two fixture repos independently and show that only dispatched runs consume slots; an approved row waiting for a dependency stays queued.
- [ ] **Commit:** `feat(esf): schedule and approve independent repo assignments`.

### Task 3.2: All built-ins, cross-repo handoffs, and agent intervention

**Files:** Create `apps/esf/src/tasks/handoff.ts`, `repairs.ts`, `apps/esf/ui/src/RunPage.tsx`, `AgentConversation.tsx`, `apps/esf/tests/phase3/workflow-evidence.test.ts`; extend `apps/esf/src/execution/pi-adapter.ts` and the relevant existing Eregion orchestration hooks.

**Interfaces:** Extend `RunSpec.workflow` to the five built-ins; `normaliseHandoff(input: NativeRunReport): RequirementEvidence[]`; `requestRepoSummary(query: SummaryRequest): Promise<HandoffRef>`; `pauseAgent(id: AgentId): Promise<ActionReceipt>`; `queueAgentInstruction(id: AgentId, text: string, requestId: string): Promise<ActionReceipt>`.

- [ ] **Red:** Add `tester_result_and_quality_are_pbt_evidence`, `reviewer_handoff_drives_pbr_completion`, `no_fourth_fresh_fix_for_same_requirement`, `summary_passes_answer_without_mounting_peer_repo`, and `paused_agent_instruction_precedes_next_action_other_agents_continue`. Count neither resumed phases nor internal repair rounds as fresh fixes.
- [ ] **Verify red:** `bun --cwd apps/esf run test tests/phase3/workflow-evidence.test.ts` fails on missing built-in support or correct task/agent boundaries.
- [ ] **Implement:** Adapt `/pbt`, `/pbr`, `/dpbt`, `/dpbr` without changing normal CLI flows; expose phase, actual latest activity, agent transcripts and handoffs, tool output collapsed by default even on failure, and safe pause/steer/resume. Preserve successful repo work and scope each fresh repair to the missing requirement. The Project Manager reads cross-repo answers through summary documents, not ordinary-workflow mounts.
- [ ] **Verify green:** Run evidence tests and root `bun run verify:workflow-regression`; use a demo with one paused Reviewer and one continuing Builder. Check pause never reports stopped before the current action settles.
- [ ] **Commit:** `feat(esf): coordinate built-in workflows and repo handoffs`.

### Task 3.3: Batch verification and honest multi-repo landing

**Files:** Create `apps/esf/src/execution/landing-batch.ts`, `apps/esf/tests/phase3/landing-batch.test.ts`, `apps/esf/tests/browser/phase3.spec.ts`; extend task summary and `docs/esf/pilot.md`.

**Interfaces:** `verifyLandingBatch(plan: LandingPlan): Promise<VerifiedBatch | Blocker>`; `landBatch(batch: VerifiedBatch): Promise<LandingProgress>`; `reconcileLanding(id: TaskId): Promise<LandingProgress>`. Reuse Task 2.3 candidate/receipt contracts; `VerifiedBatch` holds pinned repo candidates plus required review evidence.

- [ ] **Red:** Add `dirty_second_repo_blocks_first_ref_update` (both initial refs unchanged), `one_candidate_fails_neither_moves`, `crash_after_first_merge_recovers_only_pending_repo`, and `integration_required_without_combined_evidence_is_blocked`. In `phase3.spec.ts`, `partial_routing_then_two_local_merges` asserts the operator can act on a later approval, both runs identify the same parent task, and a partial result never renders Done.
- [ ] **Verify red:** `bun --cwd apps/esf run test tests/phase3/landing-batch.test.ts` fails on preflight or missing receipts.
- [ ] **Implement:** All candidates and required checks before first update; all targets preflighted, then rechecked per repo. Persist per-repo intentions/receipts and surface partial or dirty landing states. Treat absence of requested integration proof as a blocker, not licence to merge.
- [ ] **Verify green:** `bun --cwd apps/esf run verify:phase 3`. Demonstrate a task involving two independent repo changes from one chat request through both local merges, with separately approved and tracked workflows. Show a second repo failure preventing the first merge.
- [ ] **Commit and checkpoint:** `feat(esf): ship independently verified multi-repo tasks`. Gather feedback on routing controls, status and repair clarity, then **hold before integration work**.

## Phase 4 — A working integrated multi-repo pilot with preview

### Task 4.1: Scoped network requests, grants, and `.env` access

**Files:** Create `apps/esf/src/execution/access-policy.ts`, `network-mediator.ts`, `env-provider.ts`, `apps/esf/ui/src/PermissionSheet.tsx`, `apps/esf/tests/phase4/access.test.ts`.

**Interfaces:** `requestAccess(input: AccessRequest): Promise<AccessDecisionRef>`; `resolveAccess(request: AccessRequest, grants: Grant[]): AccessResult`; `resolveEnv(input: EnvRequest): Promise<ScopedEnv>`. `ScopedEnv` is a trusted worker input, never a browser payload. Durable grants name either a task or the local project and the actual enforceable operation/destination.

- [ ] **Red:** Add `project_grant_does_not_cover_other_destination_or_operation`; `denied_egress_never_reaches_endpoint`; `dotenv_supplies_only_named_approved_values` (browser, transcript and handoff omit them); and `reject_may_have_note_but_never_runs_operation`.
- [ ] **Verify red:** `bun --cwd apps/esf run test tests/phase4/access.test.ts` fails on missing mediated policy.
- [ ] **Implement:** Project Manager first, operator fallback in standalone ESF; task-only or explicitly remembered grants, revocation, exact repo/env source selection, file versus direct agent-read approval. Separate an enforceable network destination grant from a method-scoped HTTP tool. Use local fixture endpoints in tests rather than public calls.
- [ ] **Verify green:** Run access suite, including simultaneous conflicting decisions, approved local fixture egress, deny-by-default, and absence of provider credentials in the child environment.
- [ ] **Commit:** `feat(esf): mediate scoped network and test credentials`.

### Task 4.2: Pinned integration review, readiness, and real preview

**Files:** Create `apps/esf/src/review/launcher.ts`, `reviewer.ts`, `preview.ts`, `apps/esf/ui/src/ReviewPage.tsx`, `apps/esf/tests/phase4/review.test.ts`, `apps/esf/tests/browser/phase4.spec.ts`; modify `landing-batch.ts` to require matching integration evidence.

**Interfaces:** `startIntegrationReview(input: IntegrationSpec): Promise<ReviewId>`; `verifyReviewTuple(review: ReviewReceipt, refs: CandidateRef[]): boolean`; `startPreview(id: ReviewId): Promise<PreviewRef>`; `stopPreview(id: ReviewId): Promise<void>`. Use Task 3.1's `claimSlot`/`releaseSlot` once per review, and pin the exact candidate tuple.

- [ ] **Red:** Add `review_uses_pinned_candidate_tuple_and_stops_services`; `reopen_preview_recreates_documented_scenario` (review verdict and task status unchanged); `different_candidate_invalidates_combined_evidence`; and `preview_origin_cannot_mutate_dashboard`. Include a readiness failure that blocks landing. In `phase4.spec.ts`, `review_opens_real_preview_then_reopens_same_scenario` asserts the preview tab uses the isolated origin, automatic shutdown, and a successful reopen with the same reviewed revisions.
- [ ] **Verify red:** `bun --cwd apps/esf run test tests/phase4/review.test.ts` fails on missing execution/preview and origin checks.
- [ ] **Implement:** Run a read-only integration reviewer with just necessary revisions, private services, declared startup/readiness and peer URLs, traceable findings, screenshots/API outputs and scenario instructions. Services stop at review end. Preview opens in a new tab on a separate loopback origin. Restart from the documented scenario, not a database snapshot; never bind LAN or leak the dashboard session. Gate the complete landing batch on matching integration evidence.
- [ ] **Verify green:** `bun --cwd apps/esf run verify:phase 4`. Pilot with real app/API repos: demonstrate one genuine combined check, inspect evidence and open/reopen preview, then land the verified local candidates. Show a bad result preventing any landing and a focused fix before retrying.
- [ ] **Commit and checkpoint:** `feat(esf): ship a real app-and-api integration pilot`. Record the operator's feedback on the first fully integrated release. **Do not widen to extensibility before the pilot is usable.**

## Phase 5 — A working project-customisable factory

### Task 5.1: Capability registry, proposals, and role assignment

**Files:** Create `apps/esf/src/project/capabilities.ts`, `proposal.ts`, `apps/esf/ui/src/CapabilitySettings.tsx`, `apps/esf/tests/phase5/capabilities.test.ts`; extend the Project Manager chat tool contract.

**Interfaces:** `listCapabilities(scope: CapabilityScope): Promise<Capability[]>`; `importProjectCapability(input: LocalImport): Promise<CapabilityRef>`; `approveCapability(input: CapabilityDecision): Promise<ActionReceipt>`; `assignRole(input: RoleAssignment): Promise<ActionReceipt>`.

- [ ] **Red:** Add `local_copy_never_overrides_global_role`; `local_import_previews_and_rejects_external_path`; `proposed_tool_is_disabled_until_approved_without_granting_access`; and `one_run_specialist_does_not_change_default`.
- [ ] **Verify red:** `bun --cwd apps/esf run test tests/phase5/capabilities.test.ts` fails on registry/authority boundaries.
- [ ] **Implement:** Read-only global definitions, explicit project copies, local create/import for agents and skills, PM proposals for workflows/tools and optional agents/skills. Tools only via PM in v1. Register enabled tools for the selected worker with their declared interfaces; confirm a permitted call works and a call outside its granted scope is refused. A proposal is one decision across chat and Settings. Explicit role assignments and enabled one-run overrides are pinned at launch; settings take effect on future runs.
- [ ] **Verify green:** Run capability tests, including two ESFs and a missing tool dependency. Approving a definition must not expand a sandbox or create a network grant.
- [ ] **Commit:** `feat(esf): add approved project capabilities and role assignments`.

### Task 5.2: Versioned custom sequences, parallel reviewers, bounded repair

**Files:** Create `apps/esf/src/execution/custom-sequence.ts`, `apps/esf/src/project/workflow-schema.ts`, `apps/esf/ui/src/PhaseGraph.tsx`, `apps/esf/tests/phase5/custom-sequence.test.ts`, `apps/esf/tests/browser/phase5.spec.ts`; update the pilot runbook.

**Interfaces:** `validateCustomWorkflow(input: unknown): CustomWorkflowDefinition`; `nextPhases(def: CustomWorkflowDefinition, state: CustomRunState): PhaseId[]`; `recordPhaseResult(run: RunId, result: PhaseResult): Promise<ActionReceipt>`. Results include explicit `changes_requested`, requirement findings, evidence, and repair round; finite `maxRounds` lives on the approved definition.

- [ ] **Red:** Add `parallel_readers_join_a_single_writer`, `reject_concurrent_write_phases`, `changes_requested_returns_to_fix_then_verify_within_same_run`, and `resume_keeps_completed_sibling_and_original_definition`. Confirm reaching the round limit returns findings to the Project Manager rather than automatically starting another round. In `phase5.spec.ts`, `custom_run_shows_parallel_join_and_repair_round` asserts linked sibling handoffs, one pending writer, and unchanged run identity when review returns to fix.
- [ ] **Verify red:** `bun --cwd apps/esf run test tests/phase5/custom-sequence.test.ts` fails on missing graph validation or progress semantics.
- [ ] **Implement:** Validate the forward dependency graph and explicit bounded repair return. Schedule parallel read-only phases on pinned revision, serialise edits, resume with saved results, and show branches, joins, rounds and handoffs. Reuse the same isolation, per-workflow capacity and pre-merge gate. Built-in workflow paths stay unchanged.
- [ ] **Verify green:** `bun --cwd apps/esf run verify:phase 5`. In a real project, propose and approve a custom workflow, run two reviewers followed by one fix phase, and rerun verification after a finding without restarting the workflow. Show another ESF still uses its own settings.
- [ ] **Commit and checkpoint:** `feat(esf): ship durable project workflow sequences`. **Wait for feedback** on capability creation, assignment, and the custom workflow before final polish.

## Phase 6 — A working, supportable standalone v1

### Task 6.1: Cancel, safe cleanup, and retention

**Files:** Create `apps/esf/src/tasks/lifecycle.ts`, `apps/esf/src/execution/worktree-cleanup.ts`, `apps/esf/src/review/retention.ts`, `apps/esf/tests/phase6/retention.test.ts`; extend task and evidence pages.

**Interfaces:** Extend `applyTaskControl` with `'cancel'`; `expireArtifacts(now: Date): Promise<ExpiryReport>`; `removeMergedWorkspace(workspace: Workspace): Promise<CleanupResult>`.

- [ ] **Red:** Add `cancel_retains_unmerged_checkout_when_files_expire`, `artifact_symlink_cannot_delete_outside_root`, `clean_verified_merged_worktree_is_removed`, and `expired_review_leaves_minimal_summary_and_tombstones`. Use a fixed clock; assert 14 days / three calendar months from terminal task state and no expiry on paused work.
- [ ] **Verify red:** `bun --cwd apps/esf run test tests/phase6/retention.test.ts` fails on missing lifecycle behaviour.
- [ ] **Implement:** Separate cancellation from stop, preserve work and existing merges, reconcile manually deleted retained worktrees, expire artifact tiers while protecting project policy, remove only clean verified merged worktrees. Keep pinned preview material for its window without requiring the worktree itself. Show unavailable states, not broken links.
- [ ] **Verify green:** Run retention suite, including symlinks and a manually removed cancelled worktree that must not be recreated.
- [ ] **Commit:** `feat(esf): safely retain task history and clean completed workspaces`.

### Task 6.2: Final Factory Floor, draggable chat, and operator notifications

**Files:** Create `apps/esf/ui/src/FactoryFloor.tsx`, `theme.css`, `useDrawerResize.ts`, `apps/esf/src/project/conversation-policy.ts`, `apps/esf/src/tasks/notifications.ts`, `apps/esf/tests/phase6/notifications.test.ts`, `apps/esf/tests/browser/phase6.spec.ts`; finish project Settings and the pilot runbook.

**Interfaces:** `useDrawerResize(options: DrawerResizeOptions): DrawerResizeState`; `selectConversationUpdate(event: EsfEvent, mode: 'Quiet' | 'Focused' | 'Verbose'): ConversationUpdate | null`; `dueNotifications(now: Date): Promise<NotificationRequest[]>`; `markCompletionViewed(id: TaskId): Promise<ActionReceipt>`.

- [ ] **Red:** Add `no_reminder_before_three_minutes` (no duplicate after restart, no notification after decision resolved, no completion reminder after summary opens); browser `drawer_drag_preserves_draft_and_context` (drag continuously, navigate, close/reopen, reset, keyboard resize); and `reduced_motion_keeps_decision_feedback`. Assert the parent task stays visible at narrow widths and expired/reconnecting states are readable.
- [ ] **Verify red:** `bun --cwd apps/esf run test tests/phase6/notifications.test.ts` and `bun --cwd apps/esf run test:browser tests/browser/phase6.spec.ts` fail on missing behaviours, not install errors.
- [ ] **Implement:** Foundry dark default, project title/presets/custom palette, production station summary, older-first but non-blocking approval queue, affected-row motion and reduced-motion alternatives, and animated left-edge drag-resizable right drawer. Connect Focused/Quiet/Verbose without changing durable history. Add desktop notification/deep-link handling and completion-view receipts. No demo controls in the shipped UI.
- [ ] **Verify green:** `bun --cwd apps/esf run verify:phase 6` and `bun run verify:workflow-regression`. Re-run the complete real multi-repo pilot using normal `/esf-setup`, scoped approval, parallel work, integrated preview, safe local landing, restart, and a project-local workflow. Review the run on the actual laptop with keyboard and reduced motion.
- [ ] **Commit and checkpoint:** `feat(esf): ship the standalone Factory Floor release`. Deliver the working v1, runbook and known limits; obtain pilot feedback before considering HQ. No HQ prerequisites in this release.

## End-of-phase sign-off record

For each phase the implementer records: exact commit/build, launch command, live scenario tried, result of `verify:phase`, known limitations, operator feedback, and agreed changes to the next slice. A phase cannot be signed off on tests alone or on claims that a later phase will make its UI functional. The priority is to put a working slice in the operator's hands, learn from it, and then grow it.

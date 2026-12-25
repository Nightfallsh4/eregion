# Eregion Software Factory Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Ship a standalone, local ESF that takes a task from Project Manager chat to verified changes on the configured branches of a real multi-repo project.

**Architecture:** A per-project service runs the Project Manager and task coordination in Pi Durable. It hosts a loopback dashboard and invokes existing One For All workflows inside isolated Worktrunk worktrees through a narrow host adapter. The service enforces scope, authorisation, evidence freshness, and merge completion independently of agent output.

**Tech Stack:** TypeScript, Bun for repository verification, Node.js ≥22.19.0 for the service, `@earendil-works/pi-durable` (candidate pin `1.6.0`), SQLite, Pi, Git, Worktrunk, Linux systemd user services and a kernel-enforced sandbox, HTML/CSS and browser JavaScript.

**Spec:** [`docs/idea/eregion-software-factory.md`](../../idea/eregion-software-factory.md).

## Global Constraints

- “ESF runs on its own.” No HQ, First Mate, personal tasks, Notion, or scheduling in the pilot; no push or deployment in the pilot.
- “Do not replace the existing Eregion workflows with a new build system.” Reuse `/pbt`, `/pbr`, `/dpbt`, `/dpbr`, `/b`, and `/pbt-lint-setup`; do not restore the old Factory. Preserve ordinary Pi behaviour and unrelated work in the current checkout.
- “Discovery alone never authorises a repo for work.” Only explicit selections enter onboarding; only enrolled repos can receive task work. Approved `.pi/quality.json` must land on `dev` or `main` with required checks passing before enrolment.
- Review first is the recommended default. Automatic affects routing only; it does not approve guarded permissions, capability changes, or workflow-level decisions.
- “A workflow may neither read nor write another repo or worktree.” Enforce filesystem isolation for the worker and its descendants, not only for tool calls. Only a task-scoped, read-only integration reviewer can see more than one participant; a summary crosses scopes as a document, not as access.
- **No network isolation.** Workers and integration reviewers keep normal host networking, including loopback. ESF does not add a separate network namespace, egress filtering, or a mandatory network proxy.
- Escalate after “three fresh fix workflow attempts” fail on the same requirement; a resume is not a fresh attempt.
- “Done only when the required changes have landed on the configured target branch in every affected repo.” No policy bypass, no silent rollback of successful merges, and no automatic fourth repair.
- “An explicit manual stop must persist until the operator restarts it,” and restart resumes “only pending work.” Browser disconnect is not a stop.
- A capability proposed by an agent must not be enabled without operator approval. Approval cannot widen repo scope or waive review.

## Review Focus

1. Linked worktrees share Git metadata: ordinary workers must not be able to read sibling content through either filesystem or Git commands (Task 1).
2. A valid quality profile without `mergeTarget` must keep its existing checks and need only a branch choice and verified landing (Task 4).
3. An approval submitted after a stop or for a superseded revision must not authorise the new action (Tasks 2, 7).
4. A crash after a merge but before recording it must neither repeat the merge nor mark a partially landed task done (Task 8).
5. A changed file under an approved custom tool or extension must not inherit approval from the previous bytes (Task 9).

---

## Delivery order and file ownership

| Gate | Tasks | Independently verifiable result |
| --- | --- | --- |
| A — Prove the hard part | 1–2 | A real existing workflow runs inside an enforced worktree boundary; a browser decision and the same pending run survive a host restart. |
| B — Use it on a project | 3–6 | `/esf-setup` opens a persistent dashboard; selected repos enrol; chat assigns isolated parallel work and shows decisions and progress. |
| C — Prove the outcome | 7–8 | Revision-bound evidence drives focused repairs and an integration review, then verified landing on every target. |
| D — Release the pilot | 9–10 | Per-instance capabilities and themes work; a real multi-repo pilot exercises the complete lifecycle. |

- `extensions/eregion/esf-setup.ts` registers the Pi command. `extensions/eregion/esf/` owns the standalone service and its modules: `runtime.ts` (durable coordination), `decisions.ts`, `sandbox.ts`, `worktrees.ts`, `worker.ts`, `onboarding.ts`, `manager.ts`, `dispatch.ts`, `evidence.ts`, `integration.ts`, `merge.ts`, `capabilities.ts`, and `web/` (browser projection only).
- `extensions/eregion/one-for-all/host.ts` is the new, optional host seam over the existing runners. Existing `state.ts`, `progress.ts`, `types.ts`, `ui.ts`, `design-review.ts` and `global/guardrails-relay.ts` are integration points, not replacements. `/pbt-lint-setup` is currently a visible turn; its existing `buildQualitySetupTask` is in `quality.ts`.
- `tests/esf/` owns deterministic service tests and disposable Git fixtures. Commit after each task passes, staging only its files or hunks. Before touching the shared workflow files, establish a baseline on top of the Factory removal and separate unrelated changes from ESF work.

### Pilot defaults to validate at Gate A

- Linux with a systemd user session is a proposed pilot default. Bubblewrap is a candidate for enforcing filesystem scope on the worker and its descendants; if used, leave networking shared with the host. Missing filesystem isolation or supervisor support is a setup blocker, not permission to run unconfined. Desktop hosts without that boundary are not in this pilot.
- Pin Pi Durable `1.6.0` initially and verify it against the actual Pi worker and Node runtime; the checked environment reports Pi `1.5.0`, not an assumed matching version. Use Node SQLite storage (`openNodeSqliteStorage`), `Harness.open`/`resume`, versioned tasks and documents, durable signals, and stable submission request IDs. Keep vendor types inside `runtime.ts`. If the version pair fails, record and pin a tested pair before advancing. Reopening Durable does not make external processes or Git effects exactly-once.
- Put private per-instance state under `$XDG_STATE_HOME/eregion/esf/` (default `~/.local/state/eregion/esf/`), keyed by a persisted UUID mapped to the canonical project root. Keep runtime state out of repo checkouts. Stable links are `/instances/:instanceId/tasks/:taskId` relative to that instance’s current loopback origin; no HQ API yet.
- Use the optional `mergeTarget: "dev" | "main"` field in `.pi/quality.json`. Use existing workflow preset definitions for custom workflows, not a new workflow language. The pilot supports Pi executors inside ESF; a preset requesting an executor not verified under the same boundary is shown as unavailable, not silently rewritten. Ordinary Pi/Claude behaviour remains unchanged outside ESF.

### Task 1: Prove an existing headless workflow inside a strict worktree boundary

**Files:** Create `extensions/eregion/esf/{worktrees,sandbox,worker}.ts`, `extensions/eregion/one-for-all/host.ts`, `tests/esf/worker-boundary.test.ts`; adapt the three One For All orchestrators, `one-for-all/state.ts`, `one-for-all/subagent.ts`, and `one-for-all/quality.ts` where the host seam needs them.

**Interfaces:** `ensureWorkspace(scope: WorkspaceScope, key: string): Promise<WorkspaceRef>`; `WorkspaceScope = { kind: "work"; repo: EnrolledRepo } | { kind: "setup"; repo: SelectedRepo }`. `SelectedRepo` contains `{ repoId, canonicalRoot, mergeTarget }` and authorises setup only. `WorkspaceRef = { repoId, key, path, branch, baseSha }`. `startHostedWorkflow(input: { runId, definitionId, request }, host: WorkflowHost, signal: AbortSignal): Promise<WorkflowState>`; `resumeHostedWorkflow(runId: string, host: WorkflowHost, signal: AbortSignal): Promise<WorkflowState>`. Host fixes `cwd`, run/session locations and execution scope; callers cannot provide arbitrary paths. Import `WorkflowState` from `one-for-all/types.ts`.

- [ ] Add `existing_build_uses_only_assigned_worktree`, `sibling_git_objects_are_not_worker_readable`, and `worker_retains_host_network_access`. Assert a real `/b` runner can make and check a fixture change, while harmless sibling markers cannot be read by Pi, shell, quality commands, extensions, or Git; the worker cannot update the host target ref. Verify a contained quality command can reach a host loopback HTTP fixture while filesystem restrictions remain in force. Run `bun test tests/esf/worker-boundary.test.ts`; expect failure before the adapter exists.
- [ ] Provision via Worktrunk from the pinned target tip with a deterministic task/repo branch and validate the path against Git’s worktree list. Reuse a matching workspace, never an ambiguous one. Apply the same filesystem boundary to the workflow worker and its descendants without changing their network access. Give them the assigned checkout, private Git metadata seeded only with approved base history (no host common Git directory, alternates, or sibling refs), private run/session state, and allowlisted runtime assets. Do not mount a broad project parent or host credentials. Keep model credentials on the trusted side; any scoped model interface is for credential handling, not a restriction on ordinary network access, and must not expose a host shell. Validate worker output before importing a candidate commit.
- [ ] Reuse One For All’s runner, handoff, and quality execution logic. Allow a preallocated run ID so the checkpoint can be located before launching. Do not scrape slash-command output or copy workflow graphs. Confirm regular Pi mode still uses its existing defaults.
- [ ] Run the focused suite on the intended Linux host plus `bun run verify:workflow-regression`. Fail Gate A if the only working path exposes shared Git metadata or host credential files, leaves descendants outside the filesystem boundary, or breaks normal host networking.

### Task 2: Browser decision round-trip and crash recovery

**Files:** Create `extensions/eregion/esf/{runtime,decisions}.ts`, `extensions/eregion/esf/web/{server,decision-page}.ts`, `tests/esf/recovery.test.ts`; adapt `one-for-all/{host,ui,design-review}.ts` and `global/guardrails-relay.ts`; modify the dependency manifest and maintained lockfiles.

**Interfaces:** `openRuntime(stateDir: string): Promise<EsfRuntime>`; `reconcileRun(runId: string): Promise<RunDisposition>` (`attach | resume | complete | stopped | blocked`); `requestDecision(input: DecisionRequest): Promise<DecisionResult>`; `resolveDecision(id: string, response: DecisionResponse): Promise<DecisionResult>`. A decision binds actor authority, run, attempt, operation, and scope/revision; responses are `answer`, `approve`, or `reject`.

- [ ] Add `browser_decision_survives_service_kill`, `stale_or_duplicate_response_cannot_reapply`, and `completed_phase_is_not_replayed`. Kill a separate service process after a real `/b` guardrail request is stored; reopen the same SQLite state, resolve it in a browser without a terminal, and assert the same run ID and exactly one completed effect. Duplicate delivery returns the prior result; a stale ID has no effect. Run `bun test tests/esf/recovery.test.ts`; expect failure before wiring.
- [ ] Open Durable using SQLite. Store decisions and audit events before exposing them; use a stable key per prompt across recovery and a new key when the requested action changes. Map browser responses to durable signals; no blanket approvals or `hasUI` fallback for a hosted workflow. Keep the worker’s identity and lifecycle in a trusted supervisor keyed by run ID, not by PID alone. On restart consult worker ownership and the actual workflow checkpoint before scheduling: live → attach, interrupted → resume the same run, complete → record, inconclusive → block with evidence.
- [ ] Serve the pilot page only on loopback. Require a local session for reads and writes; use an unguessable bootstrap credential exchanged for an HttpOnly SameSite cookie, validate Host and Origin for mutations, reject cross-origin requests, and render tool and agent content as untrusted text. No raw transcript paths or file-serving API.
- [ ] Repeat the recovery test for the window after worker launch and before receipt persistence. Run Tasks 1–2 together and record the tested versions, isolation method and restart evidence in `docs/esf/runtime-validation.md`. **Gate A:** have a reviewer inspect this evidence before onboarding starts. A fake runner or a graceful shutdown alone does not pass.

### Task 3: Start and reopen a named local instance

**Files:** Create `extensions/eregion/esf-setup.ts`, `extensions/eregion/esf/{instance,service}.ts`, `tests/esf/instance.test.ts`; modify `extensions/eregion/{index,resources}.ts` and `scripts/verify-package-smoke.sh`.

**Interfaces:** `ensureInstance(projectRoot: string): Promise<InstanceLocation>` where the result contains `{ instanceId, origin }`; `/esf-setup` takes no arguments and starts or reopens `ctx.cwd`’s instance.

- [ ] Add `setup_twice_returns_one_instance`, `different_projects_keep_separate_state`, and `second_writer_cannot_open_instance`. Assert stable IDs across path aliases and restart, independent origins/settings, and recovery on service start without opening a tab. Run `bun test tests/esf/instance.test.ts`; expect missing entrypoint.
- [ ] Register `/esf-setup` collision-safely. Install/start a per-instance systemd user unit as part of explicit setup; keep it independent of Pi and the tab, restart on failure, and enable start at user login without configuring system-wide services or linger. Return the browser URL only after readiness. Report missing prerequisites with a next action; check the installed-package path, not just a development checkout.
- [ ] Run `bun test tests/esf/instance.test.ts` and `bun run verify:package-smoke`; verify the genuine setup command on the pilot host with two temporary projects.

### Task 4: Onboard selected repos without weakening checks

**Files:** Create `extensions/eregion/esf/onboarding.ts`, `extensions/eregion/esf/web/repos.ts`, `tests/esf/onboarding.test.ts`; adapt `one-for-all/quality.ts` as needed for reuse of profile parsing and setup; use `merge.ts` from Task 8 for target landing when it is available.

**Interfaces:** `discoverRepos(root: string): Promise<RepoCandidate[]>`; `onboard(input: { repoId: string; mergeTarget: "dev" | "main" }): Promise<EnrolmentResult>` (`enrolled | blocked | awaiting-decision`). Production onboarding uses the same `LandProfile` contract defined in Task 8; use an injected port backed by disposable Git in this task’s test, then verify the real adapter in Task 8. An `EnrolledRepo` holds `{ repoId, canonicalRoot, mergeTarget, profileDigest }`.

- [ ] Add `unselected_repo_starts_no_setup`, `valid_profile_missing_target_preserves_checks`, `setup_changes_only_approved_profile`, and `failed_check_blocks_only_its_repo`. Assert a clean repo can enrol while another displays the failing command, exit code and output; receipt must be absent until the approved profile appears on the named branch. Run `bun test tests/esf/onboarding.test.ts`; expect failure.
- [ ] Discover canonical repository roots without following symlinks or offering linked task worktrees as separate repos. Persist selection, not implicit trust. Read the selected branch’s profile; if base checks are missing/invalid, run the existing `/pbt-lint-setup` turn (repair mode for an existing invalid file) in an isolated setup workspace and display its transcript and questions. For valid base checks, change only `mergeTarget` and preserve unknown keys. Ordinary workflow users without `mergeTarget` stay compatible.
- [ ] Show and approve the scoped profile diff and exact checks. Run every required check in containment against the candidate, verify that the checked content did not change, and verify landing under existing branch rules; a blocked branch or missing prerequisite is an enrolment blocker. If setup needs supporting dependency/script changes, expose them for separate review and landing and retry; do not stage them with the profile or count checks against an unlanded setup as passing. Inspect only verified target state before granting enrolment. Keep healthy repos independent and allow retries.
- [ ] Run `bun test tests/esf/onboarding.test.ts tests/lint-setup.test.ts`; assert an isolated setup session can be read and answered in the dashboard and rerun does not reset selections.

### Task 5: Turn chat into tracked work and explain routing

**Files:** Create `extensions/eregion/esf/manager.ts`, `extensions/eregion/esf/web/tasks.ts`, `agents/esf-project-manager.md`, `tests/esf/manager.test.ts`.

**Interfaces:** `submitChat(input: { messageId: string; text: string }): Promise<{ submissionId: string }>`; `proposeRoute(taskId: string, assignments: Assignment[]): Promise<RouteRevision>`; `Assignment = { repoId, workflowId, rationale, requirements: Requirement[], conflictKeys: string[] }`; `Requirement = { id: string; text: string }`. A route additionally records whether cross-repo interaction needs proof, the participants, and the conditions to check.

- [ ] Add `discussion_creates_no_task`, `ambiguous_intake_waits_for_confirmation`, `clear_assignment_creates_one_task_per_message`, and `automatic_keeps_guarded_decisions`. Expect zero launches until explicit route approval in Review first; expect a committed route with rationale before launch in Automatic. Reject assignments to unenrolled repos or unavailable workflows in either mode. Run `bun test tests/esf/manager.test.ts`; expect failure.
- [ ] Run a Pi Durable Project Manager conversation with typed intake and routing actions. Persist the original request and stable requirement IDs. Validate proposed routes against current enrolment and enabled workflow digests, reject missing rationales and invalid `/b` use, and audit the actor and route revision. Revalidate the enrolled profile digest and target at launch and landing; block and request operator reapproval if the policy changed. Treat uncertain intake as chat confirmation, not a form on a task page. In Review first require approval of the exact revision; Automatic does not bypass later gates.
- [ ] Render the task list and stable task pages, including routes, rationale, pending states and reasons. Run `bun test tests/esf/manager.test.ts` with a deterministic model fixture covering all three intake cases and both policies.

### Task 6: Run parallel work and expose task-scoped controls

**Files:** Create `extensions/eregion/esf/dispatch.ts`, `extensions/eregion/esf/web/{conversations,controls}.ts`, `tests/esf/dispatch.test.ts`; extend `worker.ts`, `host.ts`, and the workflow decision adapters.

**Interfaces:** `advanceTask(taskId: string): Promise<void>`; `stopTask(taskId: string): Promise<void>`; `restartTask(taskId: string): Promise<void>`; `requestRepoSummary(input: { runId: string; sourceRepoId: string; question: string }): Promise<{ artifactId: string }>`.

- [ ] Add `same_repo_parallel_tasks_get_distinct_worktrees`, `contention_has_visible_wait_reason`, `stop_survives_restart_and_preserves_completed_work`, and `cross_repo_question_returns_document_not_access`. Assert task B advances while A is stopped, and a completed repo for A never relaunches on restart. Assert closing the page changes no run state. Run `bun test tests/esf/dispatch.test.ts`; expect failure.
- [ ] Dispatch each assignment with a deterministic workspace key and persist intent, worker reference, phase, and events. Use PM-declared conflict keys and conservative sequencing when overlap cannot be ruled out; serialize target landing separately. Persist stop before signalling the task’s workers, wait for them to quiesce, reject in-flight stale results, and reconcile effects already started. Restart only pending activities with the same logical attempt where resumable. Network loss parks pending work or retries with bounded backoff; it is not an operator stop or a fresh fix attempt.
- [ ] Relay clarification, design feedback/approval, and guarded requests for `/pbt`, `/pbr`, `/dpbt`, `/dpbr`, `/b` to the dashboard; exercise workflows with scripted providers using the real runners. Serve design previews separately from the privileged dashboard origin; tie approval to the preview revision. Contextual questions may be settled by PM with recorded sources; guarded actions need an explicit delegated rule or operator decision and out-of-scope actions are never grantable. Run repository summaries read-only in a single authorised scope; pass only the reviewed answer document to the requester.
- [ ] Expose current and historical conversations, workflow phases, decisions and stop/restart controls. Run `bun test tests/esf/dispatch.test.ts tests/esf/recovery.test.ts` and `bun run verify:workflow-regression`.

### Task 7: Require revision-bound evidence and cap repairs

**Files:** Create `extensions/eregion/esf/{evidence,integration}.ts`, `extensions/eregion/esf/web/evidence.ts`, `agents/esf-integration-reviewer.md`, `tests/esf/evidence.test.ts`.

**Interfaces:** `EvidenceBundle = { runId, repoId, baseSha, headSha, profileDigest, checks: QualityRun[], verdicts: RequirementVerdict[], artifactIds: string[] }`; `RequirementVerdict = { requirementId: string; status: "met" | "unmet" | "unproven"; evidenceIds: string[] }`; `evaluateEvidence(taskId: string): Promise<ReviewDisposition>`; `runIntegrationReview(input: { taskId: string; revisions: Record<string, string>; requirementIds: string[] }): Promise<IntegrationEvidence>` (returns verdicts, revision map, and artifact IDs). Import `QualityRun` from `one-for-all/types.ts`.

- [ ] Add `success_without_requirement_evidence_does_not_clear_review`, `revision_change_invalidates_dependent_review_only`, `three_fresh_failed_fixes_block_the_requirement`, and `integration_reviews_only_requested_snapshots_read_only`. Assert resumes do not consume the budget, the fourth launch is absent, and an integration command can run both fixture components but cannot edit either repo or reach a third. Run `bun test tests/esf/evidence.test.ts`; expect failure.
- [ ] Normalise Reviewer handoffs for PBR/DPBR, final Tester verification plus actual quality results for PBT/DPBT, and Builder/quality results for `/b`. Use requirement IDs in the worker brief; do not infer that a generic “pass” proves each ID. Have PM inspect the relevant diff, handoff and logs through scoped reads, and record a verdict for every assigned requirement. Bind final check evidence to the exact candidate and profile used. If the final candidate differs from the checked tree, recheck before review clearance.
- [ ] Persist one fix attempt per new workflow launch against the same requirement ID. Reuse its identity after interruption, do not rerun successful repos, and block after the third failed fresh fix with the evidence. Start integration review only for interaction requirements; mount only task participant snapshots read-only, with private writable scratch and an evidence output directory. Route failures to the owning repo. Show bounded checks, verdicts and artefacts by controlled ID in the app, never by agent-provided absolute path.
- [ ] Run `bun test tests/esf/evidence.test.ts tests/esf/dispatch.test.ts`; verify evidence staleness also prevents reused approval for a changed candidate.

### Task 8: Land approved changes and verify completion against Git

**Files:** Create `extensions/eregion/esf/merge.ts`, `tests/esf/merge.test.ts`; wire onboarding and task completion to the same landing service.

**Interfaces:** `LandProfile = (input: { repoId: string; target: "dev" | "main"; baseSha: string; candidateSha: string; profileDigest: string }) => Promise<LandingReceipt>`; `landCandidate(input: { taskId: string; repoId: string; target: "dev" | "main"; baseSha: string; candidateSha: string; evidenceId: string }): Promise<LandingReceipt>`; receipt records intent ID, exact candidate, target, observed tip and `landed | blocked`. `isTaskLanded(taskId: string): Promise<boolean>` checks every required receipt against actual refs.

- [ ] Add `crash_after_git_before_receipt_reconciles_once`, `target_advance_requires_fresh_evidence`, `protected_or_dirty_target_is_blocked`, and `partial_merge_is_not_done`. Assert repo A stays landed after repo B blocks and only B is pending on restart; assert an already contained candidate yields a recovered receipt, not another merge. Run `bun test tests/esf/merge.test.ts`; expect failure.
- [ ] Persist intent before touching refs. Pilot supports clean, policy-authorised local fast-forward landing through normal Git operations; validate target branch and profile, repo permission and current tip, reviewed exact candidate, and required checks/protections. No force, raw ref updates, hook suppression, remote push, or treating missing policy evidence as permission. If repo policy requires approval, signing, or a different landing path, wait for its normal process and verify the resulting landing; unsupported rules are explicit blockers. Configure authority in onboarding; automatic routing alone is not merge authority.
- [ ] Serialise writes per repo/target, re-read refs inside that lock, and verify ancestry of the exact candidate on the configured branch before recording landing. On recovery, inspect actual refs first and never repeat a known effect. A moved target not already containing the candidate requires a refreshed candidate and affected checks/review; preserve any unaffected receipts. Only the verified conjunction of all landings projects `done`.
- [ ] Run `bun test tests/esf/merge.test.ts tests/esf/onboarding.test.ts tests/esf/evidence.test.ts`; exercise onboarding with the real landing adapter, not the fixture port.

### Task 9: Scope capabilities and appearance to one instance

**Files:** Create `extensions/eregion/esf/capabilities.ts`, `extensions/eregion/esf/web/settings.ts`, `tests/esf/capabilities.test.ts`; connect catalog to `manager.ts` and worker manifests to `worker.ts`.

**Interfaces:** `stageCapability(input: CapabilityDraft): Promise<CapabilityRevision>`; `activateCapability(input: { id: string; digest: string; decisionId: string }): Promise<void>`; `resolveCapabilities(instanceId: string): Promise<CapabilitySnapshot>`. Draft kinds: `skill | tool | extension | agent | workflow`; a snapshot is a manifest of enabled immutable content digests and scoped tool settings. Theme settings are validated tokens, not arbitrary CSS or scripts.

- [ ] Add `proposal_cannot_self_enable`, `changed_bytes_need_new_approval`, and `instance_overlay_does_not_leak`. Assert instance A can run its approved custom preset with an added agent, skill and tool, while B sees only its own catalog; a modified digest never inherits activation. Run `bun test tests/esf/capabilities.test.ts`; expect failure.
- [ ] Ship bundled defaults plus instance overlays. Show proposal source, content diff and affected roles before approval. Capture exact approved artefacts (including executable dependencies) and pin each run to its snapshot. Do not load project-discovered executables implicitly; run custom code only in contained workers, never in the trusted service, browser, or PM orchestration host. Validation and sandbox gates apply identically to operator-added and agent-proposed code. Allow safe per-instance settings and theme changes without a fork of Eregion.
- [ ] Run `bun test tests/esf/capabilities.test.ts tests/esf/worker-boundary.test.ts`; verify a custom tool’s benign cross-scope read attempt is denied by the same boundaries as the built-in tools.

### Task 10: Run the release rehearsal and real pilot

**Files:** Create `tests/esf/browser-pilot.test.ts`, `tests/esf/fixtures/` (two cooperating fixture repos plus one failing-profile fixture), `docs/esf/pilot.md`; modify `README.md` and package verification configuration as needed. Store any real pilot evidence outside source control unless sanitised and approved.

- [ ] Add `browser_chat_to_both_targets` to the release suite. Assert that one browser session selects repos, lands profiles, sees the failing repo omitted, submits and approves a route, follows real workflow phases and integration evidence, and does not see `done` while only one target contains the candidate. Exercise capability activation in one instance only. Run `bun test tests/esf/browser-pilot.test.ts`; expect failure until all stages are wired.
- [ ] Run `bun test tests/esf` and `bun run verify:all`. Explain any pre-existing baseline failures separately; do not hide a new one. On the pilot Linux host, rerun the boundary and hard-kill scenarios rather than substituting an in-memory runtime.
- [ ] With operator approval for the actual repos, choose an existing project with at least two repos and a change that requires proving their interaction (for example, a producer/consumer contract change). Follow spec §8 from `/esf-setup` through both landings with no hidden terminal interaction. Record check outputs, revision-linked integration evidence, both target tips and confirmation of the final dashboard state. Repeat with a parallel task, manual stop/restart and a service interruption; confirm no duplicate launches or merges. Document prerequisites, how to retry blockers, and the difference between local landing and remote publication.
- [ ] Release only after the real pilot passes. If project rules, runtime compatibility, or isolation block the pilot, record the blocker; do not substitute the fixture run as acceptance.

## Coverage and handoff

Spec §1 → Tasks 3–4 and 8; §2 → Task 5; §3 → Tasks 1–2 and 6; §4 → Tasks 7–8; §5 → Tasks 2–3, 5–7 and 9; §6 → Task 9; §7 → stable IDs/links in Tasks 3 and 5, with the protocol deferred; §8 → Task 10; §9 → Gate A and the landing and capability gates. Review Gate A independently before committing to product work, then review each later gate against its recorded evidence. The plan does not authorise starting services or modifying any pilot repo today.

# ESF Project Manager Context Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Reduce PM input tokens without losing operational visibility or making chat history the only source of project decisions.

**Architecture:** Each PM turn starts with current approved project guidance and one operator message or actionable event. A bounded tool loop retrieves operational state and commits PM actions; its activity is visible in the PM conversation but not replayed into unrelated turns. Project state survives clearing the PM conversation.

**Tech Stack:** TypeScript, Node, Pi AI, Pi Durable/SQLite, React, Node test runner and Playwright; no new runtime dependency.

**Spec:** The agreed ESF PM context redesign, summarized under Global Constraints below. `esf-context-explainer.html` describes the pre-change behavior, not the target contract.

## Global Constraints

- Remove the last-16 replay, serialized PM snapshot, and attached full task from production requests. Keep the current approved brief, enrolled repo IDs/paths and targets, capability summaries, and concise PM tool/skill descriptions in the system prompt. Refresh each turn; never rewrite a worker's pinned guidance. Draft brief text and disabled skills are not executable guidance.
- Tasks and runs own instructions, requirements, progress, and evidence. Chat holds references, operator input, and visible tool receipts. Do not persist a second operational snapshot in the transcript or just replace the last-16 replay with an unbounded summary. Preserve native structured tool schemas and typed persistence; use compact Markdown for model-facing data.
- Keep current Review first and Automatic policies, guarded decisions, run concurrency and recovery, route revisions, worktree isolation, verified landing, and the three-fresh-repair cap. The PM cannot enable a capability, bypass a check, launch a worker directly, or treat a model verdict as permission to land.
- All PM clarification requests and PM-originated starts are tool calls. Keep all PM tool activity visible in the PM drawer in every conversation mode. Passive workflow updates do not trigger model calls.
- Feature review starts as an event in the same durable PM conversation and uses the same PM loop. Prior PM discussion is available on demand, not replayed. The separate multi-repo integration gate remains intact.
- **Clear conversation** and exact `/clear` perform the same confirmed server-side reset. Preserve project state, pending questions, reviews, approvals, and worker transcripts. Cleared chat is not recoverable through PM UI, API, or tools. This is application-level deletion, not secure erasure of storage, backups, or provider logs.

## Current seams and delivery order

`apps/esf/src/tasks/manager.ts` owns `processMessage`, `modelManagerTurn`, the durable project document, run scheduling, and both feature-review entry points. `landing-review.ts` validates pinned evidence; `provider-access.ts` sends model contexts; `service.ts` handles authenticated actions and events. `ui/src/ProjectManagerDrawer.tsx` currently implements PM clear as a browser-local boundary shared in style with worker conversation controls. Deliver in order: baseline → context and read tools → visible receipts → questions and starts → reviews → clear → acceptance.

## Review Focus

1. A casual turn after heavy workflow activity sends no prior transcript or operational payload (Task 2).
2. A crash after a tool mutation but before the model's reply does not create a duplicate question, task, or run (Task 4).
3. A cancelled or superseded feature cannot land or enqueue a repair from a late PM verdict (Task 5).
4. Clearing in one tab cannot resurrect old chat in another or lose an unanswered question or a queued review (Task 6).
5. A second or third tool round must not conceal a net increase in routine PM input tokens (Tasks 1 and 7).

Commands below run from `apps/esf` unless stated otherwise. For each task, run the named assertions red before wiring the change, run the focused check green, then commit only that task's files or hunks. Implementation starts in an isolated worktree; do not disturb the existing checkout's unrelated changes.

### Task 1: Capture a comparable baseline

**Files:** Add `apps/esf/tests/phase6/manager-context-budget.test.ts`, `apps/esf/tests/fixtures/pm-completion.ts`, `apps/esf/scripts/benchmark-pm-context.ts`; add `docs/reports/esf-pm-context-baseline.md` when measured. Touch `src/execution/provider-access.ts` only if attempt-level usage needs a hook.

**Interfaces:** `PmUsageSample = { scenario, turnId, attempt, input, output, cacheRead?, cacheWrite?, elapsedMs }`; use the provider's usage-field semantics explicitly and record missing usage as unavailable, not zero.

- [ ] Capture current requests with scripted completions and fixture markers in old PM chat and attached task data. Pin baseline request shape and scenarios: six routine chat prompts on a populated project, status follow-up, clarification and answer, and a pinned feature review. Check that totals accumulate every completion/round, including a retry whose usage is reported.
- [ ] Add a benchmark that runs the same fixture scenarios before and after on a matching model/configuration. Report total input, cache breakdown where supported, output, calls, and wall-clock latency per completed interaction. Count repeated schemas/results and retries; distinguish measured usage from estimates, cache hits, and failed attempts with unknown usage. Use synthetic project data and do not log prompts or tool payloads in usage metrics.
- [ ] Run `bun run test tests/phase6/manager-context-budget.test.ts` and capture the baseline before changing PM behavior. Record the exact command, model, fixture revision and sample sizes. A deterministic size estimate validates the harness, not the rollout target.

### Task 2: Add compact context and on-demand reads

**Files:** Add `apps/esf/src/tasks/manager-context.ts`, `manager-tools.ts`; modify `manager.ts`, `execution/provider-access.ts`; extend `apps/esf/tests/phase6/manager-context-budget.test.ts`.

**Interfaces:** `renderManagerSystemPrompt(input: ManagerGuidance): string`; `PmTurnInput = { turnId, generation, trigger }`, where a trigger is a current message, bound answer, or actionable event with optional resource references. Read tools: `list_work({ kind?, status?, cursor?, limit? })`, `get_task({ taskId, section? })`, `get_run({ runId, section? })`, `get_turn_queue({ cursor?, limit? })`, `find_chat({ query, cursor?, limit? })`, `get_capability({ id })`.

- [ ] Add `plain_turn_omits_transcript_queue_and_task`, `updates_are_visible_next_turn_not_in_running_worker`, `reads_are_scoped_paginated_and_bounded`, and `budget_exhaustion_does_not_dispatch_an_incomplete_call`. Use unique sentinel strings for old chat, draft brief, task body and queue text; assert they are absent from the initial provider request. Assert that a deliberate lookup returns only allowed fields and that a selected resource in the UI is just a reference until fetched. Exhaustion preserves prior committed receipts; it does not interpret incomplete output as a new action.
- [ ] Build the stable system prompt and use native tool calls/results with the existing provider. Use one tool catalog for definitions, descriptions and dispatch; send tool schemas once per provider request without copying them into prose. List enabled skill summaries without inlining definitions. Resolve task/run/history IDs in the current project and history in the current generation. Default list size 10, maximum 25, stable cursors; summaries omit logs and full evidence. Preserve route revision scoping and explicit approved-brief commands.
- [ ] Start with a six-completion limit per ordinary PM turn, including the initial completion, and reserve the selected model's output allowance before each call. Bound list/evidence payloads before serialization, reserve room for a final response, and return a visible truncation marker or continuation rather than silently dropping requirements. If an exact token count is unavailable, use a documented conservative estimate and keep real usage separate. Keep only active-turn tool scratch in model context. A retry must not repeat a committed effect.
- [ ] Run `bun run test tests/phase6/manager-context-budget.test.ts tests/phase2/task-manager.test.ts`. Use the existing fixture injection or a temporary compatibility adapter while write tools are being migrated; remove the production JSON outcome adapter in Task 4.

### Task 3: Expose tool activity and actionable alerts

**Files:** Modify `apps/esf/src/tasks/manager.ts`, `src/project/conversation-policy.ts`, `src/tasks/notifications.ts`, `ui/src/ProjectManagerDrawer.tsx`; add `apps/esf/tests/phase6/manager-conversation.test.ts`; extend `apps/esf/tests/browser/phase6.spec.ts`.

**Interfaces:** `PmToolEvent = { generation, turnId, ordinal, tool, state, summary, resource? }`, with state `running | succeeded | failed`; `PmAlert = { id, kind, resource, summary }`.

- [ ] Add `tool_receipts_visible_in_quiet_mode`, `failed_tool_has_visible_receipt`, and `routine_progress_does_not_wake_pm`. Test snapshot, event stream, and drawer. Assert that receipt details are safe to render as text and that high-volume phase observations are not agent inputs.
- [ ] Record invocation and outcome by one durable call key; render one expandable receipt per call with bounded safe details and links. Reconcile interrupted receipts on reopen. Make important blockers/attention events typed and deduplicated; only explicitly actionable events enter the turn queue. Render an unsolicited event as a host-originated trigger, not an orphan provider `toolResult`. Keep worker transcript and PM tools separate.
- [ ] Run `bun run test tests/phase6/manager-conversation.test.ts tests/phase6/notifications.test.ts` and `bun run test:browser tests/browser/phase6.spec.ts`.

### Task 4: Move questions and starts onto durable tools

**Files:** Modify `apps/esf/src/tasks/{manager,manager-tools,notifications}.ts`, `src/service.ts`, `ui/src/{ProjectManagerDrawer,ApprovalQueue}.tsx`; extend `apps/esf/tests/phase2/task-manager.test.ts` and `apps/esf/tests/phase3/routing.test.ts`.

**Interfaces:** `ask_operator({ question, resource? }) → { questionId, status: 'awaiting-answer' }`; `start_task({ title, instruction, assignments, integrationRequired, scenario? }) → { taskId, assignmentIds, status }`; `start_run({ assignmentId, expectedRouteRevision }) → { intentId, status }`. Route extension/revision and explicit capability proposals also use validated actions; they do not mutate via free-text outcomes.

- [ ] Add `plain_reply_cannot_create_work_or_a_question`, `question_and_bound_answer_survive_reopen`, `committed_tool_replayed_after_crash_has_one_effect`, and `start_respects_route_and_guarded_approvals`. Cover stale route revisions, unknown repos, duplicate/late answers, and a provider failure after commit but before final text. Exercise Automatic, Review first, and a waiting dependency.
- [ ] Migrate outstanding `awaitingAnswer` rows to durable question records, retaining IDs and approval links. `ask_operator` parks the turn without holding a provider connection. Accept the answer once by ID and queue a continuation with the original question and necessary initiating request/reference, not chat replay. Persist the final actionable instructions with the task when a start is accepted.
- [ ] Extract existing validators and mutation paths. Commit tool effect, receipt and continuation state atomically; identify calls by generation, durable turn and ordinal, with an argument fingerprint. Resume from checkpointed outcomes; a mismatched retry fails closed. `start_task` records initial launch intent atomically, gated by policy; `start_run` records an explicit request for an eligible existing assignment. The scheduler consumes intents under its current concurrency/dependency rules and reconciles previously authorized work without an extra PM call. Remove production parsing that previously inferred questions, tasks, or proposals from final model text; migrate fixture adapters without weakening behavioral assertions.
- [ ] Run `bun run test tests/phase2/task-manager.test.ts tests/phase3/routing.test.ts tests/phase6/notifications.test.ts`.

### Task 5: Review pinned features in the PM conversation

**Files:** Modify `apps/esf/src/tasks/{manager,manager-tools,landing-review}.ts`; extend `apps/esf/tests/phase3/{landing-review,routing}.test.ts` and `apps/esf/tests/phase6/manager-conversation.test.ts`.

**Interfaces:** `ReviewRequest = { id, assignmentId, runId, featureCommit, baseCommit, evidenceStage }`; `get_review_evidence({ reviewId, section })`, `inspect_review_files({ reviewId, paths })`, `submit_review({ reviewId, accept, reason, unmet?, finding? })`.

- [ ] Add `feature_ready_queues_one_visible_pm_review`, `review_can_request_linked_chat_and_pinned_evidence`, `stale_verdict_cannot_repair_or_land`, and `pending_review_reopens_without_holding_worker_slot`. Cover single- and multi-repo feature checks, re-review after checks, and retained-feature recovery. Reuse the existing tests that distinguish deal-breaking defects from insufficient evidence.
- [ ] Replace both `inspectFeature` call paths with durable review requests and wait for a validated verdict. Deduplicate by pinned tuple and evidence stage; queue an actionable `review_requested` event in PM chat with refs only. Do not wake the PM on each scheduler tick. Keep review scheduling bounded and fair to operator turns. A pending PM review must not occupy a worker execution slot.
- [ ] Extract bounded Git reads and finding validation from `landing-review.ts`. Keep current limits across the whole review, not per tool call: 36,000 characters of diff, up to 240 eligible paths, and up to eight inspected files with the existing per-file and cumulative source bounds. Preserve path exclusions; read pinned commits only. Revalidate run, refs, review stage, enrollment and stop/cancel status before committing a verdict. Only a grounded finding may enter the existing capped repair policy, which records a durable start intent linked to its authorizing tool receipt. Preserve exact-candidate verification and integration-review tuple checks. Provider failure or exhausted evidence blocks safely; it never accepts or queues a repair. Remove the separate production feature-review prompt.
- [ ] Run `bun run test tests/phase3/landing-review.test.ts tests/phase3/routing.test.ts tests/phase6/manager-conversation.test.ts`.

### Task 6: Clear the server-side PM conversation

**Files:** Modify `apps/esf/src/tasks/manager.ts`, `src/service.ts`, `ui/src/{Project,ProjectManagerDrawer}.tsx`; extend `apps/esf/tests/phase6/manager-conversation.test.ts`, `apps/esf/tests/browser/{phase3,phase6}.spec.ts`.

**Interface:** Authenticated `chat.clear`, using the normal action envelope with `{ expectedGeneration }`, returns the new generation and cursor in its receipt. Both the button and exact `/clear` in the composer use this confirmed action; neither sends slash text to the model.

- [ ] Add `clear_survives_reload_reopen_and_second_tab`, `clear_preserves_pending_questions_review_and_work`, and `clear_rejects_busy_or_stale_generation`. Assert that old messages and receipts vanish from snapshots, events and `find_chat`; a late old-generation result cannot append; tasks/runs, approvals and worker transcripts are unchanged. A pending question is answerable by its existing ID and pending review is visible or re-announced once. Update the PM Restore history expectation but retain worker Restore history coverage.
- [ ] In one transaction, check request identity and current generation; reject while an operator message/answer or route-revision turn is queued or executing. Remove old-generation chat and display receipts, increment generation and cursor, and detach any active background PM turn so unfinished review work can be re-queued from authoritative state. Preserve the minimal effect-deduplication records needed to prevent duplicate mutations. Fence late completions and mutations at commit, and ensure stale clients cannot submit old-generation chat.
- [ ] Replace browser-local clear with the confirmed service action; reset composer reply state when the generation changes and remove PM **Restore history**. Explain that tasks and approvals survive. Keep worker view-only boundaries untouched. Run `bun run test tests/phase6/manager-conversation.test.ts tests/phase6/retention.test.ts` and `bun run test:browser tests/browser/phase3.spec.ts tests/browser/phase6.spec.ts`.

### Task 7: Verify the rollout gate

**Files:** Update `docs/reports/esf-pm-context-baseline.md` and `esf-context-explainer.html`.

- [ ] Re-run the matched benchmark and publish aggregate and per-scenario totals. Target at least **30% lower median input tokens per completed routine PM interaction** on the populated fixture, including all rounds and reported retries. Report status, clarification, and feature review separately; require their functional assertions to pass. If live usage cannot be measured or the target is missed, report the gap and hold rollout rather than substituting prompt-length estimates.
- [ ] Run `bun run verify:phase 6`; use its build, Node and browser exit results as the regression gate. Inspect the full change for bypasses of current release, approval, scope and recovery gates.
- [ ] Update the explainer to distinguish project state, stored PM conversation, and the per-turn tool context. Document the clear behavior and busy response, and verify that “What's still running?” works after clear without reconstructing the old transcript.

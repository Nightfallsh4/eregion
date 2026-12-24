# Eregion Auto-Compact CLI Extension Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add a stock-Pi-CLI Eregion extension that detects a configurable context-usage percentage after completed tool batches, invokes Pi’s normal manual compaction, and resumes unfinished work exactly once after success.

**Architecture:** Use `turn_end` for detection, public `ctx.compact({ onComplete, onError })` for summarization, and an extension-authored `pi.sendMessage(..., { triggerTurn: true, deliverAs: "followUp" })` for a fresh continuation turn. Keep a session-scoped state machine and a shared Eregion continuation arbiter to coordinate cancellation, native compaction, queued work and quota recovery. Keep preferences in extension-owned storage; do not replace the CLI, change Pi core, generate reserve overrides, or generate custom summaries.

**Tech Stack:** Existing Eregion TypeScript/ESM, Node-hosted Pi extension APIs, Node filesystem APIs, Bun 1.4.0 tests, existing Biome/TypeScript verification. No new runtime dependencies.

**Spec:** `docs/compaction-guide.html`, especially `#cli-extension` and `#auto-compact-settings`. `#sdk-launcher` is historical and superseded. This plan resolves the settings-storage and safety details that the guide labels as proposed; implementation changes to those decisions require review rather than silent substitution.

## Global Constraints

- Preserve the ordinary `pi` CLI with Eregion loaded. No SDK-owned launcher and no Pi source, installed package, private-field, or monkey-patch modifications.
- Default preferences: `enabled: true`, `thresholdPercent: 60`; automation is active only after runtime/cancellation capability checks pass. Enable only host/version/mode combinations proven in Task 1; method-existence checks alone are not a compatibility guarantee.
- `/eregion-auto-compact` opens this extension’s settings, not a compaction action. Merely opening or closing it has no configuration, compaction or agent-turn side effects.
- Accept percentages strictly above 0 and below 100, with at most one decimal place. Disable is a separate setting.
- Threshold comparison: `estimatedTokens > contextWindow * (thresholdPercent / 100)`. The next eligible boundary may be later than the exact crossing; 130,000 is not an additional cap.
- Trigger only after the entire completed tool batch has been persisted and when the task needs a next response. Do not interrupt individual tools or invent continuation after a final answer.
- This is **stop → normal manual compaction → new continuation turn**, not seamless native automatic continuation or execution-stack restoration.
- Do not send literal `/compact` as queued model text. Do not create compaction entries or replace Pi’s summary format.
- Do not modify `settings.json`, `reserveTokens`, `modelOverrides`, `keepRecentTokens`, or native auto-compaction enablement. Leave existing native reserve checks and overflow recovery unchanged; if the user disabled them, warn rather than re-enable them.
- Physical-model coverage only initially. Unknown/invalid windows, unknown usage, virtual selections and incompatible runtimes are notification-only/unsupported, with native Pi behaviour untouched.
- ESM local imports use `.js`; package-owned runtime source stays under `extensions/eregion/`. Register through the sole entrypoint and preserve higher-priority extension collisions.
- No real provider calls, secrets, quota consumption or writes to the developer’s Pi agent directory in automated tests. Isolate temporary agent directories and stub the provider at the transport boundary, not the session lifecycle.
- Preserve pre-existing workspace changes. Implementation should use an isolated Worktrunk-managed worktree; stage only task-owned files, never `git add .`.

## Review Focus

- Cancellation between intentional run abort and compaction startup must not be mistaken for permission to resume; prove this against real lifecycle ordering (Tasks 1 and 4).
- Native compaction and OpenAI quota recovery racing the extension must produce neither duplicate summaries nor duplicate continuation messages (Tasks 4 and 5).
- Switching models, branches or sessions while callbacks are outstanding must not apply stale tokens or restart a replacement context (Tasks 2 and 4).
- A successful summary can leave usage unknown or still above threshold; the next tool result must not create a compact/restart loop (Task 4).
- Conflicting preference writes, cancelled dialogs and malformed files must not silently save, overwrite or mislabel effective settings (Tasks 3 and 6).

---

## Final approach and evidence boundary

The existing `extensions/eregion/global/openai-usage.ts` rechecks quota and sends a custom `openai-quota-resume` message to trigger a fresh turn. Its generation/session guards and messaging pattern are relevant precedent, not proof that requesting compaction during `turn_end` works. Its tests currently emulate extension callbacks; they do not exercise an active Pi session.

Inspected installed Pi: `@earendil-works/pi-coding-agent` 1.10.0. Eregion currently imports peer types using `@mariozechner/pi-coding-agent`; verify the supported host’s exports and loader resolution rather than assuming these names identify interchangeable versions. Do not migrate package-wide dependencies as incidental work.

Public `ctx.compact()` is fire-and-forget. The inspected implementation aborts the active run and waits for idle before beginning manual compaction. Therefore the `turn_end` handler must return promptly after requesting compaction; awaiting a callback-backed completion promise inside it risks deadlock. Whether the abort prevents every intervening provider request is the first acceptance gate, not an assumption.

**Hard stop:** if the boundary handoff or user-cancellation safety cannot be achieved with public extension APIs, do not ship abort/restart automation as working. Retain the settings/status surface in notification-only mode, describe the blocked guarantee and ask for a decision. Do not substitute core changes, an SDK launcher, custom boundary summaries, polling loops or unsafe automatic retries.

## Requirements and policy decisions

### Settings and presentation

- Command: `/eregion-auto-compact`, no arguments required. Reject unrecognised arguments with usage help rather than forwarding them to the model.
- Panel displays effective enabled state, editable percentage, selected provider/model, applicable window, estimated tokens/percentage, calculated threshold, preference source, capability/coverage status and compaction/restart status.
- Actions: Edit threshold; Enable/disable; Save as default; Reset threshold to 60%; Close. Reset changes the threshold only and does not secretly enable automation or save.
- Preference precedence: valid built-in defaults < validated saved preferences < current-session edits. Session edits apply immediately at the next eligible boundary, not by triggering an idle task.
- Storage: `<effective-agent-dir>/eregion-auto-compact.json`, schema `{ version: 1, enabled: boolean, thresholdPercent: number }`. Honour Pi’s effective agent-directory accessor when exported; otherwise resolve `PI_CODING_AGENT_DIR` then `~/.pi/agent` consistently with package conventions.
- Only Save as default writes this file. New/reloaded sessions reload saved preferences; do not persist session edits into a new runtime silently. Failed save keeps current-session settings but reports unsaved status.
- Missing file uses defaults without a write. Malformed/unreadable file warns and uses defaults without overwriting. Replacing malformed data requires explicit confirmation during Save.
- Save atomically using a same-directory temporary file, restrictive permissions and rename; clean up on failure. Refuse unsafe destination symlinks/non-regular files. Detect external edits between load/save and require confirmation/reload before replacing them. Show the path/scope before first save.
- Non-dialog contexts return a readable, structured/textual settings summary immediately. Editing requires a dialog-capable context; do not hang on selectors. No diagnostic data includes transcript bodies, credentials or provider payloads.

### Runtime selection and eligibility

At each `turn_end`, require all of:

1. Capability gate passes, extension enabled, phase eligible, no competing compaction/continuation owner.
2. `event.outcome === "completed"`, assistant indicates tool work needing continuation, complete batch results persisted, and no queued human/extension work requiring priority. Do not use `continue: false` as a stop mechanism: Pi does not suppress natural work with that value.
3. Current selected model is a verified physical model. Read its current declared window and `ctx.getContextUsage()` anew; never cache `percent` across model switches. Require their applicable windows to agree; otherwise skip and warn.
4. Tokens are known, finite and non-negative; window is a positive safe integer; percentage is valid. Null/unknown tokens are not zero. Do not fall back to billing totals, character-count guesses or context from another branch.
5. Strict threshold crossing. At exactly 60% with a 60% setting, do not trigger.

Use a direct comparison or integer tenths arithmetic to avoid rounding the trigger early. Physical-model changes invalidate pending attempts and recalculate at the next eligible boundary. Detect virtual selections using the supported public model discriminator; if that cannot be reliably determined, coverage must fail closed rather than guess.

### Controller state and continuation ownership

States: `monitoring`, `compacting`, `resume-pending`, `awaiting-rearm`, `suspended`, `disabled`, `unsupported`. State transitions are synchronous; callbacks are generation-checked and consumed once. An attempt records session ID, branch identity, selected model key/window, generation, trigger entry IDs, input revision and unique attempt ID.

- Claim before `ctx.compact()`, then return from `turn_end`. Do not `await ctx.abort()` inside that handler either.
- Only a successful `onComplete` for the current owned attempt can propose a resume. A `session_compact` event alone is not permission to continue.
- Validate after success: same session/branch/model, still enabled, no cancellation/new user input, no competing run or queued message, current ownership, and normal compaction has fully finished. Test callback ordering against real Pi. Compare branch lineage rather than unchanged leaf ID: the owned compaction and ordinary completed-turn metadata append entries legitimately. An unrelated branch navigation or context edit invalidates the attempt; the owned compaction event does not invalidate itself.
- Send exactly one visible extension-authored custom message, `customType: "eregion-auto-compact-resume"`, using `triggerTurn: true`, `deliverAs: "followUp"`. Content: `Context compaction completed. Continue the unfinished task from the retained conversation and summary. Do not restart or repeat completed work; inspect current state before retrying any action.`
- No auto-compact continuation for manual user compaction or native automatic compaction not owned by this attempt. Auto-compact must not start a new run after a cancelled/failed summary. Separately authorised quota recovery may continue its own interrupted task after reset, but must also honour user cancellation and cannot reuse a stale compaction lease. No delayed retries via arbitrary timers.
- Invalidate attempts on shutdown/reload, new/fork/resume/branch navigation, model change, user cancellation, disable and new human input. Close subscriptions/listeners. A delayed callback must be a no-op.
- Intentional abort is not user cancellation. `agent_settled.aborted` alone cannot distinguish them. Prove a public cancellation-observation mechanism in Task 1, including Escape while returning from `turn_end` and while summarizing. Do not consume or remap Escape. Where cancellation cannot be observed safely (including an unsupported non-TUI transport), stay notification-only.
- Pending user messages take priority. If new work arrives during handoff, suppress the synthetic continuation and leave the user’s queue intact; verify that behaviour in the real session. Do not drop, replay, reorder or drain a queue through private state.

### Rearming, failures and fallback

- Once compaction is requested, do not request another for the same branch/trigger entry IDs.
- After success enter `awaiting-rearm`: require a successful post-compaction response with known usage at or below the configured threshold before returning to `monitoring`. Unknown usage or usage still above threshold stays suspended for percentage compaction, with a status explanation. Native compaction continues to operate independently.
- Rearming after a failed attempt is deliberately manual: disable/re-enable in the settings panel or start a new user request. Do not retry on each tool result. A new request clears the old attempt but must still satisfy all eligibility/capability checks.
- A failed/aborted/no-op compaction must never send a resume message. Clear ownership, show the failure concisely and recommend ordinary `/compact` or manual task continuation as appropriate; never automatically type either command for the user.
- Bound the resume intent with a 120-second watchdog started at the compaction request. On expiry suspend, invalidate automatic resume and report that Pi may still be compacting; never claim the summary was cancelled or send another request. Retain the outstanding-operation guard until a terminal callback or runtime shutdown, so timeout cannot permit overlapping compactions. Clear the watchdog on all terminal paths. The timeout is a safety cutoff, not an automatic retry timer.
- Native compaction that occurs first invalidates stale usage and prevents a redundant percentage attempt. Percentage requests must not disable native checks to win a race.
- Keep the extension’s enable flag separate from native compaction. Unsupported API, unknown/virtual window and repeated ineffective compaction all fail closed to status-only behaviour. Do not promise the native fallback is enabled when its setting is not exposed; report that it is left unchanged.

## File structure

| File | Responsibility |
|---|---|
| `extensions/eregion/auto-compact/policy.ts` | Pure threshold validation, physical-model coverage and boundary eligibility decisions |
| `extensions/eregion/auto-compact/settings.ts` | Versioned preference parsing, agent-directory path, conflict-aware atomic persistence |
| `extensions/eregion/auto-compact/controller.ts` | Session-scoped attempt state machine, callback invalidation and rearming |
| `extensions/eregion/auto-compact/ui.ts` | Settings summary/dialog, runtime edits and explicit save |
| `extensions/eregion/auto-compact/index.ts` | Event adapters and `/eregion-auto-compact` command registration |
| `extensions/eregion/global/continuation-coordinator.ts` | Shared Eregion per-session exclusive continuation ownership; no Pi internals |
| `extensions/eregion/global/openai-usage.ts` | Minimal quota-recovery integration with shared ownership, preserving existing behaviour |
| `extensions/eregion/index.ts`, `extensions/eregion/resources.ts` | Collision-aware package registration |
| `tests/fixtures/auto-compact-session.ts` | Real-session test setup with deterministic local provider, trace and complete tool batches |
| `tests/auto-compact-lifecycle.test.ts` | Actual Pi session/CLI boundary acceptance, capability gate |
| `tests/auto-compact-policy.test.ts`, `tests/auto-compact-settings.test.ts` | Pure policy and isolated filesystem coverage |
| `tests/auto-compact-controller.test.ts`, `tests/auto-compact-ui.test.ts` | State-machine and settings-command behaviour |
| `tests/continuation-coordinator.test.ts`, `tests/openai-usage.test.ts` | Quota/compaction coordination and existing quota regression |
| `tests/auto-compact-registration.test.ts` | Entrypoint collision and command registration coverage |
| `README.md`, `docs/compaction-guide.html` | Operator usage, verified support and failure limitations |

Do not create a second package entrypoint or modify the manifest merely to load this feature. Add no persistent run journal; the session’s ordinary compaction/custom message entries are sufficient. Runtime activity must not be restored as an automatic resume after a process crash.

---

### Task 1: Prove the real Pi boundary handoff before shipping automation

**Files:**
- Create: `tests/fixtures/auto-compact-session.ts`
- Create: `tests/auto-compact-lifecycle.test.ts`

**Interfaces:**
- Test fixture exports `runAutoCompactScenario(scenario: Scenario): Promise<ScenarioResult>`; define `Scenario` as a named union of the scenarios below, and `ScenarioResult` with ordered trace, saved entries, provider request contexts, completed tool IDs and custom messages.
- Fixture uses the real supported Pi session/extension dispatcher. Only provider responses, tools, clock where needed and storage location are controlled. Resolve the installed supported package, not `/usr/lib/...` hardcoded paths.
- Produce evidence for supported runtime/API/mode combinations and the public cancellation mechanism. Later tasks consume those capability requirements; no mock-only support claims.

- [ ] **Step 1: Write the failing lifecycle assertions.** Name cases `compacts_after_all_tool_results_before_next_request`, `cancel_during_handoff_does_not_resume`, `cancel_summary_does_not_resume`, `failed_summary_does_not_resume`, `queued_input_is_preserved_without_duplicate_resume`. Require trace order: all tools persisted → compaction requested → original run settled → one native manual compaction committed → one custom resume → one new task request. Use bounded test timeouts; a deadlock is a failure, not a skipped test. Ensure final-answer/no-tools does not initiate compaction.
- [ ] **Step 2: Run** `bun test tests/auto-compact-lifecycle.test.ts`; verify expected missing-behaviour failures, not missing-package failures. Resolve peer/package compatibility before proceeding.
- [ ] **Step 3: Implement the minimal test-only extension/fixture.** Register a deterministic local provider with distinct task and summary responses, enough persisted history to compact and a complete multi-tool batch. Bind normal extensions and drive a real session; use the stock CLI with an isolated fixture configuration for TUI cancellation/command smoke. Do not stub `ctx.compact`, the session abort path or its event dispatch. Exercise native-compaction overlap and user cancellation in the abort-to-summary gap as well as while summarizing.
- [ ] **Step 4: Run** `bun test tests/auto-compact-lifecycle.test.ts` and an isolated stock-CLI fixture smoke. Assert original tools execute once and the next request contains the saved summary and retained results. Record host version and modes in test diagnostics. If a required guarantee fails, stop production work and report notification-only fallback; do not weaken the assertions.
- [ ] **Step 5: Commit only the two test fixture files** with `test: prove Pi manual compaction handoff at tool boundaries` after the gate passes. No production extension registration yet.

### Task 2: Implement percentage policy and boundary eligibility

**Files:**
- Create: `extensions/eregion/auto-compact/policy.ts`
- Create: `tests/auto-compact-policy.test.ts`

**Interfaces:**
- `AutoCompactPreferences = { enabled: boolean; thresholdPercent: number }` and `DEFAULT_PREFERENCES` (enabled/60) exported here.
- `parseThresholdInput(text: string): number | undefined` accepts ordinary decimal notation with at most one fractional digit, trims whitespace, rejects exponent/hex/percent suffixes and blank input.
- `evaluateBoundary(input: BoundaryInput): BoundaryDecision`; discriminated output `{ kind: "trigger"; tokens: number; window: number; thresholdTokens: number }` or `{ kind: "skip"; reason: SkipReason }`.
- `BoundaryInput` includes preferences, completed outcome/tool-continuation eligibility, current model identity/window/physical coverage, current usage, queued-work flag and controller-readiness flag. It contains no Pi internals or transcript bodies.

- [ ] **Step 1: Write failing tests.** Pin 120,000/200,000 at 60 to skip and 120,001 to trigger; 140,000 at 70 skips and 140,001 triggers; 128,000 and 1,000,000 windows recalculate; 60.5 parses; 0/100/NaN/Infinity/blank/60.55 fail. Exercise model/window mismatch, null tokens, zero window, virtual model, disabled, final answer, error/abort, queued input, duplicate batch and busy controller. Preserve earlier native compaction as an independent action, not an override in this function.
- [ ] **Step 2: Run** `bun test tests/auto-compact-policy.test.ts`; confirm failures are missing policy behaviour.
- [ ] **Step 3: Implement the interfaces above** with deterministic skip reasons and strict comparison. Do not use `usage.percent` when its window disagrees with the current physical selection.
- [ ] **Step 4: Run** `bun test tests/auto-compact-policy.test.ts`; all cases pass.
- [ ] **Step 5: Commit task-owned files** with `feat: add configurable auto-compaction percentage policy`.

### Task 3: Implement extension-owned settings with safe persistence

**Files:**
- Create: `extensions/eregion/auto-compact/settings.ts`
- Create: `tests/auto-compact-settings.test.ts`

**Interfaces:**
- `StoredPreferences = AutoCompactPreferences & { version: 1 }`.
- `loadPreferences(agentDir: string): Promise<PreferencesLoad>` returns validated preferences, source, opaque revision and optional warning; no writes.
- `savePreferences(agentDir: string, preferences: AutoCompactPreferences, expectedRevision: string | null): Promise<PreferencesSave>` returns discriminated saved/conflict/error results and new revision when saved. An explicit reload/confirmation supplies the revision for replacing malformed/external data; do not add an unsafe unconditional-force path.
- Directory selection is one shared helper `resolveAutoCompactAgentDir(): string`, using the verified public Pi accessor if available, otherwise the documented environment/home fallback.

- [ ] **Step 1: Write failing tests** using temporary directories: missing file returns enabled/60 with no file creation; valid disabled/70.5 loads; wrong version/type/range and malformed JSON warn without modification; environment agent-dir selection; failed write leaves original bytes intact; no orphan temporary files; unsafe symlink/directory destination rejected; stale revision returns conflict; unrelated `settings.json` stays byte-for-byte unchanged; concurrent saves do not silently overwrite. No tests use the real home configuration.
- [ ] **Step 2: Run** `bun test tests/auto-compact-settings.test.ts`; verify expected failures.
- [ ] **Step 3: Implement validated load and serialised, conflict-aware atomic save.** Use existing dependencies only; do not claim multi-process compare-and-swap from a check-then-rename alone. Use an exclusive lock with a bounded failure result for cooperating writers; re-read revision under lock; release on all paths. Surface non-cooperating external edits detected at the save boundary rather than promising impossible universal locking.
- [ ] **Step 4: Run** `bun test tests/auto-compact-settings.test.ts`; all isolated filesystem assertions pass.
- [ ] **Step 5: Commit task-owned files** with `feat: persist auto-compaction preferences explicitly and safely`.

### Task 4: Implement the guarded compaction/continuation controller

**Files:**
- Create: `extensions/eregion/auto-compact/controller.ts`
- Create: `tests/auto-compact-controller.test.ts`
- Update: `tests/auto-compact-lifecycle.test.ts` to exercise production controller

**Interfaces:**
- `createAutoCompactController(deps: ControllerDependencies): AutoCompactController`.
- Public controller methods: `activate(session: SessionIdentity, preferences: AutoCompactPreferences): void`, `onBoundary(snapshot: BoundarySnapshot): void`, `updatePreferences(preferences: AutoCompactPreferences): void`, `invalidate(reason: InvalidationReason): void`, `observeCompaction(event: CompactionObservation): void`, `observeResponse(snapshot: ResponseSnapshot): void`, `getStatus(): ControllerStatus`, `dispose(): void`.
- Dependencies expose public compaction request callbacks, usage snapshots, custom-message delivery, capability result, notification and continuation-owner operations. The boundary call must be synchronous/fire-and-forget; async callbacks close over immutable attempt identity.
- Define the named snapshot/status types in this module. Identity includes session and branch revision, model key/window and input generation; status distinguishes configured enabled state from effective automation capability.

- [ ] **Step 1: Write failing state-machine tests.** Cover every transition in the requirements; duplicate success/error callbacks; native compaction before/while attempting; summary failure/cancellation; disable/Escape/new input at each phase; same-ID reload and branch switch; stale model/window callbacks; queued work after summary; unknown post-summary usage; usage remaining above threshold; rearm only after a known below-threshold post-summary response; manual new-request retry; a 120-second watchdog with late success/error callbacks and no overlapping attempt. Owned compaction advancing the branch leaf must still permit one resume; unrelated context edits must not. A settings threshold edit must not compact by itself or spawn a second attempt. Exact resume type/options/content and once-only delivery are assertions.
- [ ] **Step 2: Run** `bun test tests/auto-compact-controller.test.ts`; confirm missing-behaviour failures.
- [ ] **Step 3: Implement the state machine** with the Task 1-proven handoff. A generation invalidation suppresses future actions; it does not pretend to cancel Pi’s existing compaction through an unavailable API. Never clear user queues or manufacture user input. Unexpected event/capability combinations suspend with a reason instead of retrying.
- [ ] **Step 4: Replace the test-only controller in the real-session fixture** with the production controller and run `bun test tests/auto-compact-controller.test.ts tests/auto-compact-lifecycle.test.ts`. Preserve all gate assertions, including cancellation during the handoff gap and no intervening provider call.
- [ ] **Step 5: Commit task-owned files** with `feat: guard manual compaction and once-only task continuation`.

### Task 5: Coordinate with OpenAI quota recovery and native lifecycle

**Files:**
- Create: `extensions/eregion/global/continuation-coordinator.ts`
- Create: `tests/continuation-coordinator.test.ts`
- Modify: `extensions/eregion/global/openai-usage.ts`
- Modify: `tests/openai-usage.test.ts`, `tests/auto-compact-lifecycle.test.ts`

**Interfaces:**
- `getContinuationCoordinator(pi: ExtensionAPI): ContinuationCoordinator` returns a shared instance scoped to the extension runtime, not a process-global cross-session lock.
- Methods: `activate(sessionId: string): void`, `claim(owner: "auto-compact" | "openai-quota"): ContinuationLease | undefined`, `isCurrent(lease: ContinuationLease): boolean`, `release(lease: ContinuationLease): void`, `invalidate(reason: string): void`.
- Lease contains opaque ID/generation, owner and session ID; releasing a stale lease cannot release a newer one. A quota claim takes priority over an auto-compact resume lease, invalidating the latter without aborting Pi or clearing the outstanding-compaction guard. Auto-compact cannot preempt quota ownership. If a quota error from direct summarization is not surfaced to the quota extension by the host, fail to suspended/manual recovery rather than invent an automatic quota retry. Native Pi events are observed conservatively; this arbiter cannot control arbitrary third-party extensions.

- [ ] **Step 1: Write failing arbiter and combined-extension tests.** Two listeners must share a lease; activate same session is idempotent but shutdown invalidates even for a later same-ID reload; stale release cannot unlock a new owner. Test 429 while summary is pending, quota reset during successful compaction, user input during quota wait, model/provider changes, and two callbacks at once. Assert at most one custom continuation across both extensions and preserve all seven existing quota tests.
- [ ] **Step 2: Run** `bun test tests/continuation-coordinator.test.ts tests/openai-usage.test.ts`; confirm expected new-case failures.
- [ ] **Step 3: Implement shared ownership and minimally adapt quota scheduling.** Keep quota parsing/footer logic unchanged. Existing waiting timers require both their existing generation checks and a current lease at delivery. Starting a legitimate new run cancels obsolete waits, not a new valid attempt accidentally. Avoid double-loading module instances as the sole sharing assumption: verify actual package extension loader behaviour in the smoke test.
- [ ] **Step 4: Run** `bun test tests/continuation-coordinator.test.ts tests/openai-usage.test.ts tests/auto-compact-lifecycle.test.ts`; pass combined real-session scenarios. Where an uncooperative third-party owner cannot be identified, require idle/no pending messages before synthetic delivery and document the remaining boundary; do not claim global arbitration.
- [ ] **Step 5: Commit task-owned files** with `feat: coordinate Eregion compaction and quota continuation`.

### Task 6: Add slash-command settings and safe event adapters

**Files:**
- Create: `extensions/eregion/auto-compact/ui.ts`, `extensions/eregion/auto-compact/index.ts`
- Create: `tests/auto-compact-ui.test.ts`
- Modify: `tests/auto-compact-lifecycle.test.ts`

**Interfaces:**
- `openAutoCompactSettings(ctx: ExtensionCommandContext, service: AutoCompactSettingsService): Promise<void>` uses Pi’s existing select/input/confirm dialogs.
- Settings service exposes `getSnapshot()`, `setSessionPreferences(next)`, `saveDefault(expectedRevision)`, `reloadSaved()` and controller status; define its types in `ui.ts` and implement assembly in `index.ts`.
- Default export `registerAutoCompact(pi: ExtensionAPI): void` binds command/events, settings, controller and coordinator. Read preferences at session startup; invalidate on shutdown/branch/model/input changes before asynchronous work proceeds.

- [ ] **Step 1: Write failing UI/adapter tests.** Exact command name; open/close do not compact/send/write; edit 60→70 updates boundary 120,000→140,000 for 200,000 window; decimal/invalid/cancelled input; toggle does not mutate Pi settings; Reset threshold does not enable; Save labels actual success, conflict/corrupt confirmation and failure; headless returns a summary. Include a pending compaction while a dialog is open: lower/toggle must not produce stale restart. Show unknown/router/unsupported status honestly.
- [ ] **Step 2: Run** `bun test tests/auto-compact-ui.test.ts`; expected failures only.
- [ ] **Step 3: Implement settings UI and public event adapters.** Register `turn_end`, session lifecycle, model selection, human input, compaction observations and response/rearm events supported by Task 1. Install/remove any Task 1-required non-consuming cancellation listener. No-dialog or unverified modes are summary/notification-only. No mutable activity is revived from a previous process/session.
- [ ] **Step 4: Run** `bun test tests/auto-compact-ui.test.ts tests/auto-compact-controller.test.ts tests/auto-compact-lifecycle.test.ts`; prove edits use runtime state without CLI reload or reserve writes.
- [ ] **Step 5: Commit task-owned files** with `feat: add eregion auto-compact settings command`.

### Task 7: Register, document verified support and run release gates

**Files:**
- Modify: `extensions/eregion/index.ts`, `extensions/eregion/resources.ts`
- Create: `tests/auto-compact-registration.test.ts`
- Modify: `README.md`, `docs/compaction-guide.html`

**Interfaces:**
- Entrypoint imports `registerAutoCompact` and loads only when `missingGlobalExtensionNames` includes `eregion-auto-compact`.
- Collision candidates: global `<agent-dir>/extensions/eregion-auto-compact.ts` or `extensions/eregion-auto-compact/index.ts`; project `.pi/extensions/eregion-auto-compact.ts` or `.pi/extensions/eregion-auto-compact/index.ts`. Use explicit relative candidates and test them rather than extending the current path-joining quirk accidentally.
- No manifest resource duplication. Existing package feature/skill discovery remains unchanged.

- [ ] **Step 1: Write failing registration tests.** One command/default extension in a clean environment; global/project same-name overrides win; no duplicate listeners or startup compaction; reload cleans listeners and reloads saved defaults. Assert bootstrap/persona and quota registration remain intact.
- [ ] **Step 2: Run** `bun test tests/auto-compact-registration.test.ts`; expected registration failures.
- [ ] **Step 3: Register the extension and update operator docs.** Explain default 60%, panel/actions/storage path, manual stop/new-turn semantics, actual tested host/modes, native safety left unchanged, unsupported/router fallback, failure recovery and how to disable. Mark earlier SDK material historical. Replace proposal language only where a real test demonstrates implementation; retain limitations and any blocked guarantees.
- [ ] **Step 4: Run focused and full verification:**
  ```bash
  bun test tests/auto-compact-policy.test.ts tests/auto-compact-settings.test.ts tests/auto-compact-controller.test.ts tests/auto-compact-ui.test.ts tests/auto-compact-registration.test.ts tests/continuation-coordinator.test.ts tests/openai-usage.test.ts tests/auto-compact-lifecycle.test.ts
  node --test tests/compaction-guide.test.mjs
  bun run verify:all
  ```
  Run an isolated stock-CLI interaction with the local deterministic provider: open settings, set 70%, cross via tools, observe one normal compaction/new turn, then repeat with Escape, disable and queued input. No paid endpoint. Require no duplicate tools, leaked handles, unhandled rejections or settings.json writes. Report unrelated baseline failures by name; do not fix other working-tree changes or claim a clean gate if one failed.
- [ ] **Step 5: Review diff and commit only task-owned changes** with `feat: ship collision-safe Eregion auto-compaction controls` after the release criteria below pass. Stage narrow hunks in shared files and request independent code review before merge.

## Release acceptance and fallback checklist

- [ ] Stock Pi CLI; no core/installed-library changes, private access or SDK-launcher dependency.
- [ ] Default 60%, editable by `/eregion-auto-compact`, immediate next-boundary effect, explicit persistence only.
- [ ] Dynamic physical-model windows; strict threshold; no total-billing-token shortcut; no virtual/router universal claim.
- [ ] All tool results persisted before the intentional stop; no next task request before successful normal manual compaction.
- [ ] Exactly one custom continuation only for owned successful compaction; no replay of completed tools or final answers.
- [ ] User cancel/disable/new input/session/model/branch changes prevent stale restarts, including the abort-to-summary gap.
- [ ] Native compaction/overflow remains unchanged; quota races do not duplicate work; unknown post-summary usage never causes a loop.
- [ ] Failure/no-op/timeout of test scenario produces clear suspended status and human recovery, not an automated retry storm.
- [ ] Save/reload/errors/conflicts and malformed preferences behave as documented; unrelated settings untouched.
- [ ] Unsupported capabilities/modes fail closed to notification-only; missing key guarantees block shipping automation, not merely produce a footnote.
- [ ] Focused real-session tests, package smoke, full verification and independent review have recorded outcomes.

## Execution notes and plan self-review

This plan changes no runtime configuration. Only the plan is created at this stage. Execution begins with Task 1, not with enabling the extension. Tasks 2 and 3 can be authored independently after the gate; runtime/UI/coordination work depends on their interfaces and the proven lifecycle.

Coverage review: the final CLI approach and settings requirements map to Tasks 1/2/4/6; all persistence requirements to Task 3; quota/native continuation risks to Tasks 4/5; package collisions and operator guidance to Task 7. All five Review Focus risks have explicit tests. No SDK-launcher or reserve-generation implementation tasks remain.

Remaining technical uncertainty is intentionally a tested gate, not a product decision: public cancellation observation and exact boundary abort ordering. If Task 1 disproves them, stop and return with the failing trace and notification-only fallback; ask before changing the agreed approach.

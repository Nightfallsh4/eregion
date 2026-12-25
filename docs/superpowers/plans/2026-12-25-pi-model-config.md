# Pi Model Config and Subscription Failover Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Configure three subscription-backed model tiers, display usage for both subscriptions, and safely recover Pi work from confirmed exhaustion.

**Architecture:** Deliver independently testable slices for tier configuration, usage, and recovery, in that order after the feasibility check. Keep provider observation separate from routing; make Pi's session boundary the sole authority on whether interrupted work can continue.

**Tech Stack:** TypeScript, Bun, Eregion's Pi extension API and TUI, Worktrunk.

**Spec:** `docs/superpowers/specs/2026-12-25-pi-model-config-design.md`

## Global Constraints

- The separate Claude Code CLI executor, third-party agent runners, API-key billing, and other Pi providers are outside failover scope.
- Auto-switch is off until explicitly enabled. Missing configuration preserves existing defaults and quota recovery.
- Keep the original session and its completed tool results. No phase resubmission, ambiguous tool replay, or automatic billed-key use.
- Existing `tier`/`tiers.json` workflow policies remain distinct from `modelTier`.
- Report unavailable usage rather than manufacturing a quota or reset. Keep supported-runtime feature detection explicit: the lockfile supplies `@mariozechner/pi-coding-agent` 0.73.1 typings, while the installed Pi CLI is 1.10.0 and describes newer settlement boundaries.

## Verification record and limits

- Baseline: `bun run verify:all`, 267 unit and 78 workflow regression tests passed.
- Stock Pi 1.10.0 with local mock providers demonstrated headless and TUI continuation; the original tool result was retained, the tool was not replayed, and TUI Escape stopped quota waiting. The next prompt returned to primary after a confirmed reset. These tests exercise the real Pi settlement boundary, not production subscription services or Herdr itself.
- Effective auth is checked against Pi's provider OAuth resolution and the model's credential. Claude usage is fetched using effective Claude OAuth only. The operator confirmed that `/openai-usage` displayed the correct 5-hour and weekly limits using Pi's live Anthropic subscription login, without involving the Claude Code executor. Routing never treats an unavailable feed as proof of capacity or uses a model request to test it. Codex quota is not evidence for `openai` Subscription Sharing.
- Full-suite automated coverage does not establish live account interoperability, nor does it cover every scenario listed below. In particular, end-to-end Herdr quota recovery remains unverified.

## Review Focus

1. A terminal with stale provider data must not show old percentages as current or unblock a subscription — Task 3.
2. A Claude API key and subscription credential coexist; the effective credential may differ from the one merely present — Tasks 0 and 3.
3. A workflow child reports an error message before retry succeeds; the workflow must still receive one successful result — Task 4.
4. New session, fork, resume, explicit CLI pin, and manual model change must not trample each other's selection — Task 1.
5. Quota recovery is pending across cancel, session switch, or an auto-switch edit; a stale timer cannot launch work — Task 4.

---

### Task 0: Verify runtime and provider boundaries

**Files:** Create `tests/model-config-pi-runtime.test.ts` and supporting fixtures under `tests/fixtures/model-config-pi/`. Inspect the installed Pi `docs/extensions.md`, `docs/subscriptions.md`, `docs/providers.md` and declarations; do not read user credentials.

- [x] Run `bun run verify:all` in the isolated worktree to establish the baseline. Record failures separately before modifying runtime code.
- [ ] Write a deterministic real-Pi provider fixture with a user request, one counted tool call, an assistant error, and a second provider that finishes successfully. In `agent_before_settle`, propose removal of only the failed assistant entry with `context_edit`, select the secondary through `pi.setModel()`, and request continuation. Assert one user message, one tool invocation, original tool result in the second provider's context, and one final successful settlement. Test Ctrl+C/abort when a wait occurs in the boundary; inspect whether cancellation reaches the wait promptly in headless and TUI flows. The in-process context can continue only when the final projected model message is non-assistant or Pi has eligible pending messages. If projection is unsafe, fail closed. Confirm how the boundary obtains the failed entry ID from the persisted branch and confirm the visible workflow observer can distinguish settlement from intermediate messages.
- [ ] Confirm request-time subscription evidence through Pi's effective auth interface. The installed Anthropic provider declares a Claude Pro/Max OAuth method; Pi also documents the `ANTHROPIC_OAUTH_TOKEN` environment input, but stored credentials and other auth can win. Do not equate configured auth with subscription use. Validate selection using dummy credentials only. Verify that quota requests can use a subscription credential without exposing it and that any provider-reported reset covers the attempted model and windows. The installed public Pi registry has no Claude quota query. Treat response headers as observational data only after verifying their documented or provider-confirmed semantics; a generic 429 is insufficient. Verify whether a supported provider source can refresh Claude quota independently of an active Claude request; do not hard-code an unverified OAuth usage endpoint. Determine whether OpenAI's `openai` and `openai-codex` quota pools require distinct evidence; Codex usage cannot silently stand in for ChatGPT API model usage.
- [ ] Record the verified contracts and supported version/capability boundaries in this plan. If safe same-session continuation or independent Claude recovery confirmation cannot be established, stop that part and report the gap before shipping failover; Tasks 1–3 are useful on their own. Pin the feature to detected capabilities, not to an unchecked case of the old typings.

### Task 1: Tier config and ordinary Pi sessions

**Files:** Create `extensions/eregion/global/model-config-settings.ts`, `extensions/eregion/global/model-config.ts`, `tests/model-config-settings.test.ts`, and `tests/model-config-session.test.ts`. Modify `extensions/eregion/global/session-default-model.ts`, `extensions/eregion/index.ts`, and `extensions/eregion/resources.ts` only as needed for shared startup and collision-aware registration.

**Interfaces:** Export `ModelTier = "low" | "medium" | "high"`, `Subscription = "openai" | "claude"`, and `ModelPair` with `model` (qualified ID) and `effort` (Pi thinking level). Export `ModelConfig` with `primary`, `defaultTier`, `autoSwitch`, and `tiers: Record<ModelTier, Record<Subscription, ModelPair>>`; export `parseModelConfig(value: unknown): ModelConfig | undefined` and `readModelConfig(agentDir: string): ModelConfig | undefined`. Define an injected resolver for the effective subscription auth contract from Task 0; never include a resolved credential in return values sent to UI.

- [ ] Test missing or malformed config, save/cancel atomicity, unavailable model versus unavailable subscription, the six provider/effort pairings, supported effort validation, and `/low`, `/medium`, `/high` selecting only a session. Test new/fork/default, resume, explicit CLI model, and manual `/model` followed by a tier command. Run `bun test tests/model-config-settings.test.ts tests/model-config-session.test.ts`; expect failure for missing feature.
- [x] Implement validated user-wide `model-config.json` under Pi's agent directory, saving by same-directory atomic replacement; wire a standard Pi select-based command and session-scoped state. Preserve the incumbent default extension when config is absent. Keep internal model updates from triggering the manual override path. Apply pair effort after applying the model.
- [ ] Re-run the focused tests; expect zero failures. Commit the configuration slice.

### Task 2: Eregion workflow and agent tiers

**Files:** Modify `extensions/eregion/one-for-all/{types,workflows,subagent,orchestrator,build-orchestrator,review-orchestrator,get-docs,state}.ts`, the bundled `workflows/*.json` and `agents/*.md` definitions, and workflow docs. Locate and extend the existing agent frontmatter parser rather than creating a second parser. Create `tests/workflow-model-tier.test.ts`.

**Interfaces:** Add `modelTier?: ModelTier` to Pi phase/agent definitions and child launch metadata; pass the desired tier explicitly to child session initialization and retain it for persistent-reuse or recovery. Use Task 1's config and pair resolver.

- [ ] Test `phase: high > agent: low > default: medium`; absent subscription config yields incumbent role model/effort; absent declared tier preserves explicit legacy pins; `PBT_FLOW_MODEL_BUILDER` or role-specific effort overrides preserve the unmanaged path. Confirm Claude Code flags and permissions are unchanged. Assert both launch modes pass the selected tier without turning the launch hint into a manual model override. Run `bun test tests/workflow-model-tier.test.ts`; expect failure on missing resolution.
- [x] Implement resolution centrally in the Pi child path, keeping phase identities and state compatible with resume. Assign high to planning/design/review, medium to build/test, and low to documentation/Get-Docs in bundled definitions. Use the saved default for truly unpinned Pi work. Confirm role/phase assignments in workflow help and keep legacy named policy merging intact.
- [ ] Re-run the focused tests and `bun run verify:workflow-regression`; expect zero failures. Commit the workflow configuration slice.

### Task 3: Ordered usage display and quota observations

**Files:** Create `extensions/eregion/global/subscription-usage.ts` and `tests/subscription-usage.test.ts`. Modify `extensions/eregion/global/openai-usage.ts` and its tests; preserve its parser and existing legacy recovery behaviour when unmanaged.

**Interfaces:** Export `UsageWindow` (`remainingPercent`, `resetAt`), `UsageObservation` (`subscription`, `state: "available" | "exhausted" | "unknown" | "logged-out"`, `observedAt`, `windows`, optional `blockedUntil`), and `formatSubscriptionRows(openai, claude, now): [string, string]`. Keep separate applicability for OpenAI provider pools/model-limited Claude windows rather than reducing unlike limits to a single number.

- [ ] Test OpenAI above Claude, partial outage, logged-out/unknown/stale rows, no test-secret in output, reset formatting, vendor-specific confirmed rejection versus unrelated 429, and no query using an API key. Verify `/openai-usage` refreshes both. Run `bun test tests/subscription-usage.test.ts tests/openai-usage.test.ts`; expect only new feature assertions to fail at first.
- [ ] Adapt the incumbent OpenAI feed and add only the verified, subscription-bound Claude source from Task 0. Use a single two-line terminal widget for deterministic row order. Poll and expire each source independently, clean timers on shutdown, and do not force traffic merely to draw the widget. Show `Claude limits: unavailable` if nothing reliable is exposed.
- [ ] Re-run focused tests; expect zero failures. Commit usage as a standalone slice even if the verified data source is limited.

### Task 4: Managed recovery and workflow completion

**Files:** Create `extensions/eregion/global/subscription-recovery.ts`, `tests/subscription-recovery.test.ts`, and extend `tests/model-config-pi-runtime.test.ts`. Integrate with `model-config.ts`, `openai-usage.ts`, `continuation-coordinator.ts`, and `one-for-all/subagent.ts`. Update `README.md` and `one-for-all/docs.md` with usage and verified compatibility limits.

**Interfaces:** Use Task 1's current desired tier and per-provider pair; use Task 3's up-to-date, applicable observations. Implement `decideRecovery(input: RecoveryInput): RecoveryAction` with discriminants `stay`, `retry`, `wait`, and `unavailable`. A decision cannot claim session ownership; the integration must hold the existing continuation lease and use Task 0's safe boundary. Do not replace the legacy path unless managed continuation has taken ownership.

- [ ] Test both directions, different efforts, primary recovery between calls, auto-switch off, neither available then Claude first, same decision-point recovery with primary first, generic 429, invalid alternate and primary wait, and unknown/stale data that cannot unblock a provider. Test cancellation on Escape, workflow stop, model change, config edit, session switch, and interaction with compaction. Extend the real-Pi fixture to assert a late retry cannot produce two workflow results, including persistent and visible observation. Run `bun test tests/subscription-recovery.test.ts tests/model-config-pi-runtime.test.ts`; expect feature-specific failures.
- [ ] Implement the policy and one continuation owner keyed to session and failed request. Await verified capacity while safe and cancellable, retain the tier through changes of model/effort, persist the session transcript without replay, and return workflow output only on verified settlement—not the first error message. If wait must outlive the existing workflow timeout, make only quota-wait time exempt and retain the active phase timeout. Keep guardrails and cancellation working during the wait. If a required provider or boundary capability does not check out, stop and report it rather than adapting through undocumented internal state or resubmitting prompts.
- [ ] Run the focused suite, then `bun run verify:all`; expect zero failures. Review the diff against the spec and verify the worktree state before committing the recovery slice. Do not merge without approval.

# Get-Docs Agent Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add a strict, persistent Get-Docs subagent that uses Context7 to supply Planner and Builder documentation requests, stores focused references under `docs/<library>/`, and resumes the same requester session only after a validated handoff.

**Architecture:** Package-owned Context7 registration makes the MCP server available in parent and child Pi sessions without committing credentials. A new typed request/completion protocol and `get-docs.ts` mediator detects a Planner/Builder pause response, dispatches the persistent Get-Docs session, validates its scoped artifact handoff, then issues a compact continuation to the original session. Each workflow orchestrator uses the mediator for all Planner/Builder turns, while state, UI, reporting, model configuration, and cleanup treat Get-Docs as a peer role distinct from final Docs maintenance.

**Tech Stack:** TypeScript ESM, Pi extension API/MCP registration, Context7 MCP, Node built-in test runner via `tsx`, Worktrunk, Herdr.

**Spec:** `docs/superpowers/specs/2026-10-19-get-docs-agent-design.md`

## Global Constraints

- Use only Context7 MCP for Get-Docs external documentation retrieval; do not substitute web search, model memory, or invented documentation.
- Planner and Builder must stop and emit only a valid `get_docs_request` whenever current authoritative external-library/framework/API knowledge is needed for an uncertain decision or issue.
- A Context7 connection/resolution/retrieval failure, malformed request/completion, mismatched request ID, or unsafe/missing documentation artifact must fail closed; never resume the caller speculatively.
- Get-Docs writes only `docs/<normalised-library-name>/` and returns every created/modified path; it remains separate from the optional final `documentation` phase.
- A workflow run has exactly one reusable `get-docs.jsonl` session and, with Herdr enabled, one reusable `<workflow> get-docs` tab for all Planner and Builder requests.
- Use internal role name `getDocs`, environment overrides `PBT_FLOW_MODEL_GET_DOCS` / `PBT_FLOW_EFFORT_GET_DOCS`, and phase name `get-docs`.
- Register Context7 through the EreGion package using `${CONTEXT7_API_KEY}` only. Remove just the global `context7` entry from `~/.pi/agent/mcp.json`; do not commit credentials or the user-level configuration.
- Preserve current PBT/DPBT test-authoring parallelism; a Builder documentation pause blocks only Builder completion and thus the existing verification barrier.
- Work in `/home/nightfallsh4/Programming/Learning/eregion.get-docs-agent` on branch `get-docs-agent`. Do not merge or remove any worktree without separate user approval.

## Review Focus

- Missing or disconnected `CONTEXT7_API_KEY`/MCP connection must terminate the requester path with an actionable error, not create a passing empty handoff (Task 3).
- A request with a repeated or malformed ID, wrong requester phase, or missing `why` must not be mistaken for a normal handoff or silently continue (Task 2).
- A Get-Docs response that writes `docs/README.md`, another library directory, or no documentation file must not unblock the caller (Task 2).
- A Planner request followed by one or more Builder requests must reuse the same `get-docs.jsonl` and Herdr identity while preserving separate request-to-response correlations (Tasks 3–5).
- The existing optional final `documentation` agent must retain its current model/session/UI behaviour and must not be displayed or cleaned up as Get-Docs (Tasks 4–5).

---

### Task 1: Register Context7 in the package and add the Get-Docs agent resource

**Files:**
- Create: `extensions/eregion/global/context7-mcp.ts`
- Create: `agents/get-docs.md`
- Modify: `extensions/eregion/index.ts`
- Modify: `README.md`
- Test: `tests/context7-mcp.test.ts`
- Test: `tests/get-docs-agent.test.ts`

**Interfaces:**
- Produces `registerContext7Mcp(pi: ExtensionAPI): void`, a pure exported `CONTEXT7_MCP_CONFIG`, and the package prompt resource `agents/get-docs.md` for Tasks 3–6.
- Consumes Pi's `registerMcpServer()` API; no repository secret or global MCP configuration is imported.

- [ ] **Step 1: Write failing Context7 registration tests in `tests/context7-mcp.test.ts`**

Assert that the exported config uses `https://mcp.context7.com/mcp`, `Authorization: "Bearer ${CONTEXT7_API_KEY}"`, `direct` exposure, and a documentation-retrieval description; assert a mock `ExtensionAPI` receives one `context7` registration.

- [ ] **Step 2: Run the focused registration test to verify it fails**

Run: `npx tsx --test tests/context7-mcp.test.ts`

Expected: FAIL because the Context7 module/configuration does not exist.

- [ ] **Step 3: Implement `CONTEXT7_MCP_CONFIG` and `registerContext7Mcp(pi)` in `extensions/eregion/global/context7-mcp.ts`**

Use `pi.registerMcpServer("context7", CONTEXT7_MCP_CONFIG)`. Keep the token as the literal environment interpolation string, avoid eager environment validation, and make the module safe to import in the existing test harness.

- [ ] **Step 4: Load Context7 from `extensions/eregion/index.ts` and document package ownership in `README.md`**

Call the registration once for every EreGion session. Add concise setup text that `CONTEXT7_API_KEY` must be exported before Pi starts, `pi mcp list` verifies connectivity, the package owns the server configuration, and the user-level `context7` entry must be removed to avoid taking precedence. Preserve all existing Docs-agent documentation as a distinct final maintenance phase.

- [ ] **Step 5: Write failing Get-Docs prompt-resource tests in `tests/get-docs-agent.test.ts`**

Read `agents/get-docs.md` and assert it requires Context7-only retrieval, allows writes only under `docs/<normalised-library>/`, requires an index plus focused topic document, includes source/retrieval metadata, and emits the `phase: "get-docs"`, `status`, `requestId`, and artifact handoff fields.

- [ ] **Step 6: Implement `agents/get-docs.md`**

Declare tools `edit, write, read, grep, find, ls` and clearly instruct the agent to use the connected direct Context7 MCP tools to resolve and query the requested library. Prohibit production-code/test/configuration writes, web-search fallback, generic final project documentation maintenance, fabricated results, and completion after Context7 failure. Define the precise Markdown structure and fenced JSON completion/failure handoff.

- [ ] **Step 7: Run focused tests and commit the package resource foundation**

Run: `npx tsx --test tests/context7-mcp.test.ts tests/get-docs-agent.test.ts`

Expected: PASS.

Commit:
```bash
git add extensions/eregion/global/context7-mcp.ts extensions/eregion/index.ts agents/get-docs.md README.md tests/context7-mcp.test.ts tests/get-docs-agent.test.ts
git commit -m "feat: register Context7 and add Get-Docs agent"
```

### Task 2: Define and validate the Get-Docs protocol and requester prompts

**Files:**
- Create: `extensions/eregion/one-for-all/get-docs.ts`
- Modify: `extensions/eregion/one-for-all/types.ts`
- Modify: `extensions/eregion/one-for-all/handoffs.ts`
- Modify: `extensions/eregion/one-for-all/prompts.ts`
- Modify: `agents/planner-simple.md`
- Modify: `agents/planner-interactive.md`
- Modify: `agents/builder.md`
- Test: `tests/get-docs-handoff.test.ts`
- Test: `tests/get-docs-prompts.test.ts`

**Interfaces:**
- Produces `GetDocsRequest`, `GetDocsRequestRecord`, extended `PhaseHandoff` fields for a `get-docs` result, `parseGetDocsRequest(output, requesterPhase)`, `validateGetDocsHandoff(handoff, request)`, `normaliseLibraryName(library)`, `buildGetDocsTask(request)`, and `buildGetDocsResumeTask(request, handoff)`.
- Consumes ordinary artifact/decision normalization and `PhaseHandoff` rendering conventions from `handoffs.ts`.

- [ ] **Step 1: Write failing request/completion contract tests in `tests/get-docs-handoff.test.ts`**

Cover a valid Planner request and Builder request; reject wrong phase, blank/missing `requestId`, `library`, `topic`, `problem`, or `why`; reject a regular phase handoff carrying the request shape. Cover a matching successful Get-Docs completion and reject `status: "fail"`, wrong request ID/phase/library/topic, empty artifacts, and artifact paths outside `docs/<normalised-library>/`.

- [ ] **Step 2: Run contract tests to verify they fail**

Run: `npx tsx --test tests/get-docs-handoff.test.ts`

Expected: FAIL because request parsing and completion validation are absent.

- [ ] **Step 3: Extend `types.ts` and implement pure request/response validation in `get-docs.ts`**

Add `"get-docs"` to `PhaseHandoff["phase"]`; add optional request-correlation/source fields needed by the completion handoff; add a durable ordered `getDocsRequests` field to `WorkflowState`. Define `GetDocsRequest` with exact required fields and `requesterPhase: "plan" | "build"`. Normalise directory names to a stable safe lowercase slug. Parse only the last valid fenced/whole JSON candidate and return `null` for ordinary handoffs. Validation must throw descriptive errors and must check safe relative paths using the same normalised library slug.

- [ ] **Step 4: Write failing requester and mediator-prompt tests in `tests/get-docs-prompts.test.ts`**

Assert Planner/Builder role instructions require the exact `get_docs_request` pause response when uncertainty about external behaviour remains; assert they forbid memory/web substitutes. Assert the Get-Docs task contains all request fields and the continuation task contains the request ID, summary, and exact artifact paths while requiring the original session to read them before resuming.

- [ ] **Step 5: Add task builders and role instructions**

Add `buildGetDocsTask()` and `buildGetDocsResumeTask()` to `prompts.ts`; use only compact handoff information in the resume prompt. Add a shared, unambiguous protocol section to both Planner prompts and Builder prompt, covering initial/recovery/fix calls by virtue of persistent instructions. Preserve Planner file-write constraints and Builder’s existing test-ownership constraints.

- [ ] **Step 6: Run focused protocol tests and commit**

Run: `npx tsx --test tests/get-docs-handoff.test.ts tests/get-docs-prompts.test.ts tests/plan-handoff.test.ts`

Expected: PASS.

Commit:
```bash
git add extensions/eregion/one-for-all/get-docs.ts extensions/eregion/one-for-all/types.ts extensions/eregion/one-for-all/handoffs.ts extensions/eregion/one-for-all/prompts.ts agents/planner-simple.md agents/planner-interactive.md agents/builder.md tests/get-docs-handoff.test.ts tests/get-docs-prompts.test.ts
git commit -m "feat: add strict Get-Docs handoff protocol"
```

### Task 3: Add the persistent Get-Docs dispatch-and-resume mediator

**Files:**
- Modify: `extensions/eregion/one-for-all/get-docs.ts`
- Modify: `extensions/eregion/one-for-all/state.ts`
- Test: `tests/get-docs-orchestration.test.ts`

**Interfaces:**
- Produces `runRequesterWithGetDocs(options): Promise<AgentResult>`, where options provide the caller role (`planner` or `builder`), caller phase, original task/continuation callback, run state, `runSubagent` adapter, persistence/UI/progress callbacks, model/effort, signal, and Herdr context.
- Produces a durable `GetDocsRequestRecord` for each request with requester, request, timestamps, and completion reference.
- Consumes `runSubagent`, `requireHandoff`, `parseGetDocsRequest`, `validateGetDocsHandoff`, `buildGetDocsTask`, and `buildGetDocsResumeTask`.

- [ ] **Step 1: Write failing mediator tests in `tests/get-docs-orchestration.test.ts`**

Use an injected fake subagent runner and in-memory state callbacks to prove: (a) a Planner request runs Get-Docs then reruns the same Planner session with the exact returned paths; (b) two sequential requests reuse `get-docs.jsonl` and the stable `get-docs` TUI agent key; (c) a later Builder request shares that same session path; and (d) failed/malformed Context7 completions throw before requester continuation runs.

- [ ] **Step 2: Run mediator tests to verify they fail**

Run: `npx tsx --test tests/get-docs-orchestration.test.ts`

Expected: FAIL because no pause/dispatch/resume mediator exists.

- [ ] **Step 3: Implement `runRequesterWithGetDocs()` in `get-docs.ts`**

Run the requester once, inspect output for a valid request before ordinary clarification/handoff processing, append a pending request record, and dispatch `agents/get-docs.md` with tools `edit, write, read, grep, find, ls`. Always use `<runDir>/get-docs.jsonl`, `agentName: "getDocs"`, `phase: "get-docs"`, and Herdr `{ agentKey: "get-docs", tabLabel: "<prefix> get-docs" }`. Require and validate a passing `get-docs` handoff, append it to `state.handoffs`, mark the request completed, then call the supplied requester continuation with `buildGetDocsResumeTask()`; loop until it returns an ordinary response.

- [ ] **Step 4: Make failure and state transitions explicit**

Before Get-Docs dispatch, set `state.phase = "get-docs"`, `currentAgent = "getDocs"`, meaningful `currentActivity`, and `agentStatuses.getDocs = working`; persist and update the UI. On success, mark Get-Docs completed, restore requester activity, persist the correlated artifact paths/source summary, and update UI. On any protocol/server failure, mark Get-Docs failed and rethrow the original actionable reason without running the requester continuation. Add any required state loading normalization to retain this history on resume.

- [ ] **Step 5: Run focused mediator/state tests and commit**

Run: `npx tsx --test tests/get-docs-orchestration.test.ts tests/get-docs-handoff.test.ts tests/workflow-ui.test.ts`

Expected: PASS.

Commit:
```bash
git add extensions/eregion/one-for-all/get-docs.ts extensions/eregion/one-for-all/state.ts tests/get-docs-orchestration.test.ts
git commit -m "feat: pause workflow callers for Get-Docs"
```

### Task 4: Add Get-Docs role parity, workflow configuration, cleanup, and display support

**Files:**
- Modify: `extensions/eregion/one-for-all/subagent.ts`
- Modify: `extensions/eregion/one-for-all/workflows.ts`
- Modify: `extensions/eregion/one-for-all/cleanup.ts`
- Modify: `extensions/eregion/one-for-all/ui.ts`
- Modify: `extensions/eregion/one-for-all/report.ts`
- Modify: `workflows/b.json`
- Modify: `workflows/pbt-simple.json`
- Modify: `workflows/pbt-interactive.json`
- Modify: `workflows/dpbt.json`
- Modify: `workflows/dpbt-interactive.json`
- Modify: `workflows/pbr-simple.json`
- Modify: `workflows/pbr-interactive.json`
- Modify: `workflows/dpbr.json`
- Modify: `workflows/dpbr-interactive.json`
- Test: `tests/subagent-tools.test.ts`
- Test: `tests/workflow-effort.test.ts`
- Test: `tests/get-docs-cleanup.test.ts`
- Test: `tests/workflow-ui.test.ts`

**Interfaces:**
- Produces `SubagentRole = ... | "getDocs"`, `SubagentModels.getDocs`, `SubagentEfforts.getDocs`, and defaults that resolve model/effort for that role.
- Produces bundled workflow presets with an explicit `getDocs` model pin or inherited documented default.

- [ ] **Step 1: Write failing role/configuration and cleanup/UI tests**

Extend existing role/effort tests to expect `getDocs` and `PBT_FLOW_MODEL_GET_DOCS`/`PBT_FLOW_EFFORT_GET_DOCS` precedence. Add cleanup tests for `get-docs.jsonl`, `pbt|dpbt|pbr|dpbr|b-get-docs-<suffix>` agents, and `<workflow> get-docs <suffix>` labels. Add widget/final-report assertions that a Get-Docs handoff/request history is shown distinctly from the optional final Docs maintenance row.

- [ ] **Step 2: Run parity tests to verify they fail**

Run: `npx tsx --test tests/subagent-tools.test.ts tests/workflow-effort.test.ts tests/get-docs-cleanup.test.ts tests/workflow-ui.test.ts`

Expected: FAIL because Get-Docs is not a subagent role or managed resource.

- [ ] **Step 3: Implement subagent/workflow role support**

Add `getDocs` to role unions, defaults, JSON parser key lists, `SUBAGENT_ROLES`, model/effort resolver loops, and every bundled workflow `models` block. Preserve the fallback model hierarchy, using `PBT_FLOW_MODEL_GET_DOCS` generated from the camel-case role. Ensure `agentModels`/`agentEfforts` capture Get-Docs for every workflow, even before the first request.

- [ ] **Step 4: Implement session, Herdr, UI, and report parity**

Add `get-docs.jsonl` to cleanup; add `get-docs` to agent-name and label discovery. In UI, render the latest Get-Docs activity/request count separately from `documentationRequested` final maintenance. In final reports, include Get-Docs request count and documents/artifacts without changing existing final Docs-agent reporting. Keep output bounded using existing truncation helpers.

- [ ] **Step 5: Run parity tests and commit**

Run: `npx tsx --test tests/subagent-tools.test.ts tests/workflow-effort.test.ts tests/get-docs-cleanup.test.ts tests/workflow-ui.test.ts`

Expected: PASS.

Commit:
```bash
git add extensions/eregion/one-for-all/subagent.ts extensions/eregion/one-for-all/workflows.ts extensions/eregion/one-for-all/cleanup.ts extensions/eregion/one-for-all/ui.ts extensions/eregion/one-for-all/report.ts workflows tests/subagent-tools.test.ts tests/workflow-effort.test.ts tests/get-docs-cleanup.test.ts tests/workflow-ui.test.ts
git commit -m "feat: give Get-Docs workflow role parity"
```

### Task 5: Route PBT and DPBT Planner/Builder turns through the mediator

**Files:**
- Modify: `extensions/eregion/one-for-all/orchestrator.ts`
- Test: `tests/get-docs-pbt-integration.test.ts`
- Test: `tests/plan-handoff.test.ts`
- Test: `tests/workflow-ui.test.ts`

**Interfaces:**
- Consumes `runRequesterWithGetDocs()` for all Planner and Builder dispatches in PBT/DPBT.
- Produces no changed ordinary plan/build JSON schema; the mediator must return the final ordinary `AgentResult` after any number of documentation pauses.

- [ ] **Step 1: Write failing PBT/DPBT integration tests in `tests/get-docs-pbt-integration.test.ts`**

Mock the subagent runner at the mediator boundary to prove a Planner documentation request is satisfied before clarification/plan validation, a Builder request during initial parallel build is resumed before the build barrier, and a Builder request during an issue/lint repair is satisfied before its existing handoff validation. Assert the tester authoring branch is not routed through Get-Docs.

- [ ] **Step 2: Run PBT/DPBT integration tests to verify they fail**

Run: `npx tsx --test tests/get-docs-pbt-integration.test.ts tests/plan-handoff.test.ts`

Expected: FAIL because direct Planner/Builder calls bypass the mediator.

- [ ] **Step 3: Wrap every Planner dispatch in `orchestrator.ts`**

Replace direct Planner `runSubagent()` calls in initial planning and plan recovery with a reusable Planner runner passed to the mediator. Preserve interactive clarification handling: only inspect `parseClarificationRequest()` after the mediator returns a non-documentation response. Maintain `planner.jsonl` as the caller session and `get-docs.jsonl` as the shared documentation session.

- [ ] **Step 4: Wrap every Builder dispatch in `orchestrator.ts`**

Use a reusable Builder runner/mediator wrapper for initial build, late build, each issue fix/retry/completion where applicable, and lint repairs. Preserve per-issue validation and test ownership restrictions. Keep `Promise.allSettled()` for initial build/test authoring; only the Builder promise may internally pause for Get-Docs, and verification must continue to wait for the final Builder handoff.

- [ ] **Step 5: Run PBT/DPBT focused regression tests and commit**

Run: `npx tsx --test tests/get-docs-pbt-integration.test.ts tests/get-docs-orchestration.test.ts tests/plan-handoff.test.ts tests/workflow-ui.test.ts`

Expected: PASS.

Commit:
```bash
git add extensions/eregion/one-for-all/orchestrator.ts tests/get-docs-pbt-integration.test.ts tests/plan-handoff.test.ts tests/workflow-ui.test.ts
git commit -m "feat: pause PBT agents for Context7 documentation"
```

### Task 6: Route PBR, DPBR, and focused `/b` Builder turns through Get-Docs

**Files:**
- Modify: `extensions/eregion/one-for-all/review-orchestrator.ts`
- Modify: `extensions/eregion/one-for-all/build-orchestrator.ts`
- Test: `tests/get-docs-review-build-integration.test.ts`
- Test: `tests/review-workflow.test.ts`
- Test: `tests/workflow-ui.test.ts`

**Interfaces:**
- Consumes the same mediator and one per-run `get-docs.jsonl` path used by PBT/DPBT.
- Preserves PBR/DPBR’s Builder-owned TDD and Reviewer plan-only/commit boundary; Reviewer never requests documentation.

- [ ] **Step 1: Write failing integration tests in `tests/get-docs-review-build-integration.test.ts`**

Cover PBR/DPBR Planner request/resume, Builder TDD request/resume, later Reviewer-issue Builder fix request/resume, `/b` initial Builder request/resume, and `/b` lint-repair request/resume. Assert a failed Get-Docs completion prevents Reviewer/quality progression.

- [ ] **Step 2: Run review and focused-build integration tests to verify they fail**

Run: `npx tsx --test tests/get-docs-review-build-integration.test.ts tests/review-workflow.test.ts`

Expected: FAIL because these runners call Planner/Builder directly.

- [ ] **Step 3: Apply mediator-backed Planner/Builder runners in `review-orchestrator.ts`**

Create reusable Planner and Builder invocation helpers that retain `planner.jsonl`/`build.jsonl`, pass the `pbr` or `dpbr` prefix to Get-Docs Herdr configuration, and feed the final ordinary result to existing handoff/review logic. Preserve the reviewer’s direct, plan-only runner and its final commit exception unchanged.

- [ ] **Step 4: Apply the mediator to `/b` initial and quality-repair Builder calls**

Update `runBuildWorkflow()` to resolve/store the Get-Docs model/effort, expose the `getDocs` status, and route its existing `runBuilder()` callback through the mediator. Ensure a docs pause cannot cause the quality gate to begin until the resumed ordinary Builder handoff is available.

- [ ] **Step 5: Run focused tests and commit**

Run: `npx tsx --test tests/get-docs-review-build-integration.test.ts tests/review-workflow.test.ts tests/get-docs-orchestration.test.ts tests/workflow-ui.test.ts`

Expected: PASS.

Commit:
```bash
git add extensions/eregion/one-for-all/review-orchestrator.ts extensions/eregion/one-for-all/build-orchestrator.ts tests/get-docs-review-build-integration.test.ts tests/review-workflow.test.ts tests/workflow-ui.test.ts
git commit -m "feat: enable Get-Docs in review and build workflows"
```

### Task 7: Perform local MCP migration and end-to-end verification

**Files:**
- Modify (machine-local, do not commit): `~/.pi/agent/mcp.json`
- Modify: `README.md` only if verification exposes a missing setup instruction
- Test: all `tests/*.test.ts`

**Interfaces:**
- Consumes the package Context7 registration from Task 1 and the completed workflow integrations from Tasks 3–6.

- [ ] **Step 1: Back up and write a failing migration check**

Read `~/.pi/agent/mcp.json`, preserve every non-Context7 server exactly, remove only `mcpServers.context7`, and confirm JSON remains valid. If an unrelated manually configured Context7 server would be removed, stop and obtain user confirmation rather than deleting it.

- [ ] **Step 2: Verify the package-owned MCP registration in an extension-loaded session**

Start Pi with the package and an exported valid key: `CONTEXT7_API_KEY="$CONTEXT7_API_KEY" pi -e .`, then run `/mcp` and inspect Context7.

Expected: Context7 is registered by EreGion and connected. `pi mcp list` is not a valid substitute because Pi’s shell MCP commands do not load extensions; after the global entry is removed it should no longer list package-owned Context7. If the environment variable is unset, record the expected explicit disconnection in `/mcp`; do not weaken the Get-Docs fail-closed behaviour.

- [ ] **Step 3: Run the complete automated suite**

Run: `npx tsx --test tests/*.test.ts`

Expected: PASS with all existing and Get-Docs tests green.

- [ ] **Step 4: Run package smoke tests**

Run: `PI_OFFLINE=1 pi -e . --list-models`

Expected: command completes without duplicate-extension/resource failures.

Run the equivalent from an isolated `PI_CODING_AGENT_DIR` after setting a temporary configuration as documented in `README.md`.

Expected: package loads without depending on the removed global Context7 entry.

- [ ] **Step 5: Manually verify persistent Herdr behaviour when available and commit documentation-only changes**

Start one workflow with Herdr enabled, provoke a Planner request and then a Builder request, and verify one `get-docs.jsonl` and one `get-docs` tab/agent are reused; inspect the saved state for two correlated records and exact documentation paths. If Task 7 changed versioned files, commit only those files:

```bash
git add README.md tests
git commit -m "test: verify Get-Docs package workflow"
```

Do not commit `~/.pi/agent/mcp.json`.

## Self-review

- **Spec coverage:** Tasks 1–2 implement the package, agent, scoped document format, and strict contracts; Task 3 implements fail-closed persistence/resumption; Task 4 provides role/Herdr/UI/cleanup parity; Tasks 5–6 cover every Planner/Builder workflow path; Task 7 moves the local MCP configuration and verifies the full system.
- **Step scan:** Each implementation step names its file boundary, test, command, and expected outcome. The implementation leaves internal formatting/helper layout open while fixing public types, state transitions, and safety decisions.
- **Type consistency:** `getDocs` is the model/effort role, `get-docs` the phase/session/Herdr key, `GetDocsRequest` the pause payload, and `runRequesterWithGetDocs()` the shared orchestration boundary throughout all tasks.
- **Review Focus:** All five listed failure modes have explicit owning tests in Tasks 2–6.
- **Proportion:** The plan decomposes the multi-orchestrator change into seven independently reviewable deliveries without prescribing routine TypeScript bodies.

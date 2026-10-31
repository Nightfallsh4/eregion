# Read-only Triage Run Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add a deterministic, read-only `/triage-run <run-id> [--json]` diagnostic command that summarizes persisted workflow evidence before transcript/model escalation.

**Architecture:** A new `triage.ts` module will discover and read the selected run's durable artifacts, normalize them into a versioned `TriageRunReport`, and render either a concise operator report or stable JSON. `index.ts` will only parse slash-command arguments and use the existing safe output delivery path; it will not reuse active-run controls or call an orchestrator.

**Tech Stack:** TypeScript ESM, Node `fs`/`path`/`crypto`, Bun test runner, existing One For All state/progress/handoff/report utilities.

**Spec:** `docs/superpowers/specs/2026-10-31-triage-run-design.md`

## Global Constraints

- The command accepts `/triage-run <run-id> [--json]`; no run ID defaults are allowed.
- Triage must use only read-only filesystem operations and must not start a workflow, provider, model, Herdr process, cleanup, resume, or network call.
- Read current `acache/workflow-runs/` plus the existing legacy run roots supported by `state.ts`.
- Never include durable prompt text or raw transcript content in either renderer; report SHA-256 only.
- Stable output requires a schema version, UTC ISO timestamps, and fixed lexical/timestamp ordering.
- Missing, cleaned, malformed, or unsupported evidence must become explicit availability/findings with exact absolute paths, never inferred values.
- Use `deliverWorkflowOutput` for TUI-safe output and preserve the report object in custom-message details.
- Run the focused regression and `bun run verify:all` before claiming completion.

## Review Focus

- A malicious or malformed run ID such as `../state` must be rejected before any path is read; test in Task 1.
- Cleanup-removed sessions/journals must report exact missing paths and unknown values rather than zero submissions or fabricated permission decisions; test in Task 2.
- A malformed trailing JSONL line must yield a diagnostic finding while valid earlier records still contribute to the timeline; test in Task 2.
- Identical prompt text submitted across persistent session turns must produce one SHA-256 value with the correct deterministic submission/retry count; test in Task 2.
- Claude journal request/decision pairing must not expose redacted command or prompt payloads, and orphaned requests/decisions must remain explicit; test in Task 3.

---

### Task 1: Define the read-only triage contract and safe artifact discovery

**Files:**
- Create: `extensions/eregion/one-for-all/triage.ts`
- Create: `tests/triage-run.test.ts`

**Interfaces:**
- Consumes: `WorkflowState` and `PhaseHandoff` from `types.ts`; current/legacy directory conventions from `constants.ts` and `state.ts`.
- Produces: `triageRun(cwd: string, runId: string): TriageRunReport`, `renderTriageRunReport(report: TriageRunReport): string`, and `renderTriageRunJson(report: TriageRunReport): string`.

- [ ] **Step 1: Write failing safe-resolution and read-only tests in `tests/triage-run.test.ts`**

Create a temporary current-root run with minimal `state.json`, call `triageRun`, and assert its report contains the run ID, absolute `state.json` path, schema version, and no mutating side effects. Snapshot file names, contents, and mtimes before/after; assert they match. Add assertions that `../state`, `a/b`, an empty ID, and a state whose `runId` differs from the requested ID throw a typed/user-safe error before reporting artifacts.

- [ ] **Step 2: Run the focused test to verify it fails**

Run: `bun test tests/triage-run.test.ts`

Expected: FAIL because `triage.ts` and `triageRun` do not exist.

- [ ] **Step 3: Implement report types, safe `runId` validation, and discovery in `extensions/eregion/one-for-all/triage.ts`**

Define the versioned report and evidence types with explicit availability, absolute path, and optional UTC ISO timestamp fields. Implement a path-separator/NUL rejecting `assertSafeRunId`, discover only existing directories under `RUNS_DIR`, `LEGACY_RUNS_DIR`, and `.pi/pbt-flow-runs`, and verify parsed `state.runId === runId`. Use `readFileSync`, `statSync`, and directory enumeration only; represent unreadable/missing files as evidence records rather than throwing except for invalid/unknown runs.

- [ ] **Step 4: Implement stable JSON and baseline human renderers in `extensions/eregion/one-for-all/triage.ts`**

Render a concise heading, run status, durable boundary placeholder, evidence inventory, and investigation paths. Render JSON with `JSON.stringify(report, null, 2)` only after report construction has inserted keys and sorted arrays in a fixed order; convert all epoch timestamps with `new Date(epoch).toISOString()`.

- [ ] **Step 5: Run the focused test to verify it passes**

Run: `bun test tests/triage-run.test.ts`

Expected: PASS, including the unchanged filesystem snapshot and unsafe-ID assertions.

- [ ] **Step 6: Commit the contract and discovery implementation**

```bash
git add extensions/eregion/one-for-all/triage.ts tests/triage-run.test.ts
git commit -m "feat: add read-only workflow triage report"
```

### Task 2: Correlate state, progress, role sessions, handoffs, and failure evidence

**Files:**
- Modify: `extensions/eregion/one-for-all/triage.ts`
- Modify: `tests/triage-run.test.ts`

**Interfaces:**
- Consumes: `TriageRunReport` artifact inventory; `state.handoffs`, `state.agentSessions`, `state.qualityRuns`, `state.failureReason`; role session JSONL files.
- Produces: populated `timeline`, `lastSuccessfulDurableBoundary`, `submissions`, `handoffFailures`, `failures`, and `investigation` report sections.

- [ ] **Step 1: Write failing state/activity/session fixture tests in `tests/triage-run.test.ts`**

Build a fixture with accepted plan/build/test handoffs, out-of-order activity events, a Pi `planner.jsonl` containing repeated user task messages and a terminal assistant message, malformed JSONL after valid records, and state failure/activity messages containing stale-pane, shell-startup, and timeout signatures. Assert timeline ordering by timestamp/path, last successful boundary selects the newest non-`fail` accepted handoff, repeated task messages share the expected `createHash("sha256")` digest and count, and no prompt text appears in either renderer. Assert malformed records, evidence paths, and source timestamps appear as findings.

- [ ] **Step 2: Run the focused test to verify it fails**

Run: `bun test tests/triage-run.test.ts`

Expected: FAIL because the baseline report does not derive timeline, boundary, submissions, or classified findings.

- [ ] **Step 3: Implement deterministic state and `activity.jsonl` normalization in `extensions/eregion/one-for-all/triage.ts`**

Convert state start/completion, accepted handoff completion, quality run completion, `agentSessions` updates, and valid progress events into timestamped timeline entries. Sort by epoch, source path, role/phase, then original record index with a fixed comparison. Define the durable boundary as the latest persisted handoff whose `status !== "fail"`; otherwise emit an explicit no-boundary result. Retain quality results as timeline evidence only.

- [ ] **Step 4: Implement role-session prompt hashing and session evidence parsing in `extensions/eregion/one-for-all/triage.ts`**

Discover the known role files (`design.jsonl`, `designer.jsonl`, `planner.jsonl`, `build.jsonl`, `test.jsonl`, `review.jsonl`, `docs.jsonl`, and `get-docs.jsonl`). Parse each line independently; extract only user-message text for SHA-256 and metadata/timestamps, never output message content. Aggregate submission count, same-hash retry count, known/unknown availability, and exact session path per role. Record malformed lines, absent timestamps, and missing files as explicit evidence/finding records.

- [ ] **Step 5: Implement deterministic failure and retained-handoff analysis in `extensions/eregion/one-for-all/triage.ts`**

Classify only known messages from state failure reason, progress `failed`/`stderr` records, terminal role-session metadata, and retained assistant candidates using named regex/signature tables for stale pane, shell/startup/trust, and timeout. Reuse exported handoff parsing/validation helpers where evidence has enough phase context; capture parse/validation exception text, source path, phase, and timestamp. Mark an absent candidate or insufficient legacy context as unavailable rather than a parse failure.

- [ ] **Step 6: Run the focused test to verify it passes**

Run: `bun test tests/triage-run.test.ts`

Expected: PASS with stable chronology, SHA-256-only prompt evidence, correctly selected durable boundary, and explicit malformed/failure findings.

- [ ] **Step 7: Commit the structured-evidence correlation**

```bash
git add extensions/eregion/one-for-all/triage.ts tests/triage-run.test.ts
git commit -m "feat: analyze workflow triage evidence"
```

### Task 3: Add Claude journal correlation and deterministic renderer coverage

**Files:**
- Modify: `extensions/eregion/one-for-all/triage.ts`
- Modify: `tests/triage-run.test.ts`

**Interfaces:**
- Consumes: redacted `claude-<role>.events.jsonl` journals and `state.agentSessions` Claude metadata.
- Produces: `permissions` records, Claude submission availability/count metadata, journal investigation entries, and fully rendered stable report output.

- [ ] **Step 1: Write failing Claude journal and unavailable-evidence tests in `tests/triage-run.test.ts`**

Add a `claude-builder.events.jsonl` fixture with ordered `permission-request` and `permission-decision` records plus an orphan request and stderr/result record. Assert request IDs pair deterministically, only tool name/decision are exposed, and correlated activity timestamps win over journal file mtime. Add a Claude role with session metadata but no journal; assert submission hashes/counts and permissions are `unavailable` with the exact expected journal path. Assert two calls produce byte-identical JSON and text.

- [ ] **Step 2: Run the focused test to verify it fails**

Run: `bun test tests/triage-run.test.ts`

Expected: FAIL because Claude journal records and unavailable Claude evidence are not yet reported.

- [ ] **Step 3: Implement redacted Claude journal parsing in `extensions/eregion/one-for-all/triage.ts`**

Discover `claude-*.events.jsonl`, parse request/decision/result/stderr records line-by-line, and pair permission entries by request ID without inspecting or emitting raw payloads. Attribute journals to role names, use related timestamped activity evidence where available, otherwise use journal stat mtime as a file-level timestamp, and retain orphan entries. Represent initial Claude prompt submissions as unavailable unless a durable submitted-input record exists; do not derive task text from assistant output.

- [ ] **Step 4: Complete concise text rendering in `extensions/eregion/one-for-all/triage.ts`**

Render the requested seven operator sections: phase timeline, durable boundary, retries/submissions, permissions, stale/startup/timeout failures, handoff failures, and exact next-investigation paths. Keep summaries bounded and label availability/provenance; JSON remains the full stable machine form.

- [ ] **Step 5: Run the focused test to verify it passes**

Run: `bun test tests/triage-run.test.ts`

Expected: PASS with paired/orphaned permission evidence, no leaked prompt/payload text, exact unavailable paths, and byte-stable outputs.

- [ ] **Step 6: Commit Claude evidence support**

```bash
git add extensions/eregion/one-for-all/triage.ts tests/triage-run.test.ts
git commit -m "feat: triage Claude workflow journals"
```

### Task 4: Wire and verify the slash command

**Files:**
- Modify: `extensions/eregion/one-for-all/index.ts`
- Modify: `tests/triage-run.test.ts`
- Modify: `extensions/eregion/one-for-all/docs.md`

**Interfaces:**
- Consumes: `triageRun`, `renderTriageRunReport`, and `renderTriageRunJson`.
- Produces: `/triage-run <run-id> [--json]` registered command and operator documentation.

- [ ] **Step 1: Write failing command-wiring tests in `tests/triage-run.test.ts`**

Use the repository's extension API test double to collect registered commands, invoke `triage-run` with a fixture run ID and `--json`, and assert it calls the existing safe delivery pathway with the report in message details. Assert missing ID, extra positional flags, unknown flags, and missing run emit warning UI feedback and do not create/alter any fixture files.

- [ ] **Step 2: Run the focused test to verify it fails**

Run: `bun test tests/triage-run.test.ts`

Expected: FAIL because `triage-run` is not registered.

- [ ] **Step 3: Register `/triage-run` in `extensions/eregion/one-for-all/index.ts`**

Import the triage APIs and add a command handler that accepts exactly one run ID plus optional `--json`, calls the analyzer synchronously/read-only, and sends the chosen renderer through `deliverWorkflowOutput` with custom type `workflow-triage-report` and the structured report as details. Convert expected invalid/unknown-run errors into a concise warning; do not call `updateUI`, state save/load helpers that choose an active run, or any lifecycle method.

- [ ] **Step 4: Document the diagnostic command in `extensions/eregion/one-for-all/docs.md`**

Add the command to the command list and runtime-artifact guidance, including its current/legacy evidence inputs, `--json` mode, no-LLM/no-write guarantee, and the possibility of unavailable cleaned Claude/session evidence.

- [ ] **Step 5: Run focused command and unit tests**

Run: `bun test tests/triage-run.test.ts`

Expected: PASS, including command syntax, renderer selection, safe delivery, and no-write assertions.

- [ ] **Step 6: Run the complete required verification gate**

Run: `bun run verify:all`

Expected: PASS (package smoke, all unit tests, and Claude integration fixtures).

- [ ] **Step 7: Commit command wiring and documentation**

```bash
git add extensions/eregion/one-for-all/index.ts extensions/eregion/one-for-all/docs.md tests/triage-run.test.ts
git commit -m "feat: add triage run command"
```

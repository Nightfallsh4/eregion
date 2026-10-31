# Read-only Workflow Triage Run Design

## Intent

Operators need a compact, deterministic account of why a persisted workflow run stopped or retried before asking a model to inspect raw transcripts. `/triage-run <run-id>` will inspect the run's already persisted evidence and render a concise human report. `/triage-run <run-id> --json` will render the exact same report object as stable JSON for scripts.

## Goals

- Read a specific run from the current `acache/workflow-runs/` root or supported legacy roots without starting a workflow, contacting a provider, invoking Herdr, or modifying any artifact.
- Correlate `state.json`, `activity.jsonl`, role session JSONLs, redacted Claude journals, accepted handoffs, and `agentSessions` metadata.
- Report: phase timeline; last successful durable boundary; prompt submission/retry counts and SHA-256 hashes where durable prompt input exists; Claude permission requests and decisions; stale pane/startup/trust/timeout failures; handoff parse/validation failures; and exact evidence paths/timestamps.
- Be deterministic: stable array ordering, UTC ISO timestamps, a schema version, bounded parsing that never asks a model to interpret content, and explicit `available`/`unavailable` findings instead of guesses.
- Preserve raw transcripts as a later escalation path. The report identifies the precise role-session or journal path to inspect, but does not include transcript text or use an LLM.

## Non-goals

- No repair, resume, cleanup, state migration, report-file creation, background process, network call, or model invocation.
- No new workflow telemetry schema and no attempt to reconstruct information that existing artifacts never persisted.
- No parent-session transcript analysis: triage is restricted to the run directory and durable path references recorded in the run state.

## Evidence and limitations

`state.json` is authoritative for accepted handoffs, state transitions, quality attempts, role session metadata, and final failure reason. `activity.jsonl` supplies timestamped progress records. Role session JSONLs can provide deterministic user-prompt submission hashes and terminal-message metadata. Claude journals provide redacted event, permission request/decision, result, and stderr evidence.

Current Claude journals deliberately do not persist the initial submitted task, and cleanup may remove both journals and role session records. For those cases, the report must mark prompt hashes, submission counts, or permission decisions as unavailable and include the expected/missing exact path; it must not infer them from assistant prose. Claude journal records also lack individual timestamps, so the report uses correlated activity timestamps when present and otherwise reports the journal file timestamp as a file-level investigation timestamp.

The current workflow state stores accepted handoffs, not a dedicated rejected-handoff ledger. Triage will report explicit persisted parse/validation failures from state/activity/session failure evidence and will deterministically parse retained candidate handoffs where available. Each finding identifies whether it was observed directly, revalidated, or unavailable.

## Interface

- Slash command: `/triage-run <run-id> [--json]`.
- Invalid syntax, unknown runs, and unsafe run IDs produce a non-mutating warning and no output report.
- Default: a concise markdown/text report for an operator.
- `--json`: stable, prettified JSON of the report object, suitable for piping/capture. It carries the same facts as the human rendering, not a second analysis.
- A registered read-only tool may expose the same report object only if existing command/tool conventions make it useful; the slash command is the required public interface.

## Report contract

The report includes a schema version; run identity/status; source inventory; phase timeline; `lastSuccessfulDurableBoundary`; per-role submissions/retries; permissions; failures grouped as stale-pane, startup/trust, timeout, handoff parse/validation, and other explicit persisted failures; and an investigation list. Every evidence item includes its absolute path, availability, and the best available event/file timestamp. Arrays sort by timestamp, then path/role/index using a fixed lexical comparator.

`lastSuccessfulDurableBoundary` is the latest state-persisted accepted handoff whose status is not `fail`, with its phase, iteration/cycle, completion time, source path, and summary metadata. If none exists, the report explicitly says so. Quality run results are timeline evidence but do not masquerade as a handoff boundary.

Prompt SHA-256 values are computed over the exact durable role-session user-message text. The report never emits that text. Repeated identical hashes are counted as retries/submissions. Session lines that are malformed, missing a usable timestamp, or do not match a user message are retained as diagnostic evidence rather than causing a crash.

## Architecture

Create a focused `triage.ts` read-side module beside `state.ts` and `progress.ts`. It validates the run ID, resolves the existing run directory, reads and stats artifacts through read-only `fs` APIs, and exposes a typed report builder plus text/JSON renderers. It owns artifact discovery, JSONL parsing, deterministic sorting, prompt hashing, and failure/handoff classifiers; command wiring remains in `index.ts`.

The command loads state through the triage module rather than using active-run controls, then delivers either the human renderer or stable JSON through `deliverWorkflowOutput`. The report is carried as custom-message details so a caller can retain structured data without parsing presentation text.

## Validation

Unit fixtures will cover a mixed Pi/Claude run, absent/cleaned artifacts, malformed JSONL, failed handoff evidence, stale-pane/startup/timeout signatures, stable output ordering and hashes, legacy root discovery, safe run ID rejection, and a before/after filesystem snapshot proving triage writes nothing. Command wiring tests will verify exact syntax, registration, JSON selection, and that it routes output through the existing safe renderer.

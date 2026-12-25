# Claude Code workflow-phase delegation — design

**Status:** proposed  
**Date:** 2026-10-26

## Intent

Allow a Pi/Eregion workflow to run selected subagent roles through the locally authenticated Claude Code CLI, using the operator's Claude Code subscription, work documentation, MCP tools, and native web search. Pi remains the sole workflow authority: it creates runs, schedules phases, collects handoffs, runs quality checks, controls retries/stops/resumes, and renders status/report UI.

The feature applies to every existing `runSubagent()` role used by PBT, DPBT, PBR, DPBR, and just-build: Designer, Planner, Builder, Tester, Reviewer, Documentation, and Get-Docs. A role may independently remain on the existing Pi child-session provider.

## Goals

- Configure a default executor and role-specific executor (`pi` or `claude`) in bundled or project workflow JSON.
- Temporarily override that configuration per command invocation, without editing project files.
- Run Claude phases as foreground, streaming CLI processes so Pi receives live progress, enforces timeout/stop, and owns the next state transition.
- Persist a durable Claude session ID per role and resume that exact Claude conversation for repair turns and workflow resume.
- Translate Claude output to the existing `AgentResult`, progress, and JSON `PhaseHandoff` contracts so orchestrators do not acquire provider-specific logic.
- Present Claude permission requests in Pi's parent UI, fail closed when a response cannot be safely made, and never enable `--dangerously-skip-permissions` / `bypassPermissions`.
- Preserve normal Claude Code user/project/local settings, `CLAUDE.md`, MCP integrations, and built-in research tools, so work documentation and tools remain available.

## Non-goals

- Reimplementing Claude Code, its interactive TUI, background-agent management, authentication, web search, MCP servers, or transcript storage.
- Moving orchestration, quality checks, run state, or retries into Claude Code.
- Attaching to a human-started Claude session, or deleting Claude's globally managed conversation on workflow cleanup.
- Making Pi's `models`/`efforts` settings mean something different for Claude Code.
- Bypassing either Claude's permission policy or Pi's safety controls.

## User-facing configuration

Add an execution layer to workflow definitions. `models` and `efforts` retain their current Pi-provider-only semantics; this prevents a Pi identifier such as `openai/gpt-6.1-sol` from being passed to the Claude CLI.

```json
{
  "name": "pbt-claude-build",
  "workflow": "pbt",
  "execution": {
    "default": "pi",
    "planner": "claude",
    "builder": "claude",
    "tester": "pi"
  },
  "claude": {
    "default": {
      "model": "sonnet",
      "effort": "high",
      "permissionMode": "manual"
    },
    "builder": {
      "model": "opus",
      "permissionMode": "acceptEdits"
    }
  }
}
```

`execution` accepts `default` and all current role names: `designer`, `planner`, `builder`, `tester`, `reviewer`, `documentation`, and `getDocs`. Valid executor values are exactly `pi` and `claude`. Omitted values resolve to `pi`, preserving all existing workflows unchanged.

`claude.default` supplies Claude CLI options for all Claude-selected roles; a role object overrides only its supplied keys. Supported keys are `model`, `effort` (`low` through `max`), and `permissionMode` (`manual`, `plan`, or `dontAsk`). Write-capable Claude phases use `manual`; `plan` is reserved for read-only review; `dontAsk` means an unapproved action is denied. `acceptEdits`, `auto`, and `bypassPermissions` are rejected during definition validation so a configured workflow cannot silently bypass Pi's permission bridge. The default permission mode is `manual`, specifically so the Pi bridge can answer requests. Claude's standard user/project/local settings are otherwise inherited; Eregion must not pass `--bare`, `--safe-mode`, or `--strict-mcp-config` by default.

Project `.pi/workflows/<name>.json` overrides merge with the bundled baseline the same way model/effort settings currently do. They inherit omitted execution and Claude settings. Invalid explicit executor, option, or role values fail workflow startup with a concrete configuration error rather than silently falling back to Pi.

### One-run overrides

All workflow entrypoints (`/pbt`, `/dpbt`, `/pbr`, `/dpbr`, `/b`, and `/flow`) accept:

```text
--provider pi|claude
--provider-designer pi|claude
--provider-planner pi|claude
--provider-builder pi|claude
--provider-tester pi|claude
--provider-reviewer pi|claude
--provider-documentation pi|claude
--provider-get-docs pi|claude
```

`--provider` supplies the run default; role flags override it. Command flags have higher precedence than project workflow configuration, which has higher precedence than bundled configuration, which defaults to Pi. They select an executor, not a model. Claude CLI model, effort, and permission configuration remains in workflow JSON for reproducibility.

The resolved role-to-executor map, resolved Claude settings, CLI version, and all role-session records are written to `state.json` at run creation. A resumed run uses this persisted effective configuration, not changed defaults or later command-line flags.

## Architecture

### Provider boundary

Introduce an internal `SubagentExecutor` abstraction at the current `runSubagent()` seam:

- `runPiSubagent(...)`: existing headless/Herdr implementation, behaviour unchanged.
- `runClaudeSubagent(...)`: foreground Claude Code streaming implementation.
- `runSubagent(...)`: selects the executor from already-resolved run configuration and returns the existing `AgentResult` shape.

Orchestrators continue to construct phase prompts, select role sessions, parse/validate handoffs, execute quality commands, and update state exactly as they do today. They receive no Claude-specific branches. The existing PBT parallel Builder/Tester barrier remains Pi-owned even if one or both child processes are Claude Code.

Extract executor selection/config parsing and the Claude runner into focused modules rather than expanding `subagent.ts` into a rather overworked country estate. `subagent.ts` remains the public compatibility entrypoint and Pi runner home.

### Claude process lifecycle

For each turn, Pi starts `claude` in the target project directory with `--print`, bidirectional `--input-format stream-json` / `--output-format stream-json`, verbose event output, and host-owned permission prompting. The first turn creates a generated UUID session with `--session-id`; follow-up turns start a fresh foreground CLI process with `--resume <persisted-id>`. The process exits after that turn, while Claude Code retains its own conversation state and Pi retains the ID.

The runner reads the selected agent markdown prompt and supplies it through Claude's append-system-prompt-file facility. It sends the phase task through stream input. This preserves Claude Code's normal system prompt, project instructions, skills, work MCP configuration, and native web search rather than replacing them with a Pi approximation.

The runner passes configured Claude model/effort/permission options only when the role has them. It never passes Pi's `--tools`, model registry values, Herdr settings, or Pi guardrail relay environment to Claude. Claude owns its native tool names and capabilities; Eregion's role prompt and Pi's phase barriers still impose the workflow role boundary.

A startup capability probe locates `claude` on `PATH` (with an optional `CLAUDE_CODE_BIN` executable override), captures `claude --version`, and verifies the required print/stream/session/host-permission flags before a Claude-selected run begins. A missing, unsupported, unauthenticated, or failed probe stops before any phase starts and says how to select Pi or repair Claude Code. The implementation targets the locally verified Claude Code 2.1.310 protocol; version-sensitive stream framing is isolated in a protocol adapter and covered by fixtures.

### Session and event persistence

Extend `WorkflowState` compatibly with:

- `agentExecutors`: resolved role → `pi`/`claude` map;
- `claudeOptions`: resolved non-secret Claude settings per role;
- `agentSessions`: provider-specific session records, including Claude session ID, role, latest completed phase/turn, CLI version, and terminal state.

These fields are optional when reading old runs. A run that began with Pi sessions remains resumable as Pi; it is never silently migrated to Claude.

The Claude runner maps stream events into the current `ProgressEvent` types:

- assistant/partial output → `assistant` updates;
- tool-start/tool-result → `tool-start` / `tool-end` with native tool names;
- permission lifecycle → visible queued permission activity;
- process/stream failures → `stderr` / `failed`;
- terminal result → `completed` or `failed`.

It writes a redacted, size-bounded per-role event journal under the run directory for diagnosis. Event payloads that may contain work-document contents, secrets, or unbounded tool data are not copied wholesale into `state.json` or the human UI. The existing `activity.jsonl` remains the normal durable status source.

Claude's structured final result is normalized into JSON text in `AgentResult.output`, allowing the existing `requireHandoff()` and role validators to remain authoritative. The runner requests the existing phase handoff schema through Claude's structured-output facility and rejects a missing or invalid result; fallback prose is not treated as a successful barrier. Live prose remains available to the Pi widget without becoming the handoff authority.

Pi timeout, `/…-stop`, parent abort, or child failure terminates the active foreground Claude process using the existing graceful-then-forceful policy. Its persisted session ID is intentionally retained, permitting a later workflow resume to send the next corrective turn to the same Claude conversation.

`/…-cleanup` removes Eregion's local Claude event/bridge artifacts but does not attempt to delete Claude Code's user-level conversation. The state/report retains the session IDs and notes that the external transcript is managed by Claude Code.

## Pi-hosted Claude permission bridge

Claude phases use `--permission-prompts host`; no dangerous-permission flag is passed. The stream protocol adapter identifies Claude permission control requests, serializes them through one parent-session queue, and renders the request in Pi with workflow, phase, role, native tool, operation, and sanitized target/command details.

Before presenting a selector, the bridge applies the same path-sensitive guardrail policy used by Pi workflow children. This requires extracting the parent permission-selection and target-classification logic into a shared component; the existing Pi-child IPC relay remains in place for Pi sessions. Claude requests do not receive a relay socket because Claude already exposes a host control protocol.

A Pi decision is returned immediately using Claude's required control-response frame and applies only to that pending request. It cannot manufacture a Claude permission or weaken a Claude-side denial. Pi always denies (and marks the phase failed safely) when any of the following occurs:

- no Pi UI/permission handler is available;
- the parent is stopped, the bridge is disconnected, or the response cannot be correlated;
- request payload validation or target classification fails;
- the user rejects or the selector is dismissed/times out;
- the request asks for bypass-permissions behaviour.

The bridge records only redacted decision metadata, never approval tokens or sensitive request content. Permission requests from parallel Claude Builder/Tester phases are queued deterministically, matching current guardrail behaviour.

### PBR/DPBR reviewer boundary

A Claude Reviewer begins in read-only/plan permission mode—overriding its ordinary Claude role configuration—and can inspect the diff and run checks but cannot edit. If it returns a passing review handoff, Pi independently runs the required final-review quality profile. Only after that passes does Pi resume the **same** Claude Reviewer in a short `review-finalize` turn under manual bridge control, granting a narrowly scoped, visible approval for staging the reviewed paths and creating the required commit. Pi then verifies `HEAD` and the reported SHA as it does today.

This two-turn boundary keeps the commit in the Claude Reviewer phase, while Pi—not an instruction hoping for good manners—decides whether final quality has earned the commit permission. Pi-provider PBR behaviour remains unchanged unless separately refactored.

## Failure and resume rules

- An explicit Claude selection never falls back to Pi after process, authentication, protocol, permission, structured-output, or timeout failure. The run remains failed/aborted and resumable with clear diagnostics.
- A Pi selection never falls back to Claude.
- Per-role executor choices are stable after run creation. Resume uses persisted choices and session IDs.
- If Claude reports a different resumed session ID, Pi records the replacement only after validating the response correlation; otherwise it fails closed.
- Claude output that does not satisfy the existing phase handoff validation follows the current repair path where one exists (for example planner/test authoring recovery), not a provider-specific success path.
- Pi remains the only authority that marks a workflow completed. Claude's claim of completion is merely a candidate handoff.

## Testing and documentation

Add deterministic executable fixtures that imitate the required Claude CLI stream protocol; no automated test consumes a user subscription or reads personal Claude settings. Cover:

1. workflow parsing, merge, validation, role/default/one-run override precedence, and persisted resolution;
2. argument construction, agent-prompt delivery, first-turn session creation, resumed session invocation, cancellation, timeout, and cleanup semantics;
3. stream-to-progress translation, redaction/bounds, structured handoff conversion, malformed/unknown event handling, and strict failure behaviour;
4. bidirectional permission requests: rendered context, queue ordering, allow/deny response frames, rejected auto/bypass configuration, and every fail-closed condition;
5. mixed Pi/Claude PBT execution while preserving Builder/Tester barriers and Pi-owned quality checks;
6. Claude PBR two-turn read-only review/final-quality/finalize-commit sequencing;
7. status, inspect, report, and README/one-for-all documentation changes.

Before production use, run a manually initiated smoke test against the installed Claude Code version in a disposable repository. It must exercise a harmless tool event, a permission request/deny, a structured handoff, and `--resume`; its captured protocol frames become redacted fixture data. This is a compatibility test, not an automated authentication test.

## Acceptance criteria

- Existing workflows without executor configuration behave exactly as Pi-child workflows do today.
- A project can make all roles Claude, mix Claude and Pi roles, or override either arrangement for one command.
- Pi status UI and `activity.jsonl` show live Claude phase progress and permission waits.
- A Claude Builder repair and a stopped/resumed workflow reuse the role's persisted Claude session ID.
- Pi independently runs all configured quality checks and controls all workflow completion/iteration decisions.
- Permission requests appear in Pi, never use dangerous bypass mode, and fail closed if unanswerable.
- Claude receives its normal local work tools/documentation configuration; Pi does not replace it with a stripped session.
- PBR/DPBR Claude review cannot commit before Pi's final quality gate has passed.

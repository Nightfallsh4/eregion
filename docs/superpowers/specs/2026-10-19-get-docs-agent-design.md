# Get-Docs agent design

**Status:** Proposed — pending approval  
**Date:** 2026-10-19

## Intent

Add Get-Docs as a first-class, persistent workflow subagent. It supplies the Planner and Builder with current, authoritative documentation for external libraries, frameworks, and APIs before those agents make an uncertain design or implementation decision. It is not the existing optional `documentation` phase: that phase maintains product documentation after a successful workflow, while Get-Docs is an on-demand research handoff that runs during planning or building.

The outcome is a deterministic pause/resume sequence: Planner or Builder stops, requests narrowly scoped documentation, Get-Docs queries Context7 and writes organised project-local reference material, the orchestrator records the completed handoff, and the same requesting Pi session continues with the new document paths and summary.

## Goals

- Make Get-Docs a peer workflow role with its own prompt, model/effort configuration, persisted session, state/status entry, progress events, and, when Herdr is active, a separate visible tab.
- Require Planner and Builder to request Get-Docs whenever external-library/framework/API behaviour is uncertain, the current documentation is needed for accuracy, or the agent encounters an integration issue it cannot resolve from reliable project evidence.
- Require every request to include the dependency/API, precise topic, concrete problem, and why authoritative documentation is needed.
- Use Context7 only as the source for this agent’s external documentation retrieval.
- Store readable, topic-focused results below `docs/<normalised-library-name>/` and return every changed path to the requesting agent.
- Reuse one `get-docs.jsonl` session and one Herdr agent identity for all Get-Docs requests in a workflow run, regardless of whether the Planner or Builder called it and regardless of phase.
- Fail the requesting phase and therefore the workflow if Context7 cannot connect, cannot resolve the requested library, or cannot retrieve documentation sufficient for the request. No guessed substitute, web-search substitute, or silent continuation is permitted.
- Move Context7 ownership from the user-level Pi MCP file into EreGion, without placing credentials in the package or repository.

## Non-goals

- Replacing the final `documentation` subagent or changing its `--docs` behaviour.
- Creating an autonomous general web-research agent, package installer, code editor, or test runner.
- Fetching every dependency’s entire manual pre-emptively.
- Permitting Tester, Designer, or Reviewer to initiate Get-Docs requests in this change. They may read documentation already written by Get-Docs when their existing role rules allow it.
- Maintaining a shared Get-Docs session across separate workflow runs. Persistence is one run only; normal cleanup removes it.

## Context7 packaging and configuration

Pi packages cannot persist an `mcp.json` entry through `package.json`. EreGion will therefore register Context7 at extension-load time through a new collision-safe package extension module, using:

```ts
pi.registerMcpServer("context7", {
  url: "https://mcp.context7.com/mcp",
  headers: { Authorization: "Bearer ${CONTEXT7_API_KEY}" },
  exposure: "direct",
  description: "Resolve libraries and retrieve current official documentation for Get-Docs.",
});
```

The registration is recreated in every Pi session, including child workflow sessions. Context7 remains direct so the Get-Docs model can call its tools; the existing explicit `--tools` allowlists do not suppress MCP tools unless they explicitly name an MCP selector.

The implementation will remove only the `context7` entry from `~/.pi/agent/mcp.json`, preserving unrelated user MCP servers and leaving an empty `mcpServers` object if it was the only entry. A file-defined MCP server takes precedence over an extension registration, so removal prevents the global configuration from shadowing the package-owned server. The package contains the `${CONTEXT7_API_KEY}` reference only; it never stores a token. Installation/setup documentation will state that callers must export `CONTEXT7_API_KEY` before starting Pi and use `pi mcp list` or `/mcp` to confirm a connected Context7 server.

If the environment variable is absent, as it is in the inspected development shell, Pi reports Context7 as disconnected. A Get-Docs handoff must treat that as an explicit retrieval failure and the orchestrator must halt the originating phase rather than allowing speculative planning or implementation.

## Contracts

### Planner/Builder request protocol

Before writing a final plan/build handoff, the Planner or Builder first checks relevant existing project documentation. When authoritative current information is still required, it writes **only** the following fenced JSON request and stops; it does not write a partial plan, modify implementation files, or continue analysis beyond the request.

```json
{
  "type": "get_docs_request",
  "phase": "plan",
  "requestId": "plan-react-router-loader-1",
  "library": "react-router",
  "topic": "loader return values and error boundaries in v7",
  "problem": "The route data plan depends on whether loader failures are thrown or returned.",
  "why": "The Builder acceptance criteria and error-state test cases would be wrong without the documented behaviour.",
  "knownVersion": "7.x"
}
```

Required fields are `type`, `phase` (`plan` or `build`), stable `requestId`, `library`, `topic`, `problem`, and `why`. `knownVersion` is optional and is included when repository evidence identifies a version. `requestId` must be unique within the calling phase session so repeated requests remain distinguishable in state and the Get-Docs history.

Planner prompts will state this rule for initial, clarification-resume, and recovery turns. Builder prompts will state it for initial work, focused `/b` work, PBR/DPBR TDD work, review/test issue fixes, lint repairs, and completion-related turns where more work is still required. The prompts will explicitly prohibit using existing model memory or an unverified web result as a substitute when this trigger applies.

### Get-Docs completion protocol

The new `agents/get-docs.md` prompt grants only repository inspection, `docs/` writes, and Context7 MCP use. It instructs the agent to:

1. inspect existing `docs/<library>/` material and the exact request;
2. resolve the library in Context7 and retrieve focused current documentation for the requested topic;
3. verify the returned material addresses the stated problem; and
4. create or update only documentation files under the request’s normalised directory.

Each library directory will contain a small `README.md` index and focused, slugged topic pages. A page includes: library/version identity when Context7 provides it; the requested scope; the behaviour/constraints relevant to the problem; concise API signatures or examples where provided; source/library identifiers; retrieval date; and clear limitations or unanswered details. It will not dump raw MCP output or invent facts. Existing topic pages are updated rather than duplicated, and the index links to them.

The completion handoff is validated rather than accepted as generic prose:

```json
{
  "phase": "get-docs",
  "iteration": 1,
  "status": "pass",
  "requestId": "plan-react-router-loader-1",
  "requesterPhase": "plan",
  "library": "react-router",
  "topic": "loader return values and error boundaries in v7",
  "summary": "Retrieved Context7 guidance on v7 loader errors and documented it.",
  "artifacts": [
    { "path": "docs/react-router/README.md", "description": "React Router documentation index", "action": "modified" },
    { "path": "docs/react-router/loaders-and-error-boundaries.md", "description": "Context7-derived loader/error-boundary guidance", "action": "created" }
  ],
  "decisions": [
    { "decision": "Document thrown loader errors separately from returned data", "rationale": "Context7 documents distinct error-boundary handling." }
  ],
  "sources": ["Context7 library ID /websites/reactrouter_com"]
}
```

The normalised contract adds `get-docs` to phase types and captures request/return fields while retaining ordinary artifact and decision fields. A `status: "fail"` handoff may explain a Context7 failure, but validation rejects it as a completion. A passing handoff must match the active request ID, requester phase, library/topic, and include at least one safe `docs/<normalised-library>/` artifact. This prevents an unrelated documentation write from unblocking a phase.

## Orchestration and resumption

A reusable `get-docs` orchestration helper will own request parsing, dispatch, validation, state updates, and caller continuation. It receives the requester role/phase, request object, original run state, model/effort resolution, signal, and a callback that runs the caller’s persistent session. Its sequence is:

1. Run Planner or Builder normally.
2. Check its final output before looking for ordinary clarification or phase handoffs. If it is a valid `get_docs_request`, mark that caller paused and persist the request in state/progress.
3. Run Get-Docs in `get-docs.jsonl` with the request payload. It has the stable agent key `get-docs`, role `getDocs`, phase `get-docs`, and tab label `<workflow> get-docs`.
4. Validate the Get-Docs completion, append it to `state.handoffs`, update the Get-Docs status, and persist immediately.
5. Re-prompt the original Planner or Builder session with a compact return task containing the request ID, documentation handoff summary, and exact created/updated paths. The prompt orders it to read those paths and then resume its interrupted work.
6. Repeat this loop until the caller emits its expected ordinary clarification or phase-completion handoff. Multiple requests from the same caller and requests from both phases therefore use the same Get-Docs session but have separate durable handoffs.

The helper will be used by all Planner and Builder dispatch paths: PBT/DPBT planning and build/fix turns, PBR/DPBR planning and Builder-owned TDD/fix turns, and `/b` initial and quality-repair Builder turns. In PBT/DPBT’s parallel initial Build/Test-authoring stage, a Builder Get-Docs request pauses only Builder work; independently authored tests may finish, but verification cannot begin until the Builder’s resumed completed handoff reaches the existing barrier.

The helper does not treat a `get_docs_request` as a valid plan or build handoff. Unexpected requests from any other role are a protocol error. Context7/server/tool errors, malformed requests, malformed completions, failed completions, wrong request correlation, a missing artifact, or an out-of-scope artifact fail the phase with an actionable reason. They do not invoke a retry model turn that might manufacture an answer.

## Persistent-agent and Herdr behaviour

`SubagentRole`, configured model/effort parsing, environment override resolution, workflow JSON presets, state model/effort summaries, cleanup resource lists, and UI rendering will add `getDocs` with a default high reasoning effort. Workflow preset models may pin `getDocs`; otherwise the existing role/default fallback applies. The role-specific environment variables are `PBT_FLOW_MODEL_GET_DOCS` and `PBT_FLOW_EFFORT_GET_DOCS`.

The first request creates `get-docs.jsonl`; later requests reuse it. When Herdr is enabled, the runner creates one detached `get-docs` tab, starts one Pi session in it, and reuses that Herdr agent/tab on subsequent requests. Tab status follows the existing running/success/failure convention. Cleanup removes `get-docs.jsonl` and discovers/closes `get-docs` agent names and labels alongside all existing workflow subagents.

State will maintain Get-Docs as an ordinary agent status and will record an ordered request history (request, caller, completion handoff reference, and timestamps). The workflow UI and final report will show active/completed documentation fetches separately from optional final Docs-agent maintenance, avoiding the current ambiguous word “documentation.”

## Files expected to change

- `extensions/eregion/global/context7-mcp.ts` — package-owned Context7 registration/configuration.
- `extensions/eregion/index.ts` — load the Context7 registration.
- `agents/get-docs.md` — focused Context7-only documentation steward prompt and handoff schema.
- `agents/planner-simple.md`, `agents/planner-interactive.md`, `agents/builder.md` — mandatory request trigger and pause protocol.
- `extensions/eregion/one-for-all/get-docs.ts` — request parser/validator and reusable dispatch/resume helper.
- `extensions/eregion/one-for-all/types.ts`, `handoffs.ts`, `prompts.ts` — protocol types, strict validation, and compact resume/fetch prompts.
- `extensions/eregion/one-for-all/subagent.ts`, `workflows.ts`, all bundled `workflows/*.json` — `getDocs` role, model/effort configuration, and workflow visibility.
- `extensions/eregion/one-for-all/orchestrator.ts`, `review-orchestrator.ts`, `build-orchestrator.ts` — route every Planner/Builder turn through the request/pause/resume helper.
- `extensions/eregion/one-for-all/ui.ts`, `report.ts`, `cleanup.ts` — state display, reports, sessions, and Herdr cleanup parity.
- `README.md` — distinguish Get-Docs from the final Docs agent and document `CONTEXT7_API_KEY`/connection verification.
- `~/.pi/agent/mcp.json` — remove its `context7` entry while preserving unrelated servers (machine-local configuration, not committed).
- Focused `tests/*.test.ts` files — protocol, prompt, role/configuration, cleanup, Context7 registration, and orchestration pause/resume coverage.

## Verification

Tests will first define the desired protocol and fail before implementation:

- valid and malformed `get_docs_request` parsing, including required fields and planner/builder-only phases;
- passing/failing Get-Docs handoff validation, request correlation, and rejection of artifacts outside the normalised library directory;
- planner/builder prompts requiring the pause protocol and Get-Docs prompt requiring Context7-only retrieval plus `docs/<library>/` scope;
- Context7 package registration shape, direct exposure, and `${CONTEXT7_API_KEY}` interpolation without a literal secret;
- `getDocs` model/effort role resolution, workflow JSON parsing, and `PBT_FLOW_MODEL_GET_DOCS` override;
- session/Herdr cleanup recognition for `get-docs.jsonl`, agent names, and labels;
- mock-driven orchestration cases proving a Planner/Builder request runs Get-Docs, stores the handoff, returns exact paths to the original persistent session, supports multiple sequential requests, and fails closed when retrieval fails.

After implementation, run the repository’s full Node test suite using its established command, run a clean `pi mcp list` with `CONTEXT7_API_KEY` set to confirm Context7 connects from the package registration, and run the documented offline package smoke test. A manual Herdr smoke test will verify exactly one Get-Docs tab/session is reused across a Planner request followed by a Builder request in the same workflow.

## Builder decisions

- Existing cached project documentation is read before a request, but it does not excuse a request when the caller needs current authoritative behaviour or has unresolved uncertainty; the Planner/Builder trigger remains strict.
- The implementation may choose exact filenames and small internal helper boundaries, but must preserve the contracts, fail-closed behaviour, session identity, and scoped-write rules in this design.
- The existing final Docs agent remains named `documentation`; `getDocs` is intentionally a distinct internal role to avoid conflating on-demand dependency research with project-documentation maintenance.

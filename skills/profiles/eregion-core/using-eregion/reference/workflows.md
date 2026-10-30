# Eregion workflows

## Choose the smallest appropriate workflow

| Need | Command | Lifecycle |
| --- | --- | --- |
| Clear multi-step feature with independent test authoring | `/pbt <request>` | Plan → parallel Build/Test authoring → Verify → one-issue fix loop |
| Same, but user questions are material | `/pbt --interactive <request>` | PBT with Planner clarification rounds |
| User-facing work needing mockup approval first | `/dpbt <request>` | Design preview/approval → PBT |
| Same, with design questions | `/dpbt --interactive <request>` | Design clarification → preview/approval → PBT |
| Feature requiring Builder-owned TDD and final review commit | `/pbr <request>` | Plan → Builder TDD → read-only Review/fix loop → Reviewer commit |
| Design-first variant of PBR | `/dpbr [--interactive] <request>` | Design preview/approval → PBR |
| Focused, direct change | `/b <request>` | Persistent Builder → required-quality repair loop |
| Maintain a target project’s documentation | `/doc` | Visible current-session docs pass; only `docs/` may change |

`/flow <workflow-id> <request>` is the generic entrypoint; `/flows` lists the
catalog. Add `--docs` to `/pbt`, `/dpbt`, or `/b` for an isolated final Docs
agent after all required quality gates pass. `--doc` remains a compatibility
alias. Use the `pbt_*` flow tools only when programmatic control is required.

## Before starting

Workflows run against the **target project**, not this package. That project
must have `.pi/quality.json`, with a non-empty `required` list naming commands
in its `commands` map. Run `/pbt-lint-setup` once to inspect/configure it, or
`/pbt-lint-setup --force` to replace it. The orchestrator, not an agent’s
claim, executes every required command at each barrier.

Use a workflow only after the requested scope is sufficiently clear. The
simple planners infer repository-answerable facts; interactive PBT asks only
material unresolved questions. DPBT/DPBR require explicit user approval of an
isolated static design preview before planning starts.

## Non-negotiable role boundaries

- **PBT/DPBT:** Planner writes separate Builder and Tester plans. Builder does
  not alter or run tests during initial build; Tester authors tests in parallel
  and verifies only after the Builder-complete barrier.
- **PBR/DPBR:** Builder owns TDD, writes/updates tests, and never commits.
  Reviewer stays plan-only, checks the diff, acceptance criteria, coverage, and
  every quality command; it makes the final narrow stage-and-commit only on
  approval.
- **Just-build:** deliberately skips plan/design/separate Tester phases; it is
  not permission to skip the target project’s required quality profile.
- **Docs phase:** runs only after passing gates and is restricted to `docs/`.

The persistent Builder and Tester receive compact deltas on later turns rather
than the full request and history. In PBT/DPBT every non-environment issue is
serialized through the Builder one at a time; the Tester re-verifies only after
the completed Builder barrier.

## Controls and artifacts

Use matching `-status`, `-inspect`, `-resume`, `-stop`, and `-cleanup` commands
for the workflow family (for example `/pbt-status`, `/b-resume`). `--reset-iteration`
starts a new repair budget while preserving history. Cleanup closes sessions and
Herdr tabs but preserves state, progress, and completed plans for inspection.

A run records `state.json`, `activity.jsonl`, role session JSONL files, and
plans under `acache/workflow-runs/<run-id>/`. In a Herdr parent pane, child
roles use detached visible tabs by default; set `PBT_FLOW_HERDR=off` to force
headless children.

## Models and effort

Presets in `workflows/*.json` can pin `models` and `efforts` by role. Resolution
is role-specific environment variable → workflow role value → workflow default
→ legacy environment variable → durable Pi default → first authenticated model.
The equivalent model variables are `PBT_FLOW_MODEL_<ROLE>` and
`PBT_FLOW_MODEL`; effort variables use `PBT_FLOW_EFFORT_<ROLE>` and
`PBT_FLOW_EFFORT`. Read `extensions/eregion/one-for-all/subagent.ts` before
changing precedence or child-process behaviour.

## Claude Code execution

Roles run on Pi by default; existing workflows are unchanged. A workflow JSON
`execution` block (`default`, `designer`, `planner`, `builder`, `tester`,
`reviewer`, `documentation`, `getDocs`: `pi` or `claude`) plus a `claude` block
(`model`, `effort`, `permissionMode`) selects Claude Code per role; `models` and
`efforts` stay Pi-only. For one new run use `--pc` (short for `--provider claude`), `--provider pi|claude`, and
`--provider-<role>` (designer, planner, builder, tester, reviewer,
documentation, get-docs) on `/pbt`, `/dpbt`, `/pbr`, `/dpbr`, `/b`, or `/flow`;
`pbt_start` takes `provider` and `provider<Role>`. Claude turns are foreground,
keep a durable session ID resumed with `--resume`, never use bypass permissions,
and fail closed when a Pi-bridged permission cannot be answered. Recognised
Claude operations inside the project are automatically approved; external access
prompts through the same guardrails with once, session, project, global, reject,
and reject-and-stop choices. The Claude Reviewer’s final local commit remains a
dedicated visible approval in its second `review-finalize` turn after Pi's final
quality gate passes. Cleanup cannot delete Claude's own transcript. Full detail:
`extensions/eregion/one-for-all/docs.md`.

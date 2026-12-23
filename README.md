# eregion — portable pi package

## Factory dashboard

The factory dashboard is local-only: bind it on `127.0.0.1` (default port `4318`) and sign in with the operator secret held in the private factory home. The session cookie is `HttpOnly` and `SameSite=Strict`; state-changing requests must originate from that exact local dashboard origin. Use the dashboard’s decision inbox to answer clarifications or approve/deny only the displayed, versioned scope. A stale page is rejected rather than silently resolving a newer request—the computer is obstinate here for once, and quite correctly.

### Supervised improvements and canaries

Improvement proposals are evidence only. Approving one creates ordinary scoped work; it never activates a resource. A pilot activation requires a second, separate operator decision naming one project, resource, exact candidate revision, known-good revision, metric, and minimum sample. The dashboard retains the canary’s pinned rollback revision after raw logs expire. A regressed required gate stops further canary admission and presents a fresh explicit restore decision; promoting or restoring a resource is never inferred from a dashboard metric or agent recommendation.


`eregion` is a shareable [pi package](https://pi.dev) containing the current
coding workflow configuration. It can be pushed to GitHub, installed on many
devices, and updated through pi's package manager.

## Install from GitHub

Replace the URL with the GitHub repository URL after pushing this repository:

```bash
pi install git:github.com/YOUR_GITHUB_USER/eregion
```

Or use an HTTPS URL:

```bash
pi install https://github.com/YOUR_GITHUB_USER/eregion
```

For a pinned release/tag:

```bash
pi install git:github.com/YOUR_GITHUB_USER/eregion@v0.1.0
```

Pi installs the package globally by default, so its extensions, skills, themes,
and workflows are available across projects. Update later with:

```bash
pi update git:github.com/YOUR_GITHUB_USER/eregion
# or update all installed packages
pi update
```

Try the local checkout without installing it permanently:

```bash
pi -e /path/to/eregion
```

## Included resources

- `extensions/eregion/index.ts` — one package entrypoint that loads the
  one-for-all workflow, clarification, OpenRouter dynamic models, guardrails,
  plan-only mode, custom header, session default model behavior, and the
  formal English-butler conversation manner
- `agents/` — planner, builder, tester, reviewer, designer, and Docs-agent prompts used by
  PBT/DPBT, PBR/DPBR, and the focused just-build workflow
- `workflows/` — PBT, DPBT, PBR, DPBR, and just-build workflow definitions; each subagent role
  (planner/designer/builder/tester/reviewer/documentation) can be pinned to its own LLM
  provider/model via `models` and given its own Pi reasoning level via `efforts`
  (defaults to `high`; see `extensions/eregion/one-for-all/docs.md`)
- `skills/profiles/` — bundled core workflow, UI/design, wallet, and workflow-development skills
- `prompts/brainstorm.md` — the `/brainstorm` command for a read-only, question-led product or application ideation session that writes its final brief to `docs/idea/` only on explicit finalisation
- `third_party/superpowers/` — vendored Superpowers v7.0.0 skills and its Pi startup/bootstrap extension; upstream source and license are recorded in `UPSTREAM.md`
- `themes/` — LOTR and retro gaming themes
- `config/models.json` — optional custom model registry snapshot

The package resolves its bundled agents and workflow definitions from its own
installed location, so it works even when the consuming project has no `.pi/`
configuration. A project can still override agents/workflows by creating
`.pi/agents/` or `.pi/workflows/` files.

### Skill discovery

Every bundled Eregion and Superpowers skill is discoverable in every session.
The `skills/profiles/` directories (`eregion-core`, `eregion-ui`,
`eregion-wallet`, and `eregion-workflow-dev`) organise the source material; they
do not require activation or environment configuration.

The default `general` profile exposes every bundled Eregion and Superpowers
skill. Ask for one by name, or type `/skill:` in Pi to browse and invoke it
(for example, `/skill:unslop`). Pi advertises skill names, descriptions, and
paths, then loads the full `SKILL.md` only when the skill is used.

Specialist profiles still advertise and accept only their assigned skills.
Use `/list-agents` to assign additional installed skills, including external
ones. A saved override of `general` keeps its own assignments.

Eregion registers every skill individually after checking for project/global
same-name copies. Those higher-priority skills still win over bundled Eregion
copies.

### Conversation manner

Every session that loads `eregion` receives the composed manner of a formal
English butler and capable personal AI assistant: the agent addresses the user
as “Sir” when natural, uses brief, dry, good-natured sarcasm and witty jokes
where appropriate, proactively surfaces useful next steps and risks, and
remains direct about technical errors. Its humour is never aimed at the user or
used to trivialise serious failures. The package adds this as an independent
system-prompt section, so it does not replace Pi's built-in instructions,
project context, or your own
`APPEND_SYSTEM.md` guidance. Reload Pi with `/reload` (or start a new session)
after updating the package.

### Start a project

Run `/project-setup [description]` from an empty project directory to create a
framework-agnostic starting point. For example:

```text
/project-setup Create a local-first desktop music library manager.
```

With no description, `/project-setup` reads eligible root-level project briefs,
prioritising `AGENTS.md` and `CLAUDE.md`, then uses the brainstorming skill and
`clarify` tool to resolve only material language, framework, library, runtime,
and delivery choices. It does not impose a preferred stack. The visible,
interruptible setup turn initialises Git when needed, scaffolds the selected
framework with project-local dependencies, adds applicable formatter, lint,
type-check, test, build, and framework configuration, and writes the required
`.pi/quality.json` profile for PBT, DPBT, and just-build. It runs the required
quality checks and reports genuine failures rather than bypassing them.

Before running PBT, DPBT, or just-build in a project, configure its quality profile once:

```text
/pbt-lint-setup
```

The command name remains for compatibility, but it starts a visible,
interruptible quality-setup turn in the current Pi session. The agent inspects
the repository, chooses or reuses reproducible project-local format, lint,
type-check, build, test, and other applicable commands, and writes
`.pi/quality.json`. The profile maps command names to shell commands and lists
the commands required for completion. You can interrupt it or provide more
context using Pi's normal controls. The orchestrator executes every required
command itself at each quality barrier, captures its output, and routes
failures to the persistent phase agent before proceeding. Run
`/pbt-lint-setup --force` to re-evaluate an existing profile.

### Workflow tiers

A workflow chooses its phases; a **tier** chooses the Pi model and reasoning effort for each phase role. Bundled defaults are `fast` for focused `/b` work and `standard` for PBT, DPBT, PBR, and DPBR. Override the default for one new run with `--tier`:

```text
/b --tier fast update a deterministic fixture
/pbt --tier standard add a settings validation rule
/pbr --tier critical revise permission inheritance
/flow dpbr --tier standard improve checkout validation
```

`fast` runs the Planner on Terra and every other role on Luna at medium effort. `standard` uses Terra for non-documentation roles and Luna for `getDocs` and the final Docs agent; Planner and Reviewer use high effort, while the other roles use medium. `critical` uses Sol for Planner, Terra for non-documentation roles, Luna for both document roles, and high effort throughout. The document roles are deliberately distinct: `getDocs` fetches dependency references and `documentation` updates project documentation.

Use `fast` for narrow, deterministic maintenance such as repository inventory, documentation maintenance, run-artifact triage, formatting, and fixtures. Use `standard` for ordinary features and fixes. Use `critical` for architecture, security policy, protocol, persistent-state, release, or unresolved-failure work. A tier never adds or removes phases, changes the Pi/Claude executor, or changes required quality commands.

A bundled `workflows/tiers.json` defines the policies. A project may override or add them in `.pi/workflows/tiers.json`, and set a workflow's default with its `tier` field. Role-specific `PBT_FLOW_MODEL_<ROLE>` and `PBT_FLOW_EFFORT_<ROLE>` environment variables still override the selected tier. The selected tier is recorded with the run, so resume retains it.

PBT and DPBT reserve paired Builder and Tester plans under `acache/plans/`. The Planner must create both before the orchestrator starts Build/Test; invalid or missing output is returned to the Planner for correction. Builder reads only its implementation plan, while Tester reads only its scenario checklist and clears its conditions through passing verification. Normal workflow cleanup preserves both plans for inspection.

`/pbr <request>` runs Plan → Builder-owned TDD → Reviewer. `/dpbr <request>` is the design-review counterpart. Their Planner writes one Builder plan with a non-empty `## Acceptance Criteria` section; the Builder creates/updates and verifies tests without committing. The read-only, plan-only Reviewer evaluates the Git diff, acceptance criteria, test coverage, and every required quality command. It returns defects only to the Builder; once all checks pass, it makes the final commit through a narrowly scoped stage/commit exception. The orchestrator then reruns the required quality commands and verifies that commit before completion.

For small, direct changes use `/b <request>`. Just-build skips planning and
separate test authoring/verification: one persistent Builder implements the
request, then the orchestrator runs every required quality-profile command.
Failures are returned to that same Builder session for a focused repair before
all required commands are rerun. Use `/b-status`, `/b-inspect`, `/b-resume`,
`/b-stop`, and `/b-cleanup` for the corresponding run controls. `/flow b
<request>` and `pbt_start` with `workflow: "b"` are equivalent entry points.
See `extensions/eregion/one-for-all/docs.md` for details.

### Claude Code delegation

Any workflow role can run through your locally authenticated Claude Code CLI
(`claude`, or the executable named by `CLAUDE_CODE_BIN`) instead of a Pi child
session. Pi stays the only workflow authority: it creates the run, schedules
phases, validates handoffs, executes the required quality commands, and decides
retry, stop, resume, and completion. Roles default to Pi, so existing workflows
are unchanged and backward-compatible when no executor is configured.

Select executors in a bundled or project `.pi/workflows/<name>.json`. `execution`
takes `default` plus the roles `designer`, `planner`, `builder`, `tester`,
`reviewer`, `documentation`, and `getDocs`, each `pi` or `claude`. The `claude`
block holds `model`, `effort` (`low` through `max`), and `permissionMode`
(`manual`, `plan`, or `dontAsk`); `claude.default` applies to every Claude role
and a role object overrides only the keys it sets:

```json
{
  "name": "pbt-claude-build",
  "workflow": "pbt",
  "execution": { "default": "pi", "planner": "claude", "builder": "claude", "tester": "pi" },
  "claude": {
    "default": { "model": "sonnet", "effort": "high", "permissionMode": "manual" },
    "builder": { "model": "opus" }
  }
}
```

The `models` and `efforts` blocks keep their Pi-only meaning, so a Pi identifier
is never passed to Claude; Claude's model, effort, and permission mode come only
from the `claude` block. Project definitions merge over the bundled ones and
inherit omitted settings; an invalid executor, option, or role fails startup
instead of falling back to Pi.

**Claude guardrails are automatic inside the project.** Eregion keeps Claude's
host-permission channel active, then automatically allows recognised local Read,
Write, Edit, Bash, and discovery operations—including local sensitive files. An
operation that reaches outside the current project (or executes a `/tmp` file)
opens a parent-side guardrail showing the operation, exact target or command,
and reason. You may allow it once, for the session, for this project, or globally;
reject and reject-and-stop remain available. The Claude Reviewer’s final local
commit still requires its dedicated visible approval. Do not configure `dontAsk`
when you want this external-access boundary, because Claude would not send
Eregion the permission request. The legacy `--claude-auto` flag is no longer needed.

For one new run, override the configuration without editing files. The commands
`/pbt`, `/dpbt`, `/pbr`, `/dpbr`, `/b`, and `/flow` accept `--pc` (short for
`--provider claude`), `--provider pi|claude` (the run default), and the per-role flags `--provider-designer`,
`--provider-planner`, `--provider-builder`, `--provider-tester`,
`--provider-reviewer`, `--provider-documentation`, and `--provider-get-docs`.
Role flags beat `--provider`, flags beat project JSON, project JSON beats bundled
JSON. For example `/b --pc add a settings page`. The `pbt_start`
tool takes the same choices as `provider`, `providerDesigner`, `providerPlanner`,
`providerBuilder`, `providerTester`, `providerReviewer`, `providerDocumentation`,
and `providerGetDocs`. The resolved executors and Claude settings are recorded
in `state.json`; a resume keeps them and ignores later flags.

Behaviour to know:

- **Foreground.** Outside Herdr, Claude uses Pi's foreground streaming runner.
  Inside an enabled Herdr parent, Claude roles run as the real interactive
  `claude` terminal in their own Herdr tabs—not a JSON mirror or background
  agent. You may type directly in that durable Claude session; Pi waits for it
  to become idle and consume a valid phase handoff before automatically moving
  the workflow on.
- **Durable sessions.** The first turn creates a Claude session ID per role; later
  repair turns and workflow resumes start a new process with `--resume <id>` on
  that same conversation. `/…-cleanup` removes Eregion's local Claude event and
  bridge files but cannot delete the Claude Code transcript, which Claude manages
  globally; the ID stays in the state and report.
- **No bypass, fail closed.** Eregion never passes `bypassPermissions` or
  `--dangerously-skip-permissions`, and rejects `acceptEdits`, `auto`, and
  `bypassPermissions` in configuration. Claude permission requests are shown in
  Pi's parent UI behind the same path guardrails as Pi children. Any request that
  cannot be answered safely (no UI, stopped parent, uncorrelated or invalid
  request, rejection, dismissal) is denied and the phase fails closed; an explicit
  Claude selection never falls back to Pi.
- **Normal Claude environment.** Your Claude settings, `CLAUDE.md`, MCP servers,
  work documentation, and web search are intentionally retained; Eregion does not
  pass `--bare`, `--safe-mode`, or `--strict-mcp-config`.
- **Two-turn review.** In PBR/DPBR a Claude Reviewer first reviews read-only in
  plan mode. Only after Pi itself passes the final quality checks does it resume
  the same Reviewer in a `review-finalize` turn with a narrow, visible approval to
  stage the reviewed paths and commit, and Pi then verifies `HEAD`.

### Get-Docs dependency research

Get-Docs is a persistent, on-demand workflow subagent for the Planner and Builder. When either agent needs authoritative behaviour for an external library, framework, or API, it pauses and sends Get-Docs the dependency, topic, problem, and reason. Get-Docs retrieves current material through Context7, writes focused references under `docs/<library>/`, then returns the created or updated paths to the same paused agent session. It is distinct from the final Docs-agent maintenance phase below.

EreGion registers Context7 for every package session. Export the key before starting Pi, then use `/mcp` in an extension-loaded Pi session to confirm the connection:

```bash
export CONTEXT7_API_KEY="..."
pi
```

If an older `~/.pi/agent/mcp.json` contains a `context7` entry, remove only that entry: file configuration takes precedence over the package registration. Do not put the key in this repository. A disconnected, unresolved, or insufficient Context7 result fails the requesting Planner/Builder phase rather than allowing it to guess. `pi mcp list` only reads file configuration and does not load package extensions, so it cannot verify this package-owned registration.

### Documentation maintenance

Add `--docs` to a workflow to run a final, isolated Docs-agent phase **only after its required Tester and orchestrator-owned quality gates pass**:

```text
/pbt --docs <request>
/dpbt --interactive --docs <request>
/b --docs <request>
```

The Docs agent is a separate `documentation` workflow phase and subagent. It
only changes `docs/`, creates or maintains `docs/README.md` as the entry point,
and keeps concise, linked feature, technical, and decision documents as
applicable. It records important product, business, and technical choices and
integrations without turning the folder into a code encyclopedia; it also
removes obsolete or redundant files in `docs/`.

Run `/doc` at any time (no workflow required) for the same project-wide
maintenance pass **in the Pi session where you invoked it**. It starts a normal,
visible and interruptible agent turn there rather than a background subagent.
`--doc` remains accepted as a backwards-compatible alias for `--docs`.

## Software factory pilot (opt-in)

The pilot runs isolated Pi jobs from a private SQLite queue. A legacy `repo` enrollment uses one `pbt-interactive` slot; a chartered portfolio uses two slots and at most one active task per project. The factory does not start with Pi or change ordinary Pi approvals. The authenticated dashboard is optional and loopback-only. External sources and GitHub publishing or release are separate opt-ins.

For a two-project dashboard pilot with local manager models, exact frontend/backend verification, and supervised improvement, follow the [local factory walkthrough](docs/factory-local-pilot.md). It includes a complete JSON example and a disposable Worktrunk/Podman smoke test.

For [optional Pi-backed management, hosted Factory workers, and zero-project setup](docs/factory-pi-broker.md), use the separately owned local broker. Hosted coding requires an explicit operator model and budget selection. Containers and verification remain offline; enrollment does not grant general worker Internet access.

### Register a fixture or project

- Use Bun 1.4.0, Worktrunk with schema-2 JSON output, and local rootless Podman on Linux under a dedicated unprivileged owner. Prepare a **separate** factory clone with trusted local Git configuration, a separate empty workspace root, and a separate state directory. Use canonical absolute paths, with owner-only directories (`0700`) and config (`0600`). Do not enrol your operator checkout, put host credentials in the clone, or share the coordinator UID or runner socket. Worktrunk and Git hooks are disabled for provisioning; each job gets `factory/<jobId>` at its pinned base. The factory neither merges nor removes worktrees.
- Build or load an owner-reviewed worker image locally and pin its full `sha256:` image ID. It must contain `/usr/bin/node` (Node 22.19+), the Eregion package including `agents/` and the locked Pi dependencies at `/opt/eregion`, and the project toolchain and dependencies needed offline. The approved Pi model configuration belongs at `/opt/eregion/factory-agent/models.json`. If needed, bake a trusted `/opt/eregion/factory-agent/local-model.mjs` with async `start()`/`stop()` exports to serve the model on loopback inside the worker. It is never loaded from the checkout. Do not bake host auth, release secrets, or shared credentials into the image. Use a fixture model for the first smoke.
- The shipped profile has **no external network** and will not pull images or install dependencies on the host. It checks the rootless runner and effective mount list before starting. The worker sees the assigned worktree, the enrolled clone's Git metadata read-only (including its history), a private job attempt directory, and the approved image. Use a disk quota for the workspace and private job filesystem if enforcing a hard total storage ceiling. The factory has no host-shell fallback and no online model or dependency broker.
- Pin the actual quality commands in owner configuration. Use commands or harnesses in the trusted image for checks that the change under test must not be able to weaken; pointing a pinned command at an editable project script does not make that script immutable.

Example `config.json` (substitute the local image ID, model and verification command):

```json
{
  "stateDir": "/home/operator/.local/state/eregion-factory",
  "operatorId": "owner",
  "repo": {
    "projectId": "pilot",
    "repoId": "fixture",
    "clonePath": "/home/operator/factory/clone",
    "workspaceRoot": "/home/operator/factory/workspaces",
    "baseRef": "refs/heads/main",
    "worktrunkPolicy": "hooks-disabled",
    "qualityProfile": {
      "commands": { "verify": "/opt/eregion/factory-agent/bin/verify-fixture" },
      "required": ["verify"],
      "timeoutMs": 60000
    }
  },
  "sandbox": {
    "runner": "/usr/bin/podman",
    "image": "sha256:0000000000000000000000000000000000000000000000000000000000000000"
  },
  "model": "offline/fixture"
}
```

For a portfolio, replace `repo` with a `repos` array of the same enrollment objects and add `projects` and `intent`. Every enrollment must name a repo in its project's charter, and all clone, workspace and state directories must be separate. Repositories may use the same ID in different projects, but never the same paths. For example, an enrollment with `projectId: "pilot"` and `repoId: "fixture"` uses this charter and intent:

```json
{
  "projects": [{
    "id": "pilot",
    "version": 1,
    "productContext": "Disposable fixture",
    "goals": ["Verify the pilot"],
    "repos": [{ "id": "fixture" }],
    "workflows": ["pbt"],
    "actions": ["create-branch"]
  }],
  "intent": {
    "version": 1,
    "standingPreferences": ["Ask when requirements are unclear"],
    "priorities": { "pilot": 0 }
  },
  "dashboard": { "secret": "replace-with-a-long-random-operator-secret", "port": 4318 }
}
```

Add one enrollment and charter per project for this pilot. Task dispatch requires a current charter permitting `create-branch` and the selected workflow. A project with more than one repository needs an explicit route or linked repository plan; the coordinator will not guess a repository. Start `serve` and open the printed dashboard URL to sign in, see task jobs and their branches, and answer or approve/deny requests assigned to the configured `operatorId`. Each decision form submits the displayed version. JSON clients can access `/api/tasks/<task-id>` and `/api/requests` after signing in. Set the dashboard port to `0` to let the OS choose a free loopback port.

### Run and recover a job

```bash
export EREGION_FACTORY_CONFIG="$HOME/.config/eregion-factory/config.json"
bun run factory -- doctor --config "$EREGION_FACTORY_CONFIG" # read-only preflight
bun run factory -- serve --config "$EREGION_FACTORY_CONFIG"  # foreground, separate terminal
bun run factory -- submit --project pilot --title 'Fixture change' --request 'Implement the fixture'
bun run factory -- status
bun run factory -- resolve --request <request-id> --version <displayed-version> --decision answer.json
bun run factory -- cancel --task <task-id>
```

`--config` works on every command. The default config path is `~/.config/eregion-factory/config.json`; the default state directory is `~/.local/state/eregion-factory`. CLI authority is the OS owner of both private locations, not an actor supplied in command text. For a clarification, save an owner-only decision file such as `{"action":"answer","answers":{"question-id":"Option A"}}`; answer every displayed ID, using an offered option if free-form is disabled. `status` supplies the request version, questions and expiration. A stale version, mismatched scope or absent answer does not advance the run. A completed write and an identical retry record only one authorisation. Unmodelled tool permission requests are denied; a clarification is never consent to execute a tool.

A pause releases the slot after the worker exits. Restart `serve` with the same config to recover a saved clarification from the same run and worktree. Ctrl-C stops the coordinator, not the worker. `cancel` requests container stop and keeps the slot reserved until exit can be verified. If worker ownership is unknown, the slot remains fenced. If a worker is known to have exited but there is no valid result or clarification, the job becomes `blocked` instead of replaying shell actions. Check `status` and the recorded container name with rootless `podman container inspect`; do not remove the container record before finalisation. A blocked job can be inspected and cancelled, but the pilot has no generic mid-phase retry or container/worktree cleanup command.

On startup and daily, the coordinator indexes known raw files from closed runs and expires them after 14 days for success or 30 days for failure/cancellation. Holds and pending decision evidence preempt pruning, even under quota pressure. Unpinned operational telemetry older than 180 days is aged separately; compact job summaries and decisions are retained. The sweep does not delete source, Git metadata, or worktrees.

### Proactive intake (separate opt-in)

Add each source ID to its project's `sources` array and set `externalBacklogLimit` there if the default of 50 open external tasks is too high. Keep `config.json` owner-only (`0600`) and outside the state, clone, and workspace roots. Give each source an independently generated secret (at least 32 characters), exactly one enrolled `projectId`/`repoId`, and an owner-written `request`. Use a narrow local maintenance task; the provider payload is redacted, bounded display data, not instructions to the Project Manager or worker. The source can pin an enrolled `workflow`; otherwise normal Project Manager triage applies the charter's defaults.

Add an `ingress` section to the private factory config. For example, with `sources: ["fixture-issues", "fixture-support", "fixture-alerts"]` and `workflows: ["b", "pbr-simple", "dpbr"]` in the `pilot` charter:

```json
{
  "ingress": {
    "port": 4319,
    "sources": [
      { "sourceId": "fixture-issues", "kind": "github", "projectId": "pilot", "repoId": "fixture", "secret": "replace-with-unique-random-issue-secret", "workflow": "pbr-simple", "request": "Investigate the enrolled fixture's local regression and repair it under the required checks.", "github": { "installationId": "42", "repositoryId": "123", "owner": "example-org", "repository": "disposable-fixture", "labels": ["factory"] } },
      { "sourceId": "fixture-support", "kind": "support", "projectId": "pilot", "repoId": "fixture", "secret": "replace-with-unique-random-support-secret", "workflow": "dpbr", "request": "Prepare a preview for improving the fixture onboarding checklist." },
      { "sourceId": "fixture-alerts", "kind": "monitoring", "projectId": "pilot", "repoId": "fixture", "secret": "replace-with-unique-random-alert-secret", "workflow": "b", "request": "Check the fixture's local diagnostics for a regression.", "ratePerMinute": 5, "monitoring": { "transitions": ["opened", "escalated"] } }
    ]
  }
}
```

1. Configure an owner-managed HTTPS reverse proxy or relay to forward only `POST /hooks/<sourceId>` to `127.0.0.1:4319`. Preserve the signed headers and raw body, apply request size and connection limits, and do not proxy or log the dashboard, secrets, or payload bodies. The receiver caps JSON bodies at 128 KiB. The dashboard remains on its separate loopback port.
2. For GitHub, use an App webhook with Issues read access to the enrolled repository only. Deliver `issues.opened` with `X-Hub-Signature-256`, `X-GitHub-Event`, and `X-GitHub-Delivery`. Installation ID, numeric repository ID, owner/name, and every configured label must match. Issues older than seven days are ignored. To use the label filter, ensure the label is present when the issue is opened; subsequent label changes do not trigger work.
3. For support and monitoring, sign the exact bytes `<timestamp>.<raw JSON body>` with HMAC-SHA256. Send epoch milliseconds in `X-Eregion-Timestamp` and `sha256=<hex>` in `X-Eregion-Signature-256`. The timestamp must be within five minutes. Keep `deliveryId` stable across retries. A support relay sends `{deliveryId,messageId,threadId,subject,text}`; a monitoring relay sends `{deliveryId,incidentId,transition,title,text}`. Only configured monitoring transitions qualify, and updates to the same incident do not create another task. Send only selected messages or incidents from the relay; no mailbox or monitor credentials belong in factory agents.
4. Treat `202` as a handled delivery and inspect `outcome`: it may be `queued`, `duplicate`, `ignored`, `paused`, `rate-limited`, or `backlog-full`. Do not immediately retry discarded deliveries. Each source defaults to at most 20 new tasks per rolling minute, and rate/backlog limits may only be lowered. The authenticated dashboard shows pause/resume and aggregate discard reasons. Pausing stops new starts from the source; it does not cancel a running worker. Receipts age into counters after seven days while task identity still prevents requeuing the same issue/message/incident.

### Factory workflow catalog and design sign-off

Enroll only the needed Pi variants in each charter. Use `--workflow <id>` on portfolio CLI submissions or `workflow` in dashboard JSON submissions to request an enrolled variant. The legacy charter value `pbt` permits `pbt-interactive`. Project Manager proposals can select a workflow ID or classify work as focused, independent tests, or independent review, with an explicit preview requirement for the design-first variants:

| Work | Factory workflow IDs |
| --- | --- |
| Focused change with mandatory owner-pinned quality checks | `b` |
| Independent test authoring and verification | `pbt-simple`, `pbt-interactive` |
| Builder TDD and independent review | `pbr-simple`, `pbr-interactive` |
| Design sign-off before independent testing | `dpbt`, `dpbt-interactive` |
| Design sign-off before Builder TDD and independent review | `dpbr`, `dpbr-interactive` |

Design-first jobs wait in the dashboard inbox until the operator approves the displayed revision and SHA-256 digest. The preview is bounded, stripped of active content, and served with an opaque sandbox origin; it does not run project scripts. Request a revision to reopen design only, or reject to stop the job. An approved or rejected preview cannot grant later tool permissions. Configure the dashboard before enrolling design-first work; a job without access to its approval channel cannot proceed.

Factory PBR/DPBR reviewers can make one scoped local commit. The coordinator checks the commit against the assigned candidate branch, pinned base, and reviewed working files before advancing that local branch. Neither the worker nor reviewer has remote credentials; this is not publishing, merging, deployment, or release approval. Existing release protections still apply. Claude, Herdr, and arbitrary tool or provider permission prompts are not supported in factory mode.

### GitHub review and release (separate opt-in)

The broker consumes a current review packet from the trusted verification service. Each packet binds the acceptance scenario and evidence to the exact head and base SHA for every participating repository. Per-repository green checks alone do not qualify. The broker also checks that any referenced evidence artifacts are indexed under the task and held for review.

To enable the broker in `serve`, configure the loopback dashboard, add `publish-draft`, `merge`, or `deploy` to the project charter for each capability you intend to use, and add a `release` section to the private factory config. For example:

```json
{
  "release": {
    "credentialsFile": "/home/operator/.config/eregion-factory/github.json",
    "targets": [{
      "projectId": "pilot",
      "repoId": "fixture",
      "owner": "example-org",
      "repository": "disposable-fixture",
      "baseRef": "refs/heads/main",
      "publishDrafts": true,
      "merge": true,
      "deployments": [{
        "environment": "staging",
        "workflow": "deploy.yml",
        "ref": "owner-release",
        "workflowRefSha": "0000000000000000000000000000000000000000"
      }]
    }]
  }
}
```

Substitute the actual owner-reviewed workflow SHA. The credentials file must be owner-only (`0600`) and outside the state, clones and workspace roots. Its shape is `{"projects":{"pilot":{"read":"…","draft":"…","merge":"…","deploy":"…"}}}`; omit credentials for disabled operations. Use narrowly scoped, project-specific credentials. Never put broker credentials in workflow secrets, verification workers, worker images or enrolled clones. The draft credential is used only to create a candidate ref and draft PR; neither that credential nor the merge credential should have branch-protection bypass rights. GitHub cannot create a ref for an unavailable commit: the owner’s trusted snapshot uploader must make the verified candidate objects available to the enrolled repository first. The broker does not commit or push a worker’s checkout.

- Publish with authenticated `POST /api/packets/<packet-id>/drafts`. This does not approve or merge anything. A human marks the drafts ready and completes GitHub review/checks independently. The pilot requires classic branch protection with required checks, an up-to-date base, admin enforcement, and no force pushes or deletions.
- Create a release decision with authenticated `POST /api/packets/<packet-id>/release` and JSON `{"actions":[...]}`. Each item names `operation` (`merge` or `deploy`), `candidate` (`repoId`, `headSha`, `baseSha`), `target` (full base ref for a merge, exact environment for deployment), and a contiguous `order` starting at 1. Approve the displayed version in the dashboard inbox, then select **Apply approved release or reconcile**. Approval alone does not execute anything. A moved head or base invalidates the packet and requires fresh verification and approval.
- Enroll each deployment environment and workflow explicitly. Use a protected, owner-managed workflow branch separate from the release base and pin its commit. The trusted workflow must validate `environment`, check out **`merged_sha`**, and use `factory:<factory_key>` as its run name. For reconciliation it must record a GitHub deployment for that SHA and environment with `payload.factory_key`, and report a successful deployment status only after completion. Avoid running candidate-controlled code with broker credentials or workflow write privileges.
- The dashboard shows confirmed actions and an uncertain action, if any. An accepted dispatch is not a completed deployment. Use the same apply control to reconcile read-only after a restart or uncertain response. The broker does not replay mutations or continue the remaining actions after interruption; request fresh approval for recovery. GitHub merge takes an expected head, not an atomic expected-base condition. The broker checks the base before merge and checks the resulting parent and tree afterward; a mismatch stops the release. There is no cross-repository atomicity or automatic rollback.

The coordinator APIs are `RepoPlanService`, `VerificationService`, `ReviewPacketService`, and `ReleaseService`. `Forge` is the broker boundary; `GitHubForge` is the GitHub adapter. Installing the broker does not configure the trusted candidate snapshot or isolated verification recipe. Validate those integrations and the GitHub guards against a disposable, non-production enrollment before enabling any real release.

### Phase handoff

Pilot acceptance used rootless Podman and Worktrunk with disposable repositories and an offline fixture model. The original bridge pilot resumed the same run after a coordinator crash, denied access to the host and other projects, and expired raw files without moving branches or deleting job summaries. The proactive-intake pilot enabled a labeled GitHub issue source and a monitoring relay on `b`, plus a support relay on `dpbt`: the issue and one alert completed without operator input, the issue replay and alert flood produced no extra tasks, and the support preview waited in the authenticated dashboard. No release broker, live provider, or production credentials were enrolled.

`extensions/eregion/factory/` exports `RepoRunKey`, job/decision/event and worker types (`contracts.ts`); `FactoryStore` (`store.ts`, SQLite schema **8**: core state, artifacts, tasks, portfolio links, multi-repo jobs, review packets, the release journal, and source receipts and counters); `ensureWorktree` and `WorktreeProvisioner`; `WorkerSandbox`; `runRepoJob` and `readWorkerCheckpoint`; `FactoryCoordinator` / `runFactoryCli`; and `sweepRetention`. Before enrolling a real project, run a disposable fixture through submit, pause, service restart, answer, and completion on the pilot host. Verify the recorded branch and cwd with `wt list --format=json` (pass the factory path override to match its layout), prove that host config and a second project are inaccessible from the worker, and verify expiry of a closed raw log without deleting its summary.

## Guardrails whitelist

During PBT and DPBT, guardrail permission selectors appear in the **parent
session**, labeled with the workflow, requesting phase, and subagent. This works
for design, planning, building, test authoring/verification, and repair turns,
with both headless children and Herdr tabs. Parallel requests are queued; there
is no need to switch to a child session. All existing permission choices remain
available. Session-only approvals and **Reject and stop execution** apply to the
requesting subagent, not the parent. A missing parent UI or disconnected relay
blocks access rather than granting permission or opening a hidden child prompt.

Use `/guardrails-allow project <path>` or `/guardrails-allow global <path>` inside Pi
to allow a file or directory without future prompts. Paths may be absolute or
relative to the current working directory; spaces in paths are supported. The
permission popup also offers **Allow and add path to project whitelist** and
**Allow and add path to global whitelist**. These choices permit the current
operation and persist the approved path. A whitelisted directory covers its
contents, including sensitive files and scripts executed from `/tmp`.

When an Eregion session creates a Worktrunk workspace with
`wt switch --create <branch> --format=json`, Guardrails observes the successful
result—including the standard `wt list --format=json >/dev/null && wt switch
--create ... --format=json` preflight form, `wt -C <current-directory> -y
switch --create ... --format=json`, and the narrowly allowed `; command -v
bun; command -v podman` availability checks—canonicalises the reported path,
and confirms it is a linked worktree
of the current Git repository. It then records that **exact** worktree
directory in the current project's whitelist, permitting read, write, and edit
operations on its descendants without another prompt. It never trusts a common
parent directory, arbitrary JSON-shaped output, raw `git worktree` commands,
or creation commands without `--format=json`. Use `/guardrails-allow project
<path>` for any path outside that deliberately narrow automatic path.

Project entries are stored as absolute paths in `<project>/.pi/guardrails.json`;
global entries go in `<agent-dir>/guardrails.json` (normally
`~/.pi/agent/guardrails.json`, or `PI_CODING_AGENT_DIR`). Both files have the
form `{ "whitelist": ["/absolute/path"] }`. Edit them to remove permissions;
changes are picked up on the next tool call without reloading Pi. Keep project
whitelists out of version control if the paths or permissions are local to your
machine. Invalid configuration blocks guarded tool calls until fixed.

## Avoiding collisions

Pi loads resources from global and project scopes. The package therefore uses a
single extension entrypoint rather than exposing each extension file separately.
It conditionally loads the global-style extensions only when an equivalent
extension is not already present in `~/.pi/agent/extensions/` or the current
project. This prevents duplicate commands, tools, flags, hooks, or headers on
devices that already have the old global setup.

Themes are declared as package resources in `package.json`. Skills are added
through the entrypoint's `resources_discover` hook after project/global skills
are known. Eregion always adds its `eregion-core` profile and adds only the
optional profiles named by `EREGION_SKILL_PROFILES`; every bundled skill remains
a collision-safe fallback. Existing project/global skills and themes therefore
do not collide with this package.

If you have old manually copied project resources from an earlier version,
remove the duplicate copies before installing the package:

```bash
rm -rf .agents/skills .pi/extensions/guardrails .pi/extensions/pi-ascii.ts \
  .pi/extensions/plan-only.ts .pi/extensions/session-default-model.ts
```

Do not install the package both globally and as a project-local `.pi` copy.
Use the package install once globally, or use `pi install -l` only if you
specifically need project-local installation. If an older project contains a
copy of one of the package extensions, remove it before using the global
package; the entrypoint also avoids registering a duplicate when it detects one.

## Authentication

Secrets are not stored in this repository. Configure providers with `/login`
or environment variables, for example:

```bash
export OPENROUTER_API_KEY="..."
```

Install the optional custom model registry snapshot with:

```bash
./scripts/install-global-models.sh
```

The script protects an existing `models.json` unless `--force` is supplied.

## Development while using the package

Use an editable local install on the device where you are developing. This
makes pi load the package directly from your working tree, so you can edit the
repository and use the changes immediately after `/reload` or a new pi session.

If the GitHub copy is currently installed, remove it first. Do not leave both
sources installed because pi will load both package entrypoints:

```bash
pi remove git:github.com/Nightfallsh4/eregion
pi install /home/nightfallsh4/Programming/Learning/eregion
```

The local package source is recorded in `~/.pi/agent/settings.json` and is
shared across projects. Check it with:

```bash
pi list
```

Then work normally in any project:

```bash
cd /path/to/project
pi
# edit eregion in another terminal
# use /reload in pi, or restart pi, to load the change
```

After changing the package, run a temporary smoke test from the repository:

```bash
cd /home/nightfallsh4/Programming/Learning/eregion
PI_OFFLINE=1 pi -e . --list-models
```

`pi -e .` is useful for a one-off test, but do not use it while the same
package is already installed globally unless you intentionally isolate the
Pi config; otherwise the global and temporary package can both load.

For a completely isolated test with no installed packages:

```bash
PI_CODING_AGENT_DIR="$(mktemp -d)" PI_OFFLINE=1 pi -e . --list-models
```

### Verification

Eregion verifies itself with **Bun 1.4.0**, pinned in `.bun-version` and
`bun.lock`. Pi remains a Node-hosted CLI (Node 22.19 or newer); the package
smoke test deliberately runs Pi rather than trying to make Bun impersonate it.
After cloning, run the completion gate used by CI:

```bash
bun run verify:all
```

The canonical commands are:

- `bun run format` — applies the project’s Biome formatting policy to maintained
  TypeScript and JSON files.
- `bun run format:check` — verifies that those files are already formatted.
- `bun run lint` — runs Biome’s recommended lint rules over package JavaScript and TypeScript.
- `bun run typecheck` — runs strict, no-emit TypeScript checking for extensions
  and tests.
- `bun run verify:unit` — complete Eregion TypeScript test suite. Pass a
  specific test after `--` for a focused regression, for example
  `bun run verify:unit -- tests/claude-subagent.test.ts`.
- `bun run verify:workflow-regression` — deterministic workflow release gate for
  Pi/Claude permissions, handoffs, Herdr recovery, and executor contracts; it
  never needs a real Claude login or Herdr installation.
- `bun run verify:integration` — compatibility alias for the workflow regression
  release gate.
- `bun run verify:package-smoke` — frozen Bun installation plus an isolated,
  offline `pi -e . --list-models` package-load check.
- `bun run verify:all` — package smoke, format, lint, type-check, complete suite,
  and integration gate; use this for CI and completion evidence.

`.pi/quality.json` makes `bun run verify:all` the required Eregion quality
command. Consequently `/pbt`, `/pbr`, and `/b` dogfood the same gate instead
of inventing an agent-specific substitute.

When development is complete:

```bash
git add .
git commit -m "Describe the change"
git push origin main
```

Devices using the GitHub installation can then update with:

```bash
pi update git:github.com/Nightfallsh4/eregion
```

The package uses only pi-provided peer dependencies. Extensions execute with
full system access; review code before installing a GitHub copy.

## Agent profiles (experimental)

The profile-management UI and runtime enforcement are incomplete; do not rely on
profiles as a security boundary. Profiles scope the skills and MCP servers advertised to an Eregion assistant;
they do not install capabilities or sandbox shell/file access. Built-in role
profiles include `planner`, `builder`, `tester`, `reviewer`, `designer`,
`documentation`, and `get-docs` (the latter receives Context7). Definitions
live globally in `~/.pi/agent/agent-profiles.json` or per project in
`.pi/agent-profiles.json`; a project definition overrides a same-named global
one, while shared grants from both scopes combine.

Use `/create-agent` to create a profile interactively, or `/create-agent <lowercase-name> <responsibility>` to supply its name and role.
Use `/switch-agent <name>` (or `/swa`) to select it for the current session, and
`/list-agents` (or `/la`) to inspect profiles, edit descriptions, prompts and
assignments, delete overrides, or edit shared assignments. The selection is
session-scoped; profile definitions persist. Workflow children use their own
canonical role profiles.

If a bundled skill is unavailable in your session, check the active profile
before reinstalling. `/swa general` switches to the general-purpose profile,
which includes all bundled skills unless overridden. The built-in `designer`
receives `impeccable` and `unslop` for design work. Impeccable now uses one
entry point: for example, use `/skill:impeccable audit`,
`/skill:impeccable critique`, or `/skill:impeccable init` (formerly
`teach-impeccable`). If a saved profile listed individual Impeccable skills,
update its assignments to include `impeccable` via `/list-agents`.
The bundled Impeccable launcher may download its pinned engine on first use.

MCP enforcement is still under development. Claude
Code children receive profile instructions, not a Pi runtime sandbox. MCP tool
names containing multiple `__` separators are currently denied because their
server identity cannot be determined unambiguously from their name alone.

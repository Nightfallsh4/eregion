# Eregion process and token-efficiency review

**Date:** 2026-10-30  
**Scope:** Recent Pi sessions run from `/home/nightfallsh4/Programming/Learning/eregion`, current Eregion workflow/runtime configuration, and test/development setup.  
**Purpose:** Identify practical ways to make Eregion faster to develop, more reliable in use, and more economical with model tokens.

## Executive summary

Eregion is now coordinating a non-trivial multi-process system: the parent Pi session, Pi subagents, Claude Code, Herdr terminals, permission relays, durable sessions, and structured phase handoffs. The recent sessions show that the team is still discovering the behavioural contract of this system while implementing it. That is understandable, but it causes repeated debug/fix cycles and very large session contexts.

The highest-value improvement is **not** another general-purpose agent workflow. It is a deterministic engineering foundation:

1. Give Eregion a reproducible, committed test and quality environment so it can dogfood its own PBR/PBT workflows.
2. Treat Claude/Herdr execution as an explicit state machine with an exactly-once prompt-submission invariant.
3. Create deterministic run-triage and workflow-regression tooling that analyses structured artifacts before spending LLM tokens on transcripts.
4. Use smaller, risk-based workflow/model presets and reset long sessions at clear milestones.

In short: automate evidence gathering and verification; reserve expensive reasoning for decisions that actually need it.

---

## Evidence reviewed

### Recent session pattern

There are 49 local Pi session records for this repository. The most relevant recent work occurred between **20 and 30 October**.

- **26 October:** a very large session (about 5.7 MB on disk) introduced and refined Claude Code delegation. The work expanded through provider selection, visible Herdr sessions, workspace trust, stale panes, shell readiness, permission bridging, and opt-in auto-mode.
- **28 October:** a follow-up session continued investigating permission propagation from Pi to Claude.
- **30 October:** another follow-up investigated repeated phase prompts/handoffs, builder interruption, and Claude permission transparency. The subsequent repository history includes `fix: avoid resending trusted Claude phase`.
- Late turns in the current/most recent investigation showed roughly 196k cached-context tokens being read per turn. Cached tokens are cheaper than uncached input, but they still consume context capacity, can increase latency, and tend to make debugging less focused.

### Current workflow configuration

- `workflows/pbt-simple.json`, `workflows/pbr-simple.json`, and `workflows/b.json` configure their listed roles at `high` effort by default.
- The simple PBT/PBR planner is configured with the strongest listed planner model, while Builder and Tester/Reviewer also run at high effort.
- PBT runs Builder and test authoring in parallel. This is valuable for independent feature work, but it is less suitable for shared-state orchestration and protocol changes.
- Prompt builders already make a good effort to send compact deltas to persistent agents in later workflow turns (`extensions/eregion/one-for-all/prompts.ts`). The larger token problem is therefore long parent/debug sessions and repeated cross-process investigation, not merely the phase prompts.

### Test and development setup

- `skills/using-eregion/reference/development.md` states that Eregion has standalone tests and no declared `npm test` script or test-runner dependency.
- The repository does not currently contain `.pi/quality.json`, so Eregion cannot consistently run its own PBT/PBR workflow without first establishing a local quality profile.
- A recent focused test invocation encountered a worktree/module-resolution failure for `@mariozechner/pi-coding-agent`. This is an environment/invocation problem that should be eliminated by one documented test setup rather than repaired case by case.
- Useful focused test coverage already exists for the difficult areas, including:
  - `tests/workflow-execution.test.ts`
  - `tests/claude-permission-bridge.test.ts`
  - `tests/claude-interactive-hook.test.ts`
  - `tests/guardrails-relay.test.ts`

---

## Findings

### 1. The highest-risk behaviour is spread across two distinct Claude execution modes

`extensions/eregion/one-for-all/claude-subagent.ts` supports materially different execution paths:

1. **Host-streamed Claude** — Pi starts Claude with stream JSON, receives permission frames, journals output, and owns lifecycle/cancellation.
2. **Interactive Claude in Herdr** — Claude runs in a visible terminal; Pi supplies a permission hook/relay, waits for terminal state, and receives a nonce-bound handoff file.

These modes have different semantics for prompt delivery, workspace trust, permission handling, resume, cancellation, and handoff collection. They should be considered two explicit products sharing common interfaces, rather than one runner with incidental TUI branches.

The repeated-prompt/trust recovery issue belongs precisely at this boundary. The existing test that verifies the original Claude turn is not submitted again after workspace trust is a valuable regression, but the invariant should be made architectural and observable.

### 2. Current debugging tends to discover requirements during implementation

The 26–30 October sequence moved from Claude delegation to visible terminals, then trust handling, stale-pane recovery, permissions, and auto-mode. These are legitimate requirements, but each changes the behaviour contract and test surface.

When several fixes have failed in the same integration area, continuing with another local patch is usually more expensive than pausing to specify the state model and acceptance matrix. The existing systematic-debugging guidance already supports this principle.

### 3. Eregion needs a canonical self-test and quality gate

Without a stable project-local quality profile and one canonical invocation, agents spend time discovering the correct runner, resolving peer dependencies in worktrees, and distinguishing test failures from tooling failures.

Eregion should be able to use its own workflow productively. Until it can, workflow changes will be harder to validate than equivalent application changes.

### 4. The current default model/effort policy is stronger than many tasks require

Using high effort for every workflow role is reasonable for difficult protocol changes but not for repository inventory, documentation, deterministic triage, fixture maintenance, or narrow local edits.

A risk-based policy would preserve quality where needed while reducing cost and latency on routine steps.

### 5. The skill catalogue is broad for every session

Eregion dynamically discovers its bundled skills through `extensions/eregion/resources.ts`; the session also receives the vendored Superpowers skill inventory. This provides flexibility, but every fresh session carries the metadata for many capabilities unrelated to most workflow-engineering tasks.

Additional skills should be added sparingly. The package should instead distinguish a small core skill profile from optional specialist packs.

---

## Recommendations, ordered by impact

## 1. Establish a reproducible Eregion verification environment - DONE

**Priority: highest**

Define one supported local/CI environment and give it named commands such as:

```text
verify:unit
verify:integration
verify:package-smoke
verify:all
```

The exact implementation should be chosen after confirming the intended TypeScript-capable Node/Bun/Pi execution environment. It should include:

- focused regression test invocation;
- complete Eregion test suite;
- isolated package-load smoke test, such as the documented `PI_CODING_AGENT_DIR="$(mktemp -d)" PI_OFFLINE=1 pi -e . --list-models` form;
- canned Claude/Herdr integration fixtures;
- installation/module-resolution checks that work from a clean worktree.

Then add a committed Eregion quality profile which calls these canonical commands. The package can then dogfood `/pbr`, `/pbt`, and `/b` rather than using them only on target projects.

**Expected benefit:** fewer false test failures, fewer setup turns, reliable CI/review evidence, and a dependable completion gate.

---

## 2. Use PBR for execution-engine, permission, and state-machine changes - DONE

For changes to Claude execution, Herdr, guardrails, handoffs, resume, or persistence, prefer `/pbr` after the self-quality gate exists.

| Workflow | Suitable use |
| --- | --- |
| `/b` | Small, direct, well-understood change with clear quality checks |
| `/pbt` | Feature work where independent test authoring is genuinely useful |
| `/pbr` | Workflow protocol/state-machine changes: Builder-owned TDD plus independent read-only review |
| `/dpbr` | User-facing workflow/UI changes that first need design approval |

PBT’s parallel Builder/Tester model is useful for normal feature work. For shared cross-process state, Builder-owned TDD plus a Reviewer is generally easier to reason about and less prone to fixture/configuration contention.

For every orchestration fix, require:

1. a failing regression test before the implementation;
2. the named lifecycle state/transition being changed;
3. a happy-path test;
4. denial/cancellation behaviour;
5. resume/retry behaviour;
6. an exactly-once prompt-submission assertion where a phase can block or recover.

---
## 2.5 Add automatice guardrails permission to worktrunk worktree creation - DONE
## 3. Formalise Claude execution as an observable state machine- DONE

Define an explicit lifecycle such as:

```text
created
  → terminal-ready
  → Claude-started
  → phase-prompt-submitted
  → waiting-for-permission | waiting-for-workspace-trust | working
  → handoff-written
  → handoff-validated
  → completed | failed | stopped
```

Persist enough information to diagnose and prevent replay:

- `phaseTurnId`;
- task/prompt hash;
- submission count;
- executor mode (`host-streamed` or `interactive-herdr`);
- timestamp and reason for retry/resume;
- active Claude session ID;
- Herdr tab/pane identity when applicable;
- handoff file path and nonce for interactive phases.

The exact-once invariant should be explicit:

```text
If a phase turn with this task hash is already submitted and non-terminal,
do not submit it again; recover or poll the existing turn instead.
```

**Expected benefit:** repeated prompts become detectable from data rather than inferred from large transcripts.

---

## 4. Add a deterministic workflow regression harness-IN PROGRESS

Build this as a command/test target, not primarily as an LLM skill.

Suggested scenarios:

| Scenario | Required assertion |
| --- | --- |
| Project-local Claude read/write/edit/command | auto-allowed under policy |
| Outside-project target | Pi prompt includes operation, target, and reason |
| Allow once, reject, reject-and-stop | exact decision reaches Claude |
| Workspace trust blocks a phase | original task submitted exactly once |
| Closed Herdr pane on resume | replacement pane is created; Claude session survives |
| Shell not ready | bounded retry then actionable failure |
| Missing/malformed/wrong-nonce handoff | fail closed |
| Parent cancellation | pending permission denied and child stops |
| Resume after completed phase | completed phase never replays |
| Pi and Claude executors | share the same handoff contract |

The current test suite already contains much of this coverage. The improvement is to group it into a named release gate that always executes together.

---

## 5. Add a read-only `/triage-run <run-id>` command-IN PROGRESS

This should analyse existing structured workflow evidence before an LLM is asked to inspect raw transcripts.

Inputs/artifacts:

- `state.json`;
- `activity.jsonl`;
- role session records;
- Claude journals;
- saved handoffs and phase session metadata.

Output:

1. phase timeline;
2. last successful durable boundary;
3. retries and prompt hashes/submission counts;
4. permission requests and decisions;
5. stale pane/startup/timeout failures;
6. handoff parsing/validation failures;
7. exact paths and timestamps for further investigation.

This should be deterministic and read-only. A model can be asked to interpret the concise report only when necessary.

**Expected benefit:** faster diagnosis and substantially less transcript/context consumption.

---

## 6. Introduce fast, standard, and critical workflow presets

Instead of running all roles at high effort by default, provide deliberate tiers.

| Tier | Intended use | Suggested policy |
| --- | --- | --- |
| `fast` | Narrow, well-scoped maintenance | medium Builder/Reviewer; no planner unless necessary |
| `standard` | Ordinary feature/fix | high Planner; medium or high Builder; medium Tester/Reviewer |
| `critical` | Permissions, persistence, protocol, releases | high Planner/Builder/Reviewer; mandatory integration regression gate |

Good candidates for lower effort:

- repository inventory;
- documentation maintenance;
- deterministic run-artifact triage;
- formatting-only changes;
- routine fixture changes.

Keep high effort for architecture, security policy, protocol changes, persistent state, and unresolved failures.

---

## 7. Reset long sessions at milestones

Use separate sessions for:

1. investigation and reproduction;
2. minimal fix and regression test;
3. review/release verification.

Carry a short handoff, roughly 300–600 words:

```md
Problem:
Reproduction:
Expected / actual:
Confirmed root cause:
Relevant files:
Regression command:
Acceptance checks:
Out of scope:
```

The original transcript remains available on disk. It does not need to be present in every subsequent model context.

**Expected benefit:** lower token use, shorter latency, less contamination from obsolete hypotheses, and clearer review boundaries.

---

## 8. Keep only a small core skill profile active- DONE

Retain globally available skills necessary for everyday Eregion work, for example:

- `using-eregion`;
- `pbt`;
- `using-worktrunk`;
- required core process skills.

Move specialist UI/design, wallet, and niche capabilities into optional packages/profiles where practical:

```text
eregion-core
ergion-ui
ergion-wallet
ergion-workflow-dev
```

(The names are illustrative; they should be finalised consistently.)

The purpose is not to remove useful capabilities, but to avoid advertising a broad catalogue in every session when most tasks concern workflow infrastructure.

---

## Two useful new skills — and no more than that initially

### `eregion-workflow-change`

A short process skill for changes to the workflow engine. It should require:

1. naming the affected lifecycle state/transition;
2. identifying executor mode;
3. identifying durable artifacts affected;
4. writing a failing regression test;
5. updating the integration matrix;
6. running the canonical package quality gate;
7. stating whether the public workflow contract changed.

Keep its top-level `SKILL.md` short, with detailed matrices in a reference file loaded only when needed.

### `eregion-incident-intake`

A short read-only incident skill requiring:

- run ID;
- target-project path;
- phase and role;
- expected versus actual behaviour;
- reproducibility;
- first observed time;
- previous fixes attempted.

It should then direct the user to `/triage-run`, not begin a broad, expensive transcript sweep.

---

## Immediate operating rules

1. **After three unsuccessful fixes in the same integration area, pause for an architecture review.** Define state ownership, retry policy, and the test matrix before trying a fourth patch.
2. **One bug/feature per branch or worktree, with one written acceptance statement before implementation.**
3. **Make an end-to-end test against a real target project an explicit release stage.** Fixtures validate contracts; a real run validates the actual Pi/Claude/Herdr environment.
4. **Require release evidence.** Record focused regression, full suite, isolated package smoke test, integration fixture result, real target-project run ID, and known limitations.
5. **Keep a single behavioural source of truth.** Runtime code remains authoritative; concise contract documents should link to it rather than duplicate evolving behaviour across README, workflow docs, and historical plans.

---

## Recommended implementation order

1. Establish the reproducible Eregion test environment and quality profile.
2. Create the deterministic workflow regression release gate.
3. Formalise the Claude execution state model and exactly-once submission invariant.
4. Add `/triage-run`.
5. Add `eregion-workflow-change` and `eregion-incident-intake`.
6. Add fast/standard/critical workflow presets and split optional skill packs.
7. Resume additional Claude/Herdr features only after the preceding gates are in place.

## Bottom line

Eregion will improve fastest by reducing agent-led archaeology and increasing deterministic evidence. The most valuable next assets are:

- a self-hosted quality profile and canonical verification environment;
- a workflow regression harness;
- a structured run-triage command;
- an explicit Claude execution state model;
- a small number of focused process skills;
- risk-based model/effort presets.

These changes should make development more reliable and materially reduce token use without weakening the safeguards that make Eregion valuable.

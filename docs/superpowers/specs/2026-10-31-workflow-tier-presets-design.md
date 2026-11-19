# Workflow Tier Presets Design

## Intent

Eregion workflows currently pin their own role models and set every role to high reasoning effort. Introduce reusable, explicitly selected `fast`, `standard`, and `critical` tiers. A tier changes the model and effort used by each phase role; it never changes a workflow's runner, phases, quality gates, or executor provider.

## Goals

- Give every bundled workflow a default tier.
- Let a caller override that default for one run with `--tier <name>` on `/b`, `/pbt`, `/dpbt`, `/pbr`, `/dpbr`, and `/flow`.
- Make the same one-run override available to the `pbt_start` tool.
- Allow a consuming project to override bundled tiers and workflow defaults from `.pi/workflows/`.
- Preserve role-specific model and effort environment variables as the highest-precedence overrides.
- Preserve legacy project workflow `models` and `efforts` configurations when that workflow has no tier.
- Retain the selected tier in persisted run state so status and resumes identify the policy used for the run.

## Non-goals

- Tiers do not select the workflow runner or add/remove Planner, Builder, Tester, Reviewer, Designer, Documentation, or Get-Docs phases.
- Tiers do not require or modify quality-profile commands, including integration checks.
- Tiers do not alter Pi/Claude executor selection or Claude configuration.
- No automatic task classification or automatic tier escalation is introduced.

## Tier policies

The bundled tier catalog uses these Pi model identifiers:

- Luna: `openai/gpt-5.6-luna`
- Terra: `openai/gpt-5.6-terra`
- Sol: `openai/gpt-6.1-sol`

| Tier | Models | Efforts |
| --- | --- | --- |
| `fast` | Planner: Terra; every other role, including Designer, Builder, Tester, Reviewer, `documentation`, and `getDocs`: Luna | `medium` for every role |
| `standard` | Every non-documentation role, including Designer: Terra; `documentation` and `getDocs`: Luna | Planner and Reviewer: `high`; every other role: `medium` |
| `critical` | Planner: Sol; every non-documentation role, including Designer, Builder, Tester, and Reviewer: Terra; `documentation` and `getDocs`: Luna | `high` for every role |

The two document roles are distinct: `getDocs` fetches dependency documentation and `documentation` performs an optional final documentation update. Both always use Luna in bundled tiers.

## Configuration and resolution

A central bundled `workflows/tiers.json` defines named tier `models` and `efforts` maps. A project may provide `.pi/workflows/tiers.json`; same-named project tiers merge over the bundled role maps and may add new tiers.

A workflow JSON receives an optional `tier` string. Bundled defaults are:

- `b`: `fast`
- `pbt-simple`, `pbt-interactive`, `dpbt`, `dpbt-interactive`, `pbr-simple`, `pbr-interactive`, `dpbr`, and `dpbr-interactive`: `standard`

For a new run, the effective tier is the explicit command/tool tier, otherwise the workflow's configured tier. Its `models` and `efforts` maps supply the runtime configuration. Per-role environment variables continue to override those maps through the existing subagent resolution functions. A legacy workflow that declares no tier continues to use its existing direct `models` and `efforts` maps.

An unrecognised configured tier is a configuration error. An unrecognised `--tier` is rejected before a run is created. Tier configuration is selected as a complete policy rather than mixed with a workflow's direct role maps; project users should create or override a tier for a reusable exception.

## Invocation and persistence

Examples:

```text
/pbt --tier fast update a deterministic fixture
/pbr --tier critical alter permission inheritance
/flow dpbr --tier standard refine checkout validation
```

The flag is removed from the task request before it reaches a subagent. Duplicate or valueless `--tier` flags are rejected just like malformed provider flags. The start tool receives an optional `tier` string with identical validation.

`WorkflowState` records the selected tier name. Resume paths use that stored name in preference to a workflow's current default, so a stopped run does not silently move to another named tier. Existing state with no tier remains resumable using the normal workflow configuration.

## Documentation

User documentation will explain that the workflow controls phase topology while the tier controls phase model and reasoning effort. It will document central/project tier files, defaults, flag examples, precedence, the Luna document-agent rule, and appropriate tier selection: `fast` for narrow deterministic maintenance, `standard` for ordinary feature/fix work, and `critical` for architecture, security policy, protocol, persistence, release, or unresolved-failure work.

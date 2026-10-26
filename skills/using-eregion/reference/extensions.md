# Eregion extensions and session features

## Package entrypoint

`extensions/eregion/index.ts` is the only Eregion package entrypoint. Modify it
when registering a package feature; do not add competing entrypoints to the
manifest. It applies the Butler persona in every loaded Eregion session and
uses collision-aware checks for the remaining bundled extensions and skills.

## Interactive features

| Feature | User-facing entrypoint | Behaviour |
| --- | --- | --- |
| Clarify | `clarify` tool | TUI questions with 3–4 options and a custom answer; returns cancelled in headless sessions |
| Workflow catalog | `/flows`, `/flow`, workflow commands and `pbt_*` tools | Orchestrated role sessions and quality gates; roles run on Pi by default or on Claude Code via workflow `execution` JSON or `--provider` flags (see the workflows reference listed in `SKILL.md`) |
| Project setup | `/project-setup [description]` | Visible, interruptible target-project setup that chooses a stack only from the brief/clarification |
| Quality setup | `/pbt-lint-setup [--force]` | Writes/re-evaluates target `.pi/quality.json` |
| Documentation | `/doc` | Current-session project docs maintenance; no background subagent |
| Plan-only | `/plan-only` or `Ctrl+Alt+P` | Persists a read-only mode that removes write tools and blocks destructive shell commands |
| Guardrail whitelist | `/guardrails-allow project|global <path>` | Adds an absolute path to the chosen guardrails whitelist |
| OpenRouter refresh | `/fetch-or-models`, `Ctrl+L`, or bare `/model` | Fetches/registers the live model list immediately before selector use |
| Header | `/builtin-header` | Restores Pi’s normal header after Eregion ASCII header |

`extensions/eregion/pi-web-search.ts` packages the third-party `pi-web-search`
extension. Refer to that dependency’s own documentation for tool semantics;
Eregion only loads it.

## Guardrails

Guardrails ask before files outside the current working directory or sensitive
paths are accessed. Sensitive patterns include `.env*`, credentials, private
keys, cloud/Docker configuration, Git credentials, guardrail settings, and
relay discovery files. The Pi installation, `/dev/null`, and normal skill paths
are exempt; executing code from `/tmp` still requires approval.

The user can allow once, approve for the session, persist an absolute project
or global whitelist entry, reject once, or reject and stop execution. Project
entries are `<project>/.pi/guardrails.json`; global entries default to
`~/.pi/agent/guardrails.json` (or `PI_CODING_AGENT_DIR`). During workflow child
sessions, guardrails relay the parent’s selector through authenticated local IPC
and fail closed if that relay is unavailable. Claude Code workflow phases use a
separate Pi-hosted permission bridge that applies the same guardrails, never
enables bypass permissions, and denies any request it cannot safely answer.

Read `global/guardrails.ts` for interception/path semantics and
`global/guardrails-relay.ts` for relay lifecycle. Do not weaken fail-closed
behaviour merely to make an automation quieter.

## Session behaviour

- `global/butler-persona.ts` adds manner guidance as an independent system
  prompt section; it does not replace Pi/project instructions.
- `global/session-default-model.ts` restores the authenticated, persisted Pi
  default model for new/forked sessions unless `--model` was explicit.
- `global/pi-ascii.ts` installs the themed Eregion header when a UI is present.
- `global/plan-only.ts` records read-only state in session history and filters
  stale plan-only context once disabled. The Reviewer has a tightly scoped
  stage-and-commit exception only when the workflow provides it.
- `openrouter-dynamic-models/index.ts` handles gzip/non-gzip catalog responses,
  keeps the last successful catalog as fallback, and refreshes missing workflow
  model pins on demand. It requires configured OpenRouter authentication.

# Eregion repository map

## What this repository is

`eregion` is an installable, portable [Pi](https://pi.dev) package. Its manifest
loads one package entrypoint, a vendored Superpowers bootstrap extension, web
search, the bundled prompt(s), and themes. It is not a target application and
has no application `src/` directory.

For package behaviour, use this priority order:

1. `package.json` — package resources and dependencies.
2. `extensions/eregion/index.ts` — runtime registration and collision policy.
3. The selected module in `extensions/eregion/` — exact behaviour.
4. Tests in `tests/` — enforced behaviour.
5. `README.md` and `extensions/eregion/one-for-all/docs.md` — user-facing and
   architectural guidance.
6. `docs/superpowers/{plans,specs}/` — historical decisions; do not assume they
   remain current.

## Runtime resource layout

| Path | Purpose | Read it when |
| --- | --- | --- |
| `extensions/eregion/index.ts` | Sole Eregion entrypoint | Changing how package features load |
| `extensions/eregion/one-for-all/` | Workflow engine, commands, tools, subagent runner, quality gates | Workflow behaviour or defects |
| `extensions/eregion/clarify/` | Interactive requirements-choice tool | Adding or changing clarification UX |
| `extensions/eregion/global/` | Guardrails, plan-only, persona, header, model-default extensions | A global session behaviour is involved |
| `extensions/eregion/openrouter-dynamic-models/` | On-demand OpenRouter model-catalog refresh | Model selector or workflow model resolution |
| `agents/` | Role prompts for designer, planners, builder, tester, reviewer, Docs agent | Altering role boundaries or instructions |
| `workflows/` | JSON workflow presets, models, effort, phase wiring | Selecting or changing a workflow preset |
| `skills/profiles/` | Eregion-owned core and opt-in fallback skill profiles | A skill or profile should be added or changed |
| `prompts/` | Slash-command prompt resources | Changing `/brainstorm` |
| `themes/` | Packaged Pi themes | Theme work |
| `config/` | Optional default settings and model registry snapshot | Local model defaults/registry |
| `scripts/` | Maintenance scripts | Installing global model snapshot |
| `tests/` | Node test files for package behaviour | Verifying a change |
| `third_party/superpowers/` | Vendored upstream skills/bootstrap, licence and provenance | Understanding upstream content, not Eregion policy |

## Resource precedence and collisions

Eregion uses one entrypoint so a global installation does not collide with
project-local remnants. The entrypoint always applies the Butler persona. It
loads one-for-all, clarify, and dynamic OpenRouter models only when equivalent
project-local extension files are absent. It does the same for global-style
extensions (guardrails, header, plan-only, default model) when neither a global
nor project copy exists.

Bundled Eregion skills are discovered one directory at a time. A skill is
omitted when a higher-priority copy with the same name exists in a project
`.agents/skills/` or `.pi/skills/` ancestor, the global Pi agent directory, or
`~/.agents/skills/`. Thus an installed Eregion skill is a fallback, not a
mechanism for overriding a project’s chosen practice.

## Bundled skills and prompts

`eregion-core` is always advertised and contains the task-specific `pbt`
workflow skill, `using-worktrunk`, and `using-eregion`. The entrypoint also
loads the core Superpowers process skills required for normal planning, build,
test, debugging, review, and completion work. Optional profiles remain bundled
but are not advertised until named in the comma-separated
`EREGION_SKILL_PROFILES` environment variable: `eregion-ui` provides
`frontend-design` plus focused UI/UX modifiers; `eregion-wallet` provides `ows`
for local-first multi-chain wallet operations; and `eregion-workflow-dev`
provides `find-skills`, `teach-impeccable`, and specialist Superpowers
maintenance guidance. `EREGION_SKILL_PROFILES=all` enables every optional
profile. Project/global same-name skills still take precedence over any profile
copy.

Select skills by their metadata and load only the skill applicable to the
request; `using-eregion` is orientation, not a replacement for their
procedures. Eregion also packages the read-only, question-led `/brainstorm`
prompt, which writes a final brief only on explicit finalisation.

## Workflow architecture at a glance

`extensions/eregion/one-for-all/index.ts` registers commands and tools; its
orchestrators own lifecycle and quality barriers. Supporting modules keep
handoffs, state, progress, UI, reports, plan reservations, quality checks,
Herdr sessions, and child Pi invocation separate. The detailed map is in
`extensions/eregion/one-for-all/docs.md`; read the specific named module rather
than the entire directory unless changing cross-cutting orchestration.

Workflow runtime output belongs under `acache/workflow-runs/<run-id>/`; the
legacy `acache/pbt-flow-runs/` location is still readable for compatibility.
`acache/` and `.pi/` are ignored local/project state, not package source.

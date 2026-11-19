# Developing and verifying Eregion

## Installation and local use

Install from a Git URL with `pi install git:github.com/Nightfallsh4/eregion`, or
develop against a checkout with `pi install /path/to/eregion`. Do not leave a
Git-installed and local copy active together: both entrypoints would load.
After a source change, start a new Pi session or use `/reload`.

For a package-load smoke test from the repository root:

```bash
PI_OFFLINE=1 pi -e . --list-models
```

When testing a checkout while other packages are installed, isolate the Pi
configuration:

```bash
PI_CODING_AGENT_DIR="$(mktemp -d)" PI_OFFLINE=1 pi -e . --list-models
```

The optional `config/models.json` is a registry snapshot, installed deliberately
with `bash scripts/install-global-models.sh`; it will not overwrite an existing
registry unless `--force` is supplied. Provider secrets belong in Pi login or
environment configuration, never this repository.

## Change the narrowest layer

| Change | Start at | Also inspect |
| --- | --- | --- |
| Command/tool registration | `extensions/eregion/one-for-all/index.ts` | `workflows.ts`, relevant test |
| Workflow lifecycle or quality barrier | selected orchestrator | `handoffs.ts`, `state.ts`, `quality.ts`, workflow preset |
| Subagent prompt/role rule | matching `agents/*.md` | prompt builder and role-isolation tests |
| Resource fallback/collision policy | `resources.ts` | `index.ts`, resource tests |
| Packaged skill | `skills/<name>/` | `resources.ts` and a discovery/content test |
| User-facing workflow guidance | `README.md`, one-for-all docs | command/source behaviour first |
| Vendored Superpowers content | `third_party/superpowers/UPSTREAM.md` | licence and upstream sync policy |

Use ESM `.js` suffixes for local TypeScript imports, matching the extension
convention. Keep package-owned code in `extensions/eregion/`; project-local
`.pi/` paths in prose describe consumers, not package source locations.

## Verification

Bun **1.4.0** is Eregion’s pinned TypeScript-capable test and script runtime;
`.bun-version` and `bun.lock` define the supported local and CI environment.
Pi remains Node-hosted (Node.js 22.19 or newer) and the package smoke check
therefore runs the Pi CLI directly. Install dependencies with Bun before
running an individual command, or use the aggregate gate from a clean
checkout:

```bash
bun run verify:all
```

The public verification interface is:

| Command | Purpose |
| --- | --- |
| `bun run format` | Applies the project’s Biome formatting policy to maintained TypeScript and JSON files. |
| `bun run format:check` | Verifies that those files are already formatted. |
| `bun run lint` | Runs Biome’s recommended lint rules over package JavaScript and TypeScript. |
| `bun run typecheck` | Runs strict, no-emit TypeScript checking for extensions and tests. |
| `bun run verify:unit` | Runs the complete Eregion TypeScript suite. Focus a regression with `bun run verify:unit -- tests/claude-subagent.test.ts`. |
| `bun run verify:workflow-regression` | Runs the deterministic Pi/Claude workflow release gate: permissions, handoffs, Herdr recovery, and executor contracts, without a real Claude CLI, credentials, network provider, or Herdr installation. |
| `bun run verify:integration` | Compatibility alias for `bun run verify:workflow-regression`. |
| `bun run verify:package-smoke` | Runs `bun install --frozen-lockfile` and an isolated `PI_CODING_AGENT_DIR="$(mktemp -d)" PI_OFFLINE=1 pi -e . --list-models` load check. |
| `bun run verify:all` | Runs smoke, format, lint, type-check, complete-suite, and integration commands; it is the CI and completion gate. |

Eregion commits `.pi/quality.json` with `bun run verify:all` as its required
command. Thus `/pbt`, `/pbr`, and `/b` run the same canonical gate while
dogfooding this package.

Before calling a change complete:

1. Run the focused regression test and then `bun run verify:all`.
2. Confirm collision behaviour when changing entrypoint/resources: a
   project/global override must win where intended, while the Butler persona
   remains package-wide.
3. Confirm that examples use package-relative source paths and that no secret,
   generated `acache/`, untracked `.pi/` state, or `node_modules/` artifact is
   added.

## Documentation boundaries

`README.md` is install/operator guidance. `extensions/eregion/one-for-all/docs.md`
is the detailed workflow-module guide. `docs/superpowers/plans/` and
`docs/superpowers/specs/` are decision history. Keep new skill references one
level below `SKILL.md` so agents can load only the branch relevant to their
task.

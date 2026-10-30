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

Tests are standalone `node:test` TypeScript files in `tests/`; this repository
does not declare an `npm test` script or a test-runner dependency. Use the
project’s established TypeScript-capable Node/Pi test invocation when available,
and run the relevant focused test before the wider suite. A plain Node 26 run
can execute tests that import only Node modules; tests importing Eregion
TypeScript through `.js` specifiers require the repository’s TypeScript-aware
execution environment.

Before calling a change complete:

1. Run the focused regression test and then the available wider test suite.
2. Run the isolated package-load smoke test above.
3. Confirm collision behaviour when changing entrypoint/resources: a
   project/global override must win where intended, while the Butler persona
   remains package-wide.
4. Confirm that examples use package-relative source paths and that no secret,
   generated `acache/`, `.pi/`, or `node_modules/` artifact is added.

## Documentation boundaries

`README.md` is install/operator guidance. `extensions/eregion/one-for-all/docs.md`
is the detailed workflow-module guide. `docs/superpowers/plans/` and
`docs/superpowers/specs/` are decision history. Keep new skill references one
level below `SKILL.md` so agents can load only the branch relevant to their
task.

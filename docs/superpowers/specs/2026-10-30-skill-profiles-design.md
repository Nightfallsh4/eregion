# Skill Profiles Design

## Intent

Make an Eregion session advertise only its everyday workflow skills by default. Keep specialist UI/design, wallet, and infrequently needed workflow-development guidance available as explicitly selected profiles, rather than removing it from the distribution.

## Goals

- Preserve globally available Eregion orientation, PBT, and Worktrunk skills.
- Preserve the core Superpowers process skills required to plan, implement, test, debug, review, and finish normal Eregion workflow work.
- Replace the vendored Superpowers extension's all-skills discovery with an Eregion-owned bootstrap that advertises only the selected core-process skill paths while retaining the `using-superpowers` bootstrap prompt.
- Define four consistently named profiles: `eregion-core` (always enabled), `eregion-ui`, `eregion-wallet`, and `eregion-workflow-dev` (all opt-in).
- Load optional Eregion profiles from `EREGION_SKILL_PROFILES`, a comma-separated list of profile names; accept `all` as a convenience alias.
- Keep per-skill collision handling: a project or global skill with the same name wins over any Eregion profile.
- Document how to select profiles for a single Pi invocation and a persistent shell environment.

## Profile contents

### `eregion-core` (always enabled)

- Eregion: `using-eregion`, `pbt`, and `using-worktrunk`.
- Superpowers process skills: `using-superpowers`, `brainstorming`, `systematic-debugging`, `test-driven-development`, `writing-plans`, `executing-plans`, `verification-before-completion`, `receiving-code-review`, `requesting-code-review`, `subagent-driven-development`, `dispatching-parallel-agents`, `using-git-worktrees`, and `finishing-a-development-branch`.

### `eregion-ui` (optional)

All existing specialist UI/design skills: `adapt`, `animate`, `audit`, `bolder`, `clarify`, `colorize`, `critique`, `delight`, `distill`, `extract`, `frontend-design`, `harden`, `normalize`, `onboard`, `optimize`, `polish`, and `quieter`.

### `eregion-wallet` (optional)

- `ows`.

### `eregion-workflow-dev` (optional)

- Eregion support skills: `find-skills` and `teach-impeccable`.
- Superpowers specialist-maintenance skills: `diagnosing-superpowers` and `writing-skills`.

## Non-goals

- Split the Eregion runtime extensions, agents, workflows, themes, or prompts into separate packages.
- Remove profile skills from the repository or change their skill content.
- Alter Pi's project/global skill precedence.
- Modify vendored Superpowers sources.
- Require a new package installation mechanism; profiles remain a capability of the existing `eregion` package.

## Architecture

Eregion keeps the single `eregion` package identity for installation compatibility; `eregion-core` is its default skill profile, not a separate package. The package's single entrypoint replaces the manifest-level vendored Superpowers extension with an Eregion-owned `core-process-skills` extension. That extension discovers a deliberate list of vendored core process skill directories and injects the existing `using-superpowers` bootstrap instructions.

`resources.ts` owns profile definitions and selection. It always discovers `skills/profiles/eregion-core`; when `EREGION_SKILL_PROFILES` contains one or more recognized optional profile names, it adds only those directories (or every optional directory for `all`). It filters every candidate through the existing collision check by skill name. This gives the default session a smaller catalogue while requiring no duplicate package source or package-manager configuration.

## Verification

Automated tests must demonstrate that default discovery returns core Eregion skills only, each optional profile is absent until selected, `all` selects every optional Eregion profile, blank/unknown profile entries do not enable optional skills, and a higher-priority project skill still suppresses the identically named bundled skill. Tests must also demonstrate that the core-process catalog includes the required bootstrap/process skills and excludes workflow-development specialists. Existing package-load smoke testing verifies that the revised package manifest starts successfully.

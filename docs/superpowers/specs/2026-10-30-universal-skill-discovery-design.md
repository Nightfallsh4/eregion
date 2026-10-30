# Universal Skill Discovery Design

## Intent

Make every Eregion and bundled Superpowers skill visible to Pi in every session, while retaining Pi's native lazy loading so only a skill's concise metadata is advertised until it is relevant.

## Goals

- Discover every Eregion skill below `skills/profiles/` by default, while retaining profile directories as organisational boundaries.
- Discover every vendored Superpowers skill by default through Eregion's owned bootstrap.
- Preserve the `using-superpowers` bootstrap prompt and the single Eregion package entrypoint.
- Preserve Eregion's per-skill project/global override behaviour.
- Remove the user-facing `EREGION_SKILL_PROFILES` activation requirement and document that full skill bodies are lazy-loaded by Pi.

## Non-goals

- Move or duplicate skill content.
- Change any `SKILL.md` instructions, role prompts, workflows, or extension collision policy.
- Modify vendored Superpowers sources.
- Guarantee that all skill descriptions have zero context cost; Pi must retain each skill's name, description, and path to route it.

## Architecture

`resources.ts` scans every child profile directory under `skills/profiles/`, returning each skill directory individually after applying the existing project/global same-name override check. Profile constants remain as labels for the on-disk layout, not runtime activation switches.

`core-process-skills.ts` derives its discovery paths from the full vendored `third_party/superpowers/skills/` directory. It still reads `using-superpowers` only to inject the bootstrap instructions, but no longer curates the available Superpowers skill paths.

## Verification

Tests must prove default Eregion discovery includes skills from core, UI, wallet, and workflow-development directories; a project override suppresses the matching Eregion path; Superpowers discovery includes all vendored skill directories including `diagnosing-superpowers` and `writing-skills`; and the package smoke test starts successfully.

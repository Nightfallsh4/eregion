---
name: using-eregion
description: Use when working in, modifying, installing, configuring, or explaining the Eregion Pi package; when choosing an Eregion workflow; or when locating its extensions, agents, skills, and tests.
---

# Using Eregion

Eregion is a portable Pi package, not an application project. Start with the
smallest reference that answers the task; do not re-explore the repository or
load every workflow document by habit.

## Quick route

| Need | Read |
| --- | --- |
| Locate behaviour, resources, overrides, or source of truth | [repository map](reference/repository-map.md) |
| Choose, start, resume, or configure PBT/DPBT/PBR/DPBR/just-build | [workflows](reference/workflows.md) |
| Use or modify package extensions and commands | [extensions](reference/extensions.md) |
| Install, develop, smoke-test, or verify this package | [development](reference/development.md) |

## Operating rules

1. Treat `extensions/eregion/` and `package.json` as runtime truth; historical
   plans/specs explain intent but may lag behaviour.
2. Check project and global Pi resources before assuming the bundled resource is
   active: Eregion deliberately yields to higher-priority skills and duplicate
   extensions.
3. Read only the named source module after selecting it from the relevant
   reference. Vendored `third_party/superpowers/` is upstream material, not a
   convenient place for package-specific changes.
4. `eregion-core` is the default profile. Inspect `resources.ts` when changing
   opt-in `EREGION_SKILL_PROFILES` behaviour; never make optional skills global
   merely because the catalogue is feeling lonely.

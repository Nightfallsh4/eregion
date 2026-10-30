# Skill Profiles Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Reduce Eregion’s default advertised skill catalogue to core workflow capabilities while retaining specialist skills as named opt-in profiles.

**Architecture:** Move Eregion-owned skills into profile directories and make `resources.ts` select the always-on `eregion-core` profile plus explicitly enabled optional profiles. Replace the manifest-loaded vendored Superpowers extension with an Eregion-owned bootstrap that preserves its startup guidance but selectively discovers only core process skill paths from the unmodified vendored tree.

**Tech Stack:** TypeScript ESM, Node.js `node:test`, Pi package/resource discovery APIs, existing vendored Superpowers skills.

**Spec:** `docs/superpowers/specs/2026-10-30-skill-profiles-design.md`

## Global Constraints

- `eregion-core` is always enabled and contains `using-eregion`, `pbt`, `using-worktrunk`, and the specified core Superpowers process skills.
- Optional profile names are exactly `eregion-ui`, `eregion-wallet`, and `eregion-workflow-dev`.
- `EREGION_SKILL_PROFILES` is comma-separated; `all` enables every optional profile.
- Unknown or blank profile values enable nothing beyond core.
- Existing project/global skills with the same name always win over bundled profile skills.
- Do not modify `third_party/superpowers/` or split runtime extensions, agents, workflows, themes, or prompts into separate packages.

## Review Focus

- A default package session must not receive UI, wallet, or workflow-development specialist skills; Task 1 exercises every profile-selection branch.
- Selecting one optional profile must not accidentally load another; Task 1 checks exact profile membership.
- A project-level skill override must suppress a bundled selected-profile skill just as it did before; Task 1 tests a temporary `.agents/skills` override.
- The removed manifest extension must be fully replaced: `using-superpowers` bootstrap instructions and core process skill discovery remain active; Task 2 checks exported core-process paths and package startup.
- Documentation must distinguish profile selection from installation and use the exact environment variable/profile names; Task 3 verifies the public guidance through the smoke-tested package behavior.

---

### Task 1: Introduce named Eregion skill profiles and collision-safe selection

**Files:**
- Move: `skills/*` to `skills/profiles/eregion-core/`, `skills/profiles/eregion-ui/`, `skills/profiles/eregion-wallet/`, and `skills/profiles/eregion-workflow-dev/`
- Modify: `extensions/eregion/resources.ts`
- Create: `tests/skill-profiles.test.ts`
- Modify: `tests/using-eregion-skill.test.ts`
- Modify: `tests/worktrunk-skill.test.ts`

**Interfaces:**
- Produces: `CORE_SKILL_PROFILE`, `OPTIONAL_SKILL_PROFILES`, `parseSkillProfiles(value?: string): string[]`, and `missingSkillPaths(cwd, profiles?)` from `resources.ts`.
- Consumes: existing project/global skill-name collision precedence.

- [ ] **Step 1: Write failing profile-discovery tests**

Create `tests/skill-profiles.test.ts` using temporary project directories. Assert core-only default discovery, exact opt-in discovery for each optional profile, the `all` alias, invalid/blank profile input, and a project override of a selected bundled skill. Update the two existing skill tests to use their expected new core-profile locations.

- [ ] **Step 2: Run focused tests to verify they fail**

Run: `npx tsx --test tests/skill-profiles.test.ts tests/using-eregion-skill.test.ts tests/worktrunk-skill.test.ts`

Expected: FAIL because profile exports/directories and profile-aware discovery do not exist.

- [ ] **Step 3: Move the skill directories and implement profile-aware discovery in `resources.ts`**

Keep profile constants and allowed names in `resources.ts`. Always add `eregion-core`, parse a supplied or environment value into known optional profile names, expand `all`, scan profile directories one skill at a time, and retain the existing higher-priority collision check for every candidate.

- [ ] **Step 4: Run focused profile tests to verify they pass**

Run: `npx tsx --test tests/skill-profiles.test.ts tests/using-eregion-skill.test.ts tests/worktrunk-skill.test.ts`

Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add skills extensions/eregion/resources.ts tests/skill-profiles.test.ts tests/using-eregion-skill.test.ts tests/worktrunk-skill.test.ts
git commit -m "feat: organize bundled skills into profiles"
```

### Task 2: Preserve only core Superpowers process skills at startup

**Files:**
- Create: `extensions/eregion/core-process-skills.ts`
- Modify: `extensions/eregion/index.ts`
- Modify: `package.json`
- Create: `tests/core-process-skills.test.ts`

**Interfaces:**
- Produces: `CORE_PROCESS_SKILL_NAMES`, `coreProcessSkillPaths()`, and default `registerCoreProcessSkills(pi)` from `core-process-skills.ts`.
- Consumes: the unmodified `third_party/superpowers/skills/<name>/` directories and the Pi `resources_discover`, `session_start`, `session_compact`, `agent_end`, and `context` events.

- [ ] **Step 1: Write failing core-process catalog tests**

Create tests that assert paths for every specified core process skill are returned, and that `diagnosing-superpowers` and `writing-skills` are absent. Exercise path existence so a renamed/missing vendored skill fails the test.

- [ ] **Step 2: Run the focused test to verify it fails**

Run: `npx tsx --test tests/core-process-skills.test.ts`

Expected: FAIL because the Eregion-owned core-process module does not exist.

- [ ] **Step 3: Implement `core-process-skills.ts` and wire it as the package bootstrap**

Copy only the necessary bootstrap mechanics into the Eregion-owned module: discover `coreProcessSkillPaths()`, reset/inject the `using-superpowers` body once per session/compaction cycle, and provide the Pi tool-mapping guidance. Import/register it from Eregion’s sole entrypoint. Remove the vendored extension from `package.json` but do not change vendored code.

- [ ] **Step 4: Run focused tests and package-load smoke test**

Run: `npx tsx --test tests/core-process-skills.test.ts tests/skill-profiles.test.ts && PI_CODING_AGENT_DIR="$(mktemp -d)" PI_OFFLINE=1 pi -e . --list-models`

Expected: PASS; the smoke test exits successfully without duplicate-extension warnings.

- [ ] **Step 5: Commit**

```bash
git add extensions/eregion/core-process-skills.ts extensions/eregion/index.ts package.json tests/core-process-skills.test.ts
git commit -m "feat: bootstrap only core process skills"
```

### Task 3: Document profile selection and update package orientation

**Files:**
- Modify: `README.md`
- Modify: `skills/profiles/eregion-core/using-eregion/SKILL.md`
- Modify: `skills/profiles/eregion-core/using-eregion/reference/repository-map.md`

**Interfaces:**
- Consumes: `EREGION_SKILL_PROFILES` and the profile names from Task 1.
- Produces: operator guidance for default/core behavior and opt-in UI, wallet, workflow-development profiles.

- [ ] **Step 1: Add profile usage documentation**

Describe the default `eregion-core` catalogue, list optional profile contents, give one-invocation and persistent-environment examples, and state that profile activation does not override project/global same-name skills. Update the orientation map to describe the profile layout and profile-aware fallback behavior.

- [ ] **Step 2: Run focused and full regression tests**

Run: `npx tsx --test tests/skill-profiles.test.ts tests/core-process-skills.test.ts tests/using-eregion-skill.test.ts tests/worktrunk-skill.test.ts && npx tsx --test tests/*.test.ts`

Expected: PASS with no test failures.

- [ ] **Step 3: Run final package verification and inspect the diff**

Run: `PI_CODING_AGENT_DIR="$(mktemp -d)" PI_OFFLINE=1 pi -e . --list-models && git diff --check && git status --short`

Expected: successful smoke test, no whitespace errors, and only profile/bootstrap/test/documentation changes.

- [ ] **Step 4: Commit**

```bash
git add README.md skills/profiles/eregion-core/using-eregion/SKILL.md skills/profiles/eregion-core/using-eregion/reference/repository-map.md
git commit -m "docs: explain Eregion skill profiles"
```

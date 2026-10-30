# Universal Skill Discovery Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make every bundled Eregion and Superpowers skill discoverable in every session while retaining Pi's lazy full-instruction loading.

**Architecture:** Treat `skills/profiles/` as an organisational layout rather than an activation boundary. Dynamically enumerate every Eregion profile directory with the existing collision-safe per-skill filter, and enumerate every vendored Superpowers skill through Eregion's owned bootstrap extension.

**Tech Stack:** TypeScript ESM, Node.js `node:test`, Pi resource discovery APIs.

**Spec:** `docs/superpowers/specs/2026-10-30-universal-skill-discovery-design.md`

## Global Constraints

- Every skill under `skills/profiles/` is discoverable without environment configuration.
- Every directory under `third_party/superpowers/skills/` with `SKILL.md` is discoverable.
- Project/global same-name skills continue to suppress Eregion-owned duplicates.
- Profile directories remain; `EREGION_SKILL_PROFILES` no longer affects discovery.
- Do not modify vendored Superpowers files.

## Review Focus

- A new profile directory must become discoverable without editing a hard-coded profile list; Task 1 exercises filesystem enumeration.
- A broken/non-skill directory must not be returned; Task 1 asserts only directories containing `SKILL.md` qualify.
- All vendored specialist skills must be visible, not only the previous process subset; Task 2 checks the actual directory-derived list.
- A project override must still win over an Eregion UI skill; Task 1 retains the override test.
- Documentation must not tell users to set a profile environment variable; Task 3 verifies replacement guidance.

---

### Task 1: Discover every Eregion skill profile by default

**Files:**
- Modify: `extensions/eregion/resources.ts`
- Modify: `tests/skill-profiles.test.ts`

**Interfaces:**
- Produces: `missingSkillPaths(cwd: string): string[]`, containing every bundled Eregion skill not overridden by a higher-priority copy.

- [ ] Write failing tests that assert default discovery includes representative core, UI, wallet, and workflow-development skills and excludes a non-skill fixture profile directory.
- [ ] Run `npx tsx --test tests/skill-profiles.test.ts` and observe the default-only behaviour fail the new assertions.
- [ ] Replace profile activation parsing with profile-directory enumeration and retain the existing per-skill collision check.
- [ ] Re-run `npx tsx --test tests/skill-profiles.test.ts` and confirm it passes.
- [ ] Commit the implementation and test.

### Task 2: Discover every vendored Superpowers skill

**Files:**
- Modify: `extensions/eregion/core-process-skills.ts`
- Modify: `tests/core-process-skills.test.ts`

**Interfaces:**
- Produces: `superpowersSkillPaths(): string[]`, containing every valid vendored Superpowers skill path.

- [ ] Write a failing test requiring the complete vendored discovery list, including the previously profile-gated specialist skills.
- [ ] Run `npx tsx --test tests/core-process-skills.test.ts` and observe the curated list fail.
- [ ] Implement deterministic filesystem discovery of vendored skill directories; keep the bootstrap injection based on `using-superpowers`.
- [ ] Re-run the focused test and then `PI_CODING_AGENT_DIR="$(mktemp -d)" PI_OFFLINE=1 pi -e . --list-models`.
- [ ] Commit the implementation and test.

### Task 3: Explain universal lazy discovery

**Files:**
- Modify: `README.md`
- Modify: `skills/profiles/eregion-core/using-eregion/SKILL.md`
- Modify: `skills/profiles/eregion-core/using-eregion/reference/repository-map.md`

- [ ] Replace opt-in profile instructions with universal-discovery guidance: profiles organise source only; Pi advertises metadata and loads full skill instructions only when relevant.
- [ ] Run focused discovery/documentation tests, the available complete suite, package smoke test, and `git diff --check`.
- [ ] Commit the documentation and plan/spec artifacts.

# Reproducible Eregion Verification Environment Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Establish Bun 1.4.0-based local/CI verification commands, an isolated Pi smoke test, and an Eregion-owned workflow quality gate.

**Architecture:** `package.json` exposes the stable command interface while a small POSIX shell script owns the stateful clean-install and isolated-Pi smoke procedure. A committed Bun version/lockfile and GitHub Actions workflow make the same `verify:all` command reproducible in CI; Eregion's `.pi/quality.json` delegates to that aggregate command so package workflows dogfood the completion gate.

**Tech Stack:** Bun 1.4.0, Bun test, Node.js 22.19.0 in CI, Pi CLI 1.4.0, POSIX shell, GitHub Actions, JSON quality profile.

**Spec:** `docs/superpowers/specs/2026-10-30-reproducible-verification-environment-design.md`

## Global Constraints

- Bun version is exactly `1.4.0`, recorded in `.bun-version` and used by CI.
- Pi is hosted by Node.js `>=22.19`; CI uses Node.js `22.19.0` and Pi CLI `1.4.0`.
- `verify:unit` forwards paths after `--`, so `bun run verify:unit -- tests/claude-subagent.test.ts` is the supported focused regression invocation.
- No verification command may require provider credentials, a real Claude CLI, Herdr, or online Pi model-catalog access.
- The smoke test must use a newly created `PI_CODING_AGENT_DIR`, `PI_OFFLINE=1`, and `pi -e . --list-models`, then clean up its temporary directory on success and failure.
- The committed Eregion profile must make `bun run verify:all` its required command; no separate ad-hoc quality command is permitted.

## Review Focus

- A clean checkout with no `node_modules` must install using the committed Bun lockfile before Pi loads the package; cover in the smoke shell test.
- A caller-provided focused test path must replace default discovery rather than silently running the complete suite; cover in the package-script contract test.
- The integration command must remain entirely fixture-backed and include Claude interactive-hook/reuse coverage; cover with exact expected test paths.
- The normal `.pi/` ignore rule must not hide the committed quality profile while continuing to ignore other local `.pi/` state; cover with ignore-rule assertions.
- CI must call only the aggregate public command after provisioning the pinned runtimes; cover with workflow-content assertions.

---

### Task 1: Lock the Bun environment and define the public verification interface

**Files:**
- Create: `.bun-version`
- Create: `bun.lock`
- Modify: `package.json`
- Create: `tests/verification-environment.test.ts`

**Interfaces:**
- Produces npm-style scripts `verify:unit`, `verify:integration`, `verify:package-smoke`, and `verify:all` callable through `bun run`.
- Produces a Bun lockfile accepted by `bun install --frozen-lockfile` in an archive-created clean checkout.

- [ ] **Step 1: Write failing command-contract tests**

Add tests that read `package.json` and assert all four `verify:*` script names exist, `verify:unit` delegates to `bun test` without fixed paths, `verify:integration` explicitly names every canned Claude/Herdr test, and `verify:all` composes the three canonical commands.

- [ ] **Step 2: Run the focused contract test to verify it fails**

Run: `bun test tests/verification-environment.test.ts`

Expected: FAIL because the manifest lacks the canonical scripts and Bun pin.

- [ ] **Step 3: Add the Bun pin, portable Bun lockfile, and scripts**

Create `.bun-version` containing `1.4.0`. Generate and commit `bun.lock` using Bun 1.4.0 without preserving host-specific absolute peer links from the existing npm lockfile. Add the scripts: `verify:unit` runs bare `bun test`; `verify:integration` names the five `tests/claude-*.test.ts` files; `verify:package-smoke` invokes `bash scripts/verify-package-smoke.sh`; and `verify:all` runs smoke, unit, then integration through `bun run`.

- [ ] **Step 4: Run the contract test and a focused regression to verify success**

Run: `bun test tests/verification-environment.test.ts && bun run verify:unit -- tests/claude-subagent.test.ts`

Expected: PASS; the focused command executes only the named test file.

- [ ] **Step 5: Prove frozen installation in an archive-created clean checkout**

Run: `tmp=$(mktemp -d); git archive --format=tar HEAD | tar -xf - -C "$tmp"; (cd "$tmp" && bun install --frozen-lockfile); rm -rf "$tmp"`

Expected: PASS with a resolved dependency tree and no lockfile rewrite.

- [ ] **Step 6: Commit the runtime and command interface**

```bash
git add .bun-version bun.lock package.json tests/verification-environment.test.ts
git commit -m "test: define reproducible Bun verification commands"
```

### Task 2: Implement isolated package smoke and dogfood quality profile

**Files:**
- Create: `scripts/verify-package-smoke.sh`
- Create: `.pi/quality.json`
- Modify: `.gitignore`
- Modify: `tests/verification-environment.test.ts`

**Interfaces:**
- Produces `scripts/verify-package-smoke.sh`, executable from repository root with exit status from the install/smoke checks.
- Produces a profile accepted by `readQualityConfig(process.cwd())` with `commands.verify` equal to `bun run verify:all` and `required: ["verify"]`.

- [ ] **Step 1: Extend failing tests for smoke isolation and quality profile**

Add assertions that the smoke script contains frozen Bun installation, `mktemp -d`, `PI_CODING_AGENT_DIR`, `PI_OFFLINE=1`, `pi -e . --list-models`, and cleanup through `trap`; assert the committed profile exposes only `verify: "bun run verify:all"` as its required gate; and assert `.gitignore` re-includes only `.pi/quality.json`.

- [ ] **Step 2: Run the focused contract test to verify it fails**

Run: `bun test tests/verification-environment.test.ts`

Expected: FAIL because the smoke script and tracked quality profile do not exist.

- [ ] **Step 3: Implement smoke script and tracked profile**

Write a `set -eu` shell script that resolves the repository root, runs `bun install --frozen-lockfile` there, allocates a temporary Pi config directory, registers cleanup before invoking `PI_CODING_AGENT_DIR="$dir" PI_OFFLINE=1 pi -e . --list-models`, and removes the directory on every exit. Update `.gitignore` to retain local `.pi/` exclusion except the profile, then add the one-command profile.

- [ ] **Step 4: Run profile/parser, contract, and smoke verification**

Run: `bun test tests/verification-environment.test.ts tests/lint-setup.test.ts && bun run verify:package-smoke`

Expected: PASS; Pi prints the offline no-models result and exits zero using an isolated configuration.

- [ ] **Step 5: Commit package smoke and quality gate**

```bash
git add scripts/verify-package-smoke.sh .pi/quality.json .gitignore tests/verification-environment.test.ts
git commit -m "test: dogfood Eregion verification quality gate"
```

### Task 3: Provision CI and document the completion gate

**Files:**
- Create: `.github/workflows/verify.yml`
- Modify: `README.md`
- Modify: `skills/using-eregion/reference/development.md`
- Modify: `tests/verification-environment.test.ts`

**Interfaces:**
- Produces a GitHub Actions verification job that checks out source, installs Node 22.19.0, Bun from `.bun-version`, Pi CLI 1.4.0, and calls exactly `bun run verify:all`.
- Produces concise local instructions for install, focused regression, full verification, package smoke, and the committed dogfood profile.

- [ ] **Step 1: Extend failing tests for CI and operator documentation**

Assert the CI workflow uses Node `22.19.0`, `.bun-version`, Pi CLI `1.4.0`, and `bun run verify:all`; assert README and development guidance document all four `verify:*` commands and the focused invocation.

- [ ] **Step 2: Run the focused verification-environment test to verify it fails**

Run: `bun test tests/verification-environment.test.ts`

Expected: FAIL because CI and the new instructions are absent.

- [ ] **Step 3: Add CI workflow and verification documentation**

Create the Ubuntu GitHub Actions workflow using `actions/setup-node`, `oven-sh/setup-bun`, and a global Pi CLI install before one `bun run verify:all` step. Document Bun 1.4.0, the Node/Pi host boundary, each command’s purpose, the focused test form, and the fact that `.pi/quality.json` executes the aggregate command for `/pbt`, `/pbr`, and `/b`.

- [ ] **Step 4: Run focused documentation/CI contract and complete local verification**

Run: `bun test tests/verification-environment.test.ts && bun run verify:all`

Expected: PASS; all Eregion tests, fixture-backed integration tests, and the isolated Pi package-load smoke test pass.

- [ ] **Step 5: Commit CI and operator guidance**

```bash
git add .github/workflows/verify.yml README.md skills/using-eregion/reference/development.md tests/verification-environment.test.ts
git commit -m "ci: verify Eregion with the canonical Bun gate"
```

## Self-review

- **Spec coverage:** Tasks 1–3 cover the Bun pin, canonical commands, focused/full/integration/smoke checks, portable installation, profile, CI, and documentation. No requirement is unassigned.
- **Step scan:** Each task begins with a failing contract test, implements a narrow configuration boundary, and ends with targeted verification plus a commit.
- **Type consistency:** The only public names are the four manifest scripts and the profile’s `verify` key; all later tasks reference these exact names.
- **Review Focus:** Every listed failure mode has an explicit Task 1–3 test step, with the clean-checkout case also executed as a shell-level proof.
- **Proportion:** The plan specifies interfaces and testable file contracts without embedding configuration bodies.

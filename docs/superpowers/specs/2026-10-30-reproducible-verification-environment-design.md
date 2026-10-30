# Reproducible Eregion Verification Environment

## Intent

Eregion needs one documented local and CI verification contract. Contributors and its own PBT, PBR, and just-build workflows must invoke the same named commands, so a completion claim has observable evidence rather than an optimistic pulse.

## Decisions

- **Bun 1.4.0** is the supported TypeScript test and package-script runtime. Commit `.bun-version` and a Bun lockfile. The current installed Bun selected by the user is 1.4.0.
- **Node.js 22.19 or newer** hosts Pi. CI uses Node 22.19.0, the minimum Pi-supported release, and installs the Pi CLI before the package smoke test.
- The Pi smoke test is deliberately a Pi/Node process, not a Bun process: it must load Eregion through the supported `pi -e` package path.
- All commands use `bun run` and are named in `package.json`:
  - `verify:unit` runs `bun test` and forwards explicit file paths supplied after `--`; with no path it runs Eregion's complete `tests/*.test.ts` suite.
  - `verify:integration` runs the deterministic Claude/Herdr-facing test group. It uses the repository's canned `tests/claude-fixture.mjs` and fake local executables; it must not require a real Claude login, network call, or Herdr installation.
  - `verify:package-smoke` first performs `bun install --frozen-lockfile`, then runs `PI_CODING_AGENT_DIR="$(mktemp -d)" PI_OFFLINE=1 pi -e . --list-models`, always removing the temporary agent directory.
  - `verify:all` composes package smoke, full tests, and Claude/Herdr integration in that order. It is the CI and human completion command.
- `.pi/quality.json` is committed despite the normal `.pi/` ignore rule. Its sole required gate is `bun run verify:all`, preventing the package's own workflows from drifting from CI. The ignore rules continue to exclude every other local `.pi/` artifact.
- A GitHub Actions workflow runs on Ubuntu with Bun from `.bun-version`, Node 22.19.0, and a freshly installed Pi CLI, then invokes only `bun run verify:all`.

## Goals

1. Make a focused regression run discoverable and shell-stable:
   `bun run verify:unit -- tests/claude-subagent.test.ts`.
2. Make the full TypeScript-capable Eregion suite and canned Claude/Herdr fixtures deterministic under Bun 1.4.0.
3. Prove package installation/module resolution from a clean checkout and package loading with an isolated Pi configuration and offline model catalog.
4. Provide one committed quality profile that PBT, PBR, and just-build execute without bespoke repository setup.
5. Give CI and reviewers one final command with complete evidence.

## Non-goals

- Rewriting Eregion extensions for Bun or replacing Pi's Node host.
- Contacting real Claude, providers, or network model catalogs during tests.
- Supporting unpinned Bun versions as equivalent verification environments.
- Changing consumer-project quality-profile generation; this profile is specifically Eregion's own dogfood configuration.

## Files and responsibilities

- `.bun-version` — exact Bun runtime pin.
- `bun.lock` — Bun's reproducible dependency resolution lockfile.
- `package.json` — canonical `verify:*` script interface.
- `scripts/verify-package-smoke.sh` — clean dependency installation and isolated Pi package-load smoke test.
- `.pi/quality.json` and `.gitignore` — committed Eregion quality gate while retaining local `.pi/` ignore protection.
- `.github/workflows/verify.yml` — CI environment provisioning and `verify:all` invocation.
- `tests/verification-environment.test.ts` — regression coverage for the canonical command/profile contract.
- `README.md` and `skills/using-eregion/reference/development.md` — developer-facing environment, focused-test, and completion-gate guidance.

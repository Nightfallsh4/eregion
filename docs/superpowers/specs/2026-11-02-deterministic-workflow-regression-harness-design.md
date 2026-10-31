# Deterministic Workflow Regression Harness

## Intent

Eregion's deterministic Claude/Pi workflow coverage is currently spread across the general unit suite and a short Claude/Herdr integration list. A contributor can run relevant tests individually, but no named command communicates or enforces the complete workflow-contract release gate. This change makes that contract a single discoverable target without duplicating tests or introducing an LLM skill.

## Decisions

- Add the Bun script `verify:workflow-regression`. It runs exactly these deterministic fixture suites in one Bun invocation, in this order:
  1. `tests/claude-permission-bridge.test.ts`
  2. `tests/guardrails-relay.test.ts`
  3. `tests/claude-subagent.test.ts`
  4. `tests/claude-phase-lifecycle.test.ts`
  5. `tests/claude-interactive-hook.test.ts`
  6. `tests/claude-interactive-reuse.test.ts`
  7. `tests/workflow-execution.test.ts`
  8. `tests/claude-review-workflow.test.ts`
- Retain `verify:integration` as the public compatibility command, but make it delegate to `bun run verify:workflow-regression`. Thus direct integration runs and `verify:all` always execute precisely the named workflow gate rather than a hand-maintained second list.
- The selected suites jointly assert all release scenarios:
  - Claude local Read/Write/Edit/Bash approvals, external-target prompt content, exact allow/reject/reject-and-stop responses, and cancellation denial (`claude-permission-bridge`).
  - Parent cancellation and fail-closed relay behavior (`guardrails-relay`).
  - Nonce-bound interactive handoffs plus malformed-input denial (`claude-interactive-hook`).
  - Reused Claude session relay continuity and safe cleanup across phases (`claude-interactive-reuse`).
  - Foreground Claude session creation, streamed handoff output, and resume (`claude-subagent`).
  - Durable phase lifecycle persistence and completed-phase replay prevention (`claude-phase-lifecycle`).
  - Workspace-trust polling without task replay, closed-pane replacement with session resume, bounded shell-readiness retry, persisted execution topology, and Pi/Claude executor dispatch (`workflow-execution`).
  - Existing Claude review/finalize workflow coverage retained from `verify:integration` (`claude-review-workflow`).
- Extend the manifest-contract regression test to pin the exact new command and its composition through `verify:integration` and `verify:all`.
- Document the release-gate command in the README and Eregion development reference alongside the canonical verification commands.

## Goals

1. Provide one named, deterministic command for the complete workflow/permission/handoff regression contract.
2. Preserve `verify:integration` and `verify:all` interfaces while ensuring both exercise the same target.
3. Keep the harness offline and fixture-only: no real Claude login, provider call, or Herdr installation.
4. Pin the test selection through tests so future additions cannot silently weaken or split the release gate.

## Non-goals

- Add new production workflow, guardrail, handoff, or Herdr behavior.
- Rewrite or duplicate existing scenario tests.
- Replace `verify:unit`, alter the package smoke test, or change CI's sole `verify:all` invocation.
- Create an LLM skill for what is a deterministic test command.

## Files and responsibilities

- `package.json` — adds the named workflow-regression command and delegates the compatibility integration command to it.
- `tests/verification-environment.test.ts` — locks the manifest command contract and exact constituent test files.
- `README.md` — describes when contributors should run the named workflow release gate.
- `skills/profiles/eregion-core/using-eregion/reference/development.md` — mirrors the contributor-facing command reference.

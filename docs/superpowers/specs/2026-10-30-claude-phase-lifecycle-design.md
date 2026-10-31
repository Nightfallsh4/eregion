# Claude Phase Lifecycle Design

## Intent

Make every Claude phase execution a durable, observable state machine so a repeated phase prompt is detected from persisted run data rather than reconstructed from terminal transcripts. The primary safety rule is:

> If a phase turn with the same role, phase, and task hash is already submitted and non-terminal, Eregion must not submit it again. It must recover or poll that recorded turn instead.

This applies to both the foreground streamed Claude CLI and the visible interactive Herdr Claude CLI.

## Scope

The change covers Claude-selected workflow roles that pass through `runSubagent()` and `runClaudeSubagent()`. Pi-native subagents retain their existing lifecycle. Existing per-role `agentSessions` remain as provider-session checkpoints; they are not replaced by the phase-turn ledger.

Out of scope: persisting Claude transcripts, permission payloads, relay credentials, or changing Claude's permission policy.

## Durable model

`WorkflowState` gains an optional `claudePhaseTurns` record keyed by a generated `phaseTurnId`. Every record has:

- `phaseTurnId`, role, phase, and SHA-256 task/prompt hash;
- lifecycle state;
- submission count;
- executor mode: `host-streamed` or `interactive-herdr`;
- creation, update, submission, and terminal timestamps;
- a bounded retry/resume history with timestamp and reason;
- active Claude session ID;
- Herdr agent, tab, and pane identity when relevant;
- interactive handoff path and nonce when relevant;
- terminal reason/error summary where relevant.

The lifecycle values are:

```text
created
  → terminal-ready
  → Claude-started
  → phase-prompt-submitted
  → waiting-for-permission | waiting-for-workspace-trust | working
  → handoff-written
  → handoff-validated
  → completed | failed | stopped
```

`completed`, `failed`, and `stopped` are terminal. The record retains its final diagnostic information and is never overwritten by a later turn.

A helper module owns transition validation, task hashing, exact-once lookup, and safe record updates. It rejects invalid transitions, duplicate submission increments, mismatched task hashes, and terminal-to-nonterminal transitions. The state writer persists every accepted transition atomically through the existing `saveState()` mechanism.

## Turn preparation and exact-once handling

Before either Claude submission mechanism is called, the runner obtains or creates a turn through a persistence-backed lifecycle callback:

1. Hash the exact task text and identify the role and phase.
2. Look for a matching existing turn for role, phase, task hash, and executor mode.
3. If no turn exists, create one, allocate/record session and interactive artifacts as applicable, then transition it to `phase-prompt-submitted` immediately before submission.
4. If a matching turn is terminal, create a new turn only when the caller intentionally starts a new phase attempt; link the retry/resume reason to the earlier record.
5. If a matching turn is non-terminal, never emit the task again. Interactive mode polls the recorded Herdr agent and recorded nonce-bound handoff. Host-streamed mode can only continue an in-process child; after process loss it records `stopped` with an explicit unrecoverable-host reason instead of silently replaying the prompt.

A submission count above one is invalid for a single `phaseTurnId`; retries are represented by a new turn with a new ID and history pointing to the earlier turn.

## Executor behaviour

### Host-streamed

`runClaudeSubagent()` records terminal readiness, Claude start, and prompt submission before writing the stream-json user-prompt frame. Claude permission control requests transition the turn to `waiting-for-permission`; regular assistant/tool events transition it to `working`. A structured result first records `handoff-written`, the existing handoff parser/validator records `handoff-validated`, then the successful phase is `completed`. Abort, timeout, malformed result, permission failure, spawn failure, and unexpected stream closure become `failed` or `stopped` with a reason.

The foreground process ID may be stored only as an ephemeral diagnostic if needed; it is not a resumability guarantee. A new parent process must not present `--resume` plus the original task as recovery of an unobserved foreground submission.

### Interactive Herdr

Before starting Claude, the executor records or allocates the Claude session and Herdr identities, then stores the generated handoff path and nonce. It records `Claude-started` after `herdr agent start` succeeds and `phase-prompt-submitted` immediately before `herdr agent prompt --wait`.

A blocked Herdr agent becomes `waiting-for-workspace-trust`; the existing polling path resumes the same submitted turn and must not call `herdr agent prompt` again. Permission relay activity becomes `waiting-for-permission`, and active/idle work becomes `working`. Once the nonce-bound file is found, the turn becomes `handoff-written`; after `readClaudeInteractiveHandoff()` succeeds it is `handoff-validated` and then `completed`.

A resume with a live Herdr agent or existing handoff polls/reuses it. A missing Herdr resource without a validated handoff is recorded as `stopped`, with identities and reason retained, rather than sending the old prompt again.

Interactive metadata retains only non-secret handoff coordinates and nonce in the ledger. The hook settings and relay endpoint remain private ephemeral files and continue to be cleaned between turns.

## Integration and observability

`SubagentOptions` gains a Claude-only phase-lifecycle callback/context. The workflow orchestrators and documentation/Get-Docs paths construct it from their `WorkflowState`, `saveState`, progress updater, and UI updater, so every Claude invocation shares one ledger implementation. Session checkpoints update the matching active turn's session/Herdr fields as well as the existing `agentSessions` record.

State summaries, reports, and inspect/status output display the latest Claude phase turns without printing raw tasks, prompts, nonces, relay data, or transcript contents. They include state, role/phase, mode, submission count, task-hash prefix, session/Herdr identifiers, and retry/resume reason.

## Compatibility and migration

The new field is optional. Existing persisted runs without `claudePhaseTurns` migrate lazily: the first new Claude phase creates a ledger entry. They do not invent historical turns from `agentSessions`, because such a reconstruction could falsely claim exact-once delivery.

## Verification

Fixture-backed tests cover transition validation, state persistence, host-streamed exactly-once submission, interactive trust recovery without a second Herdr prompt, stale/missing interactive resources, nonce-bound handoff validation, terminal diagnostics, and the absence of a ledger for Pi-only execution. The canonical offline verification remains `bun run verify:all`.

## Builder self-check

The implementation boundary is intentionally the Claude runner's final submit calls, not an orchestrator-only guard; this covers repair, review-finalization, documentation, and Get-Docs callers. The expected limitation of an interrupted foreground child is explicit: it must become an observable stopped turn, never a fictitious recovered turn or an automatic replay.

# ESF feature recovery and phase resume

## Why

Task #13 has a retained API feature and an untouched app feature. Its latest API repair passed the Reviewer and pinned checks but made no edits; ESF counted the missing new commit as a failed repair. The operator needs to re-review an existing feature and resume a failed run without discarding completed work or replaying an uncertain write.

## Operator actions

- **Re-review saved feature** selects a retained, previously published feature from the same assignment. Show the repo, run and short commit before requesting it. Re-enter the normal landing review and candidate checks, including integrated review for multi-repo tasks. Preserve the existing sibling features and the audit trail for failed attempts. Do not launch a Builder or change any target at admission.
- **Resume from <phase>** appears when the host can identify a valid, safe resume point. Show the pinned revision, the work that will be reused, and the first step that will actually run. If the previous phase finished, start at the next phase; if a retryable phase failed, rerun that phase from a validated input. Show a reason when unavailable.
- **Start fresh** remains an explicit fallback. Do not silently fall back to it. Keep the current pause, stop, cancellation, design approval and check approval controls distinct.

## Recovery and safety

Saved-feature review accepts only a retained feature commit pinned to the original assignment and previously published under its recorded run. Recheck the current task scope, route, run ownership and feature ref before using it. Reject stale requests, moved or deleted feature refs, and tasks with active or partial landing intent. Retain the original verification receipts with their revision; do not mark a failed repair as passing. Run the existing merge-candidate and combined integration gates independently. A repair that verifies its unchanged published base may return to this recovery path instead of demanding a dummy commit; a no-change run with no eligible saved feature is not a publishable change.

Resume must use explicit, host-bound checkpoints for known workflows, not dashboard labels, the latest log line, or an unvalidated native state file. A checkpoint binds assignment, workflow and version, repo and Git revision, pinned settings, completed handoffs, and the next permitted phase. Persist checkpoint and launch intent so repeated requests are idempotent and two workers cannot enter the same workspace. Restore in a fresh isolated workspace from the pinned state, or use the existing in-place resume only when its current safety constraints hold. Reusing a completed handoff does not prove or approve a later phase.

First support saved-feature review, existing safe pre-check/custom-workflow checkpoints, and built-in checkpoints with a completed plan or completed build and a known next step. For an interrupted write, resume only from a trusted snapshot taken before that write and tell the operator that partial edits will not be used. Do not replay a command that may have performed external effects or an uncertain landing. Re-enter the normal approval gate for commands not covered by a valid existing receipt; never synthesize an approval. If an old run has no compatible checkpoint, retain it and offer only the actions that can be proven safe.

## Verification

Exercise Task #13's shape with a multi-repo fixture: a no-change API repair can return the retained feature to review, the app feature is unchanged, no builder is launched, and nothing lands until the required candidate and integration checks pass. Test stale ref and stale action rejection, duplicate requests, safe resume without repeating earlier model phases, reapproval for outstanding checks, and refusal to replay an uncertain write or landing. Existing run state remains readable without migration to invented checkpoints.

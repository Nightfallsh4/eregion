---
name: using-worktrunk
description: Use when beginning feature development, updates, refactors, or other considerable changes; when a task needs an isolated workspace; or when creating, entering, inspecting, merging, or removing Git worktrees. Worktrunk MUST be used for worktrees.
---

# Using Worktrunk

Worktrunk MUST be used for worktrees. Never use raw `git worktree` commands to create a worktree, including as a fallback when `wt` is unavailable. This project intentionally overrides the generic Git fallback in `superpowers:using-git-worktrees`.

## Mandatory trigger for implementation work

Before making implementation changes, use this skill for:

- any feature development;
- any update or maintenance change;
- any refactor;
- any other considerable change; and
- any task that creates, enters, inspects, merges, or removes a Git worktree.

Using this skill does **not** automatically create a new worktree: first run the preflight, then reuse an existing isolated workspace or create one with Worktrunk when isolation is needed. Do this before editing files, running implementation commands, or delegating implementation work. Do not wait for the request to say “worktree”; feature, update, refactor, and considerable-change requests are themselves triggers.

## Preflight

```bash
command -v wt
wt --version
wt list --format=json
```

If `wt` is unavailable, worktree creation is blocked: report the missing tool and do not create a worktree until it is available. Do not use `git worktree add` as a fallback, even when `wt` is unavailable. Do not install Worktrunk, run `wt config shell install`, install a Pi plugin, or change Worktrunk configuration unless the user explicitly requests it.

## Create, enter, and inspect

| Need | Command |
| --- | --- |
| Create a feature workspace | `wt switch --create <branch> --format=json` |
| Create from an explicitly requested base | `wt switch --create <branch> --base=<base> --format=json` |
| Enter or materialise an existing branch | `wt switch <branch> --format=json` |
| Inspect all worktrees | `wt list --format=json` |
| Include CI and PR state | `wt list --full --format=json` |

Read `wt list --format=json` first. If the current worktree already isolates the task, reuse it; do not nest or create another worktree merely from habit.

Run either `wt switch --create ...` form as its own terminal command. Do not combine or attach a worktree-creation command to any other terminal command (including with `&&`, `;`, pipes, or command substitution); run preflight and post-create commands separately.

`wt switch` changes an interactive parent shell only when Worktrunk shell integration is active. A one-shot agent shell does **not** retain that directory. Read the returned JSON `path`, then run subsequent commands from that path (for example, `cd -- "<path>" && <command>`) or use absolute file paths. To start a separate agent CLI inside a selected worktree, use `wt switch ... -x <agent-command> -- <agent-arguments>`.

When Eregion Guardrails is active, a successful standalone `wt switch --create <branch> --format=json` verifies the returned Git linked-worktree path and adds that exact directory to the current project's whitelist. Always retain `--format=json`; without the machine-readable result Guardrails cannot verify and grant the created worktree.

## Lifecycle safety

Use ordinary Git commands inside the selected worktree for source control work. Use Worktrunk for the worktree lifecycle.

### Merge reference

Run `wt merge [<target>]` from the feature worktree; it merges the current branch into the target, which defaults to the repository's default branch. The normal merge squashes the feature commits, rebases the result onto the target, fast-forwards the target, and removes the merged worktree.

For a routine merge, use this reference rather than running `wt merge --help`; consult `--help` only when a required flag is not documented here. Use `--no-squash` to preserve the feature commits and `--no-remove` to retain the worktree until post-merge verification completes. Use `--format=json` when machine-readable output is required. Do not use `--no-commit`, `--no-rebase`, `--no-ff`, or `--stage` unless the user specifically requests the resulting behaviour.

- Run `wt merge [<target>]` only when the user explicitly asks to merge.
- After a successful merge into the intended target—`main`, `develop`, or another branch—the feature worktree MUST be cleaned up.
- First verify that the merge succeeded and that the target contains the feature branch's work. `wt merge` may remove the worktree itself; always confirm with `wt list --format=json`. If it remains, run `wt remove [<branch>]` without force. This required post-merge cleanup does not need a separate removal request.
- If the branch is not confirmed merged, `wt remove [<branch>]` still requires the user's explicit removal request. Ask again before adding `--force`/`-f`, `--force-delete`/`-D`, or `--reap`; each can discard work, delete unmerged branches, or terminate processes.
- Do not treat “the task is complete” as consent to merge or clean up before a successful merge; after that merge, cleanup is mandatory.

## Never create a raw Git worktree

| Temptation | Required response |
| --- | --- |
| “`git worktree add` is quicker.” | Use `wt switch --create`; it applies the configured path, hooks, and lifecycle. |
| “`wt` is missing, so use `git worktree add`.” | Stop: report that Worktrunk is unavailable and do not create a worktree. |
| “The branch exists, so use `git worktree add`.” | Use `wt switch <branch>`; it creates the branch’s configured worktree if needed. |
| “Delete it now; it is probably merged.” | Verify the merge into its intended target first; never delete an unmerged worktree by assumption. |
| “The merge is done; leaving the worktree is harmless.” | Run `wt list --format=json`; if it remains after a confirmed merge, remove it without force and verify it is gone. |
| “Force it; the agent is in a hurry.” | Stop and obtain explicit approval for the exact force flag. |

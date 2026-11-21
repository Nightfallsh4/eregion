---
name: using-git-worktrees
description: Use when starting feature work that needs isolation from current workspace or before executing implementation plans - use worktrunk by default for worktree management, with native tools or git worktree as fallbacks
---

# Using Git Worktrees

## Overview

Ensure work happens in an isolated workspace. **When Worktrunk is available, you MUST use it for worktree management.** Only when Worktrunk is unavailable may you use your platform's native worktree tools; fall back to manual Git worktrees only when neither is available.

**Core principle:** Detect existing isolation first. Then use Worktrunk when available. Next use native tools. Finally fall back to Git. Never fight the harness.

**Announce at start:** "I'm using the using-git-worktrees skill to set up an isolated workspace."

## Step 0: Detect Existing Isolation

**Before creating anything, check if you are already in an isolated workspace.**

```bash
GIT_DIR=$(cd "$(git rev-parse --git-dir)" 2>/dev/null && pwd -P)
GIT_COMMON=$(cd "$(git rev-parse --git-common-dir)" 2>/dev/null && pwd -P)
BRANCH=$(git branch --show-current)
```

**Submodule guard:** `GIT_DIR != GIT_COMMON` is also true inside git submodules. Before concluding "already in a worktree," verify you are not in a submodule:

```bash
# If this returns a path, you're in a submodule, not a worktree — treat as normal repo
git rev-parse --show-superproject-working-tree 2>/dev/null
```

**If `GIT_DIR != GIT_COMMON` (and not a submodule):** You are already in a linked worktree. Skip to Step 2 (Project Setup). Do NOT create another worktree.

Report with branch state:
- On a branch: "Already in isolated workspace at `<path>` on branch `<name>`."
- Detached HEAD: "Already in isolated workspace at `<path>` (detached HEAD, externally managed). Branch creation needed at finish time."

**If `GIT_DIR == GIT_COMMON` (or in a submodule):** You are in a normal repo checkout.

Has the user already indicated their worktree preference in your instructions? If not, ask for consent before creating a worktree:

> "Would you like me to set up an isolated worktree? It protects your current branch from changes."

Honor any existing declared preference without asking. If the user declines consent, work in place and skip to Step 2.

## Step 1: Create Isolated Workspace

**You have three mechanisms. Try them in this order.**

### 1a. Worktrunk (mandatory when available)

The user has asked for an isolated workspace (Step 0 consent). First check whether Worktrunk is available:

```bash
command -v wt >/dev/null 2>&1
```

**If this succeeds, you MUST use Worktrunk** to create and manage the worktree, then skip to Step 2. Do not substitute a native harness tool or `git worktree add` merely because it appears more convenient.

Only proceed to Step 1b when Worktrunk is unavailable.

### 1b. Native Worktree Tools

Do you have a native way to create a worktree? It might be a tool with a name like `EnterWorktree`, `WorktreeCreate`, a `/worktree` command, or a `--worktree` flag. If you do, use it and skip to Step 2.

Native tools handle directory placement, branch creation, and cleanup automatically. Using `git worktree add` when you have a native tool creates phantom state your harness can't see or manage.

Only proceed to Step 1c if neither Worktrunk nor a native worktree tool is available.

### 1c. Git Worktree Fallback

**Only use this if Steps 1a and 1b do not apply** — Worktrunk and native worktree tools are unavailable. Create a worktree manually using Git.

#### Directory Selection

Follow this priority order. Explicit user preference always beats observed filesystem state.

1. **Check your instructions for a declared worktree directory preference.** If the user has already specified one, use it without asking.

2. **Check for an existing project-local worktree directory:**
   ```bash
   ls -d .worktrees 2>/dev/null     # Preferred (hidden)
   ls -d worktrees 2>/dev/null      # Alternative
   ```
   If found, use it. If both exist, `.worktrees` wins.

3. **If there is no other guidance available**, default to `.worktrees/` at the project root.

#### Safety Verification (project-local directories only)

**MUST verify directory is ignored before creating worktree:**

```bash
git check-ignore -q .worktrees 2>/dev/null || git check-ignore -q worktrees 2>/dev/null
```

**If NOT ignored:** Add to .gitignore, commit the change, then proceed.

**Why critical:** Prevents accidentally committing worktree contents to repository.

#### Create the Worktree

```bash
# Determine path based on chosen location
path="$LOCATION/$BRANCH_NAME"

git worktree add "$path" -b "$BRANCH_NAME"
cd "$path"
```

**Sandbox fallback:** If `git worktree add` fails with a permission error (sandbox denial), tell the user the sandbox blocked worktree creation and you're working in the current directory instead. Then run setup and baseline tests in place.

## Step 2: Project Setup

Auto-detect and run appropriate setup:

```bash
# Node.js
if [ -f package.json ]; then npm install; fi

# Rust
if [ -f Cargo.toml ]; then cargo build; fi

# Python
if [ -f requirements.txt ]; then pip install -r requirements.txt; fi
if [ -f pyproject.toml ]; then poetry install; fi

# Go
if [ -f go.mod ]; then go mod download; fi
```

## Step 3: Verify Clean Baseline

Run tests to ensure workspace starts clean:

```bash
# Use project-appropriate command
npm test / cargo test / pytest / go test ./...
```

**If tests fail:** Report failures, ask whether to proceed or investigate.

**If tests pass:** Report ready.

### Report

```
Worktree ready at <full-path>
Tests passing (<N> tests, 0 failures)
Ready to implement <feature-name>
```

## Step 4: Clean Up After Merge (Required)

After a successful merge into the intended target—`main`, `develop`, or another branch—the feature worktree MUST be cleaned up.

Do not remove a workspace merely because implementation is complete: first confirm that its branch is merged into the intended target. Once confirmed, use the lifecycle manager that created it (Worktrunk or a native worktree tool); for a manually created Git worktree, use `git worktree remove <path>`. Verify that the worktree no longer appears in `wt list`, the native tool's listing, or `git worktree list`.

Never use a force-removal option merely to make cleanup succeed. If the branch is not merged, report that fact and retain the worktree unless the user explicitly directs an unmerged-worktree removal.

## Quick Reference

| Situation | Action |
|-----------|--------|
| Already in linked worktree | Skip creation (Step 0) |
| In a submodule | Treat as normal repo (Step 0 guard) |
| Worktrunk (`wt`) available | MUST use it (Step 1a) |
| Worktrunk unavailable; native worktree tool available | Use it (Step 1b) |
| Neither Worktrunk nor a native tool available | Git worktree fallback (Step 1c) |
| `.worktrees/` exists | Use it (verify ignored) |
| `worktrees/` exists | Use it (verify ignored) |
| Both exist | Use `.worktrees/` |
| Neither exists | Check instruction file, then default `.worktrees/` |
| Directory not ignored | Add to .gitignore + commit |
| Permission error on create | Sandbox fallback, work in place |
| Tests fail during baseline | Report failures + ask |
| Feature branch successfully merged | Clean up its worktree and verify removal |
| No package.json/Cargo.toml | Skip dependency install |

## Common Rationalizations

| Excuse | Reality |
|--------|---------|
| "I'm obviously not in a worktree — no need to check" | Run Step 0. Harness-created isolation and submodules both fool eyeballing; the detection commands settle it. |
| "A native tool or `git worktree add` is quicker than Worktrunk" | When `wt` is available, Worktrunk is mandatory. Otherwise, a native tool (e.g. `EnterWorktree`) owns placement, branching, and cleanup; bypassing it with Git creates phantom state your harness can't see or manage. |
| "The worktree directory is surely ignored already" | Run `git check-ignore`. An unignored worktree directory commits the whole tree into the repo. |
| "Any directory name works" | Explicit instructions beat an existing project-local directory, which beats the `.worktrees/` default. |
| "The workspace is fresh — baseline tests can wait" | A dirty baseline makes every later failure ambiguous. Run the tests now; proceeding past failures is your human partner's call. |
| "The branch is merged, so leaving its worktree is harmless" | A merged feature worktree is stale state. Clean it up with its lifecycle manager and verify it is gone. |

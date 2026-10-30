# Guardrail Worktree Permissions Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Automatically grant the current Pi project's Guardrails access to a newly created, verified Worktrunk worktree after a successful direct `wt switch --create` invocation.

**Architecture:** Extend the existing Guardrails extension at Pi's `tool_result` boundary. After a successful, machine-readable Worktrunk create result, it will parse the reported path, canonicalise it, verify that it is a linked worktree of the current Git repository, and add that exact directory to the current project's existing Guardrails whitelist. It will not trust a parent directory, a shell-supplied path, or merely JSON-shaped command output.

**Tech Stack:** TypeScript ESM, Pi Extension API `tool_result` lifecycle hook, Node.js `fs` and `child_process`, Git worktree metadata, Bun test runner.

**Spec:** Conversation-approved Worktrunk lifecycle grant design, 2026-10-30.

## Global Constraints

- Recognise only a direct successful `wt switch --create … --format=json` Bash invocation; do not authorise raw `git worktree` commands, shell-wrapped commands, or broad directory patterns.
- Grant only the created worktree's canonical absolute directory, after confirming it belongs to the current repository's linked-worktree set.
- Persist through the existing project Guardrails whitelist (`<source-worktree>/.pi/guardrails.json`) so Guardrails permits descendant read, write, and edit operations under that exact worktree.
- Keep Guardrails fail-closed: malformed output, a failed Bash result, a nonexistent path, a non-Git directory, or a worktree from another repository must result in no grant.
- Preserve the current manual `/guardrails-allow` flow and all sensitive-path protections outside the explicitly approved created worktree.
- Do not install or configure Worktrunk plugins, mutate user Worktrunk configuration, or add a repository `.config/wt.toml` hook.
- Automatic revocation on `wt remove` is out of scope: deletion is asynchronous by default and grants remain limited to a no-longer-existing exact path; the existing whitelist file remains the explicit revocation interface.

## Review Focus

- A command that contains `wt` but is not the narrow direct create invocation must never create a whitelist entry.
- A successful-looking JSON result for an arbitrary directory or a different Git repository must be rejected rather than trusted.
- A failed, truncated, malformed, or missing `--format=json` Bash result must leave the whitelist unchanged.
- Existing project whitelist entries must survive automatic grants and repeated handling of the same create result must remain idempotent.
- The stored path must be canonical and exact, so sibling-prefix paths retain normal Guardrails prompts.

---

### Task 1: Add a verified Worktrunk creation grant to Guardrails

**Files:**
- Modify: `extensions/eregion/global/guardrail-policy.ts`
- Modify: `extensions/eregion/global/guardrails.ts`
- Modify: `tests/guardrails.test.ts`

**Interfaces:**
- Produces: `grantCreatedWorktrunkPath(command: string, output: string, cwd: string): string | undefined` from `guardrail-policy.ts`; it returns the canonical granted path only when the invocation/result pair represents a newly created linked worktree of `cwd`'s Git repository.
- Consumes: the existing `addWhitelistedPath("project", path, cwd)` writer and Pi's Bash `tool_result` event (`event.input.command`, `event.content`, `event.isError`).

- [ ] **Step 1: Write failing tests for an automatic grant and fail-closed rejections**

Extend `tests/guardrails.test.ts`'s extension harness to retain the `tool_result` handler and dispatch a Bash result with text content. Build real temporary Git repositories and a linked worktree fixture. Add tests that:

```ts
assert.equal(await createdWorktreeResult(
  `wt switch --create feature --format=json`,
  JSON.stringify({ action: "created", path: linkedWorktree }),
), undefined);
assert.deepEqual(readWhitelist(source), { whitelist: [realpathSync(linkedWorktree)] });
assert.equal(await harness(source).call("read", { path: realpathSync(linkedWorktree) }), undefined);
assert.equal(await harness(source).call("write", { path: join(linkedWorktree, "new.txt") }), undefined);
assert.equal(await harness(source).call("edit", { path: join(linkedWorktree, "existing.txt") }), undefined);
```

Add independent rejection assertions for a failed Bash result, malformed/non-JSON output, a direct command missing `--format=json`, and a JSON `path` that is not a linked worktree of the source repository. Each rejected case must leave the project whitelist absent or unchanged.

- [ ] **Step 2: Run the focused regression test to verify it fails**

Run: `bun run verify:unit -- tests/guardrails.test.ts`

Expected: FAIL because Guardrails has no `tool_result` handler that records a Worktrunk-created worktree path.

- [ ] **Step 3: Implement `grantCreatedWorktrunkPath` in `extensions/eregion/global/guardrail-policy.ts`**

Parse only a standalone direct Worktrunk create command containing `wt switch`, `--create` (or `-c`), and `--format=json`. Parse the success result's JSON object and require `action === "created"` plus a string `path`. Resolve the path with `realpathSync`, use Git's worktree metadata from the source repository to confirm that canonical path is a linked worktree of the same repository, then call `addWhitelistedPath("project", canonicalPath, cwd)`. Return `undefined` for every invalid or unverifiable case without creating a parent or pattern grant.

- [ ] **Step 4: Register the post-execution lifecycle hook in `extensions/eregion/global/guardrails.ts`**

Register a `tool_result` handler alongside the existing `tool_call` gate. It must ignore non-Bash results and error results, safely extract the Bash text output, call `grantCreatedWorktrunkPath(event.input.command, output, ctx.cwd)`, and issue a concise UI notification only when an exact path was added or already present. It must never change the Bash result or throw into Pi's tool lifecycle when parsing/verification fails.

- [ ] **Step 5: Run the focused regression test to verify it passes**

Run: `bun run verify:unit -- tests/guardrails.test.ts`

Expected: PASS, demonstrating automatic access for the real linked worktree and no grant for every unverified case.

- [ ] **Step 6: Commit the completed guarded lifecycle feature**

```bash
git add extensions/eregion/global/guardrail-policy.ts extensions/eregion/global/guardrails.ts tests/guardrails.test.ts
git commit -m "feat: grant guardrails access to new worktrees"
```

### Task 2: Document the supported automatic path

**Files:**
- Modify: `skills/profiles/eregion-core/using-worktrunk/SKILL.md`
- Modify: `README.md`

**Interfaces:**
- Consumes: the Task 1 direct `wt switch --create <branch> --format=json` contract.
- Produces: operator and agent guidance that Worktrunk creation through Pi records only the verified exact worktree path in the current project Guardrails whitelist.

- [ ] **Step 1: Update the Worktrunk skill and README**

In the Worktrunk skill, retain the explicit JSON create command and explain that Eregion observes its successful result to persist an exact project-whitelist entry. In README's Guardrails section, describe the direct-command and verification requirements, explain that the grant covers read/write/edit descendants of the created worktree, and state that it does not trust arbitrary paths or grant the common parent directory.

- [ ] **Step 2: Run the package completion gate**

Run: `bun run verify:all`

Expected: package smoke test, all unit tests, and Claude/Herdr integration fixtures PASS with no failures.

- [ ] **Step 3: Commit the completed documentation**

```bash
git add README.md skills/profiles/eregion-core/using-worktrunk/SKILL.md
git commit -m "docs: explain automatic worktree guardrails access"
```

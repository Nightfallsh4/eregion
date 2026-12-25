import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { missingSkillPaths } from "../extensions/eregion/resources.js";

const skillDirectory = path.resolve(
	import.meta.dirname,
	"..",
	"skills",
	"profiles",
	"eregion-core",
	"using-worktrunk",
);

test("discovers the bundled Worktrunk skill when no higher-priority copy exists", () => {
	assert.ok(missingSkillPaths(process.cwd()).includes(skillDirectory));
});

test("requires Worktrunk to create every worktree", () => {
	const skill = readFileSync(path.join(skillDirectory, "SKILL.md"), "utf8");
	assert.match(
		skill,
		/^description: Use when .*Worktrunk MUST be used for worktrees\.$/m,
	);
	assert.match(skill, /Worktrunk MUST be used for worktrees\./);
	assert.match(
		skill,
		/Do not use `git worktree add` as a fallback, even when `wt` is unavailable\./,
	);
});

test("documents standard Worktrunk merge semantics without a help detour", () => {
	const skill = readFileSync(path.join(skillDirectory, "SKILL.md"), "utf8");

	assert.match(
		skill,
		/Run `wt merge \[<target>\]` from the feature worktree; it merges the current branch into the target, which defaults to the repository's default branch\./,
	);
	assert.match(
		skill,
		/For a routine merge, use this reference rather than running `wt merge --help`; consult `--help` only when a required flag is not documented here\./,
	);
	assert.match(
		skill,
		/Use `--no-squash` to preserve the feature commits and `--no-remove` to retain the worktree until post-merge verification completes\./,
	);
});

test("requires cleanup after a confirmed merge", () => {
	const worktrunkSkill = readFileSync(
		path.join(skillDirectory, "SKILL.md"),
		"utf8",
	);
	const gitWorktreesSkill = readFileSync(
		path.resolve(
			import.meta.dirname,
			"..",
			"third_party",
			"superpowers",
			"skills",
			"using-git-worktrees",
			"SKILL.md",
		),
		"utf8",
	);

	assert.match(
		worktrunkSkill,
		/After a successful merge into the intended target—`main`, `develop`, or another branch—the feature worktree MUST be cleaned up\./,
	);
	assert.match(
		gitWorktreesSkill,
		/After a successful merge into the intended target—`main`, `develop`, or another branch—the feature worktree MUST be cleaned up\./,
	);
});

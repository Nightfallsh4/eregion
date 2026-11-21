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

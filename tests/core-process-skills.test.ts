import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { CORE_PROCESS_SKILL_NAMES, coreProcessSkillPaths, processSkillPaths } from "../extensions/eregion/core-process-skills.js";

const required = [
	"using-superpowers",
	"brainstorming",
	"systematic-debugging",
	"test-driven-development",
	"writing-plans",
	"executing-plans",
	"verification-before-completion",
	"receiving-code-review",
	"requesting-code-review",
	"subagent-driven-development",
	"dispatching-parallel-agents",
	"using-git-worktrees",
	"finishing-a-development-branch",
];

test("core process discovery advertises the required workflow skills and only those skills", () => {
	assert.deepEqual(CORE_PROCESS_SKILL_NAMES, required);

	const paths = coreProcessSkillPaths();
	assert.deepEqual(paths.map((skillPath) => path.basename(skillPath)), required);
	assert.ok(paths.every((skillPath) => existsSync(path.join(skillPath, "SKILL.md"))));
	assert.ok(!paths.some((skillPath) => skillPath.endsWith("diagnosing-superpowers")));
	assert.ok(!paths.some((skillPath) => skillPath.endsWith("writing-skills")));
});

test("the workflow-development profile adds only its specialist Superpowers skills", () => {
	const names = processSkillPaths(["eregion-workflow-dev"]).map((skillPath) => path.basename(skillPath));

	assert.ok(names.includes("diagnosing-superpowers"));
	assert.ok(names.includes("writing-skills"));
	assert.ok(!processSkillPaths(["eregion-ui"]).some((skillPath) => skillPath.endsWith("diagnosing-superpowers")));
});

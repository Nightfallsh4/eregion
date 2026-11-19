import assert from "node:assert/strict";
import { existsSync, readdirSync } from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { superpowersSkillPaths } from "../extensions/eregion/core-process-skills.js";

const vendoredRoot = path.resolve(
	import.meta.dirname,
	"..",
	"third_party",
	"superpowers",
	"skills",
);
const vendoredSkills = readdirSync(vendoredRoot, { withFileTypes: true })
	.filter(
		(entry) =>
			entry.isDirectory() &&
			existsSync(path.join(vendoredRoot, entry.name, "SKILL.md")),
	)
	.map((entry) => entry.name)
	.sort();

test("Superpowers discovery advertises every vendored skill", () => {
	const paths = superpowersSkillPaths();
	assert.deepEqual(
		paths.map((skillPath) => path.basename(skillPath)).sort(),
		vendoredSkills,
	);
	assert.ok(
		paths.every((skillPath) => existsSync(path.join(skillPath, "SKILL.md"))),
	);
	assert.ok(vendoredSkills.includes("diagnosing-superpowers"));
	assert.ok(vendoredSkills.includes("writing-skills"));
});

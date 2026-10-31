import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { missingSkillPaths } from "../extensions/eregion/resources.js";

const skillRoot = path.resolve(
	import.meta.dirname,
	"..",
	"skills",
	"profiles",
	"eregion-core",
	"using-eregion",
);
const references = [
	"repository-map.md",
	"workflows.md",
	"extensions.md",
	"development.md",
];

test("discovers the bundled Eregion orientation skill when no higher-priority copy exists", () => {
	assert.ok(missingSkillPaths(process.cwd()).includes(skillRoot));
});

test("Eregion orientation skill provides progressive, directly linked references", () => {
	const skill = readFileSync(path.join(skillRoot, "SKILL.md"), "utf8");
	assert.match(skill, /^---\nname: using-eregion\ndescription: Use when/m);

	for (const reference of references) {
		assert.ok(
			existsSync(path.join(skillRoot, "reference", reference)),
			`missing ${reference}`,
		);
		assert.match(
			skill,
			new RegExp(`\\(reference/${reference.replace(".", "\\.")}\\)`),
		);
	}
});

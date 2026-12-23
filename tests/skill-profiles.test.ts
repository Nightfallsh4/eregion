import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { missingSkillPaths } from "../extensions/eregion/resources.js";

const names = (paths: string[]) =>
	paths.map((skillPath) => path.basename(skillPath)).sort();
const bundledSkills = [
	"find-skills",
	"impeccable",
	"ows",
	"pbt",
	"unslop",
	"using-eregion",
	"using-worktrunk",
].sort();

test("default discovery advertises every bundled Eregion skill", () => {
	assert.deepEqual(names(missingSkillPaths(process.cwd())), bundledSkills);
});

test("a project skill overrides its same-named bundled Eregion skill", (t) => {
	const cwd = fs.mkdtempSync(
		path.join(os.tmpdir(), "eregion-skill-discovery-"),
	);
	t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
	const override = path.join(cwd, ".agents", "skills", "impeccable");
	fs.mkdirSync(override, { recursive: true });
	fs.writeFileSync(
		path.join(override, "SKILL.md"),
		"---\nname: impeccable\ndescription: project override\n---\n",
		"utf8",
	);

	const discovered = names(missingSkillPaths(cwd));
	assert.ok(!discovered.includes("impeccable"));
	assert.equal(discovered.length, bundledSkills.length - 1);
});

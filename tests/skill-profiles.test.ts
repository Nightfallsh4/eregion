import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { missingSkillPaths } from "../extensions/eregion/resources.js";

const names = (paths: string[]) =>
	paths.map((skillPath) => path.basename(skillPath)).sort();
const bundledSkills = [
	"adapt",
	"animate",
	"audit",
	"bolder",
	"clarify",
	"colorize",
	"critique",
	"delight",
	"distill",
	"extract",
	"find-skills",
	"frontend-design",
	"harden",
	"normalize",
	"onboard",
	"optimize",
	"ows",
	"pbt",
	"polish",
	"quieter",
	"teach-impeccable",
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
	const override = path.join(cwd, ".agents", "skills", "frontend-design");
	fs.mkdirSync(override, { recursive: true });
	fs.writeFileSync(
		path.join(override, "SKILL.md"),
		"---\nname: frontend-design\ndescription: project override\n---\n",
		"utf8",
	);

	const discovered = names(missingSkillPaths(cwd));
	assert.ok(!discovered.includes("frontend-design"));
	assert.equal(discovered.length, bundledSkills.length - 1);
});

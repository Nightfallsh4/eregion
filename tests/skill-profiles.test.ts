import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import {
	CORE_SKILL_PROFILE,
	OPTIONAL_SKILL_PROFILES,
	missingSkillPaths,
	parseSkillProfiles,
} from "../extensions/eregion/resources.js";

const root = path.resolve(import.meta.dirname, "..", "skills", "profiles");
const names = (paths: string[]) => paths.map((skillPath) => path.basename(skillPath)).sort();
const coreSkills = ["pbt", "using-eregion", "using-worktrunk"];
const uiSkills = [
	"adapt", "animate", "audit", "bolder", "clarify", "colorize", "critique", "delight", "distill", "extract",
	"frontend-design", "harden", "normalize", "onboard", "optimize", "polish", "quieter",
];

test("default discovery advertises only the always-on eregion-core skills", () => {
	const discovered = missingSkillPaths(process.cwd(), []);

	assert.equal(CORE_SKILL_PROFILE, "eregion-core");
	assert.deepEqual(names(discovered), coreSkills);
	assert.ok(discovered.every((skillPath) => skillPath.startsWith(path.join(root, CORE_SKILL_PROFILE))));
});

test("optional profiles are enabled only when explicitly selected", () => {
	assert.deepEqual(parseSkillProfiles("eregion-ui"), ["eregion-ui"]);
	assert.deepEqual(parseSkillProfiles("eregion-wallet, eregion-workflow-dev"), ["eregion-wallet", "eregion-workflow-dev"]);
	assert.deepEqual(parseSkillProfiles("eregion-ui,eregion-ui"), ["eregion-ui"]);
	assert.deepEqual(parseSkillProfiles(" ,unknown,eregion-core"), []);
	assert.deepEqual(OPTIONAL_SKILL_PROFILES, ["eregion-ui", "eregion-wallet", "eregion-workflow-dev"]);

	const ui = names(missingSkillPaths(process.cwd(), ["eregion-ui"]));
	assert.deepEqual(ui, [...coreSkills, ...uiSkills].sort());
	assert.ok(!ui.includes("ows"));
	assert.ok(!ui.includes("find-skills"));

	const wallet = names(missingSkillPaths(process.cwd(), ["eregion-wallet"]));
	assert.deepEqual(wallet, [...coreSkills, "ows"].sort());
	assert.ok(!wallet.includes("frontend-design"));
});

test("the all profile alias enables every optional Eregion skill profile", () => {
	const discovered = names(missingSkillPaths(process.cwd(), parseSkillProfiles("all")));

	for (const skill of ["frontend-design", "ows", "find-skills", "teach-impeccable"]) {
		assert.ok(discovered.includes(skill), `${skill} should be present when all profiles are selected`);
	}
});

test("a project skill overrides a selected bundled profile skill", (t) => {
	const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "eregion-skill-profiles-"));
	t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
	const override = path.join(cwd, ".agents", "skills", "frontend-design");
	fs.mkdirSync(override, { recursive: true });
	fs.writeFileSync(path.join(override, "SKILL.md"), "---\nname: frontend-design\ndescription: project override\n---\n", "utf8");

	const discovered = names(missingSkillPaths(cwd, ["eregion-ui"]));

	assert.ok(!discovered.includes("frontend-design"));
	assert.ok(discovered.includes("adapt"));
});

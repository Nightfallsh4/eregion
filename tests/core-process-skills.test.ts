import assert from "node:assert/strict";
import { existsSync, readdirSync } from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import registerCoreProcessSkills from "../extensions/eregion/core-process-skills.js";
import { superpowersSkillPaths } from "../extensions/eregion/resources.js";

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

test("bootstrap gives agents the direct vendored path for a requested skill", async () => {
	const handlers = new Map<
		string,
		(event: { messages: unknown[] }) => unknown
	>();
	registerCoreProcessSkills({
		on(event: string, handler: (event: { messages: unknown[] }) => unknown) {
			handlers.set(event, handler);
		},
	} as never);

	const contextHandler = handlers.get("context");
	assert.ok(
		contextHandler,
		"core process skills should register a context handler",
	);
	const result = (await contextHandler({ messages: [] })) as {
		messages: Array<{ content: Array<{ text: string }> }>;
	};
	const bootstrap = result.messages[0].content[0].text;
	const expectedPath = path.join(vendoredRoot, "<skill-name>", "SKILL.md");

	assert.ok(
		bootstrap.includes(expectedPath),
		"bootstrap should provide the direct path template rather than require discovery",
	);
});

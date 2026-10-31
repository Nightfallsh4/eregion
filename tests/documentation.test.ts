import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { buildDocumentationTask } from "../extensions/eregion/one-for-all/prompts.js";

test("documentation phase confines changes to a concise structured docs directory", () => {
	const task = buildDocumentationTask("Add saved searches", [], false);
	assert.match(task, /Documentation root: docs\//);
	assert.match(task, /Update only docs\//);
	assert.match(task, /docs\/README\.md/);
	assert.match(task, /features\//);
	assert.match(task, /technical\//);
	assert.match(task, /decisions\//);
	assert.match(task, /obsolete, duplicate, empty/);
});

test("manual documentation pass stays in the invoking session and targets the current project", () => {
	const task = buildDocumentationTask(
		"Project-wide documentation maintenance",
		[],
		true,
	);
	assert.match(task, /project in the current working directory/i);
	assert.match(task, /do not delegate.*background process or subagent/i);
	assert.match(task, /not Pi or its coding-agent harness/i);
	assert.match(
		task,
		/Do not look up, read, summarize, or modify Pi CLI\/SDK\/extension\/skill documentation/i,
	);
	assert.match(task, /docs\/ in the current project/i);
	assert.match(task, /No workflow handoffs are available/);
});

const read = (path: string) =>
	readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
const publicDocs = [
	"README.md",
	"extensions/eregion/one-for-all/docs.md",
	"skills/profiles/eregion-core/using-eregion/reference/workflows.md",
	"skills/profiles/eregion-core/using-eregion/reference/extensions.md",
];

test("Claude delegation documentation shows an executable configuration with every role and flag", () => {
	const readme = read("README.md");
	const json = readme.match(/```json\n(\{[\s\S]*?"execution"[\s\S]*?\})\n```/);
	assert.ok(json, "README must contain an execution/claude JSON example");
	const config = JSON.parse(json[1]);
	assert.equal(config.execution.default, "pi");
	assert.ok(config.claude.default);
	for (const doc of ["README.md", "extensions/eregion/one-for-all/docs.md"]) {
		const text = read(doc);
		for (const role of [
			"designer",
			"planner",
			"builder",
			"tester",
			"reviewer",
			"documentation",
			"getDocs",
		])
			assert.match(text, new RegExp(role));
		for (const flag of [
			"--provider ",
			"--provider-designer",
			"--provider-planner",
			"--provider-builder",
			"--provider-tester",
			"--provider-reviewer",
			"--provider-documentation",
			"--provider-get-docs",
		])
			assert.ok(text.includes(flag), `${doc} missing ${flag}`);
	}
	assert.match(readme, /pbt_start/);
});

test("Claude delegation documentation states defaults, safety, session and review guarantees", () => {
	for (const doc of publicDocs) assert.match(read(doc), /Claude/);
	const docs = read("extensions/eregion/one-for-all/docs.md");
	const readme = read("README.md");
	for (const text of [readme, docs]) {
		assert.match(text, /default(s)? to Pi|Pi (is the )?default/i);
		assert.match(
			text,
			/existing workflows[^.]*unchanged|backward[- ]compatib/i,
		);
		assert.match(
			text,
			/never[^.]*(bypassPermissions|--dangerously-skip-permissions)/i,
		);
		assert.match(text, /fail(s)? closed/i);
		assert.match(text, /foreground/i);
		assert.match(text, /--resume/);
		assert.match(
			text,
			/cleanup[^.]*(does not|cannot|never)[^.]*(delete|remove)[^.]*(transcript|conversation)/i,
		);
		assert.match(text, /two-turn|review-finalize/i);
		assert.match(text, /models[^.]*efforts[^.]*Pi|Pi[^.]*models[^.]*efforts/i);
		assert.match(text, /CLAUDE\.md|MCP/);
	}
	assert.match(
		read("skills/profiles/eregion-core/using-eregion/reference/workflows.md"),
		/--provider/,
	);
});

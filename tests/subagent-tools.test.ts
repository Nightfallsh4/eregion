import assert from "node:assert/strict";
import * as fs from "node:fs";
import { createJiti } from "jiti";
import { test } from "node:test";

const jiti = createJiti(import.meta.url, { moduleCache: false });
const { buildPiSubagentArgs, resolveSubagentTools, SUBAGENT_ROLES } =
	await jiti.import<
		typeof import("../extensions/eregion/one-for-all/subagent.ts")
	>("../extensions/eregion/one-for-all/subagent.ts");

test("workflow dispatch explicitly maps every role to its independent profile", () => {
	for (const file of [
		"orchestrator.ts",
		"build-orchestrator.ts",
		"review-orchestrator.ts",
	]) {
		const source = fs.readFileSync(
			new URL(`../extensions/eregion/one-for-all/${file}`, import.meta.url),
			"utf8",
		);
		assert.match(source, /profile:\s*profileForRole\(agentName\)/, file);
	}
	const docs = fs.readFileSync(
		new URL(
			"../extensions/eregion/one-for-all/documentation.ts",
			import.meta.url,
		),
		"utf8",
	);
	assert.match(docs, /profile:\s*profileForRole\("documentation"\)/);
});

test("preserves requested tools and exposes web search to every subagent", () => {
	assert.deepEqual(resolveSubagentTools(["read", "bash"]), [
		"read",
		"bash",
		"web_search",
		"url_context",
	]);
});

test("does not duplicate web-search tools already requested by a workflow", () => {
	assert.deepEqual(
		resolveSubagentTools(["read", "web_search", "url_context"]),
		["read", "web_search", "url_context"],
	);
});

test("includes Reviewer and Get-Docs in the supported subagent roles", () => {
	assert.ok(SUBAGENT_ROLES.includes("reviewer"));
	assert.ok(SUBAGENT_ROLES.includes("getDocs"));
});

test("starts a plan-only Reviewer with the explicit final-commit exception", () => {
	const args = buildPiSubagentArgs({
		agentPath: "agents/reviewer.md",
		effort: "high",
		tools: ["read", "bash"],
		task: "Review the change",
		planOnly: true,
		reviewerCommitException: true,
		profile: "reviewer",
	});
	assert.ok(args.includes("--plan-only"));
	assert.deepEqual(args.slice(-7), [
		"--tools",
		"read,bash,web_search,url_context",
		"--agent-profile",
		"reviewer",
		"Task: Review the change",
		"--plan-only",
		"--reviewer-commit-exception",
	]);
});

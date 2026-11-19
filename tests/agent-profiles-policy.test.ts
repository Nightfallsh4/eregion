import assert from "node:assert/strict";
import { test } from "node:test";

const {
	filterDirectMcpTools,
	filterSkills,
	isAllowedMcpCall,
	isAllowedSkillCommand,
	parseSkillCommand,
} = await import("../extensions/eregion/agent-profiles/policy.ts");

const profile = {
	name: "planner",
	description: "",
	skills: ["writing-plans"],
	mcps: ["context7"],
	source: "bundled" as const,
};

function skill(name: string) {
	return {
		name,
		description: name,
		filePath: `/skills/${name}/SKILL.md`,
		baseDir: `/skills/${name}`,
		disableModelInvocation: false,
		sourceInfo: {},
	};
}

test("filters unassigned skill metadata and rejects raw skill commands before expansion", () => {
	assert.deepEqual(
		filterSkills(
			[skill("writing-plans"), skill("test-driven-development")],
			profile,
		).map((item: { name: string }) => item.name),
		["writing-plans"],
	);
	assert.deepEqual(parseSkillCommand("/skill:test-driven-development fix it"), {
		name: "test-driven-development",
	});
	assert.equal(
		isAllowedSkillCommand("/skill:test-driven-development fix it", profile),
		false,
	);
	assert.equal(
		isAllowedSkillCommand("/skill:writing-plans add a plan", profile),
		true,
	);
	assert.equal(isAllowedSkillCommand("normal request", profile), undefined);
});

test("denies unassigned direct, nested, and resource MCP calls", () => {
	assert.equal(
		isAllowedMcpCall("mcp__context7__query_docs", {}, profile),
		true,
	);
	assert.equal(
		isAllowedMcpCall("mcp__github__delete_issue", {}, profile),
		false,
	);
	assert.equal(
		isAllowedMcpCall(
			"read_mcp_resource",
			{ server: "github", uri: "docs://x" },
			profile,
		),
		false,
	);
	assert.equal(
		isAllowedMcpCall(
			"read_mcp_resource",
			{ server: "context7", uri: "docs://x" },
			profile,
		),
		true,
	);
	assert.equal(isAllowedMcpCall("read", {}, profile), undefined);
	assert.equal(isAllowedMcpCall("mcp__broken", {}, profile), false);
});

test("ambiguous MCP tool identifiers do not permit namespace impersonation", () => {
	const impersonated = { ...profile, mcps: ["github--delete"] };
	assert.equal(
		isAllowedMcpCall("mcp__github__delete__issue", {}, impersonated),
		false,
	);
});

test("removes only unassigned direct MCP tools", () => {
	assert.deepEqual(
		filterDirectMcpTools(
			["read", "mcp__context7__query_docs", "mcp__github__search"],
			profile,
		),
		["read", "mcp__context7__query_docs"],
	);
});

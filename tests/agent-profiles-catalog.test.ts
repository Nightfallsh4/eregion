import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";

const {
	buildSkillCatalog,
	loadMcpCatalog,
	mcpServerForTool,
	mcpServerForResourceInput,
} = await import("../extensions/eregion/agent-profiles/catalog.ts");

function skill(name: string) {
	return {
		name,
		description: `${name} description`,
		filePath: `/skills/${name}/SKILL.md`,
		baseDir: `/skills/${name}`,
		disableModelInvocation: false,
		sourceInfo: {},
	};
}

function writeMcp(filePath: string, value: unknown): void {
	fs.mkdirSync(path.dirname(filePath), { recursive: true });
	fs.writeFileSync(filePath, JSON.stringify(value), "utf8");
}

test("keeps Pi's already-resolved skills and sorts the selectable catalogue", () => {
	assert.deepEqual(
		buildSkillCatalog([skill("builder"), skill("planner")]).map(
			(item: { name: string }) => item.name,
		),
		["builder", "planner"],
	);
});

test("merges global and project mcp entries with Pi project override semantics", (t) => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "eregion-mcp-catalog-"));
	t.after(() => fs.rmSync(root, { recursive: true, force: true }));
	const cwd = path.join(root, "project");
	const globalDirectory = path.join(root, "global");
	writeMcp(path.join(globalDirectory, "mcp.json"), {
		mcpServers: {
			docs: { url: "https://global.example/mcp", description: "global" },
			old: { url: "https://old.example/mcp" },
		},
	});
	writeMcp(path.join(cwd, ".pi", "mcp.json"), {
		mcpServers: {
			docs: { enabled: false },
			project: { url: "https://project.example/mcp" },
		},
	});
	const servers = loadMcpCatalog(cwd, {
		globalDirectory,
		registeredServers: [
			{ name: "context7", config: { description: "Context docs" } },
		],
		tools: [],
	});
	const docs = servers.find(
		(server: { name: string }) => server.name === "docs",
	)!;
	assert.equal(docs.enabled, false);
	assert.equal(docs.description, "global");
	assert.ok(
		servers.some((server: { name: string }) => server.name === "project"),
	);
	assert.ok(
		servers.some((server: { name: string }) => server.name === "context7"),
	);
});

test("maps normalized MCP tool and resource inputs to their server", () => {
	assert.equal(mcpServerForTool("mcp__dev_radius__search_docs"), "dev-radius");
	assert.equal(mcpServerForTool("read"), undefined);
	assert.equal(
		mcpServerForResourceInput("read_mcp_resource", {
			server: "context7",
			uri: "docs://x",
		}),
		"context7",
	);
	assert.equal(
		mcpServerForResourceInput("list_mcp_resources", { server: "github" }),
		"github",
	);
});

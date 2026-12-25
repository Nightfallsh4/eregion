import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { ExtensionAPI } from "@mariozechner/pi-coding-agent";
import {
	CONTEXT7_MCP_CONFIG,
	registerContext7Mcp,
} from "../extensions/eregion/global/context7-mcp.js";
import { resolveProfiles } from "../extensions/eregion/agent-profiles/storage.js";

test("registers package-owned Context7 as a direct MCP server without embedding a secret", () => {
	assert.equal(CONTEXT7_MCP_CONFIG.url, "https://mcp.context7.com/mcp");
	assert.equal(
		CONTEXT7_MCP_CONFIG.headers?.Authorization,
		"Bearer \x24{CONTEXT7_API_KEY}",
	);
	assert.equal(CONTEXT7_MCP_CONFIG.exposure, "direct");
	assert.match(CONTEXT7_MCP_CONFIG.description || "", /documentation/i);

	const calls: Array<{ name: string; config: unknown }> = [];
	const pi = {
		registerMcpServer(name: string, config: unknown) {
			calls.push({ name, config });
		},
	} as unknown as ExtensionAPI;

	registerContext7Mcp(pi);
	assert.deepEqual(calls, [{ name: "context7", config: CONTEXT7_MCP_CONFIG }]);
});

test("grants Context7 to general and get-docs, but not other profiles by default", () => {
	const directory = mkdtempSync(join(tmpdir(), "eregion-context7-"));
	try {
		const { profiles } = resolveProfiles(directory, {
			globalDirectory: directory,
		});
		const allowed = [...profiles.values()]
			.filter(({ mcps }) => mcps.includes("context7"))
			.map(({ name }) => name)
			.sort();
		assert.deepEqual(allowed, ["general", "get-docs"]);
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});

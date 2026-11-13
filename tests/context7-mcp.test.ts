import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExtensionAPI } from "@mariozechner/pi-coding-agent";
import {
	CONTEXT7_MCP_CONFIG,
	registerContext7Mcp,
} from "../extensions/eregion/global/context7-mcp.js";

test("registers package-owned Context7 as a direct MCP server without embedding a secret", () => {
	assert.equal(CONTEXT7_MCP_CONFIG.url, "https://mcp.context7.com/mcp");
	assert.equal(
		CONTEXT7_MCP_CONFIG.headers?.Authorization,
		["Bearer ", "${", "CONTEXT7_API_KEY}"].join(""),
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

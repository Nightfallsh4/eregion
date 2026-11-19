import type { ExtensionAPI } from "@mariozechner/pi-coding-agent";

/**
 * Package-owned Context7 registration. Credentials remain in the caller's
 * environment; Pi resolves the interpolation when it connects the server.
 */
export const CONTEXT7_MCP_CONFIG = {
	url: "https://mcp.context7.com/mcp",
	headers: { Authorization: ["Bearer ", "${", "CONTEXT7_API_KEY}"].join("") },
	exposure: "direct" as const,
	description:
		"Resolve libraries and retrieve current documentation for the Get-Docs workflow agent.",
};

type McpRegistrationAPI = ExtensionAPI & {
	registerMcpServer(name: string, config: typeof CONTEXT7_MCP_CONFIG): void;
};

export function registerContext7Mcp(pi: ExtensionAPI): void {
	(pi as McpRegistrationAPI).registerMcpServer("context7", CONTEXT7_MCP_CONFIG);
}

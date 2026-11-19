import * as fs from "node:fs";
import * as path from "node:path";

export interface SkillCatalogItem {
	name: string;
	description: string;
	path: string;
}

export interface McpCatalogItem {
	name: string;
	description?: string;
	enabled: boolean;
	source: "global" | "project" | "extension" | "tool";
}

interface McpConfig {
	enabled?: unknown;
	description?: unknown;
	command?: unknown;
	url?: unknown;
	exposure?: unknown;
	toolExposure?: unknown;
	[key: string]: unknown;
}

export interface McpCatalogOptions {
	globalDirectory?: string;
	configDirectory?: string;
	projectTrusted?: boolean;
	registeredServers?: Array<{
		name: string;
		config?: { description?: string; enabled?: boolean };
	}>;
	tools?: Array<{ name: string; description?: string }>;
}

function defaultGlobalDirectory(): string {
	return (
		process.env.PI_CODING_AGENT_DIR ||
		path.join(process.env.HOME || process.cwd(), ".pi", "agent")
	);
}

function readServers(filePath: string): Record<string, McpConfig> {
	try {
		const value = JSON.parse(fs.readFileSync(filePath, "utf8")) as {
			mcpServers?: unknown;
		};
		if (
			!value.mcpServers ||
			typeof value.mcpServers !== "object" ||
			Array.isArray(value.mcpServers)
		)
			return {};
		return Object.fromEntries(
			Object.entries(value.mcpServers).filter(
				([name, config]) =>
					/^[A-Za-z0-9_-]+$/.test(name) &&
					config &&
					typeof config === "object" &&
					!Array.isArray(config),
			),
		) as Record<string, McpConfig>;
	} catch {
		return {};
	}
}

function projectOverride(global: McpConfig, project: McpConfig): McpConfig {
	const hasTransport =
		"command" in project || "url" in project || "type" in project;
	return hasTransport ? project : { ...global, ...project };
}

export function normalizeMcpServerName(name: string): string {
	return name.trim().toLowerCase().replace(/_/g, "-");
}

export function buildSkillCatalog(
	skills: readonly { name: string; description: string; filePath: string }[],
): SkillCatalogItem[] {
	return [...skills]
		.map((skill) => ({
			name: skill.name,
			description: skill.description,
			path: skill.filePath,
		}))
		.sort((left, right) => left.name.localeCompare(right.name));
}

export function mcpServerForTool(toolName: string): string | undefined {
	const match = /^mcp__([A-Za-z0-9_]+)__(?:[A-Za-z0-9_]+)$/.exec(toolName);
	// Without registry namespace metadata, additional separators make the
	// boundary ambiguous: fail closed rather than grant a different server.
	if (!match || toolName.slice(5).split("__").length !== 2) return undefined;
	return normalizeMcpServerName(match[1]);
}

export function mcpServerForResourceInput(
	toolName: string,
	input: unknown,
): string | undefined {
	if (
		!new Set([
			"list_mcp_resources",
			"list_mcp_resource_templates",
			"read_mcp_resource",
		]).has(toolName)
	)
		return undefined;
	const server =
		input && typeof input === "object"
			? (input as { server?: unknown }).server
			: undefined;
	return typeof server === "string" && server.trim()
		? normalizeMcpServerName(server)
		: undefined;
}

export function loadMcpCatalog(
	cwd: string,
	options: McpCatalogOptions = {},
): McpCatalogItem[] {
	const globalDirectory = options.globalDirectory || defaultGlobalDirectory();
	const configDirectory = options.configDirectory || ".pi";
	const global = readServers(path.join(globalDirectory, "mcp.json"));
	const project =
		options.projectTrusted === false
			? {}
			: readServers(path.join(cwd, configDirectory, "mcp.json"));
	const entries = new Map<string, McpCatalogItem>();
	for (const [name, config] of Object.entries(global)) {
		entries.set(normalizeMcpServerName(name), {
			name,
			description:
				typeof config.description === "string" ? config.description : undefined,
			enabled: config.enabled !== false,
			source: "global",
		});
	}
	for (const [name, config] of Object.entries(project)) {
		const key = normalizeMcpServerName(name);
		const prior =
			global[name] ||
			Object.entries(global).find(
				([globalName]) => normalizeMcpServerName(globalName) === key,
			)?.[1];
		const merged = prior ? projectOverride(prior, config) : config;
		entries.set(key, {
			name,
			description:
				typeof merged.description === "string" ? merged.description : undefined,
			enabled: merged.enabled !== false,
			source: "project",
		});
	}
	for (const server of options.registeredServers || []) {
		const key = normalizeMcpServerName(server.name);
		if (!entries.has(key))
			entries.set(key, {
				name: server.name,
				description: server.config?.description,
				enabled: server.config?.enabled !== false,
				source: "extension",
			});
	}
	for (const tool of options.tools || []) {
		const server = mcpServerForTool(tool.name);
		if (server && !entries.has(server))
			entries.set(server, {
				name: server,
				description: tool.description,
				enabled: true,
				source: "tool",
			});
	}
	return [...entries.values()].sort((left, right) =>
		left.name.localeCompare(right.name),
	);
}

import { mcpServerForResourceInput, mcpServerForTool } from "./catalog.js";
import type { EffectiveProfile } from "./types.js";

export function parseSkillCommand(text: string): { name: string } | undefined {
	const match = /^\/skill:([a-z0-9]+(?:-[a-z0-9]+)*)(?:\s|$)/.exec(text.trim());
	return match ? { name: match[1] } : undefined;
}

export function isAllowedSkillCommand(
	text: string,
	profile: Pick<EffectiveProfile, "skills">,
): boolean | undefined {
	const command = parseSkillCommand(text);
	return command ? profile.skills.includes(command.name) : undefined;
}

export function filterSkills<T extends { name: string }>(
	skills: readonly T[],
	profile: Pick<EffectiveProfile, "skills">,
): T[] {
	const allowed = new Set(profile.skills);
	return skills.filter((skill) => allowed.has(skill.name));
}

function allowedServer(
	server: string | undefined,
	profile: Pick<EffectiveProfile, "mcps">,
): boolean | undefined {
	if (!server) return undefined;
	return profile.mcps.some(
		(name) => name.replace(/_/g, "-").toLowerCase() === server,
	);
}

export function isAllowedMcpCall(
	toolName: string,
	input: unknown,
	profile: Pick<EffectiveProfile, "mcps">,
): boolean | undefined {
	const resourceServer = mcpServerForResourceInput(toolName, input);
	if (resourceServer) return allowedServer(resourceServer, profile);
	if (
		/^(?:list_mcp_resources|list_mcp_resource_templates|read_mcp_resource)$/.test(
			toolName,
		)
	)
		return false;
	const server = mcpServerForTool(toolName);
	if (!server && toolName.startsWith("mcp__")) return false;
	return allowedServer(server, profile);
}

export function filterDirectMcpTools(
	activeTools: readonly string[],
	profile: Pick<EffectiveProfile, "mcps">,
): string[] {
	return activeTools.filter((toolName) => {
		const allowed = isAllowedMcpCall(toolName, {}, profile);
		return allowed !== false;
	});
}

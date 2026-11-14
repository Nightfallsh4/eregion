import { AGENT_PROFILES_VERSION, type AgentProfilesDocument, type ProfileScope, type ResolvedProfiles } from "./types.js";
import { buildCustomProfilePrompt, saveProfile } from "./storage.js";

export function renderProfilesForHeadless(state: ResolvedProfiles): string {
	return [...state.profiles.values()].sort((a, b) => a.name.localeCompare(b.name)).map((profile) =>
		`${profile.name} (${profile.source})\n  Description: ${profile.description}\n  Skills: ${profile.skills.join(", ") || "none"}\n  MCPs: ${profile.mcps.join(", ") || "none"}`,
	).join("\n");
}

export function validateProfileName(name: string): string | undefined {
	return /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name) ? undefined : "Profile names must use lowercase letters, numbers, and single hyphens.";
}

export function saveCustomProfile(options: { cwd: string; scope: ProfileScope; name: string; description: string; skills?: string[]; mcps?: string[]; existing?: AgentProfilesDocument; globalDirectory?: string }): void {
	const problem = validateProfileName(options.name);
	if (problem) throw new Error(problem);
	const document = options.existing || { version: AGENT_PROFILES_VERSION, sharedSkills: [], sharedMcps: [], profiles: {} };
	document.profiles[options.name] = {
		description: options.description.trim(),
		systemPrompt: buildCustomProfilePrompt(options.name, options.description),
		skills: [...new Set(options.skills || [])],
		mcps: [...new Set(options.mcps || [])],
	};
	saveProfile(options.scope, options.cwd, document, { globalDirectory: options.globalDirectory });
}

export async function runCreateAgentWizard(ctx: any, state: ResolvedProfiles, args = ""): Promise<string> {
	const [argName = "", ...descriptionParts] = args.trim().split(/\s+/);
	let name = argName;
	let description = descriptionParts.join(" ").trim();
	let prompt: string | undefined;
	let skills: string[] = [];
	let mcps: string[] = [];
	let scope: ProfileScope = "project";
	if (ctx.hasUI) {
		name = (name || await ctx.ui.input("Agent name (lowercase, hyphens)"))?.trim();
		if (!name) throw new Error("Agent creation cancelled.");
		const problem = validateProfileName(name);
		if (problem) throw new Error(problem);
		description = (description || await ctx.ui.input("Agent responsibility"))?.trim();
		if (!description) throw new Error("Agent creation cancelled.");
		prompt = await ctx.ui.editor("Review the agent prompt", buildCustomProfilePrompt(name, description));
		if (prompt === undefined) throw new Error("Agent creation cancelled.");
		const skillText = await ctx.ui.input("Assigned skills (comma-separated; empty for none)", "");
		if (skillText === undefined) throw new Error("Agent creation cancelled.");
		const mcpText = await ctx.ui.input("Assigned MCP servers (comma-separated; empty for none)", "");
		if (mcpText === undefined) throw new Error("Agent creation cancelled.");
		skills = skillText.split(",").map((x: string) => x.trim()).filter(Boolean);
		mcps = mcpText.split(",").map((x: string) => x.trim()).filter(Boolean);
		const selected = await ctx.ui.select("Save profile scope", ["project", "global"]);
		if (selected !== "project" && selected !== "global") throw new Error("Agent creation cancelled.");
		scope = selected;
	}
	if (!name || !description) throw new Error("Usage: /create-agent <lowercase-name> <responsibility>");
	if (scope === "project" && !ctx.isProjectTrusted?.()) throw new Error("Cannot save a project profile until the project is trusted.");
	const existing = state.layers[scope].document || { version: AGENT_PROFILES_VERSION, sharedSkills: [], sharedMcps: [], profiles: {} };
	if (Object.hasOwn(existing.profiles, name) && (!ctx.hasUI || !await ctx.ui.confirm("Replace profile?", `Replace ${name} in ${scope} scope?`))) throw new Error(`Profile '${name}' was not overwritten.`);
	const document = structuredClone(existing);
	document.profiles[name] = { description, systemPrompt: prompt ?? buildCustomProfilePrompt(name, description), skills: [...new Set(skills)], mcps: [...new Set(mcps)] };
	const problem = validateProfileName(name);
	if (problem) throw new Error(problem);
	saveProfile(scope, ctx.cwd, document, { globalDirectory: state.layers.global.path.replace(/[/\\]agent-profiles\.json$/, "") });
	return name;
}

export async function showAgentProfiles(ctx: any, state: ResolvedProfiles): Promise<void> {
	ctx.ui?.notify?.(renderProfilesForHeadless(state), "info");
}

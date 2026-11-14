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

/** Minimal interactive adapter: robust terminals receive explicit command arguments rather than an opaque modal. */
export async function runCreateAgentWizard(ctx: any, state: ResolvedProfiles, args = ""): Promise<string> {
	const [name = "", ...descriptionParts] = args.split(/\s+/);
	const description = descriptionParts.join(" ").trim();
	if (!name || !description) throw new Error("Usage: /create-agent <lowercase-name> <responsibility>. Use profile files for advanced capability assignments.");
	const scope: ProfileScope = "project";
	if (ctx.isTrusted === false) throw new Error("Cannot save a project profile until the project is trusted.");
	const existing = state.layers[scope].document || { version: AGENT_PROFILES_VERSION, sharedSkills: [], sharedMcps: [], profiles: {} };
	if (Object.hasOwn(existing.profiles, name)) throw new Error(`Project profile '${name}' already exists; it was not overwritten.`);
	saveCustomProfile({ cwd: ctx.cwd, scope, name, description, existing });
	return name;
}

export async function showAgentProfiles(ctx: any, state: ResolvedProfiles): Promise<void> {
	ctx.ui?.notify?.(renderProfilesForHeadless(state), "info");
}

import {
	AGENT_PROFILES_VERSION,
	BUNDLED_AGENT_PROFILES,
	type AgentProfilesDocument,
	type ProfileScope,
	type ResolvedProfiles,
} from "./types.js";
import { buildCustomProfilePrompt, saveProfile } from "./storage.js";

export function renderProfilesForHeadless(state: ResolvedProfiles): string {
	return [...state.profiles.values()]
		.sort((a, b) => a.name.localeCompare(b.name))
		.map(
			(profile) =>
				`${profile.name} (${profile.source})\n  Description: ${profile.description}\n  Skills: ${profile.skills.join(", ") || "none"}\n  MCPs: ${profile.mcps.join(", ") || "none"}`,
		)
		.join("\n");
}

export async function selectMany(
	ui: {
		select: (title: string, choices: string[]) => Promise<string | undefined>;
	},
	title: string,
	items: readonly { name: string; description?: string }[],
	initial: readonly string[] = [],
): Promise<string[] | undefined> {
	const selected = new Set(initial);
	const choices = [
		...items,
		...initial
			.filter((name) => !items.some((item) => item.name === name))
			.map((name) => ({ name, description: "Unavailable" })),
	];
	while (true) {
		const labels = choices.map(
			(item) =>
				`[${selected.has(item.name) ? "x" : " "}] ${item.name}${item.description ? ` — ${item.description}` : ""}`,
		);
		const choice = await ui.select(title, ["Done", ...labels]);
		if (choice === undefined) return undefined;
		if (choice === "Done")
			return choices
				.filter((item) => selected.has(item.name))
				.map((item) => item.name);
		const index = labels.indexOf(choice);
		if (index < 0) return undefined;
		const name = choices[index].name;
		if (selected.has(name)) selected.delete(name);
		else selected.add(name);
	}
}

export function validateProfileName(name: string): string | undefined {
	return /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name)
		? undefined
		: "Profile names must use lowercase letters, numbers, and single hyphens.";
}

export function saveCustomProfile(options: {
	cwd: string;
	scope: ProfileScope;
	name: string;
	description: string;
	skills?: string[];
	mcps?: string[];
	existing?: AgentProfilesDocument;
	globalDirectory?: string;
}): void {
	const problem = validateProfileName(options.name);
	if (problem) throw new Error(problem);
	const document = options.existing || {
		version: AGENT_PROFILES_VERSION,
		sharedSkills: [],
		sharedMcps: [],
		profiles: {},
	};
	document.profiles[options.name] = {
		description: options.description.trim(),
		systemPrompt: buildCustomProfilePrompt(options.name, options.description),
		skills: [...new Set(options.skills || [])],
		mcps: [...new Set(options.mcps || [])],
	};
	saveProfile(options.scope, options.cwd, document, {
		globalDirectory: options.globalDirectory,
	});
}

export interface AssignmentCatalog {
	skills: Array<{ name: string; description?: string }>;
	mcps: Array<{ name: string; description?: string }>;
}

export async function runCreateAgentWizard(
	ctx: any,
	state: ResolvedProfiles,
	args = "",
	catalog: AssignmentCatalog = { skills: [], mcps: [] },
): Promise<string> {
	const [argName = "", ...descriptionParts] = args.trim().split(/\s+/);
	let name = argName;
	let description = descriptionParts.join(" ").trim();
	let prompt: string | undefined;
	let skills: string[] = [];
	let mcps: string[] = [];
	let scope: ProfileScope = "project";
	if (ctx.hasUI) {
		name = (
			name || (await ctx.ui.input("Agent name (lowercase, hyphens)"))
		)?.trim();
		if (!name) throw new Error("Agent creation cancelled.");
		const problem = validateProfileName(name);
		if (problem) throw new Error(problem);
		description = (
			description || (await ctx.ui.input("Agent responsibility"))
		)?.trim();
		if (!description) throw new Error("Agent creation cancelled.");
		prompt = await ctx.ui.editor(
			"Review the agent prompt",
			buildCustomProfilePrompt(name, description),
		);
		if (prompt === undefined) throw new Error("Agent creation cancelled.");
		const selectedSkills = await selectMany(
			ctx.ui,
			"Assigned skills",
			catalog.skills,
		);
		if (!selectedSkills) throw new Error("Agent creation cancelled.");
		const selectedMcps = await selectMany(
			ctx.ui,
			"Assigned MCP servers",
			catalog.mcps,
		);
		if (!selectedMcps) throw new Error("Agent creation cancelled.");
		skills = selectedSkills;
		mcps = selectedMcps;
		const selected = await ctx.ui.select("Save profile scope", [
			"project",
			"global",
		]);
		if (selected !== "project" && selected !== "global")
			throw new Error("Agent creation cancelled.");
		scope = selected;
	}
	if (!name || !description)
		throw new Error("Usage: /create-agent <lowercase-name> <responsibility>");
	if (scope === "project" && !ctx.isProjectTrusted?.())
		throw new Error(
			"Cannot save a project profile until the project is trusted.",
		);
	const existing = state.layers[scope].document || {
		version: AGENT_PROFILES_VERSION,
		sharedSkills: [],
		sharedMcps: [],
		profiles: {},
	};
	if (
		(Object.hasOwn(existing.profiles, name) || state.profiles.has(name)) &&
		(!ctx.hasUI ||
			!(await ctx.ui.confirm(
				"Replace profile?",
				`Save an override for ${name} in ${scope} scope?`,
			)))
	)
		throw new Error(`Profile '${name}' was not overwritten.`);
	const document = structuredClone(existing);
	document.profiles[name] = {
		description,
		systemPrompt: prompt ?? buildCustomProfilePrompt(name, description),
		skills: [...new Set(skills)],
		mcps: [...new Set(mcps)],
	};
	const problem = validateProfileName(name);
	if (problem) throw new Error(problem);
	saveProfile(scope, ctx.cwd, document, {
		globalDirectory: state.layers.global.path.replace(
			/[/\\]agent-profiles\.json$/,
			"",
		),
	});
	return name;
}

export async function editProfileAssignments(
	ctx: any,
	state: ResolvedProfiles,
	name: string,
	catalog: AssignmentCatalog,
): Promise<void> {
	const profile = state.profiles.get(name);
	if (!profile) throw new Error(`Unknown profile: ${name}`);
	const scope: string | undefined = await ctx.ui.select("Save override scope", [
		"project",
		"global",
	]);
	if (scope !== "project" && scope !== "global") return;
	if (scope === "project" && !ctx.isProjectTrusted?.())
		throw new Error(
			"Cannot save a project profile until the project is trusted.",
		);
	const existing = state.layers[scope].document || {
		version: AGENT_PROFILES_VERSION,
		sharedSkills: [],
		sharedMcps: [],
		profiles: {},
	};
	const current =
		existing.profiles[name] ||
		(scope === "project"
			? state.layers.global.document?.profiles[name]
			: undefined) ||
		BUNDLED_AGENT_PROFILES[name] ||
		profile;
	const skills = await selectMany(
		ctx.ui,
		"Assigned skills",
		catalog.skills,
		current.skills,
	);
	if (!skills) return;
	const mcps = await selectMany(
		ctx.ui,
		"Assigned MCP servers",
		catalog.mcps,
		current.mcps,
	);
	if (!mcps) return;
	const document = structuredClone(existing);
	document.profiles[name] = {
		description: current.description,
		...(current.systemPrompt ? { systemPrompt: current.systemPrompt } : {}),
		skills,
		mcps,
	};
	saveProfile(scope, ctx.cwd, document, {
		globalDirectory: state.layers.global.path.replace(
			/[/\\]agent-profiles\.json$/,
			"",
		),
	});
}

export async function editSharedAssignments(
	ctx: any,
	state: ResolvedProfiles,
	catalog: AssignmentCatalog,
): Promise<void> {
	const scope: string | undefined = await ctx.ui.select(
		"Save shared assignments scope",
		["project", "global"],
	);
	if (scope !== "project" && scope !== "global") return;
	if (scope === "project" && !ctx.isProjectTrusted?.())
		throw new Error(
			"Cannot save a project profile until the project is trusted.",
		);
	const existing = state.layers[scope].document || {
		version: AGENT_PROFILES_VERSION,
		sharedSkills: [],
		sharedMcps: [],
		profiles: {},
	};
	const skills = await selectMany(
		ctx.ui,
		"Shared skills",
		catalog.skills,
		existing.sharedSkills,
	);
	if (!skills) return;
	const mcps = await selectMany(
		ctx.ui,
		"Shared MCP servers",
		catalog.mcps,
		existing.sharedMcps,
	);
	if (!mcps) return;
	saveProfile(
		scope,
		ctx.cwd,
		{ ...existing, sharedSkills: skills, sharedMcps: mcps },
		{
			globalDirectory: state.layers.global.path.replace(
				/[/\\]agent-profiles\.json$/,
				"",
			),
		},
	);
}

export async function editProfileDetails(
	ctx: any,
	state: ResolvedProfiles,
	name: string,
): Promise<void> {
	const profile = state.profiles.get(name);
	if (!profile) throw new Error(`Unknown profile: ${name}`);
	const scope: string | undefined = await ctx.ui.select("Save override scope", [
		"project",
		"global",
	]);
	if (scope !== "project" && scope !== "global") return;
	if (scope === "project" && !ctx.isProjectTrusted?.())
		throw new Error(
			"Cannot save a project profile until the project is trusted.",
		);
	const existing = state.layers[scope].document || {
		version: AGENT_PROFILES_VERSION,
		sharedSkills: [],
		sharedMcps: [],
		profiles: {},
	};
	const base =
		existing.profiles[name] ||
		(scope === "project"
			? state.layers.global.document?.profiles[name]
			: undefined) ||
		BUNDLED_AGENT_PROFILES[name] ||
		profile;
	const description = await ctx.ui.input(
		"Agent responsibility",
		base.description,
	);
	if (description === undefined) return;
	if (!description.trim())
		throw new Error("Agent responsibility cannot be empty.");
	const systemPrompt = await ctx.ui.editor(
		"Edit the agent prompt",
		base.systemPrompt || buildCustomProfilePrompt(name, description),
	);
	if (systemPrompt === undefined) return;
	const document = structuredClone(existing);
	document.profiles[name] = {
		description: description.trim(),
		systemPrompt,
		skills: [...base.skills],
		mcps: [...base.mcps],
	};
	saveProfile(scope, ctx.cwd, document, {
		globalDirectory: state.layers.global.path.replace(
			/[/\\]agent-profiles\.json$/,
			"",
		),
	});
}

export async function deleteProfileOverride(
	ctx: any,
	state: ResolvedProfiles,
	name: string,
): Promise<void> {
	const available = (["project", "global"] as const).filter((scope) =>
		Object.hasOwn(state.layers[scope].document?.profiles || {}, name),
	);
	if (!available.length) throw new Error("Bundled profiles cannot be deleted.");
	const scope = await ctx.ui.select("Delete override scope", available);
	if (!available.includes(scope)) return;
	if (scope === "project" && !ctx.isProjectTrusted?.())
		throw new Error("Cannot change an untrusted project profile.");
	if (
		!(await ctx.ui.confirm(
			"Delete profile override?",
			`Delete ${name} from ${scope}?`,
		))
	)
		return;
	const document = structuredClone(
		state.layers[scope as ProfileScope].document!,
	);
	delete document.profiles[name];
	saveProfile(scope, ctx.cwd, document, {
		globalDirectory: state.layers.global.path.replace(
			/[/\\]agent-profiles\.json$/,
			"",
		),
	});
}

export async function showAgentProfiles(
	ctx: any,
	state: ResolvedProfiles,
	catalog?: AssignmentCatalog,
): Promise<void> {
	if (!ctx.hasUI || !catalog) {
		ctx.ui?.notify?.(renderProfilesForHeadless(state), "info");
		return;
	}
	const names = [...state.profiles.keys()].sort();
	const name = await ctx.ui.select("Agent profiles", [
		"Edit shared assignments",
		...names,
	]);
	if (name === "Edit shared assignments") {
		await editSharedAssignments(ctx, state, catalog);
		return;
	}
	if (!name || !state.profiles.has(name)) return;
	const profile = state.profiles.get(name)!;
	const detail = `${name} (${profile.source})\n${profile.description}\n${profile.systemPrompt || "Bundled role guidance"}\nSkills: ${profile.skills.join(", ") || "none"}\nMCPs: ${profile.mcps.join(", ") || "none"}`;
	const action = await ctx.ui.select(detail, [
		"Edit assignments",
		"Edit description and prompt",
		"Delete override",
		"Close",
	]);
	if (action === "Edit assignments")
		await editProfileAssignments(ctx, state, name, catalog);
	else if (action === "Edit description and prompt")
		await editProfileDetails(ctx, state, name);
	else if (action === "Delete override")
		await deleteProfileOverride(ctx, state, name);
}

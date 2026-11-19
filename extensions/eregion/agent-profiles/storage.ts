import * as fs from "node:fs";
import * as path from "node:path";
import {
	AGENT_PROFILES_VERSION,
	BUNDLED_AGENT_PROFILES,
	type AgentProfile,
	type AgentProfilesDocument,
	type EffectiveProfile,
	type ProfileLayer,
	type ProfileScope,
	type ResolvedProfiles,
} from "./types.js";

export { BUNDLED_AGENT_PROFILES } from "./types.js";

const PROFILE_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export interface ProfileStorageOptions {
	globalDirectory?: string;
	configDirectory?: string;
	projectTrusted?: boolean;
}

export interface ProfilePaths {
	global: string;
	project: string;
}

function defaultGlobalDirectory(): string {
	return (
		process.env.PI_CODING_AGENT_DIR ||
		path.join(process.env.HOME || process.cwd(), ".pi", "agent")
	);
}

function unique(values: readonly string[]): string[] {
	return [
		...new Set(
			values
				.filter((value) => typeof value === "string" && value.trim().length > 0)
				.map((value) => value.trim()),
		),
	];
}

function cloneProfile(profile: AgentProfile): AgentProfile {
	return {
		description: profile.description,
		...(profile.systemPrompt ? { systemPrompt: profile.systemPrompt } : {}),
		skills: [...profile.skills],
		mcps: [...profile.mcps],
	};
}

function emptyDocument(): AgentProfilesDocument {
	return {
		version: AGENT_PROFILES_VERSION,
		sharedSkills: [],
		sharedMcps: [],
		profiles: {},
	};
}

function asStringArray(value: unknown): string[] | undefined {
	if (!Array.isArray(value) || value.some((item) => typeof item !== "string"))
		return undefined;
	return unique(value);
}

function parseProfile(value: unknown): AgentProfile | undefined {
	if (!value || typeof value !== "object" || Array.isArray(value))
		return undefined;
	const candidate = value as Record<string, unknown>;
	if (
		typeof candidate.description !== "string" ||
		!candidate.description.trim()
	)
		return undefined;
	if (
		candidate.systemPrompt !== undefined &&
		(typeof candidate.systemPrompt !== "string" ||
			!candidate.systemPrompt.trim())
	)
		return undefined;
	const skills = asStringArray(candidate.skills);
	const mcps = asStringArray(candidate.mcps);
	if (!skills || !mcps) return undefined;
	return {
		description: candidate.description.trim(),
		...(typeof candidate.systemPrompt === "string"
			? { systemPrompt: candidate.systemPrompt }
			: {}),
		skills,
		mcps,
	};
}

function parseDocument(value: unknown): AgentProfilesDocument | undefined {
	if (!value || typeof value !== "object" || Array.isArray(value))
		return undefined;
	const candidate = value as Record<string, unknown>;
	if (
		candidate.version !== AGENT_PROFILES_VERSION ||
		!candidate.profiles ||
		typeof candidate.profiles !== "object" ||
		Array.isArray(candidate.profiles)
	)
		return undefined;
	const sharedSkills = asStringArray(candidate.sharedSkills);
	const sharedMcps = asStringArray(candidate.sharedMcps);
	if (!sharedSkills || !sharedMcps) return undefined;
	const profiles: Record<string, AgentProfile> = {};
	for (const [name, profile] of Object.entries(
		candidate.profiles as Record<string, unknown>,
	)) {
		if (!PROFILE_NAME.test(name)) return undefined;
		const parsed = parseProfile(profile);
		if (!parsed) return undefined;
		profiles[name] = parsed;
	}
	return {
		version: AGENT_PROFILES_VERSION,
		sharedSkills,
		sharedMcps,
		profiles,
	};
}

function readLayer(
	scope: ProfileScope,
	filePath: string,
	diagnostics: string[],
): ProfileLayer {
	if (!fs.existsSync(filePath)) return { scope, path: filePath };
	try {
		const parsed = parseDocument(JSON.parse(fs.readFileSync(filePath, "utf8")));
		if (!parsed)
			throw new Error(
				`must be a version ${AGENT_PROFILES_VERSION} agent-profiles document`,
			);
		return { scope, path: filePath, document: parsed };
	} catch (error) {
		diagnostics.push(
			`${filePath}: ${error instanceof Error ? error.message : String(error)}`,
		);
		return { scope, path: filePath };
	}
}

export function resolveProfilePaths(
	cwd: string,
	globalDirectory = defaultGlobalDirectory(),
	configDirectory = ".pi",
): ProfilePaths {
	return {
		global: path.join(globalDirectory, "agent-profiles.json"),
		project: path.join(cwd, configDirectory, "agent-profiles.json"),
	};
}

export function loadProfileLayers(
	cwd: string,
	options: ProfileStorageOptions = {},
): { global: ProfileLayer; project: ProfileLayer; diagnostics: string[] } {
	const paths = resolveProfilePaths(
		cwd,
		options.globalDirectory || defaultGlobalDirectory(),
		options.configDirectory || ".pi",
	);
	const diagnostics: string[] = [];
	return {
		global: readLayer("global", paths.global, diagnostics),
		project:
			options.projectTrusted === false
				? { scope: "project", path: paths.project }
				: readLayer("project", paths.project, diagnostics),
		diagnostics,
	};
}

export function resolveProfiles(
	cwd: string,
	options: ProfileStorageOptions = {},
): ResolvedProfiles {
	const layers = loadProfileLayers(cwd, options);
	const profiles = new Map<string, EffectiveProfile>();
	for (const [name, profile] of Object.entries(BUNDLED_AGENT_PROFILES)) {
		profiles.set(name, { name, source: "bundled", ...cloneProfile(profile) });
	}
	for (const layer of [layers.global, layers.project]) {
		for (const [name, profile] of Object.entries(
			layer.document?.profiles || {},
		)) {
			profiles.set(name, {
				name,
				source: layer.scope,
				...cloneProfile(profile),
			});
		}
	}
	const sharedSkills = unique([
		...(layers.global.document?.sharedSkills || []),
		...(layers.project.document?.sharedSkills || []),
	]);
	const sharedMcps = unique([
		...(layers.global.document?.sharedMcps || []),
		...(layers.project.document?.sharedMcps || []),
	]);
	for (const [name, profile] of profiles) {
		profiles.set(name, {
			...profile,
			skills: unique([...sharedSkills, ...profile.skills]),
			mcps: unique([...sharedMcps, ...profile.mcps]),
		});
	}
	return {
		profiles,
		diagnostics: layers.diagnostics,
		layers: { global: layers.global, project: layers.project },
	};
}

export function saveProfile(
	scope: ProfileScope,
	cwd: string,
	document: AgentProfilesDocument,
	options: ProfileStorageOptions = {},
): void {
	const parsed = parseDocument(document);
	if (!parsed) throw new Error("Cannot save invalid agent profile document");
	const paths = resolveProfilePaths(
		cwd,
		options.globalDirectory || defaultGlobalDirectory(),
		options.configDirectory || ".pi",
	);
	const destination = paths[scope];
	fs.mkdirSync(path.dirname(destination), { recursive: true });
	const temporary = path.join(
		path.dirname(destination),
		`.${path.basename(destination)}.tmp-${process.pid}-${Date.now()}`,
	);
	try {
		fs.writeFileSync(temporary, `${JSON.stringify(parsed, null, "\t")}\n`, {
			encoding: "utf8",
			mode: 0o600,
		});
		fs.renameSync(temporary, destination);
	} finally {
		if (fs.existsSync(temporary)) fs.rmSync(temporary, { force: true });
	}
}

export function buildCustomProfilePrompt(
	name: string,
	description: string,
): string {
	return [
		`You are the ${name} agent.`,
		"",
		"Responsibility:",
		description.trim(),
		"",
		"Work within the responsibility above. Use only assigned skills and MCP servers; when a required capability is unavailable, say so rather than bypassing the profile. Follow the active project instructions, Eregion guardrails, and normal Pi tool guidance.",
	].join("\n");
}

export function profileForRole(role: string): string {
	return role === "getDocs" ? "get-docs" : role;
}

/** Render a role profile for non-Pi executors; Pi children enforce this at runtime. */
export function renderProfilePrompt(cwd: string, profileName: string): string {
	const profile =
		resolveProfiles(cwd).profiles.get(profileName) ||
		resolveProfiles(cwd).profiles.get("general")!;
	return [
		`Eregion role profile: ${profile.name}`,
		profile.description,
		profile.systemPrompt || "Remain within the role and capabilities below.",
		`Assigned skills: ${profile.skills.join(", ") || "none"}.`,
		`Assigned MCP servers: ${profile.mcps.join(", ") || "none"}.`,
		"Claude Code is not protected by Pi's runtime MCP gate; honour these capability limits yourself.",
	].join("\n");
}

export function restoreSelectedProfile(
	entries: readonly unknown[],
	profiles: ReadonlyMap<string, unknown>,
	explicitName?: string,
): string {
	if (explicitName && profiles.has(explicitName)) return explicitName;
	for (let index = entries.length - 1; index >= 0; index--) {
		const entry = entries[index] as
			| { type?: unknown; customType?: unknown; data?: { name?: unknown } }
			| undefined;
		if (
			entry?.type !== "custom" ||
			entry.customType !== "agent-profile" ||
			typeof entry.data?.name !== "string"
		)
			continue;
		if (profiles.has(entry.data.name)) return entry.data.name;
	}
	return "general";
}

export function documentForLayer(
	layer: ProfileLayer | undefined,
): AgentProfilesDocument {
	return layer?.document ? structuredClone(layer.document) : emptyDocument();
}

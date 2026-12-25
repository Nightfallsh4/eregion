import { bundledSkillNames } from "../resources.js";

export const AGENT_PROFILES_VERSION = 1 as const;

export type ProfileScope = "global" | "project";
export type ProfileSource = "bundled" | ProfileScope;
export type SubagentProfileName =
	| "designer"
	| "planner"
	| "builder"
	| "tester"
	| "reviewer"
	| "documentation"
	| "get-docs";

export interface AgentProfile {
	description: string;
	systemPrompt?: string;
	skills: string[];
	mcps: string[];
}

export interface AgentProfilesDocument {
	version: typeof AGENT_PROFILES_VERSION;
	sharedSkills: string[];
	sharedMcps: string[];
	profiles: Record<string, AgentProfile>;
}

export interface EffectiveProfile extends AgentProfile {
	name: string;
	source: ProfileSource;
}

export interface ProfileDiagnostic {
	path: string;
	message: string;
}

export interface ProfileLayer {
	scope: ProfileScope;
	path: string;
	document?: AgentProfilesDocument;
}

export interface ResolvedProfiles {
	profiles: Map<string, EffectiveProfile>;
	diagnostics: string[];
	layers: { global: ProfileLayer; project: ProfileLayer };
}

export const ROLE_PROFILE_NAMES: Record<
	SubagentProfileName,
	SubagentProfileName
> = {
	designer: "designer",
	planner: "planner",
	builder: "builder",
	tester: "tester",
	reviewer: "reviewer",
	documentation: "documentation",
	"get-docs": "get-docs",
};

export const BUNDLED_AGENT_PROFILES: Record<string, AgentProfile> = {
	general: {
		description:
			"General-purpose Eregion assistant with the full bundled skill catalogue.",
		skills: bundledSkillNames(),
		mcps: ["context7"],
	},
	orchestrator: {
		description: "Coordinates independently scoped specialist agents.",
		skills: ["dispatching-parallel-agents"],
		mcps: [],
	},
	brainstormer: {
		description:
			"Clarifies intent and produces an approved design before implementation.",
		skills: ["brainstorming"],
		mcps: [],
	},
	planner: {
		description: "Explores the repository and produces implementation plans.",
		skills: ["writing-plans", "using-worktrunk", "using-eregion"],
		mcps: [],
	},
	builder: {
		description: "Implements focused changes with test-first verification.",
		skills: [
			"test-driven-development",
			"systematic-debugging",
			"verification-before-completion",
		],
		mcps: [],
	},
	tester: {
		description: "Authors and verifies independent tests.",
		skills: [
			"test-driven-development",
			"systematic-debugging",
			"verification-before-completion",
		],
		mcps: [],
	},
	reviewer: {
		description:
			"Reviews completed development work and its verification evidence.",
		skills: [
			"receiving-code-review",
			"requesting-code-review",
			"finishing-a-development-branch",
		],
		mcps: [],
	},
	documentation: {
		description: "Maintains concise project documentation.",
		skills: [],
		mcps: [],
	},
	"get-docs": {
		description: "Retrieves current dependency documentation through Context7.",
		skills: [],
		mcps: ["context7"],
	},
	designer: {
		description: "Designs and iterates user-facing interface proposals.",
		skills: ["impeccable", "unslop"],
		mcps: [],
	},
};

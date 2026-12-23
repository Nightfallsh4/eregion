import * as fs from "node:fs";
import * as path from "node:path";
import type { ExtensionAPI } from "@mariozechner/pi-coding-agent";
import { packagePath } from "../package-paths.js";
import { buildSkillCatalog, loadMcpCatalog } from "./catalog.js";
import {
	filterDirectMcpTools,
	filterSkills,
	isAllowedMcpCall,
	isAllowedSkillCommand,
} from "./policy.js";
import { resolveProfiles, restoreSelectedProfile } from "./storage.js";
import type { EffectiveProfile, ResolvedProfiles } from "./types.js";
import { runCreateAgentWizard, showAgentProfiles } from "./ui.js";

const ROLE_PROMPT_FILES: Record<string, string> = {
	designer: "designer.md",
	planner: "planner-simple.md",
	builder: "builder.md",
	tester: "tester.md",
	reviewer: "reviewer.md",
	documentation: "docs.md",
	"get-docs": "get-docs.md",
};

function bundledRolePrompt(name: string): string | undefined {
	const file = ROLE_PROMPT_FILES[name];
	if (!file) return undefined;
	try {
		return fs
			.readFileSync(packagePath("agents", file), "utf8")
			.replace(/^---\s*\n[\s\S]*?\n---\s*\n/, "")
			.trim();
	} catch {
		return undefined;
	}
}

export default function registerAgentProfiles(pi: ExtensionAPI): void {
	let resolved: ResolvedProfiles | undefined;
	let selected = "general";
	const profileHiddenTools = new Set<string>();
	// MCP and structured prompt hooks are supplied by current Pi runtimes;
	// the package's older peer declarations do not yet expose them.
	const modernPi = pi as unknown as {
		getMcpServers(): Array<{
			name: string;
			config?: { description?: string; enabled?: boolean };
		}>;
		on(event: "mcp_servers_change", handler: () => void): void;
	};

	function refresh(ctx: any): void {
		resolved = resolveProfiles(ctx.cwd, {
			globalDirectory:
				process.env.PI_CODING_AGENT_DIR ||
				`${process.env.HOME || process.cwd()}/.pi/agent`,
			configDirectory: ".pi",
			projectTrusted: ctx.isProjectTrusted?.() === true,
		});
		selected = restoreSelectedProfile(
			ctx.sessionManager?.getBranch?.() || [],
			resolved.profiles,
			typeof pi.getFlag("agent-profile") === "string"
				? (pi.getFlag("agent-profile") as string)
				: undefined,
		);
		applyTools();
		ctx.ui?.setStatus?.("agent-profile", `agent:${selected}`);
	}
	function profile(): EffectiveProfile {
		return (
			resolved?.profiles.get(selected) || resolved?.profiles.get("general")!
		);
	}
	function applyTools(): void {
		if (!resolved) return;
		const active = pi.getActiveTools();
		const directMcpTools = pi
			.getAllTools()
			.filter(
				(tool) =>
					(tool as typeof tool & { exposure?: string }).exposure === "direct" &&
					tool.name.startsWith("mcp__"),
			)
			.map((tool) => tool.name);
		const candidates = [
			...new Set([...active, ...profileHiddenTools, ...directMcpTools]),
		];
		const allowed = filterDirectMcpTools(candidates, profile());
		profileHiddenTools.clear();
		for (const name of candidates)
			if (!allowed.includes(name)) profileHiddenTools.add(name);
		pi.setActiveTools(allowed);
	}
	function switchProfile(name: string, ctx: any): boolean {
		if (!resolved?.profiles.has(name)) return false;
		selected = name;
		pi.appendEntry("agent-profile", { name });
		applyTools();
		ctx.ui?.setStatus?.("agent-profile", `agent:${selected}`);
		return true;
	}

	pi.registerFlag("agent-profile", {
		description: "Select an Eregion agent profile for this Pi process",
		type: "string",
	});
	pi.on("session_start", (_event, ctx) => refresh(ctx));
	pi.on("session_tree", (_event, ctx) => refresh(ctx));
	pi.on("before_agent_start", (event) => {
		if (!resolved) return;
		const active = profile();
		event.systemPromptOptions.skills = filterSkills(
			event.systemPromptOptions.skills || [],
			active,
		);
		const options =
			event.systemPromptOptions as typeof event.systemPromptOptions & {
				sections: Record<string, string>;
			};
		options.sections.agent_profile = [
			`Active agent profile: ${active.name}`,
			active.description,
			active.systemPrompt ||
				bundledRolePrompt(active.name) ||
				"Use the role boundaries and capabilities assigned to this profile.",
			`Assigned skills: ${active.skills.join(", ") || "none"}.`,
			`Assigned MCP servers: ${active.mcps.join(", ") || "none"}.`,
		].join("\n");
	});
	pi.on("input", (event, ctx) => {
		if (!resolved || isAllowedSkillCommand(event.text, profile()) !== false)
			return;
		ctx.ui.notify(
			`That skill is not assigned to the ${selected} profile. Use /list-agents to inspect or edit skill assignments.`,
			"warning",
		);
		return { action: "handled" as const };
	});
	pi.on("tool_call", (event) => {
		if (!resolved) return;
		const allowed = isAllowedMcpCall(event.toolName, event.input, profile());
		if (allowed === false)
			return {
				block: true,
				reason: `The active ${selected} profile is not assigned this MCP server.`,
			};
	});
	modernPi.on("mcp_servers_change", () => applyTools());

	const completions = (prefix = "") =>
		[...(resolved?.profiles.keys() || [])]
			.filter((name) => name.startsWith(prefix.trim()))
			.sort()
			.map((name) => ({
				value: name,
				label: name,
				description: resolved?.profiles.get(name)?.source,
			}));
	const switchHandler = async (args: string, ctx: any) => {
		const name = args.trim();
		if (!name || !switchProfile(name, ctx))
			ctx.ui?.notify?.(
				`Unknown agent profile: ${name || "(missing name)"}`,
				"warning",
			);
	};
	for (const name of ["switch-agent", "swa"])
		pi.registerCommand(name, {
			description: "Switch the active Eregion agent profile",
			getArgumentCompletions: completions,
			handler: switchHandler,
		});
	const catalog = (ctx: any) => ({
		skills: buildSkillCatalog(ctx.getSystemPromptOptions().skills),
		mcps: loadMcpCatalog(ctx.cwd, {
			globalDirectory: path.dirname(resolved!.layers.global.path),
			registeredServers: modernPi.getMcpServers(),
			tools: pi.getAllTools(),
			projectTrusted: ctx.isProjectTrusted?.() === true,
		}),
	});
	for (const name of ["list-agents", "la"])
		pi.registerCommand(name, {
			description: "List and edit Eregion agent profiles",
			handler: async (_args: string, ctx: any) => {
				if (resolved) {
					await showAgentProfiles(
						ctx,
						resolved,
						ctx.hasUI ? catalog(ctx) : undefined,
					);
					const current = selected;
					refresh(ctx);
					selected = current;
					applyTools();
				}
			},
		});
	pi.registerCommand("create-agent", {
		description: "Create an Eregion agent profile",
		handler: async (args: string, ctx: any) => {
			if (!resolved) refresh(ctx);
			try {
				const name = await runCreateAgentWizard(
					ctx,
					resolved!,
					args,
					catalog(ctx),
				);
				refresh(ctx);
				switchProfile(name, ctx);
				ctx.ui?.notify?.(`Created agent profile: ${name}`, "info");
			} catch (error) {
				ctx.ui?.notify?.(
					error instanceof Error ? error.message : String(error),
					"warning",
				);
			}
		},
	});
}

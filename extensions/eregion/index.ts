/**
 * eregion package entrypoint.
 *
 * A single package entrypoint prevents collisions when the package is installed
 * globally and a project also has local resources. Agents and workflow
 * definitions are resolved from this package, with project-local overrides.
 */

import { fileURLToPath } from "node:url";
import type { ExtensionAPI } from "@mariozechner/pi-coding-agent";
import { selectEsfNode } from "../../apps/esf/src/bootstrap/node-runtime.js";
import agentProfiles from "./agent-profiles/index.js";
import autoCompact from "./auto-compact/index.js";
import clarify from "./clarify/index.js";
import registerCoreProcessSkills from "./core-process-skills.js";
import butlerPersona from "./global/butler-persona.js";
import { registerContext7Mcp } from "./global/context7-mcp.js";
import guardrails from "./global/guardrails.js";
import modelConfig from "./global/model-config.js";
import openAIUsage from "./global/openai-usage.js";
import piAscii from "./global/pi-ascii.js";
import planOnly from "./global/plan-only.js";
import sessionDefaultModel from "./global/session-default-model.js";
import subscriptionRecovery from "./global/subscription-recovery.js";
import oneForAll from "./one-for-all/index.js";
import openRouterDynamicModels from "./openrouter-dynamic-models/index.js";
import {
	missingGlobalExtensionNames,
	missingPackageExtensionNames,
	missingSkillPaths,
} from "./resources.js";

export default function eregion(pi: ExtensionAPI): void {
	// A package feature rather than a fallback: every eregion session receives
	// the same conversational manner, while retaining Pi's normal prompt.
	butlerPersona(pi);
	registerContext7Mcp(pi);
	registerCoreProcessSkills(pi);
	pi.registerCommand("esf-setup", {
		description:
			"Start this project's local Eregion Software Factory and print its pairing link",
		handler: async (args, ctx) => {
			const option = args.trim();
			if (option && option !== "--reconfigure") {
				ctx.ui.notify(
					"Usage: /esf-setup [--reconfigure] (run from the project root)",
					"warning",
				);
				return;
			}
			const app = fileURLToPath(new URL("../../apps/esf/", import.meta.url));
			try {
				const node = await selectEsfNode();
				const command = [
					"--import",
					"tsx",
					"src/bootstrap/instance-cli.ts",
					"--setup",
					ctx.cwd,
				];
				if (option) command.push(option);
				const result = await pi.exec(node, command, {
					cwd: app,
					timeout: 120_000,
				});
				ctx.ui.notify(
					result.code === 0
						? result.stdout.trim()
						: result.stderr.trim() || "ESF setup failed",
					result.code === 0 ? "info" : "error",
				);
			} catch (error) {
				ctx.ui.notify(`ESF setup failed: ${(error as Error).message}`, "error");
			}
		},
	});

	// Global installs may still leave an older project-local copy behind. In that
	// case the package entrypoint must not register its equivalent again.
	const projectExtensions = new Set(
		missingPackageExtensionNames(process.cwd()),
	);
	if (projectExtensions.has("one-for-all")) oneForAll(pi);
	if (projectExtensions.has("clarify")) clarify(pi);
	if (projectExtensions.has("openrouter-dynamic-models"))
		openRouterDynamicModels(pi);
	if (projectExtensions.has("agent-profiles")) agentProfiles(pi);

	const missing = new Set(missingGlobalExtensionNames(process.cwd()));
	if (missing.has("guardrails")) guardrails(pi);
	if (missing.has("pi-ascii")) piAscii(pi);
	if (missing.has("plan-only")) planOnly(pi);
	if (missing.has("session-default-model")) sessionDefaultModel(pi);
	modelConfig(pi);
	if (missing.has("openai-usage")) openAIUsage(pi);
	subscriptionRecovery(pi);
	if (missing.has("eregion-auto-compact")) autoCompact(pi);

	// Skills need name-aware fallback handling: package manifests are loaded
	// before the extension can inspect project/global skills, which would make a
	// bundled pbt skill report a collision with pi-playground/.pi/skills/pbt.
	// Add only the bundled skills whose names are not already available.
	pi.on("resources_discover", (event) => ({
		skillPaths: missingSkillPaths(event.cwd),
	}));
}

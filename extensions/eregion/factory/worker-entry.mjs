// This entry lives in the read-only worker image, not the job checkout.
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
	createAgentSession,
	DefaultResourceLoader,
	SessionManager,
	SettingsManager,
} from "@mariozechner/pi-coding-agent";

process.umask(0o077);
const cwd = process.cwd();
const agentDir = "/opt/eregion/factory-agent";
const extension = fileURLToPath(
	new URL("./worker-extension.ts", import.meta.url),
);
const phase = process.argv[2] === "--factory-phase";
const settingsManager = SettingsManager.inMemory({ packages: [] });
const args = phase ? JSON.parse(readFileSync(0, "utf8")) : undefined;
const allowedTools = new Set([
	"read",
	"write",
	"edit",
	"grep",
	"find",
	"ls",
	"bash",
]);
const installedSkills = new Map([
	["pbt", "eregion-core/pbt"],
	["using-eregion", "eregion-core/using-eregion"],
]);
function phaseGuidance() {
	if (!phase) return [];
	if (
		!Array.isArray(args.tools) ||
		args.tools.some((tool) => !allowedTools.has(tool))
	)
		throw new Error("Unrecognised worker tool");
	process.env.EREGION_FACTORY_PHASE_TOOLS = JSON.stringify(args.tools);
	const resources = args.resources;
	if (!resources) return [readFileSync(args.agentPath, "utf8")];
	if (
		resources.protocol !== 1 ||
		typeof resources.systemPrompt !== "string" ||
		!resources.systemPrompt.trim() ||
		Buffer.byteLength(resources.systemPrompt) > 24 * 1024 ||
		!Array.isArray(resources.skills) ||
		resources.skills.length > installedSkills.size
	)
		throw new Error("Invalid pinned phase resources");
	return [
		resources.systemPrompt,
		...resources.skills.map(({ id, digest }) => {
			const skill = installedSkills.get(id);
			if (!skill) throw new Error("Skill is not installed for factory use");
			const bytes = readFileSync(
				`/opt/eregion/skills/profiles/${skill}/SKILL.md`,
			);
			if (
				bytes.length > 64 * 1024 ||
				createHash("sha256").update(bytes).digest("hex") !== digest
			)
				throw new Error("Pinned skill revision not installed");
			return `Packaged skill — ${id}:\n${bytes.toString("utf8")}`;
		}),
	];
}
let sessionManager = SessionManager.inMemory(cwd);
if (phase) {
	if (
		typeof args.agentPath !== "string" ||
		!/^\/opt\/eregion\/agents\/[a-z-]+\.md$/.test(args.agentPath) ||
		typeof args.sessionPath !== "string" ||
		!args.sessionPath.startsWith(`${cwd}/acache/workflow-runs/`) ||
		!/^[a-zA-Z0-9_/-]+\.jsonl$/.test(args.sessionPath.slice(cwd.length + 1)) ||
		realpathSync(dirname(args.sessionPath)) !== dirname(args.sessionPath)
	)
		throw new Error("Unsafe factory session paths");
	try {
		const stat = lstatSync(args.sessionPath);
		if (!stat.isFile() || stat.nlink !== 1 || stat.size > 16 * 1024 * 1024)
			throw new Error("Unsafe session file");
	} catch (error) {
		if (error.code !== "ENOENT") throw error;
	}
	sessionManager = SessionManager.open(
		args.sessionPath,
		dirname(args.sessionPath),
		cwd,
	);
}
const loader = new DefaultResourceLoader({
	cwd,
	agentDir,
	settingsManager,
	noExtensions: true,
	noSkills: true,
	noPromptTemplates: true,
	noContextFiles: true,
	noThemes: true,
	additionalExtensionPaths: [extension],
	appendSystemPrompt: phaseGuidance(),
});
async function runPi() {
	await loader.reload();
	const { session, extensionsResult } = await createAgentSession({
		cwd,
		agentDir,
		settingsManager,
		resourceLoader: loader,
		sessionManager,
		...(phase && args.tools.length
			? { tools: args.tools }
			: { noTools: "all" }),
	});
	try {
		if (
			extensionsResult.errors.length ||
			extensionsResult.extensions.length !== 1
		)
			throw new Error("Trusted factory extension failed to load");
		let extensionFailed = false;
		await session.bindExtensions({
			onError: () => {
				extensionFailed = true;
			},
		});
		if (extensionFailed) throw new Error("Factory extension failed");
		if (phase) {
			const slash = args.model.indexOf("/");
			const model = session.modelRegistry.find(
				args.model.slice(0, slash),
				args.model.slice(slash + 1),
			);
			if (!model || !session.modelRegistry.hasConfiguredAuth(model))
				throw new Error("Pinned phase model is unavailable");
			await session.setModel(model);
			session.setThinkingLevel(args.effort || "high");
			const unsubscribe = session.subscribe((event) => {
				if (
					[
						"tool_execution_start",
						"tool_execution_end",
						"message_end",
					].includes(event.type)
				) {
					const line = JSON.stringify(event);
					if (Buffer.byteLength(line) <= 1024 * 1024)
						process.stdout.write(`${line}\n`);
				}
			});
			try {
				await session.prompt(args.task, { expandPromptTemplates: false });
				const last = session.state.messages.at(-1);
				if (
					extensionFailed ||
					last?.role !== "assistant" ||
					["aborted", "error"].includes(last.stopReason)
				)
					process.exitCode = 1;
			} finally {
				unsubscribe();
			}
		}
	} finally {
		session.dispose();
	}
}

// Optional owner-provided local model service, part of the pinned image.
// Start it only in the outer worker; nested sessions use its loopback API.
const modelServicePath = join(agentDir, "local-model.mjs");
const modelService =
	!phase && existsSync(modelServicePath)
		? await import(modelServicePath)
		: undefined;
if (
	modelService &&
	(typeof modelService.start !== "function" ||
		typeof modelService.stop !== "function")
)
	throw new Error("Invalid local model service");
try {
	await modelService?.start();
	await runPi();
} finally {
	await modelService?.stop();
}

// This entry lives in the read-only worker image, not the job checkout.
import { createHash } from "node:crypto";
import {
	existsSync,
	lstatSync,
	readFileSync,
	realpathSync,
	writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
	AuthStorage,
	createAgentSession,
	DefaultResourceLoader,
	ModelRegistry,
	SessionManager,
	SettingsManager,
} from "@mariozechner/pi-coding-agent";

process.umask(0o077);
const cwd = process.cwd();
if (process.argv[2] === "--factory-quality") {
	const { createJiti } = await import("jiti");
	const importer = createJiti(import.meta.url, { fsCache: false });
	const { readBoundedJson } = await importer.import("./files.ts");
	const { runQualityCommand } = await importer.import(
		"../one-for-all/quality.ts",
	);
	const row = readBoundedJson("/factory-phase/input.json", 8192);
	if (
		!row ||
		typeof row !== "object" ||
		Object.keys(row).some(
			(key) => !["name", "command", "timeoutMs"].includes(key),
		) ||
		typeof row.name !== "string" ||
		!/^[a-zA-Z0-9_-]{1,64}$/.test(row.name) ||
		typeof row.command !== "string" ||
		!row.command.trim() ||
		row.command.length > 4096 ||
		row.command.includes("\0") ||
		!Number.isSafeInteger(row.timeoutMs) ||
		row.timeoutMs < 1 ||
		row.timeoutMs > 3_600_000
	)
		throw new Error("Invalid pinned quality command");
	const abort = new AbortController();
	process.once("SIGTERM", () => abort.abort());
	const result = await runQualityCommand(
		cwd,
		row.name,
		row.command,
		row.timeoutMs,
		abort.signal,
	);
	writeFileSync("/factory-phase/result.json", JSON.stringify(result), {
		flag: "wx",
		mode: 0o600,
	});
	process.exit(result.exitCode);
}
const agentDir = "/opt/eregion/factory-agent";
const extension = fileURLToPath(
	new URL("./worker-extension.ts", import.meta.url),
);
const hosted = process.argv[2] === "--factory-hosted-phase";
const controller = process.argv[2] === "--factory-controller";
const imagePhase = process.argv[2] === "--factory-image-phase";
const isolatedPhase = hosted || imagePhase;
const phase = isolatedPhase || process.argv[2] === "--factory-phase";
const settingsManager = SettingsManager.inMemory({
	packages: [],
	...(hosted
		? { retry: { enabled: false }, compaction: { enabled: false } }
		: {}),
});
const readIsolated = async () => {
	const { createJiti } = await import("jiti");
	const importer = createJiti(import.meta.url, { fsCache: false });
	const { createFactoryPhaseProvider, validateHostedPhaseEnvelope } =
		await importer.import("./phase-provider.ts");
	const { connectPhaseModelBridge } = await importer.import(
		"./phase-model-bridge.ts",
	);
	const { readBoundedJson } = await importer.import("./files.ts");
	const args = validateHostedPhaseEnvelope(
		readBoundedJson("/factory-phase/input.json", 256 * 1024),
		hosted,
	);
	if (!hosted) return { args };
	const authStorage = AuthStorage.inMemory();
	const modelRegistry = ModelRegistry.inMemory(authStorage);
	modelRegistry.registerProvider(
		args.binding.provider,
		createFactoryPhaseProvider(
			connectPhaseModelBridge(args.bridgeSocket),
			args.binding,
		),
	);
	const model = modelRegistry.find(args.binding.provider, args.binding.model);
	if (!model) throw new Error("Pinned phase model is unavailable");
	return { args, modelRegistry, authStorage, model };
};
const hostedSession = isolatedPhase
	? await readIsolated()
	: controller
		? (() => {
				const authStorage = AuthStorage.inMemory();
				return {
					authStorage,
					modelRegistry: ModelRegistry.inMemory(authStorage),
				};
			})()
		: undefined;
const args =
	hostedSession?.args ??
	(phase ? JSON.parse(readFileSync(0, "utf8")) : undefined);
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
	if (isolatedPhase && args.docsDirectory)
		process.env.EREGION_FACTORY_DOCS_DIRECTORY = join(cwd, args.docsDirectory);
	if (isolatedPhase && args.role === "designer")
		process.env.EREGION_FACTORY_DESIGN_PATH = join(
			dirname(args.sessionPath),
			"design-preview",
			"index.html",
		);
	if (isolatedPhase && args.review)
		Object.assign(process.env, {
			GIT_DIR: "/factory-job/review-git",
			GIT_WORK_TREE: cwd,
			GIT_CONFIG_GLOBAL: "/dev/null",
			GIT_TERMINAL_PROMPT: "0",
			GIT_CONFIG_COUNT: "1",
			GIT_CONFIG_KEY_0: "core.hooksPath",
			GIT_CONFIG_VALUE_0: "/dev/null",
			GIT_AUTHOR_NAME: "Eregion Reviewer",
			GIT_COMMITTER_NAME: "Eregion Reviewer",
			GIT_AUTHOR_EMAIL: "reviewer@eregion.invalid",
			GIT_COMMITTER_EMAIL: "reviewer@eregion.invalid",
			EREGION_FACTORY_REVIEW_BRANCH: args.review.branch,
			EREGION_FACTORY_REVIEW_BASE: args.review.base,
			EREGION_REVIEWER_COMMIT_EXCEPTION: "1",
		});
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
	const sessionPath = isolatedPhase
		? "/factory-session/session.jsonl"
		: args.sessionPath;
	try {
		const stat = lstatSync(sessionPath);
		if (!stat.isFile() || stat.nlink !== 1 || stat.size > 16 * 1024 * 1024)
			throw new Error("Unsafe session file");
	} catch (error) {
		if (error.code !== "ENOENT") throw error;
	}
	sessionManager = SessionManager.open(sessionPath, dirname(sessionPath), cwd);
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
		...(hostedSession?.modelRegistry
			? {
					authStorage: hostedSession.authStorage,
					modelRegistry: hostedSession.modelRegistry,
					model: hostedSession.model,
				}
			: {}),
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
			const slash = args.model?.indexOf("/") ?? -1;
			const model =
				slash > 0
					? session.modelRegistry.find(
							args.model.slice(0, slash),
							args.model.slice(slash + 1),
						)
					: imagePhase
						? session.modelRegistry.getAvailable()[0]
						: undefined;
			if (!model || !session.modelRegistry.hasConfiguredAuth(model))
				throw new Error("Pinned phase model is unavailable");
			await session.setModel(model);
			session.setThinkingLevel(hosted ? "off" : args.effort || "high");
			const result = {
				exitCode: 1,
				output: "",
				stderr: "",
				usage: {
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					cost: 0,
					turns: 0,
				},
			};
			const unsubscribe = session.subscribe((event) => {
				if (isolatedPhase) {
					const message =
						event.type === "message_end" ? event.message : undefined;
					if (message?.role !== "assistant") return;
					result.output = message.content
						.filter((part) => part.type === "text")
						.map((part) => part.text)
						.join("")
						.slice(0, 256 * 1024);
					for (const key of ["input", "output", "cacheRead", "cacheWrite"])
						result.usage[key] += message.usage[key];
					result.usage.cost += message.usage.cost.total;
					result.usage.turns++;
					return;
				}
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
				if (isolatedPhase) {
					result.exitCode = process.exitCode || 0;
					writeFileSync("/factory-phase/result.json", JSON.stringify(result), {
						flag: "wx",
						mode: 0o600,
					});
				}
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
	(!phase || imagePhase) && !controller && existsSync(modelServicePath)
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

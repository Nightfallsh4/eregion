import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
	createAgentSession,
	DefaultResourceLoader,
	type ExtensionAPI,
	type ExtensionContext,
	SessionManager,
	SettingsManager,
} from "@mariozechner/pi-coding-agent";
import {
	MAX_ITERATIONS,
	MAX_LINT_REPAIR_ATTEMPTS,
	RUNS_DIR,
} from "../one-for-all/constants.js";
import { runBuildWorkflow } from "../one-for-all/build-orchestrator.js";
import { runReviewWorkflow } from "../one-for-all/review-orchestrator.js";
import { runWorkflow } from "../one-for-all/orchestrator.js";
import type { QualityConfig } from "../one-for-all/quality.js";
import type { WorkflowState } from "../one-for-all/types.js";
import {
	sameScope,
	type FactoryWorkflowInvocation,
	type WorkerInvocation,
	type WorkerOutcome,
	validQuestions,
} from "./contracts.js";
import { readBoundedBytes, readBoundedJson, record } from "./files.js";
import {
	readDesignCheckpoint,
	runFactoryDesign,
	savedDesignVersion,
} from "./design.js";
import {
	factoryRoles,
	isDesignWorkflow,
	isFactoryWorkflow,
	isReviewWorkflow,
} from "./workflow-policy.js";
import { createReviewerCandidate } from "./reviewer-candidate.js";
import { invocationGuidance } from "./resource-guidance.js";
import { appendWorkerActivity } from "./worker-activity.js";
import { connectFactoryPhaseLauncher } from "./phase-launcher.js";

const CONTROLLER_SOCKET = "/factory-launch/launcher.sock";

const stateLimit = 16 * 1024 * 1024;
const token = /^[a-zA-Z0-9_-]{1,100}$/;
const phaseEntry = fileURLToPath(
	new URL("./worker-entry.mjs", import.meta.url),
);
export const WORKER_CONFIG_DIR = "/opt/eregion/factory-agent";

type RunIdentity = Pick<WorkerInvocation, "key" | "runId" | "workspace"> &
	Partial<Pick<WorkerInvocation, "options">>;
interface WorkerRuntime {
	pi: ExtensionAPI;
	ctx: ExtensionContext;
	version: number;
	phaseEntrypoint?: string;
	attemptDir?: string;
	launcherSocket?: string;
}

export function parsePinnedQuality(value: unknown): QualityConfig {
	const input = record(value);
	const commands = record(input.commands);
	if (
		!Array.isArray(input.required) ||
		input.required.length < 1 ||
		input.required.length > 32 ||
		new Set(input.required).size !== input.required.length ||
		!input.required.every(
			(name) =>
				typeof name === "string" &&
				/^[a-zA-Z0-9_-]{1,64}$/.test(name) &&
				Object.hasOwn(commands, name),
		) ||
		Object.keys(commands).length > 32 ||
		Object.values(commands).some(
			(command) =>
				typeof command !== "string" ||
				!command.trim() ||
				command.length > 4096 ||
				command.includes("\0"),
		) ||
		typeof input.timeoutMs !== "number" ||
		!Number.isSafeInteger(input.timeoutMs) ||
		input.timeoutMs < 1 ||
		input.timeoutMs > 3_600_000
	)
		throw new Error("Invalid owner-pinned quality profile");
	return {
		commands: commands as Record<string, string>,
		required: input.required,
		timeoutMs: input.timeoutMs,
	};
}

function statePath(input: RunIdentity): string {
	if (!token.test(input.runId)) throw new Error("Invalid factory run ID");
	return join(input.workspace.path, RUNS_DIR, input.runId, "state.json");
}

function matchingState(value: unknown, input: RunIdentity): WorkflowState {
	const state = record(value) as unknown as WorkflowState;
	if (
		state.runId !== input.runId ||
		state.workflowId !== (input.options?.workflow ?? "pbt-interactive") ||
		!state.factory ||
		!sameScope(state.factory.key, input.key) ||
		!Number.isSafeInteger(state.factory.version) ||
		state.factory.version < 1
	)
		throw new Error("Factory checkpoint identity mismatch");
	return state;
}

/** The only checkpoint the coordinator may recover without a worker result. */
export function readWorkerCheckpoint(
	input: RunIdentity,
	version: number,
): WorkerOutcome | null {
	if (input.options) {
		const design = readDesignCheckpoint(
			{ ...input, options: input.options },
			version,
		);
		if (design) return design;
	}
	try {
		const state = matchingState(
			readBoundedJson(statePath(input), stateLimit),
			input,
		);
		if (
			state.factory?.version !== version ||
			state.status !== "awaiting-clarification" ||
			state.phase !== "plan"
		)
			return null;
		return pauseOutcome(state);
	} catch {
		return null;
	}
}

export function workerCheckpointDigest(
	input: RunIdentity,
	outcome: Extract<WorkerOutcome, { status: "paused" }>,
): string {
	const design =
		("phase" in outcome && outcome.phase === "design") ||
		outcome.request.kind === "permission";
	const state = statePath(input);
	const file = design ? join(dirname(state), "design-state.json") : state;
	return createHash("sha256")
		.update(readBoundedBytes(file, design ? 256 * 1024 : stateLimit))
		.digest("hex");
}

function pauseOutcome(state: WorkflowState): WorkerOutcome {
	const checkpoint = state.factory?.checkpoint;
	if (
		!checkpoint ||
		typeof checkpoint.id !== "string" ||
		!token.test(checkpoint.id) ||
		!validQuestions(checkpoint.questions)
	)
		throw new Error("Invalid clarification checkpoint");
	return {
		status: "paused",
		checkpointId: checkpoint.id,
		request: {
			kind: "clarification",
			payload: { questions: checkpoint.questions },
		},
	};
}

function preparePaths(input: WorkerInvocation): void {
	const cwd = input.workspace.path;
	const run = dirname(statePath(input));
	for (const dir of [
		cwd,
		join(cwd, "acache"),
		join(cwd, RUNS_DIR),
		join(cwd, "acache", "plans"),
		run,
	]) {
		if (dir !== cwd) {
			try {
				mkdirSync(dir, { mode: 0o700 });
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
			}
		}
		if (realpathSync(dir) !== dir || !lstatSync(dir).isDirectory())
			throw new Error("Unsafe workflow directory");
	}
}

function resumeState(input: WorkerInvocation): WorkflowState | undefined {
	let raw: unknown;
	try {
		raw = readBoundedJson(statePath(input), stateLimit);
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw err;
	}
	const state = matchingState(raw, input);
	const workflow = input.options.workflow ?? "pbt-interactive";
	const review = isReviewWorkflow(workflow);
	const priorResponses = (input.priorResponses ?? []).filter(
		(response) => response.phase !== "design",
	);
	if (
		priorResponses.some(
			(response) =>
				!sameScope(response.key, input.key) || response.runId !== input.runId,
		)
	)
		throw new Error("Invalid factory response history");
	if (
		state.request !== input.options.request ||
		state.status !== "awaiting-clarification" ||
		state.phase !== "plan" ||
		!state.interactive ||
		!workflow.endsWith("-interactive") ||
		(Boolean(state.design) && !isDesignWorkflow(workflow)) ||
		state.documentationRequested ||
		state.activityLogPath !==
			join(dirname(statePath(input)), "activity.jsonl") ||
		state.iteration !== 0 ||
		state.builderPlanPath === state.testerPlanPath ||
		state.questionRounds !== priorResponses.length + 1
	)
		throw new Error("Not a resumable factory clarification");
	for (const path of review
		? [state.builderPlanPath]
		: [state.builderPlanPath, state.testerPlanPath]) {
		if (!path || !/^acache\/plans\/[a-zA-Z0-9_-]+\.md$/.test(path))
			throw new Error("Unsafe saved plan path");
		const absolute = resolve(input.workspace.path, path);
		try {
			const info = lstatSync(absolute);
			if (
				!info.isFile() ||
				info.nlink !== 1 ||
				realpathSync(absolute) !== absolute
			)
				throw new Error("Unsafe saved plan artifact");
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		}
	}
	pauseOutcome(state);
	// Carry forward only the planner's filesystem/session anchors. Topology,
	// previous answers and verification barriers cannot come from repo files.
	return {
		workflowName: review
			? isDesignWorkflow(workflow)
				? "dpbr"
				: "pbr"
			: isDesignWorkflow(workflow)
				? "dpbt"
				: "pbt",
		workflowId: workflow,
		runId: input.runId,
		factory: state.factory,
		request: input.options.request,
		interactive: true,
		planPath: state.builderPlanPath ?? "",
		builderPlanPath: state.builderPlanPath,
		testerPlanPath: state.testerPlanPath,
		answers: priorResponses.flatMap(({ answers }, index) =>
			Object.entries(answers).map(([questionId, answer]) => ({
				questionId,
				answer,
				wasCustom: true,
				round: index + 1,
			})),
		),
		questionRounds: priorResponses.length + 1,
		handoffs: [],
		iteration: 0,
		maxIterations: MAX_ITERATIONS,
		status: "awaiting-clarification",
		phase: "plan",
		startedAt: Number.isSafeInteger(state.startedAt)
			? state.startedAt
			: Date.now(),
		completedAt: null,
		activityLogPath: state.activityLogPath,
	};
}

async function dispatch(
	input: WorkerInvocation,
	runtime: WorkerRuntime,
): Promise<WorkerOutcome> {
	if (
		runtime.ctx.cwd !== input.workspace.path ||
		runtime.ctx.hasUI ||
		!Number.isSafeInteger(runtime.version) ||
		runtime.version < 1
	)
		throw new Error("Invalid factory worker context");
	const workflow = input.options.workflow ?? "pbt-interactive";
	if (!isFactoryWorkflow(workflow))
		throw new Error("Unsupported factory workflow");
	const interactive = workflow.endsWith("-interactive");
	const design = isDesignWorkflow(workflow);
	preparePaths(input);
	const hosted = Object.values(
		input.options.agentProfiles?.profiles ?? {},
	).some((profile) => profile.hosted);
	if (
		hosted &&
		(runtime.launcherSocket !== CONTROLLER_SOCKET ||
			input.options.agentProfiles?.workflow !== workflow)
	)
		throw new Error(
			"Hosted workflow requires its isolated controller and launcher",
		);
	if (!hosted && runtime.launcherSocket !== undefined)
		throw new Error("Unexpected factory launcher");
	const launcher = hosted
		? connectFactoryPhaseLauncher(CONTROLLER_SOCKET)
		: undefined;
	const configured = input.options.model;
	const slash = configured?.indexOf("/") ?? -1;
	const model =
		configured && slash > 0
			? runtime.ctx.modelRegistry.find(
					configured.slice(0, slash),
					configured.slice(slash + 1),
				)
			: runtime.ctx.modelRegistry.getAvailable()[0];
	if (
		!launcher &&
		(!model || !runtime.ctx.modelRegistry.hasConfiguredAuth(model))
	)
		throw new Error("Pinned factory model is not configured");
	const modelId = launcher
		? Object.values(input.options.agentProfiles?.profiles ?? {}).find(
				(profile) => profile.hosted,
			)?.hosted?.model
		: model && `${model.provider}/${model.id}`;
	if (!modelId) throw new Error("Missing pinned factory model");
	const attempt = runtime.attemptDir;
	const factory: FactoryWorkflowInvocation = {
		activity: attempt
			? (event) => appendWorkerActivity(attempt, event)
			: undefined,
		key: input.key,
		runId: input.runId,
		version: runtime.version,
		qualityProfile: parsePinnedQuality(input.options.qualityProfile),
		model: modelId,
		phaseExecutor: launcher && {
			run({
				phase,
				profile,
				agentPath,
				sessionPath,
				task,
				signal,
				onProgress,
			}) {
				const role = factoryRoles(workflow).find(
					(role) => role === profile.agentId,
				);
				if (!role || !sessionPath)
					throw new Error("Unsupported hosted phase role");
				onProgress?.({
					agent: role.startsWith("planner-")
						? "planner"
						: role === "get-docs"
							? "getDocs"
							: role,
					phase,
					kind: "started",
					message: "Hosted phase started",
					timestamp: Date.now(),
				});
				return launcher.request(
					{
						runId: input.runId,
						phaseId: phase,
						role,
						profile,
						agentPath,
						sessionPath,
						task,
					},
					signal,
				);
			},
		},
		qualityExecutor:
			launcher &&
			((_cwd, name, _command, _timeout, signal) =>
				launcher.quality(name, signal)),
		response: input.response?.phase === "design" ? undefined : input.response,
		phaseEntrypoint: runtime.phaseEntrypoint ?? phaseEntry,
		plannerGuidance: invocationGuidance(input),
		agentProfiles: input.options.agentProfiles,
	};
	if (design) {
		const result = await runFactoryDesign(input, {
			...factory,
			interactive,
			signal: runtime.ctx.signal,
		});
		if ("status" in result) return result;
		factory.approvedDesign = result;
	} else if (input.designResponse || input.response?.phase === "design")
		throw new Error("Unexpected design response");
	if (isReviewWorkflow(workflow))
		factory.reviewerCandidate = () =>
			createReviewerCandidate(
				input.workspace,
				runtime.attemptDir ?? dirname(statePath(input)),
				input.key.jobId,
			);
	const saved = resumeState(input);
	const { pi, ctx } = runtime;
	const request = input.options.request;
	const state =
		workflow === "b"
			? await runBuildWorkflow(
					pi,
					ctx,
					request,
					MAX_LINT_REPAIR_ATTEMPTS,
					ctx.signal,
					saved,
					false,
					workflow,
					undefined,
					false,
					undefined,
					undefined,
					undefined,
					factory,
				)
			: isReviewWorkflow(workflow)
				? await runReviewWorkflow(
						pi,
						ctx,
						request,
						interactive,
						MAX_ITERATIONS,
						ctx.signal,
						saved,
						workflow,
						design,
						undefined,
						undefined,
						undefined,
						undefined,
						factory,
					)
				: await runWorkflow(
						pi,
						ctx,
						request,
						interactive,
						MAX_ITERATIONS,
						ctx.signal,
						saved,
						false,
						workflow,
						design,
						undefined,
						false,
						undefined,
						undefined,
						undefined,
						factory,
					);
	if (state.status === "awaiting-clarification") return pauseOutcome(state);
	if (state.status === "completed")
		return state.reviewCommitSha
			? { status: "completed", reviewCommitSha: state.reviewCommitSha }
			: { status: "completed" };
	return { status: state.status === "aborted" ? "cancelled" : "failed" };
}

/** Worker-side API. The CLI supplies a bound headless extension context at session startup. */
export async function runRepoJob(
	input: WorkerInvocation,
	runtime?: WorkerRuntime,
): Promise<WorkerOutcome> {
	try {
		if (runtime) return await dispatch(input, runtime);
		if (process.cwd() !== input.workspace.path)
			throw new Error("Worker must be started in its assigned workspace");
		// Standalone callers are already responsible for the isolation boundary.
		const settingsManager = SettingsManager.inMemory({ packages: [] });
		const cwd = input.workspace.path;
		let outcome: WorkerOutcome | undefined;
		const loader = new DefaultResourceLoader({
			cwd,
			agentDir: WORKER_CONFIG_DIR,
			settingsManager,
			noExtensions: true,
			noSkills: true,
			noPromptTemplates: true,
			noContextFiles: true,
			noThemes: true,
			extensionFactories: [
				(pi) => {
					pi.on("session_start", async (_event, ctx) => {
						outcome = await dispatch(input, {
							pi,
							ctx,
							version:
								Math.max(
									resumeState(input)?.factory?.version ?? 0,
									savedDesignVersion(input),
								) + 1,
						});
					});
				},
			],
		});
		await loader.reload();
		const { session } = await createAgentSession({
			cwd,
			agentDir: WORKER_CONFIG_DIR,
			resourceLoader: loader,
			settingsManager,
			sessionManager: SessionManager.inMemory(cwd),
			noTools: "all",
		});
		try {
			await session.bindExtensions({});
		} finally {
			session.dispose();
		}
		return outcome ?? { status: "failed" };
	} catch {
		return { status: "failed" };
	}
}

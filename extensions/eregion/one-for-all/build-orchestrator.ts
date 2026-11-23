/**
 * Focused just-build (`/b`) workflow.
 *
 * Unlike PBT/DPBT this workflow has no plan, design, test-authoring, or test
 * verification phase. It makes one implementation turn in a persistent
 * Builder session, runs every required project quality command itself, and
 * gives each failed result back to that exact Builder session until all
 * required commands pass or the configured repair budget is exhausted.
 */

import * as path from "node:path";
import type {
	ExtensionAPI,
	ExtensionCommandContext,
	ExtensionContext,
} from "@mariozechner/pi-coding-agent";
import { RUNS_DIR } from "./constants.js";
import { requireHandoff } from "./handoffs.js";
import { appendProgress } from "./progress.js";
import { buildJustBuildLintRepairTask, buildJustBuildTask } from "./prompts.js";
import { finishReport } from "./report.js";
import { isHerdrTuiEnabled } from "./herdr.js";
import {
	resolveSubagentEfforts,
	resolveSubagentModels,
	runSubagent,
	type SubagentEfforts,
	type SubagentModels,
	type SubagentRole,
} from "./subagent.js";
import {
	activeRuns,
	applyResolvedExecution,
	createRunId,
	recordAgentSession,
	saveState,
	workflowClaudeLifecycle,
} from "./state.js";
import {
	executionForRole,
	resolveExecution,
	type AgentSessionRecord,
	type ExecutionOverrides,
} from "./execution.js";
import { probeClaudeCli } from "./claude-subagent.js";
import { resolveWorkflow } from "./workflows.js";
import type {
	ProgressEvent,
	QualityRun,
	RunControl,
	WorkflowState,
} from "./types.js";
import { ensureDirectory } from "./util.js";
import { updateUI } from "./ui.js";
import { packagePath, projectAgentPath } from "../package-paths.js";
import type { FactoryWorkflowInvocation } from "../factory/contracts.js";
import { profileForRole } from "../agent-profiles/storage.js";
import { refreshOpenRouterModels } from "../openrouter-dynamic-models/index.js";
import {
	readQualityConfig,
	renderQualityFailure,
	runQualityCommand,
	type QualityConfig,
} from "./quality.js";
import { runDocumentationPhase } from "./documentation.js";
import { runRequesterWithGetDocs, type GetDocsRunOptions } from "./get-docs.js";

export function isJustBuildState(state: WorkflowState): boolean {
	return state.workflowName === "b" || state.workflowId === "b";
}

/**
 * Run or resume the one-build-plus-lint workflow. `maxLintRepairs` is the
 * workflow definition's loop budget and means repair *turns*, not build/test
 * iterations. The implementation build remains iteration 1 throughout.
 */
export async function runBuildWorkflow(
	pi: ExtensionAPI,
	ctx: ExtensionContext | ExtensionCommandContext,
	request: string,
	maxLintRepairs: number,
	externalSignal?: AbortSignal,
	resumeState?: WorkflowState,
	resetIteration = false,
	workflowId = "b",
	models?: SubagentModels,
	documentationRequested = false,
	efforts?: SubagentEfforts,
	overrides?: ExecutionOverrides,
	tier?: string,
	factory?: FactoryWorkflowInvocation,
): Promise<WorkflowState> {
	const cwd = ctx.cwd;
	const resumed = Boolean(resumeState);
	if (
		(factory &&
			(ctx.hasUI ||
				workflowId !== "b" ||
				resumed ||
				documentationRequested ||
				factory.response ||
				factory.approvedDesign)) ||
		resumeState?.factory
	)
		throw new Error("Invalid factory build workflow mode");
	const runId = factory?.runId ?? resumeState?.runId ?? createRunId();
	const agentPath = (name: string) =>
		factory ? packagePath("agents", name) : projectAgentPath(cwd, name);
	const runDir = resumeState?.activityLogPath
		? path.dirname(path.resolve(resumeState.activityLogPath))
		: path.join(cwd, RUNS_DIR, runId);
	ensureDirectory(runDir);
	const repairLimit = Math.max(
		1,
		Math.min(20, Math.floor(maxLintRepairs) || 3),
	);
	const state: WorkflowState = resumeState || {
		workflowName: "b",
		workflowId,
		...(tier ? { tier } : {}),
		request,
		runId,
		// WorkflowState remains compatible with PBT's plan-bearing state shape,
		// but no path is reserved or written for this build-only workflow.
		planPath: "(not used by just-build)",
		interactive: false,
		answers: [],
		questionRounds: 0,
		handoffs: [],
		iteration: 0,
		maxIterations: 1,
		maxLintRepairs: repairLimit,
		iterationCycle: 0,
		status: "running",
		phase: "build",
		startedAt: Date.now(),
		completedAt: null,
		activityLogPath: path.join(runDir, "activity.jsonl"),
		eventCount: 0,
		documentationRequested,
	};
	if (factory) state.factory = { key: factory.key, version: factory.version };
	state.workflowName = "b";
	state.workflowId = state.workflowId || workflowId;
	state.tier = state.tier || tier;
	state.maxIterations = 1;
	state.maxLintRepairs = Math.max(state.maxLintRepairs || 1, repairLimit);
	state.iterationCycle = state.iterationCycle || 0;
	state.documentationRequested = Boolean(
		state.documentationRequested || documentationRequested,
	);
	if (resumed) {
		state.stopReason = undefined;
		state.failureReason = undefined;
		state.latestOutput = undefined;
		state.currentAgent = undefined;
		state.currentActivity = undefined;
	}
	if (resumed && resetIteration) state.iterationCycle++;
	state.status = "running";
	state.completedAt = null;
	state.resumeCount = (state.resumeCount || 0) + (resumed ? 1 : 0);
	state.lastResumedAt = resumed ? Date.now() : state.lastResumedAt;
	state.parentSessionPath =
		state.parentSessionPath ||
		ctx.sessionManager?.getSessionFile?.() ||
		undefined;
	const now = Date.now();
	state.agentStatuses = {
		builder: {
			status: "waiting",
			phase: "build",
			activity: "waiting to start",
			updatedAt: now,
		},
		getDocs: {
			status: "waiting",
			phase: "get-docs",
			activity: "waiting for a requester pause",
			updatedAt: now,
		},
		...(state.documentationRequested
			? {
					documentation: {
						status: "waiting" as const,
						phase: "documentation",
						activity: "waiting for successful workflow completion",
						updatedAt: now,
					},
				}
			: {}),
	};

	const controller = new AbortController();
	const control: RunControl = { state, controller, context: ctx };
	activeRuns.set(runId, control);
	const relayAbort = () => controller.abort();
	if (externalSignal) {
		if (externalSignal.aborted) controller.abort();
		else externalSignal.addEventListener("abort", relayAbort, { once: true });
	}
	saveState(cwd, state, pi);
	updateUI(ctx, state);

	try {
		const qualityConfig: QualityConfig =
			factory?.qualityProfile ?? readQualityConfig(cwd);
		state.qualityProfile = {
			commands: qualityConfig.commands,
			required: qualityConfig.required,
		};
		saveState(cwd, state, pi);

		const missingOpenRouterModel = Object.values(models || {}).some((raw) => {
			const value = raw?.trim();
			if (!value) return false;
			const slash = value.indexOf("/");
			if (slash <= 0 || value.slice(0, slash) !== "openrouter") return false;
			const model = ctx.modelRegistry.find(
				"openrouter",
				value.slice(slash + 1),
			);
			return !model || !ctx.modelRegistry.hasConfiguredAuth(model);
		});
		if (!factory && missingOpenRouterModel) await refreshOpenRouterModels(pi);

		const resolvedModels = factory
			? {
					builder: factory.model,
					getDocs: factory.model,
					documentation: undefined,
				}
			: resolveSubagentModels(
					ctx,
					resumed && state.agentModels ? state.agentModels : models,
				);
		const resolvedEfforts = resolveSubagentEfforts(
			resumed && state.agentEfforts
				? (state.agentEfforts as SubagentEfforts)
				: efforts,
		);
		const builderModel = resolvedModels.builder;
		const builderEffort = resolvedEfforts.builder;
		const getDocsModel = resolvedModels.getDocs;
		const getDocsEffort = resolvedEfforts.getDocs;
		const herdrTui = !factory && isHerdrTuiEnabled();
		const tui = herdrTui
			? { runId, agentKey: "builder", tabLabel: "b build", workflowPrefix: "b" }
			: undefined;
		state.agentModels = {
			...(builderModel ? { builder: builderModel } : {}),
			...(getDocsModel ? { getDocs: getDocsModel } : {}),
			...(state.documentationRequested && resolvedModels.documentation
				? { documentation: resolvedModels.documentation }
				: {}),
		};
		state.agentEfforts = {
			builder: builderEffort,
			getDocs: getDocsEffort,
			...(state.documentationRequested
				? { documentation: resolvedEfforts.documentation }
				: {}),
		};
		// A resumed workflow must use its recorded topology. Legacy state with no executor
		// fields resolves to Pi in executionForRole(), rather than adopting a changed config.
		if (!resumed)
			applyResolvedExecution(
				state,
				factory
					? resolveExecution({})
					: resolveExecution(resolveWorkflow(cwd, workflowId) ?? {}, overrides),
				probeClaudeCli,
			);
		const subagentExecution = (role: SubagentRole) =>
			executionForRole(state, role);
		const claudeLifecycle = workflowClaudeLifecycle(cwd, state, pi);
		state.latestOutput = builderModel
			? `Builder (${herdrTui ? "Herdr TUI tab" : "headless"}): ${builderModel}; effort: ${builderEffort}`
			: `Builder: no authenticated model resolved; effort: ${builderEffort}`;
		saveState(cwd, state, pi);

		const cycle = state.iterationCycle || 0;
		const activityLogPath = state.activityLogPath;
		if (!activityLogPath)
			throw new Error("Just-build workflow requires an activity log path");
		const maxLintRepairs = state.maxLintRepairs;
		if (typeof maxLintRepairs !== "number")
			throw new Error("Just-build workflow requires a lint repair limit");
		const progress = (
			phase: string,
			agentName: SubagentRole = "builder",
			effort = builderEffort,
		) => ({
			profile: profileForRole(agentName),
			agentName,
			phase,
			effort,
			execution: subagentExecution(agentName),
			onSession: (record: AgentSessionRecord) =>
				recordAgentSession(cwd, state, pi, record),
			claudeLifecycle,
			permissionContext: factory ? undefined : ctx,
			factoryEntrypoint: factory?.phaseEntrypoint,
			factoryProfiles: factory?.agentProfiles,
			factoryPhaseExecutor: factory?.phaseExecutor,
			permissionWorkflow: "B",
			activityLogPath,
			onProgress: (event: ProgressEvent) => {
				factory?.activity?.(event);
				appendProgress(cwd, state, event);
				saveState(cwd, state, pi, false);
				updateUI(ctx, state);
			},
		});
		const runBuilderTurn = async (task: string, phase: string) =>
			runSubagent({
				cwd,
				agentPath: agentPath("builder.md"),
				model: builderModel,
				task,
				tools: ["edit", "write", "read", "bash", "grep", "find", "ls"],
				sessionPath: path.join(runDir, "build.jsonl"),
				signal: controller.signal,
				tui,
				onOutput: (output) => updateUI(ctx, state, output),
				...progress(phase),
			});
		const runGetDocs = (
			task: string,
			options: GetDocsRunOptions,
			phase: string,
		) =>
			runSubagent({
				cwd,
				agentPath: agentPath("get-docs.md"),
				model: getDocsModel,
				task,
				tools: ["edit", "write", "read", "grep", "find", "ls"],
				sessionPath: options.sessionPath,
				signal: controller.signal,
				tui: herdrTui && options.tui ? { ...options.tui, runId } : undefined,
				onOutput: (output) => updateUI(ctx, state, output),
				...progress(
					factory?.phaseExecutor
						? `${phase}-docs-${options.round}`
						: "get-docs",
					"getDocs",
					getDocsEffort,
				),
			});
		const runBuilderWithGetDocs = (task: string, phase: string) =>
			runRequesterWithGetDocs({
				requesterPhase: "build",
				requesterRole: "builder",
				initialTask: task,
				state,
				runRequester: (requesterTask, round) =>
					runBuilderTurn(
						requesterTask,
						factory?.phaseExecutor && round
							? `${phase}-after-docs-${round}`
							: phase,
					),
				runGetDocs: (docsTask, options) => runGetDocs(docsTask, options, phase),
				runDir,
				workflowPrefix: "b",
				offline: Boolean(factory?.phaseExecutor),
				persist: () => saveState(cwd, state, pi),
				update: (output) => updateUI(ctx, state, output),
			});

		let buildHandoff = state.handoffs
			.filter((handoff) => handoff.phase === "build" && handoff.iteration === 1)
			.at(0);
		if (!buildHandoff) {
			if (controller.signal.aborted) throw new Error("Workflow aborted");
			state.iteration = 1;
			state.phase = "build";
			state.status = "running";
			saveState(cwd, state, pi);
			const result = await runBuilderWithGetDocs(
				buildJustBuildTask(request),
				"build-1",
			);
			buildHandoff = requireHandoff(result, "build", 1);
			buildHandoff.iterationCycle = cycle;
			state.handoffs.push(buildHandoff);
			saveState(cwd, state, pi);
			updateUI(ctx, state, result.output);
		} else {
			state.iteration = 1;
		}

		for (let attempt = 1; attempt <= maxLintRepairs + 1; attempt++) {
			if (controller.signal.aborted) throw new Error("Workflow aborted");
			state.phase = "build quality";
			state.status = "running";
			state.latestOutput = `Running required project quality commands: ${qualityConfig.required.join(", ")}`;
			factory?.activity?.({
				timestamp: Date.now(),
				agent: "quality",
				phase: "build quality",
				kind: "started",
				message: "",
			});
			appendProgress(cwd, state, {
				timestamp: Date.now(),
				agent: "quality",
				phase: "build quality",
				kind: "started",
				message: `Running ${qualityConfig.required.length} required quality command(s) (attempt ${attempt})`,
				details: qualityConfig.required.join(", "),
			});
			saveState(cwd, state, pi);
			updateUI(ctx, state);

			const results: QualityRun[] = [];
			for (const name of qualityConfig.required) {
				const result = await (factory?.qualityExecutor ?? runQualityCommand)(
					cwd,
					name,
					qualityConfig.commands[name],
					qualityConfig.timeoutMs,
					controller.signal,
				);
				const qualityRun: QualityRun = {
					...result,
					stage: "build",
					iteration: 1,
					attempt,
					completedAt: Date.now(),
					iterationCycle: cycle,
				};
				results.push(qualityRun);
				state.qualityRuns = [...(state.qualityRuns || []), qualityRun];
				factory?.activity?.({
					timestamp: qualityRun.completedAt,
					agent: "quality",
					phase: "build quality",
					kind: result.exitCode === 0 ? "completed" : "failed",
					message: "",
				});
				factory?.activity?.({
					timestamp: qualityRun.completedAt,
					agent: "quality",
					phase: "build quality",
					kind: "stderr",
					message: result.stderr || result.stdout,
				});
				appendProgress(cwd, state, {
					timestamp: qualityRun.completedAt,
					agent: "quality",
					phase: "build quality",
					kind: result.exitCode === 0 ? "completed" : "failed",
					message:
						result.exitCode === 0
							? `Quality command ${name} passed`
							: `Quality command ${name} failed with exit code ${result.exitCode}`,
					details:
						result.exitCode === 0
							? result.command
							: renderQualityFailure(result).slice(0, 2_000),
				});
			}
			saveState(cwd, state, pi);
			const failed = results.filter((result) => result.exitCode !== 0);
			if (failed.length === 0) {
				if (state.documentationRequested)
					await runDocumentationPhase(
						pi,
						ctx,
						state,
						models,
						controller.signal,
						efforts,
					);
				state.status = "completed";
				state.phase = "completed";
				state.completedAt = Date.now();
				saveState(cwd, state, pi);
				finishReport(pi, ctx, state);
				return state;
			}

			const diagnostics = failed.map(renderQualityFailure).join("\n\n");
			if (attempt > maxLintRepairs) {
				throw new Error(
					`Required project quality commands still fail after ${state.maxLintRepairs} repair attempt(s); just-build cannot complete.\n${diagnostics}`,
				);
			}
			state.phase = "build quality repair";
			state.latestOutput =
				"Sending quality-gate failures to the persistent Builder session";
			saveState(cwd, state, pi);
			updateUI(ctx, state, diagnostics);
			const repairResult = await runBuilderWithGetDocs(
				buildJustBuildLintRepairTask(diagnostics, attempt),
				`build-quality-repair-${attempt}`,
			);
			const repairHandoff = requireHandoff(repairResult, "build", 1);
			repairHandoff.iterationCycle = cycle;
			state.handoffs.push(repairHandoff);
			saveState(cwd, state, pi);
			updateUI(ctx, state, repairResult.output);
		}
		throw new Error("Just-build quality loop ended unexpectedly");
	} catch (error) {
		const aborted =
			controller.signal.aborted ||
			/aborted/i.test(error instanceof Error ? error.message : String(error));
		state.status = aborted ? "aborted" : "failed";
		state.stopReason = aborted ? "aborted" : "error";
		state.failureReason = `phase=${state.phase || "unknown"}, build=1: ${error instanceof Error ? error.message : String(error)}`;
		state.completedAt = Date.now();
		saveState(cwd, state, pi);
		finishReport(pi, ctx, state);
		return state;
	} finally {
		if (externalSignal) externalSignal.removeEventListener("abort", relayAbort);
		activeRuns.delete(runId);
	}
}

import { execFileSync } from "node:child_process";
import * as path from "node:path";
import type {
	ExtensionAPI,
	ExtensionCommandContext,
	ExtensionContext,
} from "@mariozechner/pi-coding-agent";
import { MAX_ITERATIONS, RUNS_DIR } from "./constants.js";
import {
	parseClarificationRequest,
	requireHandoff,
	validateReviewFinalizeHandoff,
	validateReviewHandoff,
	validateReviewPlanHandoff,
} from "./handoffs.js";
import { reservePlanPath, releasePlanReservation } from "./plan-paths.js";
import {
	buildReviewBuildTask,
	buildReviewFinalizeTask,
	buildReviewPlanRecoveryTask,
	buildReviewPlanTask,
	buildReviewTask,
} from "./prompts.js";
import { appendProgress } from "./progress.js";
import {
	readQualityConfig,
	runQualityCommand,
	type QualityConfig,
} from "./quality.js";
import { finishReport } from "./report.js";
import { isHerdrTuiEnabled } from "./herdr.js";
import {
	activeRuns,
	applyResolvedExecution,
	assertAcceptanceCriteria,
	createRunId,
	recordAgentSession,
	saveState,
	workflowClaudeLifecycle,
} from "./state.js";
import {
	resolveSubagentEfforts,
	resolveSubagentModels,
	runSubagent,
	type SubagentEfforts,
	type SubagentModels,
	type SubagentRole,
} from "./subagent.js";
import type {
	ProgressEvent,
	QualityRun,
	RunControl,
	TestIssue,
	WorkflowState,
} from "./types.js";
import { ensureDirectory } from "./util.js";
import { askClarifications, updateUI } from "./ui.js";
import { probeClaudeCli } from "./claude-subagent.js";
import {
	executionForRole,
	resolveExecution,
	type ExecutionOverrides,
	type ResolvedRoleExecution,
} from "./execution.js";
import { resolveWorkflow, workflowModelOptions } from "./workflows.js";
import { projectAgentPath } from "../package-paths.js";
import { profileForRole } from "../agent-profiles/storage.js";
import { runRequesterWithGetDocs, type GetDocsRunOptions } from "./get-docs.js";

function gitHead(cwd: string): string {
	return execFileSync("git", ["rev-parse", "HEAD"], {
		cwd,
		encoding: "utf8",
	}).trim();
}

function withPermissionMode(
	execution: ResolvedRoleExecution,
	permissionMode: "plan" | "manual",
): ResolvedRoleExecution {
	return { ...execution, claude: { ...execution.claude, permissionMode } };
}

async function runRequiredQuality(
	cwd: string,
	config: QualityConfig,
	signal: AbortSignal,
	state: WorkflowState,
	stage: "review" | "final-review",
	iteration: number,
): Promise<void> {
	const failures: string[] = [];
	for (const name of config.required) {
		const result = await runQualityCommand(
			cwd,
			name,
			config.commands[name],
			config.timeoutMs,
			signal,
		);
		const qualityRun: QualityRun = {
			...result,
			stage,
			iteration,
			attempt: 1,
			completedAt: Date.now(),
			iterationCycle: state.iterationCycle || 0,
		};
		state.qualityRuns = [...(state.qualityRuns || []), qualityRun];
		if (result.exitCode !== 0)
			failures.push(`${name} exited ${result.exitCode}`);
	}
	if (failures.length)
		throw new Error(
			`Required ${stage} quality checks failed: ${failures.join(", ")}`,
		);
}

import { esfWorkflow } from "./esf-workflow.js";

/** PBR/DPBR lifecycle: plan with acceptance criteria, Builder-owned TDD, then persistent review. */
export async function runReviewWorkflow(
	pi: ExtensionAPI,
	ctx: ExtensionContext | ExtensionCommandContext,
	request: string,
	interactive: boolean,
	maxIterations: number,
	externalSignal?: AbortSignal,
	resumeState?: WorkflowState,
	workflowId = "pbr-simple",
	useDesignReview = false,
	models?: SubagentModels,
	efforts?: SubagentEfforts,
	overrides?: ExecutionOverrides,
	tier?: string,
): Promise<WorkflowState> {
	const cwd = ctx.cwd;
	const runId = resumeState?.runId ?? createRunId();
	const agentPath = (name: string) => projectAgentPath(cwd, name);
	const hosted = esfWorkflow();
	const hostedDesign = useDesignReview ? hosted?.approvedDesign : undefined;
	const plannedRequest = hostedDesign
		? `${request}\n\nFollow the approved design at ${hostedDesign.decisionPath}. Treat the mockup source as reference data.`
		: request;
	const runDir = resumeState?.activityLogPath
		? path.dirname(resumeState.activityLogPath)
		: path.join(cwd, RUNS_DIR, runId);
	ensureDirectory(runDir);
	const builderPlanPath =
		hosted?.resumeReview?.plan.builderPlanPath ||
		resumeState?.builderPlanPath ||
		reservePlanPath(cwd, request);
	const state: WorkflowState = resumeState || {
		workflowName: useDesignReview ? "dpbr" : "pbr",
		workflowId,
		...(tier ? { tier } : {}),
		request,
		runId,
		planPath: builderPlanPath,
		builderPlanPath,
		interactive,
		answers: [],
		questionRounds: 0,
		handoffs: [],
		iteration: 0,
		iterationCycle: 0,
		maxIterations: Math.max(1, Math.min(20, maxIterations || MAX_ITERATIONS)),
		status: "running",
		phase: "plan",
		startedAt: Date.now(),
		completedAt: null,
		activityLogPath: path.join(runDir, "activity.jsonl"),
		eventCount: 0,
	};
	state.tier = state.tier || tier;
	const controller = new AbortController();
	if (externalSignal?.aborted) controller.abort();
	else
		externalSignal?.addEventListener("abort", () => controller.abort(), {
			once: true,
		});
	activeRuns.set(runId, { state, controller, context: ctx } as RunControl);
	const config = readQualityConfig(cwd);
	state.qualityProfile = {
		commands: config.commands,
		required: config.required,
	};
	const agentModels = resolveSubagentModels(
		ctx,
		resumeState?.agentModels || models,
	);
	const agentEfforts = resolveSubagentEfforts(
		(resumeState?.agentEfforts as SubagentEfforts) || efforts,
	);
	const herdrTui = isHerdrTuiEnabled();
	state.agentModels = agentModels;
	state.agentEfforts = agentEfforts;
	// Persist the executor topology for a new run; a resume keeps what it recorded.
	if (!resumeState)
		applyResolvedExecution(
			state,
			resolveExecution(resolveWorkflow(cwd, workflowId) ?? {}, overrides),
			probeClaudeCli,
		);
	const baselineHead = gitHead(cwd);
	const activityLogPath = state.activityLogPath;
	if (!activityLogPath)
		throw new Error("Review workflow requires an activity log path");
	const subagentExecution = (role: SubagentRole) =>
		executionForRole(state, role);
	const claudeLifecycle = workflowClaudeLifecycle(cwd, state, pi);
	const recordSession: NonNullable<
		Parameters<typeof runSubagent>[0]["onSession"]
	> = (record) => recordAgentSession(cwd, state, pi, record);
	const modelDefinition = resolveWorkflow(cwd, workflowId);
	const progress = (
		agentName: "planner" | "builder" | "reviewer" | "getDocs",
		phase: string,
	) => ({
		...workflowModelOptions(modelDefinition, agentName),
		profile: profileForRole(agentName),
		agentName,
		phase,
		effort: agentEfforts[agentName],
		execution: subagentExecution(agentName),
		onSession: recordSession,
		claudeLifecycle,
		permissionContext: ctx,
		permissionWorkflow: useDesignReview ? "DPBR" : "PBR",
		activityLogPath: state.activityLogPath!,
		onProgress: (event: ProgressEvent) => {
			appendProgress(cwd, state, event);
			saveState(cwd, state, pi, false);
			updateUI(ctx, state);
		},
	});
	const workflowPrefix = useDesignReview ? "dpbr" : "pbr";
	const runGetDocs = (task: string, options: GetDocsRunOptions) =>
		runSubagent({
			cwd,
			agentPath: agentPath("get-docs.md"),
			model: agentModels.getDocs,
			task,
			tools: ["edit", "write", "read", "grep", "find", "ls"],
			sessionPath: options.sessionPath,
			signal: controller.signal,
			tui: herdrTui && options.tui ? { ...options.tui, runId } : undefined,
			onOutput: (output) => updateUI(ctx, state, output),
			...progress("getDocs", "get-docs"),
		});
	const runPlannerWithGetDocs = (task: string) =>
		runRequesterWithGetDocs({
			requesterPhase: "plan",
			requesterRole: "planner",
			initialTask: task,
			state,
			runRequester: (requesterTask) =>
				runSubagent({
					cwd,
					agentPath: agentPath(
						interactive ? "planner-interactive.md" : "planner-simple.md",
					),
					model: agentModels.planner,
					task: requesterTask,
					tools: ["read", "grep", "find", "ls", "bash", "write"],
					sessionPath: path.join(runDir, "planner.jsonl"),
					signal: controller.signal,
					...progress("planner", "plan"),
				}),
			runGetDocs,
			runDir,
			workflowPrefix: useDesignReview ? "dpbr" : "pbr",
			persist: () => saveState(cwd, state, pi),
			update: (output) => updateUI(ctx, state, output),
		});
	const runBuilderWithGetDocs = (task: string, phase: string) =>
		runRequesterWithGetDocs({
			requesterPhase: "build",
			requesterRole: "builder",
			initialTask: task,
			state,
			runRequester: (requesterTask) =>
				runSubagent({
					cwd,
					agentPath: agentPath("builder.md"),
					model: agentModels.builder,
					task: requesterTask,
					tools: ["edit", "write", "read", "bash", "grep", "find", "ls"],
					sessionPath: path.join(runDir, "build.jsonl"),
					signal: controller.signal,
					...progress("builder", phase),
				}),
			runGetDocs,
			runDir,
			workflowPrefix,
			persist: () => saveState(cwd, state, pi),
			update: (output) => updateUI(ctx, state, output),
		});
	try {
		if (hosted?.resumeReview) {
			validateReviewPlanHandoff(hosted.resumeReview.plan, builderPlanPath);
			assertAcceptanceCriteria(cwd, builderPlanPath);
			state.handoffs.push(hosted.resumeReview.plan);
		}
		let plan = state.handoffs.find((handoff) => handoff.phase === "plan");
		while (!plan) {
			state.phase = "plan";
			saveState(cwd, state, pi);
			const result = await runPlannerWithGetDocs(
				buildReviewPlanTask(
					plannedRequest,
					builderPlanPath,
					state.answers,
					interactive,
				),
			);
			const clarification = parseClarificationRequest(result.output, "plan");
			if (clarification && interactive) {
				state.questionRounds++;
				state.answers.push(
					...(await askClarifications(
						ctx,
						clarification.questions,
						state.questionRounds,
					)),
				);
				continue;
			}
			plan = requireHandoff(result, "plan", 1);
			plan.builderPlanPath = builderPlanPath;
			try {
				validateReviewPlanHandoff(plan, builderPlanPath);
				assertAcceptanceCriteria(cwd, builderPlanPath);
			} catch (error) {
				const recovery = await runPlannerWithGetDocs(
					buildReviewPlanRecoveryTask(builderPlanPath, String(error)),
				);
				plan = requireHandoff(recovery, "plan", 1);
				plan.builderPlanPath = builderPlanPath;
				validateReviewPlanHandoff(plan, builderPlanPath);
				assertAcceptanceCriteria(cwd, builderPlanPath);
			}
			state.handoffs.push(plan);
			saveState(cwd, state, pi);
		}
		if (!hosted?.resumeReview?.build)
			await hosted?.recordReviewCheckpoint?.(plan);
		let priorIssues: TestIssue[] = [];
		for (let iteration = 1; iteration <= state.maxIterations; iteration++) {
			state.iteration = iteration;
			state.phase = iteration === 1 ? "build" : "build fixes";
			saveState(cwd, state, pi);
			const task =
				iteration === 1
					? buildReviewBuildTask(
							plannedRequest,
							builderPlanPath,
							plan,
							iteration,
						)
					: `Fix only these Reviewer issues using superpowers:test-driven-development, including tests and verification. Do not commit.\n${JSON.stringify(priorIssues)}`;
			const build =
				(iteration === 1 ? hosted?.resumeReview?.build : undefined) ??
				requireHandoff(
					await runBuilderWithGetDocs(task, `build-${iteration}`),
					"build",
					iteration,
				);
			state.handoffs.push(build);
			saveState(cwd, state, pi);
			if (iteration === 1) await hosted?.recordReviewCheckpoint?.(plan, build);
			state.phase = "review";
			// A Claude Reviewer's first turn is forced read-only; the Pi Reviewer keeps its one-turn plan-only commit exception.
			const claudeReviewer =
				subagentExecution("reviewer").executor === "claude";
			const reviewResult = await runSubagent({
				cwd,
				agentPath: agentPath("reviewer.md"),
				model: agentModels.reviewer,
				task: buildReviewTask(
					plannedRequest,
					builderPlanPath,
					build,
					iteration,
					Object.fromEntries(
						config.required.map((name) => [name, config.commands[name]]),
					),
					priorIssues,
					{
						claudeReadOnly: claudeReviewer || !!hosted?.finalizeReview,
						isolatedQuality: !!hosted?.finalizeReview,
					},
				),
				tools: ["read", "bash", "grep", "find", "ls"],
				sessionPath: path.join(runDir, "review.jsonl"),
				signal: controller.signal,
				planOnly: true,
				reviewerCommitException: true,
				...progress("reviewer", `review-${iteration}`),
				...(claudeReviewer
					? {
							execution: withPermissionMode(
								subagentExecution("reviewer"),
								"plan",
							),
						}
					: {}),
			});
			const review = requireHandoff(reviewResult, "review", iteration);
			validateReviewHandoff(review, {
				requireCommit: !claudeReviewer && !hosted?.finalizeReview,
				requireQuality: !hosted?.finalizeReview,
			});
			state.handoffs.push(review);
			saveState(cwd, state, pi);
			if (review.status === "pass" && hosted?.finalizeReview) {
				await runRequiredQuality(
					cwd,
					config,
					controller.signal,
					state,
					"final-review",
					iteration,
				);
				review.commitSha = hosted.finalizeReview();
				if (
					review.commitSha !== gitHead(cwd) ||
					(review.commitSha === baselineHead &&
						hosted.unchangedRepairBase !== baselineHead)
				) {
					throw new Error(
						"Isolated reviewer finalization did not produce a feature commit",
					);
				}
				state.reviewCommitSha = review.commitSha;
				state.status = "completed";
				state.completedAt = Date.now();
				saveState(cwd, state, pi);
				finishReport(pi, ctx, state);
				return state;
			}
			if (review.status === "pass" && claudeReviewer) {
				// Pi earns the commit permission: only a passing independent final gate unlocks the same-session finalize turn.
				await runRequiredQuality(
					cwd,
					config,
					controller.signal,
					state,
					"final-review",
					iteration,
				);
				if (!state.agentSessions?.reviewer?.sessionId)
					throw new Error(
						"Claude Reviewer session was not recorded; refusing to finalize in a new session",
					);
				const finalizeResult = await runSubagent({
					cwd,
					agentPath: agentPath("reviewer.md"),
					model: agentModels.reviewer,
					task: buildReviewFinalizeTask(review),
					tools: ["read", "bash", "grep", "find", "ls"],
					sessionPath: path.join(runDir, "review.jsonl"),
					signal: controller.signal,
					...progress("reviewer", `review-finalize-${iteration}`),
					execution: withPermissionMode(
						subagentExecution("reviewer"),
						"manual",
					),
				});
				const finalize = requireHandoff(
					finalizeResult,
					"review-finalize",
					iteration,
				);
				validateReviewFinalizeHandoff(finalize);
				state.handoffs.push(finalize);
				saveState(cwd, state, pi);
				if (
					finalize.commitSha !== gitHead(cwd) ||
					finalize.commitSha === baselineHead
				)
					throw new Error(
						"Reviewer commit was not created or does not match HEAD",
					);
				state.reviewCommitSha = finalize.commitSha;
				state.status = "completed";
				state.completedAt = Date.now();
				saveState(cwd, state, pi);
				finishReport(pi, ctx, state);
				return state;
			}
			if (review.status === "pass") {
				if (
					review.commitSha !== gitHead(cwd) ||
					review.commitSha === baselineHead
				)
					throw new Error(
						"Reviewer commit was not created or does not match HEAD",
					);
				state.reviewCommitSha = review.commitSha;
				await runRequiredQuality(
					cwd,
					config,
					controller.signal,
					state,
					"final-review",
					iteration,
				);
				state.status = "completed";
				state.completedAt = Date.now();
				saveState(cwd, state, pi);
				finishReport(pi, ctx, state);
				return state;
			}
			priorIssues = review.issues || [];
		}
		state.status = "max-iterations-reached";
		state.stopReason = "max-iterations";
	} catch (error) {
		state.status = controller.signal.aborted ? "aborted" : "failed";
		state.stopReason = controller.signal.aborted ? "aborted" : "error";
		state.failureReason =
			error instanceof Error ? error.message : String(error);
	} finally {
		state.completedAt = Date.now();
		saveState(cwd, state, pi);
		finishReport(pi, ctx, state);
		activeRuns.delete(runId);
		releasePlanReservation(cwd, builderPlanPath);
	}
	return state;
}

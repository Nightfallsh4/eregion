import { join } from "node:path";
import { MAX_ITERATIONS, RUNS_DIR } from "../one-for-all/constants.js";
import {
	MAX_FACTORY_DOCS_ROUNDS,
	normaliseLibraryName,
	parseGetDocsRequest,
	validateGetDocsHandoff,
} from "../one-for-all/get-docs.js";
import {
	parseClarificationRequest,
	parseHandoff,
	validateAuthoringHandoff,
	validatePlanHandoff,
	validateReviewPlanHandoff,
	validateReviewHandoff,
	validateVerificationHandoff,
} from "../one-for-all/handoffs.js";
import {
	buildGetDocsResumeTask,
	buildGetDocsTask,
	withFactoryPlannerGuidance,
} from "../one-for-all/prompts.js";
import { invocationGuidance } from "./resource-guidance.js";
import type { GetDocsRequest } from "../one-for-all/types.js";
import type { WorkerInvocation } from "./contracts.js";
import type {
	FactoryPhaseResult,
	HostedPhaseRequest,
} from "./phase-launcher.js";
import {
	factoryRoles,
	isDesignWorkflow,
	isReviewWorkflow,
} from "./workflow-policy.js";

const sessions = {
	builder: "build",
	"planner-simple": "planner",
	"planner-interactive": "planner",
	tester: "test",
	reviewer: "review",
	designer: "design",
	"get-docs": "get-docs",
} as const;

/** The verified controller runs the packaged workflow and composes its prompts. The
 * coordinator owns the launch graph, identity, resources and all mount choices.
 * Only that controller, never repository code or an agent phase, has this endpoint.
 */
export function createHostedWorkflowGraph(input: WorkerInvocation) {
	const pins = input.options.agentProfiles;
	if (
		!pins ||
		pins.workflow === "b" ||
		pins.workflow !== input.options.workflow
	)
		throw new Error("Invalid hosted workflow graph");
	const workflow = pins.workflow;
	const roles = factoryRoles(workflow);
	const review = isReviewWorkflow(workflow);
	let designing =
		isDesignWorkflow(workflow) && input.designResponse?.action !== "approve";
	let paused = false;
	let planned = false;
	let iteration = 1;
	let built = false;
	let authored = false;
	let graded: "pass" | "fail" | undefined;
	let last: "build" | "author" | "test" | "review" | undefined;
	let qualityPassed = false;
	let docsRound = 0;
	let docs:
		| {
				request: GetDocsRequest;
				requester: HostedPhaseRequest;
				resume?: string;
		  }
		| undefined;
	let dispatched = 0;

	function expected(
		request: HostedPhaseRequest,
	): Omit<HostedPhaseRequest, "task"> | undefined {
		const { role, phaseId } = request;
		if (
			paused ||
			dispatched >= 256 ||
			!roles.includes(role) ||
			typeof phaseId !== "string" ||
			!/^[a-z0-9_-]{1,100}$/i.test(phaseId)
		)
			return;
		const profile = pins?.profiles[role];
		if (!profile || profile.agentId !== role) return;
		if (docs) {
			if (
				docs.resume !== undefined
					? role !== docs.requester.role || phaseId !== docs.requester.phaseId
					: role !== "get-docs" || phaseId !== "get-docs"
			)
				return;
		} else if (designing) {
			if (role !== "designer" || !/^design-(?:[1-9]|1\d|20)$/.test(phaseId))
				return;
		} else if (role === "planner-simple" || role === "planner-interactive") {
			if (built || phaseId !== "plan") return;
		} else if (!planned || role === "designer" || role === "get-docs") return;
		else if (role === "builder") {
			const target = graded === "fail" ? iteration + 1 : iteration;
			if (
				graded === "pass" ||
				target > MAX_ITERATIONS ||
				!new RegExp(`^build-${target}(?:-[a-z0-9_-]+)?$`, "i").test(phaseId)
			)
				return;
		} else if (role === "tester") {
			if (!built) return;
			if (
				phaseId === `test-authoring-${iteration}` ||
				phaseId === `test-authoring-${iteration}-lint-repair`
			) {
				if (iteration !== 1 || graded || last === "test") return;
			} else if (phaseId === `test-verification-${iteration}`) {
				if (
					!authored ||
					!qualityPassed ||
					graded ||
					(last !== "build" && last !== "author")
				)
					return;
			} else if (
				phaseId !== `test-verification-${iteration}-lint-repair` ||
				last !== "test" ||
				qualityPassed
			)
				return;
		} else if (
			role === "reviewer" &&
			(!built || graded || phaseId !== `review-${iteration}`)
		)
			return;
		return {
			runId: input.runId,
			role,
			phaseId,
			agentPath: `/opt/eregion/agents/${role}.md`,
			sessionPath: join(
				input.workspace.path,
				RUNS_DIR,
				input.runId,
				`${sessions[role]}.jsonl`,
			),
			profile,
		};
	}

	function finished(result: FactoryPhaseResult, request: HostedPhaseRequest) {
		const { role, phaseId } = request;
		qualityPassed = false;
		if (result.exitCode !== 0) {
			paused = true;
			return;
		}
		if (docs && role === "get-docs") {
			const handoff = parseHandoff(result.output, "get-docs", iteration);
			if (!handoff) throw new Error("Missing Get-Docs handoff");
			validateGetDocsHandoff(handoff, docs.request);
			const resume = buildGetDocsResumeTask(docs.request, handoff);
			docs.resume =
				docs.request.requesterPhase === "plan" &&
				!review &&
				!isDesignWorkflow(workflow)
					? withFactoryPlannerGuidance(resume, invocationGuidance(input))
					: resume;
			return;
		}
		if (designing) {
			designing = false;
			paused = true; // Design approvals and answers always start a new attempt.
			return;
		}
		const requester =
			role === "builder"
				? "build"
				: role.startsWith("planner-")
					? "plan"
					: undefined;
		if (requester) {
			const doc = parseGetDocsRequest(result.output, requester);
			if (doc) {
				if (
					++docsRound > MAX_FACTORY_DOCS_ROUNDS ||
					normaliseLibraryName(doc.library).length > 120
				)
					throw new Error("Hosted Get-Docs limit exceeded");
				docs = { request: doc, requester: request };
				return;
			}
			docs = undefined;
			docsRound = 0;
		}
		if (requester === "plan") {
			if (
				parseClarificationRequest(result.output, "plan") &&
				workflow.endsWith("-interactive")
			) {
				paused = true;
				return;
			}
			const handoff = parseHandoff(result.output, "plan", 1);
			planned = false;
			const validPlanPath = (path: unknown): path is string =>
				typeof path === "string" &&
				/^acache\/plans\/[a-zA-Z0-9_-]+\.md$/.test(path);
			if (!handoff || !validPlanPath(handoff.builderPlanPath)) return;
			try {
				if (review) validateReviewPlanHandoff(handoff, handoff.builderPlanPath);
				else {
					if (
						!validPlanPath(handoff.testerPlanPath) ||
						handoff.builderPlanPath === handoff.testerPlanPath
					)
						return;
					validatePlanHandoff(handoff, {
						builderPlanPath: handoff.builderPlanPath,
						testerPlanPath: handoff.testerPlanPath,
					});
				}
				planned = true;
			} catch {
				/* Plan recovery may supply a corrected handoff. */
			}
		} else if (role === "builder") {
			if (graded === "fail") iteration++;
			graded = undefined;
			built =
				iteration > 1 ||
				Boolean(parseHandoff(result.output, "build", iteration));
			last = built ? "build" : undefined;
		} else if (role === "tester") {
			const handoff = parseHandoff(result.output, "test", iteration);
			if (!handoff) return;
			if (phaseId.startsWith("test-authoring-")) {
				try {
					validateAuthoringHandoff({ ...handoff, testStage: "authoring" });
				} catch {
					return;
				}
				authored = true;
				last = "author";
			} else {
				validateVerificationHandoff({ ...handoff, testStage: "verification" });
				graded = handoff.status === "pass" ? "pass" : "fail";
				last = "test";
			}
		} else if (role === "reviewer") {
			const handoff = parseHandoff(result.output, "review", iteration);
			if (!handoff) throw new Error("Missing reviewer handoff");
			validateReviewHandoff(handoff, {
				requireCommit: true,
				requireQuality: false,
			});
			graded = handoff.status === "pass" ? "pass" : "fail";
			last = "review";
		}
	}

	return {
		expected,
		// Only the verified controller composes ordinary workflow prompts. Docs and
		// resume prompts can additionally be checked against the last phase output.
		expectedTask: (request: HostedPhaseRequest) =>
			docs
				? (docs.resume ?? buildGetDocsTask(docs.request, true))
				: request.task,
		phaseId: (request: HostedPhaseRequest) =>
			`${request.phaseId}-${++dispatched}`,
		docsDirectory: () =>
			docs && `docs/${normaliseLibraryName(docs.request.library)}`,
		finished,
		canRunQuality: () =>
			!paused &&
			!docs &&
			(review ? last === "review" && graded === "pass" : Boolean(last)),
		qualityFinished: (passed: boolean) => {
			qualityPassed = passed;
		},
		verified: () =>
			qualityPassed &&
			graded === "pass" &&
			last === (review ? "review" : "test"),
	};
}

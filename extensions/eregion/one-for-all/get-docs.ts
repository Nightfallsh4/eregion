import * as path from "node:path";
import { parseJsonCandidates, requireHandoff } from "./handoffs.js";
import { buildGetDocsResumeTask, buildGetDocsTask } from "./prompts.js";
import type {
	AgentResult,
	GetDocsRequest,
	GetDocsRequestRecord,
	PhaseHandoff,
	WorkflowState,
} from "./types.js";

function nonEmpty(value: unknown): value is string {
	return typeof value === "string" && value.trim().length > 0;
}

/** Convert a dependency label to the one directory the Get-Docs agent may edit. */
export function normaliseLibraryName(library: string): string {
	const slug = library
		.trim()
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "");
	return slug || "library";
}

/** Parse the final structured request emitted by a paused Planner or Builder. */
export function parseGetDocsRequest(
	output: string,
	requesterPhase: "plan" | "build",
): GetDocsRequest | null {
	for (const candidate of parseJsonCandidates(output)) {
		if (!candidate || typeof candidate !== "object") continue;
		const value = candidate as Record<string, unknown>;
		if (value.type !== "get_docs_request" || value.phase !== requesterPhase)
			continue;
		const { requestId, library, topic, problem, why, knownVersion } = value;
		if (
			!nonEmpty(requestId) ||
			!nonEmpty(library) ||
			!nonEmpty(topic) ||
			!nonEmpty(problem) ||
			!nonEmpty(why) ||
			(knownVersion !== undefined && !nonEmpty(knownVersion))
		)
			continue;
		return {
			type: "get_docs_request",
			phase: requesterPhase,
			requesterPhase,
			requestId: requestId.trim(),
			library: library.trim(),
			topic: topic.trim(),
			problem: problem.trim(),
			why: why.trim(),
			...(typeof knownVersion === "string"
				? { knownVersion: knownVersion.trim() }
				: {}),
		};
	}
	return null;
}

/** Verify that a completed Get-Docs handoff unblocks exactly the request that made it. */
export function validateGetDocsHandoff(
	handoff: PhaseHandoff,
	request: GetDocsRequest,
): void {
	if (handoff.phase !== "get-docs")
		throw new Error("Get-Docs handoff must declare phase=get-docs");
	if (handoff.status !== "pass")
		throw new Error("Get-Docs handoff must declare status=pass");
	if (handoff.requestId !== request.requestId)
		throw new Error(
			"Get-Docs handoff requestId does not match the active request",
		);
	if (handoff.requesterPhase !== request.requesterPhase)
		throw new Error(
			"Get-Docs handoff requesterPhase does not match the active request",
		);
	if (handoff.library !== request.library)
		throw new Error(
			"Get-Docs handoff library does not match the active request",
		);
	if (handoff.topic !== request.topic)
		throw new Error("Get-Docs handoff topic does not match the active request");
	const root = `docs/${normaliseLibraryName(request.library)}/`;
	if (
		!handoff.artifacts.length ||
		handoff.artifacts.some(
			(artifact) =>
				!artifact.path.startsWith(root) || artifact.path.includes(".."),
		)
	) {
		throw new Error(
			`Get-Docs handoff must include artifacts only under ${root}`,
		);
	}
}

export const MAX_FACTORY_DOCS_ROUNDS = 3;

export interface GetDocsRunOptions {
	sessionPath: string;
	round: number;
	tui?: { agentKey: string; tabLabel: string; workflowPrefix: string };
}

export interface RequesterWithGetDocsOptions {
	requesterPhase: "plan" | "build";
	requesterRole: "planner" | "builder";
	initialTask: string;
	state: WorkflowState;
	runRequester(task: string, docsRounds: number): Promise<AgentResult>;
	runGetDocs(task: string, options: GetDocsRunOptions): Promise<AgentResult>;
	runDir: string;
	workflowPrefix: string;
	offline?: boolean;
	persist(): void;
	update(output?: string): void;
}

/**
 * Drive a persistent Planner or Builder through as many strict documentation
 * pauses as it needs, returning only its eventual ordinary phase response.
 */
export async function runRequesterWithGetDocs(
	options: RequesterWithGetDocsOptions,
): Promise<AgentResult> {
	let task = options.initialTask;
	let round = 0;
	while (true) {
		const requesterResult = await options.runRequester(task, round);
		const request = parseGetDocsRequest(
			requesterResult.output,
			options.requesterPhase,
		);
		if (!request) return requesterResult;
		const record: GetDocsRequestRecord = {
			request,
			status: "pending",
			requestedAt: Date.now(),
		};
		options.state.getDocsRequests = [
			...(options.state.getDocsRequests || []),
			record,
		];
		options.state.phase = "get-docs";
		options.state.currentAgent = "getDocs";
		options.state.currentActivity = `retrieving ${request.library}: ${request.topic}`;
		options.state.agentStatuses = {
			...options.state.agentStatuses,
			getDocs: {
				status: "working",
				phase: "get-docs",
				activity: options.state.currentActivity,
				updatedAt: Date.now(),
			},
		};
		options.persist();
		options.update();
		try {
			const docsResult = await options.runGetDocs(
				buildGetDocsTask(request, options.offline),
				{
					round: ++round,
					sessionPath: path.join(options.runDir, "get-docs.jsonl"),
					tui: {
						agentKey: "get-docs",
						tabLabel: `${options.workflowPrefix} get-docs`,
						workflowPrefix: options.workflowPrefix,
					},
				},
			);
			const docsHandoff = requireHandoff(
				docsResult,
				"get-docs",
				Math.max(1, options.state.iteration),
			);
			validateGetDocsHandoff(docsHandoff, request);
			options.state.handoffs.push(docsHandoff);
			record.status = "completed";
			record.completedAt = Date.now();
			record.handoffRequestId = docsHandoff.requestId;
			options.state.agentStatuses = {
				...options.state.agentStatuses,
				getDocs: {
					status: "completed",
					phase: "get-docs",
					activity: docsHandoff.summary,
					updatedAt: Date.now(),
				},
			};
			options.state.phase = options.requesterPhase;
			options.state.currentAgent = options.requesterRole;
			options.state.currentActivity = "resuming after Get-Docs";
			options.persist();
			options.update(docsHandoff.summary);
			task = buildGetDocsResumeTask(request, docsHandoff);
		} catch (error) {
			record.status = "failed";
			record.completedAt = Date.now();
			const message = error instanceof Error ? error.message : String(error);
			options.state.agentStatuses = {
				...options.state.agentStatuses,
				getDocs: {
					status: "failed",
					phase: "get-docs",
					activity: message,
					updatedAt: Date.now(),
				},
			};
			options.persist();
			options.update(message);
			throw error;
		}
	}
}

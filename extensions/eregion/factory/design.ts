import { createHash, randomUUID } from "node:crypto";
import {
	lstatSync,
	mkdirSync,
	realpathSync,
	renameSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { RUNS_DIR } from "../one-for-all/constants.js";
import {
	parseClarificationRequest,
	requireHandoff,
} from "../one-for-all/handoffs.js";
import { buildDesignTask } from "../one-for-all/prompts.js";
import { runSubagent } from "../one-for-all/subagent.js";
import { packagePath } from "../package-paths.js";
import {
	type ApprovedDesign,
	type DesignScope,
	type FactoryCheckpoint,
	type RepoRunKey,
	sameScope,
	validAnswers,
	validQuestions,
	type WorkerInvocation,
	type WorkerOutcome,
} from "./contracts.js";
import { readBoundedJson, readBoundedText, record } from "./files.js";
import { isDesignWorkflow } from "./workflow-policy.js";

export const MAX_DESIGN_BYTES = 64 * 1024;
const MAX_REVISIONS = 20;
export const designDigest = (html: string) =>
	createHash("sha256").update(html).digest("hex");
export const sameDesign = (left: DesignScope, right: DesignScope) =>
	left.jobId === right.jobId &&
	left.previewRevision === right.previewRevision &&
	left.previewDigest === right.previewDigest;
export const validDesignScope = (scope: DesignScope, key: RepoRunKey) =>
	scope?.jobId === key.jobId &&
	Number.isSafeInteger(scope.previewRevision) &&
	scope.previewRevision >= 1 &&
	scope.previewRevision <= MAX_REVISIONS &&
	/^[a-f0-9]{64}$/.test(scope.previewDigest);

type DesignState = {
	key: RepoRunKey;
	runId: string;
	version: number;
	revision: number;
	checkpointId: string;
} & (
	| { kind: "questions"; questions: FactoryCheckpoint["questions"] }
	| { kind: "preview"; scope: DesignScope }
);

type DesignInput = Pick<
	WorkerInvocation,
	"key" | "runId" | "workspace" | "options"
>;
const runDir = (input: DesignInput) =>
	join(input.workspace.path, RUNS_DIR, input.runId);
const designDir = (input: DesignInput) => join(runDir(input), "design-preview");
const statePath = (input: DesignInput) =>
	join(runDir(input), "design-state.json");

function designState(input: DesignInput): DesignState | undefined {
	let raw: unknown;
	try {
		raw = readBoundedJson(statePath(input), 256 * 1024);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw error;
	}
	const state = record(raw) as unknown as DesignState;
	if (
		!sameScope(state.key, input.key) ||
		state.runId !== input.runId ||
		!Number.isSafeInteger(state.version) ||
		state.version < 1 ||
		!Number.isSafeInteger(state.revision) ||
		state.revision < 0 ||
		state.revision > MAX_REVISIONS ||
		typeof state.checkpointId !== "string" ||
		!/^[a-zA-Z0-9_-]{1,100}$/.test(state.checkpointId) ||
		(state.kind === "questions"
			? !validQuestions(state.questions)
			: state.kind !== "preview" ||
				!validDesignScope(state.scope, input.key) ||
				state.revision !== state.scope.previewRevision)
	)
		throw new Error("Invalid saved design checkpoint");
	return state;
}

export function savedDesignVersion(input: DesignInput): number {
	return input.options.workflow && isDesignWorkflow(input.options.workflow)
		? (designState(input)?.version ?? 0)
		: 0;
}

function writeDesignState(input: DesignInput, state: DesignState): void {
	const temp = join(runDir(input), `design-${randomUUID()}.tmp`);
	writeFileSync(temp, JSON.stringify(state), {
		flag: "wx",
		mode: 0o600,
		flush: true,
	});
	renameSync(temp, statePath(input));
}

function previewHtml(input: DesignInput): string {
	return readBoundedText(
		join(designDir(input), "index.html"),
		MAX_DESIGN_BYTES,
	);
}

export function readDesignCheckpoint(
	input: DesignInput,
	version: number,
): WorkerOutcome | null {
	if (
		!/^[a-zA-Z0-9_-]{1,100}$/.test(input.runId) ||
		!input.options.workflow ||
		!isDesignWorkflow(input.options.workflow)
	)
		return null;
	try {
		const state = designState(input);
		if (!state || state.version !== version) return null;
		if (state.kind === "questions")
			return {
				status: "paused",
				phase: "design",
				checkpointId: state.checkpointId,
				request: {
					kind: "clarification",
					payload: { questions: state.questions },
				},
			};
		const html = previewHtml(input);
		if (!html.trim() || designDigest(html) !== state.scope.previewDigest)
			return null;
		return {
			status: "paused",
			checkpointId: state.checkpointId,
			request: {
				kind: "permission",
				payload: { operation: "design_signoff", scope: state.scope },
			},
			preview: { scope: state.scope, html },
		};
	} catch {
		return null;
	}
}

export async function runFactoryDesign(
	input: WorkerInvocation,
	options: {
		version: number;
		model: string;
		phaseEntrypoint: string;
		phaseExecutor?: import("../one-for-all/subagent.js").FactoryPhaseExecutor;
		signal?: AbortSignal;
		interactive: boolean;
	},
): Promise<ApprovedDesign | WorkerOutcome> {
	const saved = designState(input);
	const response = input.designResponse;
	const clarification =
		input.response?.phase === "design" ? input.response : undefined;
	let feedback: string | undefined;
	if (saved?.kind === "preview") {
		if (
			!response ||
			!sameDesign(saved.scope, response) ||
			designDigest(previewHtml(input)) !== saved.scope.previewDigest ||
			saved.version >= options.version
		)
			throw new Error("Exact preview sign-off is required");
		if (response.action === "approve")
			return { scope: saved.scope, previewDir: designDir(input) };
		if (saved.version !== options.version - 1 || response.action !== "revise")
			throw new Error("Stale design revision decision");
		feedback = response.feedback;
	} else if (saved?.kind === "questions") {
		if (
			!clarification ||
			saved.version !== options.version - 1 ||
			!sameScope(clarification.key, input.key) ||
			clarification.runId !== input.runId ||
			clarification.checkpointId !== saved.checkpointId ||
			!validAnswers(saved.questions, clarification.answers)
		)
			throw new Error("No matching factory design clarification");
		if (response?.action === "revise") feedback = response.feedback;
	} else if (response || input.response || options.version !== 1)
		throw new Error("Missing factory design state");
	const previewDir = designDir(input);
	mkdirSync(previewDir, { mode: 0o700, recursive: true });
	if (
		realpathSync(previewDir) !== previewDir ||
		!lstatSync(previewDir).isDirectory()
	)
		throw new Error("Unsafe design preview directory");
	const revision = (saved?.revision ?? 0) + 1;
	if (revision > MAX_REVISIONS)
		throw new Error("Design revision limit reached");
	const answered = [
		...(input.priorResponses ?? []),
		...(clarification ? [clarification] : []),
	].filter((item) => item.phase === "design");
	const answers = answered.flatMap((item, index) =>
		Object.entries(item.answers).map(([questionId, answer]) => ({
			questionId,
			answer,
			round: index + 1,
			wasCustom: true,
		})),
	);
	const signal = options.signal ?? new AbortController().signal;
	const result = await runSubagent({
		cwd: input.workspace.path,
		agentName: "designer",
		phase: `design-${revision}`,
		model: options.model,
		effort: "high",
		agentPath: packagePath("agents", "designer.md"),
		factoryEntrypoint: options.phaseEntrypoint,
		factoryPhaseExecutor: options.phaseExecutor,
		factoryProfiles: input.options.agentProfiles,
		factoryDesignPath: join(previewDir, "index.html"),
		signal,
		activityLogPath: join(runDir(input), "activity.jsonl"),
		sessionPath: join(runDir(input), "design.jsonl"),
		tools: ["read", "grep", "find", "ls", "write", "edit"],
		task: `${buildDesignTask(input.options.request, previewDir, answers, options.interactive, revision - 1, feedback)}\n\nFactory preview: a self-contained index.html, up to 64 KiB. Inline styles and data images only. Do not use scripts, navigation, forms, external assets, or other files. Use the exact preview directory above.`,
	});
	if (signal.aborted) return { status: "cancelled" };
	if (
		result.exitCode !== 0 ||
		["error", "aborted", "timeout"].includes(result.stopReason ?? "")
	)
		throw new Error("Factory designer failed");
	const question = parseClarificationRequest(result.output, "design");
	const identity = {
		key: input.key,
		runId: input.runId,
		version: options.version,
		checkpointId: randomUUID(),
	};
	if (question) {
		const questions = question.questions.map(
			({ id, question, whyItMatters, options, allowFreeform }) => ({
				id,
				text: `${question}\n\n${whyItMatters}`,
				options,
				allowFreeform,
			}),
		);
		if (
			!options.interactive ||
			answered.length >= 10 ||
			!validQuestions(questions)
		)
			throw new Error("Invalid factory design clarification");
		writeDesignState(input, {
			...identity,
			kind: "questions",
			revision: revision - 1,
			questions,
		});
	} else {
		if (options.interactive && revision === 1 && !answers.length)
			throw new Error("Interactive designer must complete discovery first");
		requireHandoff(result, "design", revision);
		const html = previewHtml(input);
		if (!html.trim()) throw new Error("Empty design preview");
		const scope = {
			jobId: input.key.jobId,
			previewRevision: revision,
			previewDigest: designDigest(html),
		};
		writeDesignState(input, { ...identity, kind: "preview", revision, scope });
	}
	const checkpoint = readDesignCheckpoint(input, options.version);
	if (!checkpoint) throw new Error("Design checkpoint was not durable");
	return checkpoint;
}

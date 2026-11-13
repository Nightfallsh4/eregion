/**
 * Deterministic, read-only analysis of persisted workflow-run evidence.
 *
 * This module deliberately has no lifecycle dependencies: it only resolves
 * existing run artifacts and reads them for operator diagnosis.
 */

import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { LEGACY_RUNS_DIR, RUNS_DIR } from "./constants.js";
import {
	parseHandoff,
	validateAuthoringHandoff,
	validatePlanHandoff,
	validateReviewHandoff,
	validateReviewPlanHandoff,
	validateVerificationHandoff,
} from "./handoffs.js";
import type { PhaseHandoff, WorkflowState } from "./types.js";

const LEGACY_DOT_PI_RUNS_DIR = path.join(".pi", "pbt-flow-runs");
const SESSION_FILES = [
	["design.jsonl", "designer"],
	["designer.jsonl", "designer"],
	["planner.jsonl", "planner"],
	["build.jsonl", "builder"],
	["test.jsonl", "tester"],
	["review.jsonl", "reviewer"],
	["docs.jsonl", "documentation"],
	["get-docs.jsonl", "getDocs"],
] as const;

type EvidenceKind =
	| "state"
	| "activity"
	| "session"
	| "claude-journal"
	| "handoff"
	| "session-metadata";
type FailureCategory =
	| "stale-pane"
	| "startup"
	| "timeout"
	| "handoff"
	| "other";

export interface TriageEvidenceSource {
	kind: EvidenceKind;
	path: string;
	available: boolean;
	timestamp?: string;
	note?: string;
}

export interface TriageTimelineEntry {
	timestamp?: string;
	kind:
		| "run-started"
		| "run-completed"
		| "handoff"
		| "quality"
		| "activity"
		| "session";
	phase?: string;
	role?: string;
	path: string;
	detail: string;
}

export interface TriageDurableBoundary {
	phase: string;
	testStage?: string;
	iteration: number;
	iterationCycle: number;
	completedAt: string;
	path: string;
	summary: string;
}

export interface TriageSubmission {
	role: string;
	path: string;
	available: boolean;
	submissionCount: number | null;
	retries: number | null;
	promptHashes: { hash: string; count: number }[];
	note?: string;
}

export interface TriageFailure {
	category: FailureCategory;
	message: string;
	path: string;
	timestamp?: string;
}

export interface TriageHandoffFailure {
	kind: "parse" | "validation" | "malformed-jsonl";
	message: string;
	path: string;
	phase?: string;
	timestamp?: string;
}

export interface TriagePermission {
	role: string;
	available: boolean;
	path: string;
	requestId?: string;
	toolName?: string;
	decision?: string | null;
	timestamp?: string;
	note?: string;
}

export interface TriageRunReport {
	schemaVersion: 1;
	run: {
		id: string;
		workflow: string;
		status: string;
		startedAt?: string;
		completedAt?: string;
		runDirectory: string;
	};
	sources: TriageEvidenceSource[];
	timeline: TriageTimelineEntry[];
	lastSuccessfulDurableBoundary: TriageDurableBoundary | null;
	submissions: TriageSubmission[];
	permissions: TriagePermission[];
	failures: TriageFailure[];
	handoffFailures: TriageHandoffFailure[];
	investigation: {
		path: string;
		available: boolean;
		timestamp?: string;
		reason: string;
	}[];
}

export class TriageRunError extends Error {}

function timestamp(value: unknown): { epoch: number; iso: string } | undefined {
	const epoch =
		typeof value === "number"
			? value
			: typeof value === "string"
				? Date.parse(value)
				: Number.NaN;
	return Number.isFinite(epoch)
		? { epoch, iso: new Date(epoch).toISOString() }
		: undefined;
}

function sourceTimestamp(filePath: string): string | undefined {
	try {
		return new Date(fs.statSync(filePath).mtimeMs).toISOString();
	} catch {
		return undefined;
	}
}

function compareText(left: string, right: string): number {
	return left < right ? -1 : left > right ? 1 : 0;
}

function sortTimestamped<T extends { timestamp?: string; path: string }>(
	items: T[],
): T[] {
	return items.sort((left, right) => {
		const leftTime = left.timestamp
			? Date.parse(left.timestamp)
			: Number.POSITIVE_INFINITY;
		const rightTime = right.timestamp
			? Date.parse(right.timestamp)
			: Number.POSITIVE_INFINITY;
		return (
			leftTime - rightTime ||
			compareText(left.path, right.path) ||
			compareText(JSON.stringify(left), JSON.stringify(right))
		);
	});
}

function roots(cwd: string): string[] {
	return [RUNS_DIR, LEGACY_RUNS_DIR, LEGACY_DOT_PI_RUNS_DIR].map((directory) =>
		path.join(cwd, directory),
	);
}

/** Reject separators and NUL before using the supplied identifier in a path. */
export function assertSafeRunId(runId: string): void {
	if (!runId || runId.trim() !== runId || /[\\/\0]/.test(runId))
		throw new TriageRunError("A non-empty, path-safe run ID is required.");
}

function resolveRunDirectory(cwd: string, runId: string): string {
	for (const root of roots(cwd)) {
		const candidate = path.join(root, runId);
		try {
			if (fs.statSync(candidate).isDirectory()) return candidate;
		} catch {
			/* try next root */
		}
	}
	throw new TriageRunError(
		`Workflow run '${runId}' was not found in current or legacy run storage.`,
	);
}

function readState(statePath: string, runId: string): WorkflowState {
	let parsed: unknown;
	try {
		parsed = JSON.parse(fs.readFileSync(statePath, "utf8"));
	} catch (error) {
		throw new TriageRunError(
			`Workflow run state could not be read: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
		throw new TriageRunError("Workflow run state is not an object.");
	const state = parsed as WorkflowState;
	if (state.runId !== runId)
		throw new TriageRunError(
			`Workflow state run ID '${String(state.runId)}' does not match requested run ID '${runId}'.`,
		);
	return state;
}

function messageText(message: unknown): string | undefined {
	if (typeof message === "string") return message;
	if (!Array.isArray(message)) return undefined;
	const text = message
		.filter(
			(part): part is { type?: unknown; text?: unknown } =>
				Boolean(part) && typeof part === "object",
		)
		.filter((part) => part.type === "text" && typeof part.text === "string")
		.map((part) => part.text as string)
		.join("\n");
	return text || undefined;
}

function sessionFileName(role: string): string {
	return (
		SESSION_FILES.find(([, candidate]) => candidate === role)?.[0] ||
		`${role}.jsonl`
	);
}

function rolePhase(role: string): PhaseHandoff["phase"] {
	if (role === "designer") return "design";
	if (role === "planner") return "plan";
	if (role === "tester") return "test";
	if (role === "reviewer") return "review";
	if (role === "documentation") return "documentation";
	if (role === "getDocs") return "get-docs";
	return "build";
}

function classifyFailure(message: string): FailureCategory | undefined {
	if (
		/stale.*(?:pane|tab)|(?:pane|tab).*stale|closed.*(?:pane|tab)/i.test(
			message,
		)
	)
		return "stale-pane";
	if (
		/startup|shell.*(?:ready|start)|workspace trust|trust approval|not an available shell/i.test(
			message,
		)
	)
		return "startup";
	if (/timed?\s*out|timeout|deadline|exceeded the \d+-minute/i.test(message))
		return "timeout";
	if (/handoff|parse|validation|schema/i.test(message)) return "handoff";
	return undefined;
}

function addFailure(
	target: TriageFailure[],
	message: string,
	filePath: string,
	eventTimestamp?: string,
): void {
	const category = classifyFailure(message);
	if (category)
		target.push({
			category,
			message,
			path: filePath,
			...(eventTimestamp ? { timestamp: eventTimestamp } : {}),
		});
}

function source(
	kind: EvidenceKind,
	filePath: string,
	available: boolean,
	note?: string,
): TriageEvidenceSource {
	const fileTimestamp = available ? sourceTimestamp(filePath) : undefined;
	return {
		kind,
		path: filePath,
		available,
		...(fileTimestamp ? { timestamp: fileTimestamp } : {}),
		...(note ? { note } : {}),
	};
}

function inspectActivity(
	filePath: string,
	sources: TriageEvidenceSource[],
	timeline: TriageTimelineEntry[],
	failures: TriageFailure[],
	handoffFailures: TriageHandoffFailure[],
): void {
	if (!fs.existsSync(filePath)) {
		sources.push(source("activity", filePath, false, "activity log is absent"));
		return;
	}
	sources.push(source("activity", filePath, true));
	for (const [index, line] of fs
		.readFileSync(filePath, "utf8")
		.split("\n")
		.entries()) {
		if (!line.trim()) continue;
		let event: Record<string, unknown>;
		try {
			const parsed: unknown = JSON.parse(line);
			if (typeof parsed !== "object" || parsed === null) continue;
			event = parsed as Record<string, unknown>;
		} catch {
			handoffFailures.push({
				kind: "malformed-jsonl",
				message: `Malformed activity JSONL record ${index + 1}`,
				path: filePath,
			});
			continue;
		}
		if (!event || typeof event !== "object") continue;
		const eventTimestamp = timestamp(event.timestamp)?.iso;
		const detail =
			typeof event.message === "string" ? event.message : "activity event";
		timeline.push({
			kind: "activity",
			path: filePath,
			...(eventTimestamp ? { timestamp: eventTimestamp } : {}),
			...(typeof event.phase === "string" ? { phase: event.phase } : {}),
			...(typeof event.agent === "string" ? { role: event.agent } : {}),
			detail,
		});
		if (
			event.kind === "failed" ||
			event.kind === "stderr" ||
			event.kind === "started"
		)
			addFailure(failures, detail, filePath, eventTimestamp);
	}
}

function validateCandidate(handoff: PhaseHandoff, state: WorkflowState): void {
	if (
		handoff.phase === "plan" &&
		state.workflowName !== "pbr" &&
		state.workflowName !== "dpbr" &&
		state.builderPlanPath &&
		state.testerPlanPath
	) {
		validatePlanHandoff(handoff, {
			builderPlanPath: state.builderPlanPath,
			testerPlanPath: state.testerPlanPath,
		});
	}
	if (
		handoff.phase === "plan" &&
		(state.workflowName === "pbr" || state.workflowName === "dpbr")
	) {
		validateReviewPlanHandoff(handoff, state.builderPlanPath || state.planPath);
	}
	if (handoff.phase === "test" && handoff.testStage === "authoring")
		validateAuthoringHandoff(handoff);
	if (handoff.phase === "test" && handoff.testStage === "verification")
		validateVerificationHandoff(handoff);
	if (handoff.phase === "review")
		validateReviewHandoff(handoff, { requireCommit: false });
}

function inspectSessions(
	runDirectory: string,
	state: WorkflowState,
	sources: TriageEvidenceSource[],
	timeline: TriageTimelineEntry[],
	submissions: TriageSubmission[],
	_failures: TriageFailure[],
	handoffFailures: TriageHandoffFailure[],
): void {
	const present = new Map<string, string>();
	for (const [filename, role] of SESSION_FILES) {
		const filePath = path.join(runDirectory, filename);
		if (fs.existsSync(filePath)) present.set(role, filePath);
	}
	for (const [role, record] of Object.entries(state.agentSessions || {})) {
		if (record.provider === "pi" && !present.has(role))
			present.set(role, path.join(runDirectory, sessionFileName(role)));
	}
	for (const [role, filePath] of present) {
		if (!fs.existsSync(filePath)) {
			sources.push(
				source(
					"session",
					filePath,
					false,
					"role session is absent or was cleaned",
				),
			);
			submissions.push({
				role,
				path: filePath,
				available: false,
				submissionCount: null,
				retries: null,
				promptHashes: [],
				note: "role session is unavailable",
			});
			continue;
		}
		sources.push(source("session", filePath, true));
		const hashes = new Map<string, number>();
		let count = 0;
		for (const [index, line] of fs
			.readFileSync(filePath, "utf8")
			.split("\n")
			.entries()) {
			if (!line.trim()) continue;
			let entry: Record<string, unknown>;
			try {
				const parsed: unknown = JSON.parse(line);
				if (typeof parsed !== "object" || parsed === null) continue;
				entry = parsed as Record<string, unknown>;
			} catch {
				handoffFailures.push({
					kind: "malformed-jsonl",
					message: `Malformed role-session JSONL record ${index + 1}`,
					path: filePath,
				});
				continue;
			}
			const message =
				entry?.type === "message" &&
				entry.message &&
				typeof entry.message === "object"
					? (entry.message as Record<string, unknown>)
					: undefined;
			if (!message) continue;
			const entryTimestamp = timestamp(
				entry.timestamp ?? message.timestamp,
			)?.iso;
			if (message.role === "user") {
				const text = messageText(message.content);
				if (!text) continue;
				const hash = createHash("sha256").update(text).digest("hex");
				hashes.set(hash, (hashes.get(hash) || 0) + 1);
				count++;
				timeline.push({
					kind: "session",
					role,
					phase: rolePhase(role),
					path: filePath,
					...(entryTimestamp ? { timestamp: entryTimestamp } : {}),
					detail: "role prompt submitted",
				});
				continue;
			}
			if (message.role !== "assistant") continue;
			const text = messageText(message.content);
			if (!text || !/```json|^\s*\{/m.test(text)) continue;
			const handoff = parseHandoff(text, rolePhase(role), state.iteration || 1);
			if (!handoff) {
				handoffFailures.push({
					kind: "parse",
					message: "Retained assistant handoff candidate could not be parsed",
					path: filePath,
					phase: rolePhase(role),
					...(entryTimestamp ? { timestamp: entryTimestamp } : {}),
				});
				continue;
			}
			try {
				validateCandidate(handoff, state);
			} catch (error) {
				handoffFailures.push({
					kind: "validation",
					message: error instanceof Error ? error.message : String(error),
					path: filePath,
					phase: handoff.phase,
					...(entryTimestamp ? { timestamp: entryTimestamp } : {}),
				});
			}
		}
		submissions.push({
			role,
			path: filePath,
			available: true,
			submissionCount: count,
			retries: Math.max(0, count - 1),
			promptHashes: [...hashes]
				.map(([hash, hashCount]) => ({ hash, count: hashCount }))
				.sort((left, right) => compareText(left.hash, right.hash)),
		});
	}
}

function inspectClaudeJournals(
	runDirectory: string,
	state: WorkflowState,
	sources: TriageEvidenceSource[],
	timeline: TriageTimelineEntry[],
	submissions: TriageSubmission[],
	permissions: TriagePermission[],
	failures: TriageFailure[],
	handoffFailures: TriageHandoffFailure[],
): void {
	const journals = new Map<string, string>();
	try {
		for (const entry of fs.readdirSync(runDirectory, { withFileTypes: true })) {
			const match = /^claude-(.+)\.events\.jsonl$/.exec(entry.name);
			const agentName = match?.[1];
			if (entry.isFile() && agentName)
				journals.set(agentName, path.join(runDirectory, entry.name));
		}
	} catch {
		// State remains usable if the run directory becomes unreadable after state loading.
	}
	const claudeRoles = new Set(
		Object.entries(state.agentSessions || {})
			.filter(([, session]) => session.provider === "claude")
			.map(([role]) => role),
	);
	for (const role of journals.keys()) claudeRoles.add(role);
	for (const role of [...claudeRoles].sort(compareText)) {
		const journalPath =
			journals.get(role) ||
			path.join(runDirectory, `claude-${role}.events.jsonl`);
		if (!journals.has(role)) {
			sources.push(
				source(
					"claude-journal",
					journalPath,
					false,
					"Claude journal is absent or was cleaned",
				),
			);
			if (!submissions.some((entry) => entry.role === role)) {
				submissions.push({
					role,
					path: journalPath,
					available: false,
					submissionCount: null,
					retries: null,
					promptHashes: [],
					note: "Claude journals do not persist submitted prompt text",
				});
			}
			permissions.push({
				role,
				available: false,
				path: journalPath,
				note: "Claude journal is unavailable",
			});
			continue;
		}
		sources.push(source("claude-journal", journalPath, true));
		if (!submissions.some((entry) => entry.role === role)) {
			submissions.push({
				role,
				path: journalPath,
				available: false,
				submissionCount: null,
				retries: null,
				promptHashes: [],
				note: "Claude journals do not persist submitted prompt text",
			});
		}
		const requestTimes = timeline
			.filter(
				(entry) =>
					entry.kind === "activity" &&
					entry.role === role &&
					/permission requested/i.test(entry.detail),
			)
			.map((entry) => entry.timestamp)
			.filter((entry): entry is string => Boolean(entry));
		const requested = new Map<string, { toolName?: string; index: number }>();
		const decisions = new Map<string, string>();
		for (const [index, line] of fs
			.readFileSync(journalPath, "utf8")
			.split("\n")
			.entries()) {
			if (!line.trim()) continue;
			let event: Record<string, unknown>;
			try {
				const parsed: unknown = JSON.parse(line);
				if (typeof parsed !== "object" || parsed === null) continue;
				event = parsed as Record<string, unknown>;
			} catch {
				handoffFailures.push({
					kind: "malformed-jsonl",
					message: `Malformed Claude journal JSONL record ${index + 1}`,
					path: journalPath,
				});
				continue;
			}
			if (!event || typeof event !== "object") continue;
			if (
				event.type === "permission-request" &&
				typeof event.request_id === "string"
			) {
				requested.set(event.request_id, {
					...(typeof event.tool_name === "string"
						? { toolName: event.tool_name }
						: {}),
					index: requested.size,
				});
				continue;
			}
			if (
				event.type === "permission-decision" &&
				typeof event.request_id === "string"
			) {
				if (typeof event.decision === "string")
					decisions.set(event.request_id, event.decision);
				continue;
			}
			if (
				(event.type === "stderr" || event.type === "result") &&
				typeof event.message === "string"
			)
				addFailure(failures, event.message, journalPath);
		}
		const journalTimestamp = sourceTimestamp(journalPath);
		for (const [requestId, request] of requested) {
			const requestTimestamp = requestTimes[request.index] || journalTimestamp;
			permissions.push({
				role,
				requestId,
				...(request.toolName ? { toolName: request.toolName } : {}),
				decision: decisions.get(requestId) || null,
				available: true,
				path: journalPath,
				...(requestTimestamp ? { timestamp: requestTimestamp } : {}),
			});
		}
		for (const [requestId, decision] of decisions) {
			if (!requested.has(requestId))
				permissions.push({
					role,
					requestId,
					decision,
					available: true,
					path: journalPath,
					...(journalTimestamp ? { timestamp: journalTimestamp } : {}),
					note: "permission decision has no retained request",
				});
		}
	}
}

function latestBoundary(
	state: WorkflowState,
	statePath: string,
): TriageDurableBoundary | null {
	const candidates = state.handoffs
		.filter(
			(handoff) => handoff.status !== "fail" && timestamp(handoff.completedAt),
		)
		.sort(
			(left, right) =>
				right.completedAt - left.completedAt ||
				compareText(right.phase, left.phase),
		);
	const handoff = candidates[0];
	const completed = handoff && timestamp(handoff.completedAt);
	return handoff && completed
		? {
				phase: handoff.phase,
				...(handoff.testStage ? { testStage: handoff.testStage } : {}),
				iteration: handoff.iteration,
				iterationCycle: handoff.iterationCycle || 0,
				completedAt: completed.iso,
				path: statePath,
				summary: handoff.summary,
			}
		: null;
}

/** Build a deterministic report from only already-persisted run evidence. */
export function triageRun(cwd: string, runId: string): TriageRunReport {
	assertSafeRunId(runId);
	const runDirectory = resolveRunDirectory(cwd, runId);
	const statePath = path.join(runDirectory, "state.json");
	const state = readState(statePath, runId);
	const sources: TriageEvidenceSource[] = [source("state", statePath, true)];
	const timeline: TriageTimelineEntry[] = [];
	const submissions: TriageSubmission[] = [];
	const failures: TriageFailure[] = [];
	const handoffFailures: TriageHandoffFailure[] = [];
	const started = timestamp(state.startedAt);
	const completed = timestamp(state.completedAt);
	if (started)
		timeline.push({
			timestamp: started.iso,
			kind: "run-started",
			path: statePath,
			detail: "workflow state created",
		});
	if (completed)
		timeline.push({
			timestamp: completed.iso,
			kind: "run-completed",
			path: statePath,
			detail: `workflow ${state.status}`,
		});
	for (const handoff of state.handoffs) {
		const completedAt = timestamp(handoff.completedAt);
		if (completedAt)
			timeline.push({
				timestamp: completedAt.iso,
				kind: "handoff",
				phase: handoff.phase,
				path: statePath,
				detail: `accepted ${handoff.phase} handoff${handoff.status ? ` (${handoff.status})` : ""}`,
			});
	}
	for (const qualityRun of state.qualityRuns || []) {
		const completedAt = timestamp(qualityRun.completedAt);
		if (completedAt)
			timeline.push({
				timestamp: completedAt.iso,
				kind: "quality",
				phase: qualityRun.stage,
				path: statePath,
				detail: `${qualityRun.name}: exit ${qualityRun.exitCode}`,
			});
	}
	for (const [role, record] of Object.entries(state.agentSessions || {})) {
		const updated = timestamp(record.updatedAt);
		if (updated)
			timeline.push({
				timestamp: updated.iso,
				kind: "session",
				role,
				phase: record.lastPhase,
				path: statePath,
				detail: `${record.provider} session ${record.status || "unknown"}`,
			});
	}
	if (state.failureReason)
		addFailure(failures, state.failureReason, statePath, completed?.iso);
	inspectActivity(
		path.join(runDirectory, "activity.jsonl"),
		sources,
		timeline,
		failures,
		handoffFailures,
	);
	inspectSessions(
		runDirectory,
		state,
		sources,
		timeline,
		submissions,
		failures,
		handoffFailures,
	);
	const permissions: TriagePermission[] = [];
	inspectClaudeJournals(
		runDirectory,
		state,
		sources,
		timeline,
		submissions,
		permissions,
		failures,
		handoffFailures,
	);
	const boundary = latestBoundary(state, statePath);
	const investigation = sources.map((item) => ({
		path: item.path,
		available: item.available,
		...(item.timestamp ? { timestamp: item.timestamp } : {}),
		reason:
			item.note ||
			(item.kind === "state"
				? "authoritative workflow state"
				: `${item.kind} evidence`),
	}));
	return {
		schemaVersion: 1,
		run: {
			id: state.runId,
			workflow: state.workflowId || state.workflowName,
			status: state.status,
			...(started ? { startedAt: started.iso } : {}),
			...(completed ? { completedAt: completed.iso } : {}),
			runDirectory,
		},
		sources: sources.sort((left, right) => compareText(left.path, right.path)),
		timeline: sortTimestamped(timeline),
		lastSuccessfulDurableBoundary: boundary,
		submissions: submissions.sort(
			(left, right) =>
				compareText(left.role, right.role) ||
				compareText(left.path, right.path),
		),
		permissions: permissions.sort(
			(left, right) =>
				compareText(left.role, right.role) ||
				compareText(left.requestId || "", right.requestId || "") ||
				compareText(left.path, right.path),
		),
		failures: sortTimestamped(failures),
		handoffFailures: sortTimestamped(handoffFailures),
		investigation: investigation.sort((left, right) =>
			compareText(left.path, right.path),
		),
	};
}

/** The machine renderer is intentionally a direct serialization of the report object. */
export function renderTriageRunJson(report: TriageRunReport): string {
	return JSON.stringify(report, null, 2);
}

/** A compact operator view; detailed fields remain available through --json. */
export function renderTriageRunReport(report: TriageRunReport): string {
	const boundary = report.lastSuccessfulDurableBoundary;
	const lines = [
		`# Workflow triage · ${report.run.id}`,
		"",
		`- Workflow: ${report.run.workflow}`,
		`- Status: ${report.run.status}`,
		`- Run directory: ${report.run.runDirectory}`,
		`- Last successful durable boundary: ${boundary ? `${boundary.phase} (cycle ${boundary.iterationCycle}, iteration ${boundary.iteration}) at ${boundary.completedAt}` : "none recorded"}`,
		"",
		"## Phase timeline",
		...(report.timeline.length
			? report.timeline.map(
					(entry) =>
						`- ${entry.timestamp || "timestamp unavailable"} · ${entry.kind}${entry.phase ? `/${entry.phase}` : ""}: ${entry.detail} (${entry.path})`,
				)
			: ["- No timestamped workflow evidence recorded."]),
		"",
		"## Retries and prompt submissions",
		...(report.submissions.length
			? report.submissions.map(
					(entry) =>
						`- ${entry.role}: ${entry.available ? `${entry.submissionCount} submission(s), ${entry.retries} retry/repeated hash(es)` : `unavailable (${entry.note || "session missing"})`} — ${entry.path}`,
				)
			: ["- No role-session submission evidence recorded."]),
		"",
		"## Permissions",
		...(report.permissions.length
			? report.permissions.map(
					(entry) =>
						`- ${entry.role}: ${entry.available ? `${entry.toolName || "unknown tool"} ${entry.decision || "decision unavailable"}${entry.requestId ? ` (${entry.requestId})` : ""}` : `unavailable (${entry.note || "journal missing"})`} — ${entry.path}`,
				)
			: ["- No Claude journal permission evidence recorded."]),
		"",
		"## Stale pane, startup, and timeout failures",
		...(report.failures.length
			? report.failures.map(
					(failure) =>
						`- [${failure.category}] ${failure.timestamp || "timestamp unavailable"}: ${failure.message} (${failure.path})`,
				)
			: ["- None observed in retained structured evidence."]),
		"",
		"## Handoff parsing and validation failures",
		...(report.handoffFailures.length
			? report.handoffFailures.map(
					(failure) =>
						`- [${failure.kind}] ${failure.message} (${failure.path})`,
				)
			: ["- None observed in retained structured evidence."]),
		"",
		"## Further investigation",
		...report.investigation.map(
			(item) =>
				`- ${item.path}${item.timestamp ? ` (${item.timestamp})` : ""} — ${item.available ? item.reason : `unavailable: ${item.reason}`}`,
		),
	];
	return lines.join("\n");
}

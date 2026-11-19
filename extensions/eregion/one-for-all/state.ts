/**
 * Run registry and state persistence: creates run IDs, saves/loads
 * `state.json`, tracks in-process active runs, validates planner output paths,
 * and summarizes/inspects runs.
 */

import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type { ExtensionAPI } from "@mariozechner/pi-coding-agent";
import { LEGACY_RUNS_DIR, RUNS_DIR } from "./constants.js";
import { formatProgressEvent, readProgress } from "./progress.js";
import type { AgentSessionRecord, ResolvedExecution } from "./execution.js";
import type { PlanPaths, RunControl, WorkflowState } from "./types.js";
import {
	createClaudePhaseLifecycle,
	type ClaudePhaseLifecycle,
} from "./claude-phase-lifecycle.js";
import { ensureDirectory, isRecord } from "./util.js";

export const activeRuns = new Map<string, RunControl>();

// Older PBT versions stored runs below .pi/. Keep reading that location
// so existing workflows remain visible and resumable after the storage layout
// moved to acache/.
const LEGACY_DOT_PI_RUNS_DIR = path.join(".pi", "pbt-flow-runs");

function runRoots(cwd: string): string[] {
	return [
		path.join(cwd, RUNS_DIR),
		path.join(cwd, LEGACY_RUNS_DIR),
		path.join(cwd, LEGACY_DOT_PI_RUNS_DIR),
	];
}

export function runDirectory(cwd: string, runId: string): string {
	const roots = runRoots(cwd);
	for (const root of roots) {
		if (fs.existsSync(path.join(root, runId))) return path.join(root, runId);
	}
	return path.join(cwd, RUNS_DIR, runId);
}

function storageDirectory(cwd: string, runId: string): string {
	return runDirectory(cwd, runId);
}

export function createRunId(): string {
	return `run-${Date.now().toString(36)}-${randomBytes(4).toString("hex")}`;
}

export function stateFilePath(cwd: string, runId: string): string {
	return path.join(storageDirectory(cwd, runId), "state.json");
}

export function saveState(
	cwd: string,
	state: WorkflowState,
	pi: ExtensionAPI,
	mirrorToSession = true,
): void {
	const runDir = state.factory
		? path.join(cwd, RUNS_DIR, state.runId)
		: storageDirectory(cwd, state.runId);
	if (state.factory) {
		if (fs.realpathSync(runDir) !== runDir)
			throw new Error("Unsafe factory state directory");
	} else ensureDirectory(runDir);
	const target = path.join(runDir, "state.json");
	const temporary = state.factory
		? path.join(runDir, "state.tmp")
		: `${target}.tmp-${process.pid}`;
	const durablePause = Boolean(
		state.factory && state.status === "awaiting-clarification",
	);
	fs.writeFileSync(
		temporary,
		JSON.stringify(state, null, 2),
		state.factory
			? { encoding: "utf8", flag: "wx", mode: 0o600, flush: durablePause }
			: "utf8",
	);
	fs.renameSync(temporary, target);
	if (durablePause) {
		const fd = fs.openSync(
			runDir,
			fs.constants.O_RDONLY |
				fs.constants.O_DIRECTORY |
				fs.constants.O_NOFOLLOW,
		);
		try {
			fs.fsyncSync(fd);
		} finally {
			fs.closeSync(fd);
		}
	}
	if (!mirrorToSession) return;
	try {
		pi.appendEntry("workflow-run", state);
	} catch {
		// Disk state is authoritative; an extension entry is a convenience for
		// /resume and should not make a completed run fail.
	}
}

/** Record a provider session checkpoint and persist it atomically (disk only; no session-entry spam). */
/** Build the shared durable Claude lifecycle for every child of one workflow run. */
export function workflowClaudeLifecycle(
	cwd: string,
	state: WorkflowState,
	pi: ExtensionAPI,
): ClaudePhaseLifecycle {
	return createClaudePhaseLifecycle(state, () =>
		saveState(cwd, state, pi, false),
	);
}

export function recordAgentSession(
	cwd: string,
	state: WorkflowState,
	pi: ExtensionAPI,
	record: AgentSessionRecord,
): void {
	state.agentSessions = { ...state.agentSessions, [record.role]: record };
	if (record.cliVersion) state.claudeCliVersion = record.cliVersion;
	saveState(cwd, state, pi, false);
}

/**
 * Persist a new run's resolved executors before its first phase. Resumed runs keep what they
 * persisted (legacy state without executor fields stays on Pi). The Claude CLI is probed once,
 * and only when some role selected it, so an unavailable provider fails startup instead of a phase.
 */
export function applyResolvedExecution(
	state: WorkflowState,
	resolved: ResolvedExecution,
	probe: () => string,
): void {
	if (state.agentExecutors) return;
	state.agentExecutors = { ...resolved.executors };
	const claudeRoles = Object.entries(resolved.claude);
	if (claudeRoles.length) {
		state.claudeOptions = Object.fromEntries(
			claudeRoles.map(([role, options]) => [role, { ...options }]),
		);
		state.claudeCliVersion = probe();
	}
}

export function loadState(cwd: string, runId: string): WorkflowState | null {
	try {
		const raw = fs.readFileSync(stateFilePath(cwd, runId), "utf8");
		const parsed = JSON.parse(raw);
		return isRecord(parsed) ? (parsed as unknown as WorkflowState) : null;
	} catch {
		return null;
	}
}

export function listStates(cwd: string): WorkflowState[] {
	const statesById = new Map<string, WorkflowState>();
	for (const directory of runRoots(cwd)) {
		if (!fs.existsSync(directory)) continue;
		for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
			if (!entry.isDirectory() || statesById.has(entry.name)) continue;
			const state = loadState(cwd, entry.name);
			if (state) statesById.set(entry.name, state);
		}
	}
	return [...statesById.values()].sort((a, b) => b.startedAt - a.startedAt);
}

export function assertPlanExists(cwd: string, planPath: string): void {
	const absolute = path.resolve(cwd, planPath);
	const relative = path.relative(cwd, absolute);
	if (relative.startsWith("..") || path.isAbsolute(relative)) {
		throw new Error(`Planner returned an unsafe plan path: ${planPath}`);
	}
	if (
		!fs.existsSync(absolute) ||
		!fs.statSync(absolute).isFile() ||
		fs.statSync(absolute).size === 0
	) {
		throw new Error(`Planner did not write a non-empty plan to ${planPath}`);
	}
}

/** Verify a review-workflow plan has actionable Markdown acceptance criteria. */
export function assertAcceptanceCriteria(cwd: string, planPath: string): void {
	assertPlanExists(cwd, planPath);
	const contents = fs.readFileSync(path.resolve(cwd, planPath), "utf8");
	const heading = /^##\s+Acceptance Criteria\s*$/im.exec(contents);
	if (!heading || heading.index === undefined) {
		throw new Error(
			`Review plan must contain a non-empty Acceptance Criteria section: ${planPath}`,
		);
	}
	const body = contents
		.slice(heading.index + heading[0].length)
		.split(/^##\s+/m, 1)[0];
	const meaningful = body
		.split("\n")
		.map((line) => line.replace(/<!--.*?-->/g, "").trim())
		.some((line) => line.length > 0 && !/^<!--/.test(line));
	if (!meaningful)
		throw new Error(
			`Review plan must contain a non-empty Acceptance Criteria section: ${planPath}`,
		);
}

/** Verify both reserved role plans are distinct, safe, regular, and populated. */
export function assertPlanOutputsExist(cwd: string, paths: PlanPaths): void {
	if (paths.builderPlanPath === paths.testerPlanPath) {
		throw new Error("Builder and tester plan paths must be distinct");
	}
	const root = path.resolve(cwd);
	const plansDirectory = path.join(root, "acache", "plans");
	for (const [role, planPath] of [
		["Builder", paths.builderPlanPath],
		["Tester", paths.testerPlanPath],
	] as const) {
		const absolute = path.resolve(root, planPath);
		const projectRelative = path.relative(root, absolute);
		const plansRelative = path.relative(plansDirectory, absolute);
		if (
			projectRelative.startsWith("..") ||
			path.isAbsolute(projectRelative) ||
			plansRelative.startsWith("..") ||
			path.isAbsolute(plansRelative)
		) {
			throw new Error(`${role} plan must be inside acache/plans: ${planPath}`);
		}
		let stat: fs.Stats;
		try {
			stat = fs.lstatSync(absolute);
		} catch {
			throw new Error(`${role} plan is missing: ${planPath}`);
		}
		if (!stat.isFile())
			throw new Error(`${role} plan must be a regular file: ${planPath}`);
		if (stat.size === 0)
			throw new Error(`${role} plan must be non-empty: ${planPath}`);
	}
}

/** Non-secret executor/session summary lines: provider, status and session ID only, never transcript content. */
export function describeClaudePhaseTurns(state: WorkflowState): string[] {
	return Object.values(state.claudePhaseTurns || {})
		.sort((left, right) => right.updatedAt - left.updatedAt)
		.map(
			(turn) =>
				`${turn.role}/${turn.phase}: ${turn.state}; ${turn.mode}; submission ${turn.submissionCount}; task ${turn.taskHash.slice(0, 12)}${turn.sessionId ? `; session ${turn.sessionId}` : ""}${turn.herdrTabId ? `; Herdr tab ${turn.herdrTabId}` : ""}${turn.terminalReason ? `; reason ${turn.terminalReason}` : ""}`,
		);
}

export function describeExecution(state: WorkflowState): {
	executors: string;
	sessions: string[];
} {
	const claudeRoles = Object.entries(state.agentExecutors || {})
		.filter(([, executor]) => executor === "claude")
		.map(([role]) => `${role}=claude`);
	const sessions = Object.values(state.agentSessions || {}).map(
		(session) =>
			`${session.role}: ${session.provider} ${session.sessionId || "(no session)"} ${session.status || "unknown"}${session.lastPhase ? ` (${session.lastPhase})` : ""}`,
	);
	return {
		executors: claudeRoles.length
			? `${claudeRoles.join(", ")}; others=pi`
			: "pi (default)",
		sessions,
	};
}

export function summarizeState(state: WorkflowState): string {
	const latest = state.handoffs.at(-1);
	const justBuild = state.workflowName === "b" || state.workflowId === "b";
	return [
		`${state.runId} · ${state.status} · ${justBuild ? "just-build" : state.interactive ? "interactive" : "simple"}`,
		`request: ${state.request}`,
		justBuild
			? "plan: not used (single Builder phase)"
			: state.builderPlanPath && state.testerPlanPath
				? `Builder plan: ${state.builderPlanPath}\nTester plan: ${state.testerPlanPath}`
				: `plan: ${state.planPath}`,
		justBuild
			? `build turns: 1; quality-repair limit: ${state.maxLintRepairs || 0} (budget cycle ${state.iterationCycle || 0})`
			: `iteration: ${state.iteration}/${state.maxIterations} (budget cycle ${state.iterationCycle || 0})`,
		`stop: ${state.stopReason || "none"}`,
		`quality: ${state.qualityProfile?.required.length ? state.qualityProfile.required.join(", ") : "not configured"} (${(state.qualityRuns || []).filter((run) => run.exitCode === 0).length} pass / ${(state.qualityRuns || []).filter((run) => run.exitCode !== 0).length} fail)`,
		`issue ledger: ${state.issueLedger?.length ? state.issueLedger.map((entry) => `${entry.issue.id}=${entry.status}`).join(", ") : "none"}`,
		`phase: ${state.phase || "unknown"}`,
		`agents: ${
			Object.entries(state.agentStatuses || {})
				.map(([agent, status]) => `${agent}=${status.status} (${status.phase})`)
				.join(", ") || "none"
		}`,
		`models: ${
			Object.entries(state.agentModels || {})
				.map(([role, model]) => `${role}=${model}`)
				.join(", ") || "unresolved"
		}`,
		`efforts: ${
			Object.entries(state.agentEfforts || {})
				.map(([role, effort]) => `${role}=${effort}`)
				.join(", ") || "high (default)"
		}`,
		`executors: ${describeExecution(state).executors}${state.claudeCliVersion ? ` (Claude Code ${state.claudeCliVersion})` : ""}`,
		`Claude phase turns: ${describeClaudePhaseTurns(state).join(" | ") || "none"}`,
		...(describeExecution(state).sessions.length
			? [`sessions: ${describeExecution(state).sessions.join("; ")}`]
			: []),
		latest
			? `latest: ${latest.phase}${latest.testStage ? `/${latest.testStage}` : ""} — ${latest.summary}`
			: "latest: none",
	].join("\n");
}

export function inspectState(
	state: WorkflowState,
	cwd: string,
	limit = 40,
): string {
	const events = readProgress(cwd, state, limit);
	return `${summarizeState(state)}${state.failureReason ? `\nfailure: ${state.failureReason}` : ""}\nactive: ${state.currentAgent || "none"}\nactivity: ${state.currentActivity || "none"}\nactivity log: ${state.activityLogPath || "none"}\nevents: ${state.eventCount || 0}\n\n${events.length ? events.map(formatProgressEvent).join("\n") : "(no activity recorded)"}`;
}

export function stateForArgument(
	cwd: string,
	runId: string | undefined,
): WorkflowState | null {
	if (runId) return loadState(cwd, runId);
	const active = [...activeRuns.values()].at(-1)?.state;
	return active || listStates(cwd)[0] || null;
}

/** Return a persisted run that can be resumed, preferring the newest one. */
export function resumableStateForArgument(
	cwd: string,
	runId?: string,
): WorkflowState | null {
	const requested = runId ? loadState(cwd, runId) : null;
	if (runId) return requested && isResumableState(requested) ? requested : null;
	return listStates(cwd).find(isResumableState) || null;
}

export function isResumableState(state: WorkflowState): boolean {
	return (
		state.status === "running" ||
		state.status === "awaiting-clarification" ||
		state.status === "awaiting-design-review" ||
		state.status === "failed" ||
		state.status === "aborted" ||
		state.status === "max-iterations-reached" ||
		state.status === "plateau-reached"
	);
}

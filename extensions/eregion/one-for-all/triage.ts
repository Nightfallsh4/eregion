/**
 * Deterministic, read-only analysis of persisted workflow-run evidence.
 *
 * This module deliberately has no lifecycle dependencies: it only resolves
 * existing run artifacts and reads them for operator diagnosis.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { LEGACY_RUNS_DIR, RUNS_DIR } from "./constants.js";
import type { WorkflowState } from "./types.js";

const LEGACY_DOT_PI_RUNS_DIR = path.join(".pi", "pbt-flow-runs");

export interface TriageEvidenceSource {
	kind: "state" | "activity" | "session" | "claude-journal" | "handoff" | "session-metadata";
	path: string;
	available: boolean;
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
	timeline: unknown[];
	lastSuccessfulDurableBoundary: null;
	submissions: unknown[];
	permissions: unknown[];
	failures: unknown[];
	handoffFailures: unknown[];
	investigation: { path: string; available: boolean; timestamp?: string; reason: string }[];
}

export class TriageRunError extends Error {}

function toIso(timestamp: unknown): string | undefined {
	if (typeof timestamp !== "number" || !Number.isFinite(timestamp)) return undefined;
	return new Date(timestamp).toISOString();
}

function sourceTimestamp(filePath: string): string | undefined {
	try {
		return new Date(fs.statSync(filePath).mtimeMs).toISOString();
	} catch {
		return undefined;
	}
}

function roots(cwd: string): string[] {
	return [RUNS_DIR, LEGACY_RUNS_DIR, LEGACY_DOT_PI_RUNS_DIR].map((directory) => path.join(cwd, directory));
}

/** Reject separators and NUL before using the supplied identifier in a path. */
export function assertSafeRunId(runId: string): void {
	if (!runId || runId.trim() !== runId || /[\\/\0]/.test(runId)) {
		throw new TriageRunError("A non-empty, path-safe run ID is required.");
	}
}

function resolveRunDirectory(cwd: string, runId: string): string {
	for (const root of roots(cwd)) {
		const candidate = path.join(root, runId);
		try {
			if (fs.statSync(candidate).isDirectory()) return candidate;
		} catch {
			// Try the next compatible root.
		}
	}
	throw new TriageRunError(`Workflow run '${runId}' was not found in current or legacy run storage.`);
}

function readState(statePath: string, runId: string): WorkflowState {
	let parsed: unknown;
	try {
		parsed = JSON.parse(fs.readFileSync(statePath, "utf8"));
	} catch (error) {
		throw new TriageRunError(`Workflow run state could not be read: ${error instanceof Error ? error.message : String(error)}`);
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
		throw new TriageRunError("Workflow run state is not an object.");
	}
	const state = parsed as WorkflowState;
	if (state.runId !== runId) throw new TriageRunError(`Workflow state run ID '${String(state.runId)}' does not match requested run ID '${runId}'.`);
	return state;
}

/** Build the baseline report from the authoritative, persisted state only. */
export function triageRun(cwd: string, runId: string): TriageRunReport {
	assertSafeRunId(runId);
	const runDirectory = resolveRunDirectory(cwd, runId);
	const statePath = path.join(runDirectory, "state.json");
	const state = readState(statePath, runId);
	const timestamp = sourceTimestamp(statePath);
	const sources: TriageEvidenceSource[] = [{ kind: "state", path: statePath, available: true, ...(timestamp ? { timestamp } : {}) }];

	return {
		schemaVersion: 1,
		run: {
			id: state.runId,
			workflow: state.workflowId || state.workflowName,
			status: state.status,
			...(toIso(state.startedAt) ? { startedAt: toIso(state.startedAt) } : {}),
			...(toIso(state.completedAt) ? { completedAt: toIso(state.completedAt) } : {}),
			runDirectory,
		},
		sources,
		timeline: [],
		lastSuccessfulDurableBoundary: null,
		submissions: [],
		permissions: [],
		failures: [],
		handoffFailures: [],
		investigation: [{ path: statePath, available: true, ...(timestamp ? { timestamp } : {}), reason: "authoritative workflow state" }],
	};
}

/** The machine renderer is intentionally a direct serialization of the report object. */
export function renderTriageRunJson(report: TriageRunReport): string {
	return JSON.stringify(report, null, 2);
}

/** A compact operator view; detailed fields remain available through --json. */
export function renderTriageRunReport(report: TriageRunReport): string {
	const lines = [
		`# Workflow triage · ${report.run.id}`,
		"",
		`- Workflow: ${report.run.workflow}`,
		`- Status: ${report.run.status}`,
		`- Run directory: ${report.run.runDirectory}`,
		`- Last successful durable boundary: none recorded`,
		"",
		"## Evidence",
		...report.sources.map((source) => `- ${source.kind}: ${source.available ? "available" : "unavailable"} — ${source.path}${source.timestamp ? ` (${source.timestamp})` : ""}`),
		"",
		"## Further investigation",
		...report.investigation.map((item) => `- ${item.path}${item.timestamp ? ` (${item.timestamp})` : ""} — ${item.reason}`),
	];
	return lines.join("\n");
}

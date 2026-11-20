import { createHash } from "node:crypto";
import type { FactoryStore, StoredOutcome } from "./store.js";

export interface OutcomeFilter {
	/** The coordinator-owned store; callers never supply artifact paths or logs. */
	store: FactoryStore;
	from: number;
	to: number;
	projectId?: string;
	/** Cross-project views require an explicit, bounded allow-list. */
	aggregateProjects?: readonly string[];
}

export interface OutcomeSummary {
	summaryId: string;
	workflow: string;
	revision: string;
	workloadClass: string;
	projectVisibilityScope:
		| { kind: "project"; projectId: string }
		| { kind: "aggregate"; projectIds: string[] };
	attemptCount: number;
	durations: { totalMs: number; averageMs: number; p95Ms: number };
	gateOutcomes: { passed: number; failed: number };
	escalations: number;
	failureReasons: Record<string, number>;
	outcomeIds: string[];
}

function fingerprint(value: unknown): string {
	return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function percentile95(values: number[]): number {
	if (!values.length) return 0;
	const sorted = [...values].sort((a, b) => a - b);
	return sorted[Math.ceil(sorted.length * 0.95) - 1] ?? 0;
}

/**
 * Return only grouped, coordinator-derived outcomes. This function never reads
 * artifacts, task requests, source context, credentials, or worker logs.
 */
export function summarizeOutcomes(filter: OutcomeFilter): OutcomeSummary[] {
	if (
		!Number.isSafeInteger(filter.from) ||
		!Number.isSafeInteger(filter.to) ||
		filter.from > filter.to
	)
		throw new Error("Invalid outcome window");
	const projects = filter.aggregateProjects
		? [...new Set(filter.aggregateProjects)]
		: filter.projectId
			? [filter.projectId]
			: [];
	if (
		!projects.length ||
		projects.some((project) => !/^[a-zA-Z0-9_-]{1,100}$/.test(project)) ||
		(filter.projectId && filter.aggregateProjects)
	)
		throw new Error(
			"Outcome review needs one project or an explicit aggregate",
		);
	const rows = filter.store
		.outcomes({ from: filter.from, to: filter.to })
		.filter((outcome) => projects.includes(outcome.projectId));
	const groups = new Map<string, StoredOutcome[]>();
	for (const row of rows) {
		const key = JSON.stringify([
			row.projectId,
			row.workflow,
			row.revision,
			row.workloadClass,
		]);
		const entries = groups.get(key) ?? [];
		entries.push(row);
		groups.set(key, entries);
	}
	return [...groups.values()]
		.map((entries): OutcomeSummary => {
			const [first] = entries;
			if (!first) throw new Error("Empty outcome group");
			const durations = entries.map((entry) => entry.durations.totalMs);
			const failureReasons: Record<string, number> = {};
			for (const entry of entries)
				for (const [reason, count] of Object.entries(entry.failureReasons))
					failureReasons[reason] = (failureReasons[reason] ?? 0) + count;
			const projectIds = [...new Set(entries.map((entry) => entry.projectId))];
			const total = durations.reduce((sum, value) => sum + value, 0);
			const outcomeIds = entries.map((entry) => entry.summaryId).sort();
			return {
				summaryId: `summary-${fingerprint({
					projectIds,
					workflow: first.workflow,
					revision: first.revision,
					workloadClass: first.workloadClass,
					outcomeIds,
				}).slice(0, 24)}`,
				workflow: first.workflow,
				revision: first.revision,
				workloadClass: first.workloadClass,
				projectVisibilityScope:
					projectIds.length === 1
						? { kind: "project", projectId: projectIds[0] ?? "" }
						: { kind: "aggregate", projectIds },
				attemptCount: entries.reduce(
					(sum, entry) => sum + entry.attemptCount,
					0,
				),
				durations: {
					totalMs: total,
					averageMs: Math.floor(total / entries.length),
					p95Ms: percentile95(durations),
				},
				gateOutcomes: entries.reduce(
					(sum, entry) => ({
						passed: sum.passed + entry.gateOutcomes.passed,
						failed: sum.failed + entry.gateOutcomes.failed,
					}),
					{ passed: 0, failed: 0 },
				),
				escalations: entries.reduce((sum, entry) => sum + entry.escalations, 0),
				failureReasons,
				outcomeIds,
			};
		})
		.sort((a, b) => a.summaryId.localeCompare(b.summaryId));
}

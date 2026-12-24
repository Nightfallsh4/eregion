import { AsyncLocalStorage } from "node:async_hooks";
import type { PhaseHandoff } from "./types.js";

/** Optional bridge supplied by the isolated ESF runtime, never by repository config. */
export type EsfWorkflowHooks = {
	agentEvent?: (
		role: string,
		phase: string,
		state: "started" | "finished",
		task?: string,
	) => Promise<void>;
	finalizeReview?: () => string;
	unchangedRepairBase?: string;
	recordReviewCheckpoint?: (
		plan: PhaseHandoff,
		build?: PhaseHandoff,
	) => Promise<void>;
	resumeReview?: { plan: PhaseHandoff; build?: PhaseHandoff };
	recordPairedCheckpoint?: (
		plan: PhaseHandoff,
		build?: PhaseHandoff,
		author?: PhaseHandoff,
	) => Promise<void>;
	resumePaired?: {
		plan: PhaseHandoff;
		build?: PhaseHandoff;
		author?: PhaseHandoff;
	};
	approvedDesign?: {
		previewDir: string;
		decisionPath: string;
		approvedAt: number;
	};
};

const hooks = new AsyncLocalStorage<EsfWorkflowHooks>();
export const esfWorkflow = () => hooks.getStore();
export function withEsfWorkflow<T>(
	input: EsfWorkflowHooks,
	run: () => Promise<T>,
): Promise<T> {
	return hooks.run(input, run);
}

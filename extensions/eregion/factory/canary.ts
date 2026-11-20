import { randomUUID } from "node:crypto";
import type {
	Canary,
	CanaryResult,
	DecisionRequest,
	JobId,
	LocalResourceState,
	RequestId,
} from "./contracts.js";
import type { FactoryStore } from "./store.js";

export interface CanaryActivation {
	projectId: string;
	taskId: string;
	resourceId: string;
	revision: string;
	knownGoodRevision: string;
	targetMetric: string;
	minimumSample: number;
	baseline: { passed: number; failed: number };
}
export interface CanaryServiceOptions {
	store: FactoryStore;
	operatorId: string;
	now?: () => number;
	approvalMs?: number;
}

/** Durable, project-scoped canary controller. It has no forge or worker capability. */
export class CanaryService {
	private readonly now: () => number;
	constructor(private readonly options: CanaryServiceOptions) {
		this.now = options.now ?? Date.now;
	}
	requestActivation(input: CanaryActivation): DecisionRequest {
		const task = this.options.store.getTask(input.taskId);
		if (
			!task ||
			task.projectId !== input.projectId ||
			task.improvement?.targetResource !== input.resourceId ||
			!["completed", "review-ready", "released"].includes(task.state)
		)
			throw new Error("Canary requires a completed linked improvement task");
		const now = this.now();
		return this.options.store.openDecision(
			{
				kind: "canary",
				requester: { id: "canary-controller", role: "coordinator" },
				assignee: this.options.operatorId,
				scope: { projectId: input.projectId, taskId: input.taskId },
				reason: "Approve this exact project-scoped factory resource canary",
				expiresAt: now + (this.options.approvalMs ?? 15 * 60_000),
				payload: { operation: "activate_factory_resource", ...input },
			},
			now,
		);
	}
	startApprovedCanary(requestId: RequestId): Canary {
		const request = this.options.store.getDecision(requestId);
		if (
			request?.kind !== "canary" ||
			request.payload.operation !== "activate_factory_resource" ||
			request.status !== "resolved" ||
			request.resolution?.actor.role !== "operator" ||
			request.resolution.actor.id !== this.options.operatorId ||
			request.resolution.decision.action !== "approve" ||
			this.now() >= request.expiresAt
		)
			throw new Error(
				"Canary requires a separate current operator activation approval",
			);
		const existing = this.options.store
			.canaries()
			.find((item) => item.requestId === requestId);
		if (existing) return existing;
		const { payload } = request;
		return this.options.store.saveCanary({
			canaryId: randomUUID(),
			requestId,
			projectId: request.scope.projectId,
			resourceId: payload.resourceId,
			revision: payload.revision,
			knownGoodRevision: payload.knownGoodRevision,
			targetMetric: payload.targetMetric,
			minimumSample: payload.minimumSample,
			baseline: payload.baseline,
			samples: { passed: 0, failed: 0 },
			state: "sampling",
			startedAt: this.now(),
		});
	}
	recordJobOutcome(
		canaryId: string,
		jobId: JobId,
		passed: boolean,
		durationMs: number,
	): CanaryResult {
		return this.options.store.recordLocalCanaryOutcome(
			canaryId,
			jobId,
			passed,
			durationMs,
		);
	}
	/** Return the activation/restoration applied atomically while recording the operator decision. */
	applyApprovedResourceDecision(
		requestId: RequestId,
	): Canary | LocalResourceState {
		const { store, operatorId } = this.options;
		const request = store.getDecision(requestId);
		if (
			!store.resourceDecision(requestId) ||
			request?.kind !== "canary" ||
			request.resolution?.actor.id !== operatorId ||
			request.resolution.actor.role !== "operator" ||
			request.resolution.decision.action !== "approve"
		)
			throw new Error("A verified local resource approval is required");
		const result =
			request.payload.operation === "activate_factory_resource"
				? store.canaries().find((canary) => canary.requestId === requestId)
				: store.localResource(
						request.scope.projectId,
						request.payload.resourceId,
					);
		if (!result) throw new Error("Resource approval has not been applied");
		return result;
	}
	recordOutcome(canaryId: string, passed: boolean): Canary {
		const canary = this.require(canaryId);
		if (canary.cohort)
			throw new Error("Local samples require a pinned terminal job");
		if (canary.state === "regressed" || canary.state === "stopped")
			throw new Error("Stopped canary cannot admit further outcomes");
		return this.options.store.saveCanary({
			...canary,
			samples: {
				passed: canary.samples.passed + Number(passed),
				failed: canary.samples.failed + Number(!passed),
			},
		});
	}
	evaluateCanary(canaryId: string, now: number): CanaryResult {
		const canary = this.require(canaryId);
		if (canary.cohort)
			return {
				canaryId,
				state: canary.state,
				samples: canary.samples,
				rollbackRevision:
					canary.state === "regressed" ? canary.knownGoodRevision : undefined,
			};
		const count = canary.samples.passed + canary.samples.failed;
		let state = canary.state;
		if (state === "sampling" || state === "inconclusive") {
			if (count < canary.minimumSample) state = "inconclusive";
			else if (canary.samples.failed > 0) state = "regressed";
			else state = "met";
		}
		const next =
			state === canary.state
				? canary
				: this.options.store.saveCanary({
						...canary,
						state,
						stoppedAt: state === "regressed" ? now : canary.stoppedAt,
					});
		return {
			canaryId,
			state: next.state,
			samples: next.samples,
			rollbackRevision:
				next.state === "regressed" ? next.knownGoodRevision : undefined,
		};
	}
	admits(canaryId: string): boolean {
		return (
			this.require(canaryId).state === "sampling" ||
			this.require(canaryId).state === "inconclusive"
		);
	}
	requestCanaryRollback(canaryId: string): DecisionRequest {
		const canary = this.require(canaryId);
		if (canary.state !== "regressed")
			throw new Error("Canary has not regressed");
		const now = this.now();
		return this.options.store.openDecision(
			{
				kind: "canary",
				requester: { id: "canary-controller", role: "coordinator" },
				assignee: this.options.operatorId,
				scope: {
					projectId: canary.projectId,
					taskId: `canary:${canary.resourceId}`,
				},
				reason:
					"Approve restoring the exact known-good factory resource revision",
				expiresAt: now + (this.options.approvalMs ?? 15 * 60_000),
				payload: {
					operation: "restore_factory_resource",
					resourceId: canary.resourceId,
					revision: canary.knownGoodRevision,
					knownGoodRevision: canary.knownGoodRevision,
					targetMetric: canary.targetMetric,
					minimumSample: canary.minimumSample,
					baseline: canary.baseline,
				},
			},
			now,
		);
	}
	private require(id: string): Canary {
		const canary = this.options.store.getCanary(id);
		if (!canary) throw new Error("Unknown canary");
		return canary;
	}
}
export const createCanaryService = (options: CanaryServiceOptions) =>
	new CanaryService(options);
export const startApprovedCanary = (
	service: CanaryService,
	requestId: RequestId,
) => service.startApprovedCanary(requestId);
export const evaluateCanary = (
	service: CanaryService,
	canaryId: string,
	now: number,
) => service.evaluateCanary(canaryId, now);
export const requestCanaryRollback = (
	service: CanaryService,
	canaryId: string,
) => service.requestCanaryRollback(canaryId);

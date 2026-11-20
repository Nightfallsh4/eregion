import { randomUUID } from "node:crypto";
import type { ReviewPacket, TaskId } from "./contracts.js";
import type { FactoryStore } from "./store.js";

export interface ReviewPacketServiceOptions {
	store: FactoryStore;
	now?: () => number;
}

export class ReviewPacketService {
	constructor(private readonly options: ReviewPacketServiceOptions) {}

	buildReviewPacket(taskId: TaskId): ReviewPacket | null {
		const task = this.options.store.getTask(taskId);
		const evidence = this.options.store.verification(taskId);
		if (!task?.repoPlan || !evidence || evidence.result !== "passed")
			return null;
		const planned = task.repoPlan.jobs.map((job) => job.repoId).sort();
		const actual = evidence.revisions.map((revision) => revision.repoId).sort();
		if (JSON.stringify(planned) !== JSON.stringify(actual)) return null;
		const prior = this.options.store.latestReviewPacket(taskId);
		if (!this.options.store.hasFreshVerificationForPacket(taskId))
			return prior && this.options.store.isCurrentReviewPacket(prior)
				? prior
				: null;
		const packet: ReviewPacket = {
			packetId: randomUUID(),
			version: (prior?.version ?? 0) + 1,
			taskId,
			candidateSet: evidence.revisions,
			childQualityResults: this.options.store
				.jobsForTask(taskId)
				.map((job) => ({
					repoId: job.key.repoId,
					state: job.state,
				})),
			acceptance: task.repoPlan.acceptance,
			evidence,
			linkedPrs: [],
			recipe: task.recipe,
			rolloutNotes: [
				task.recipe
					? "Local inspection only. No Git action is authorised."
					: "Release actions require a separately approved ordered scope.",
			],
			recoveryNotes: [
				task.recipe
					? "Changed candidates or recipe require fresh local evidence."
					: "Stop after any partial action and request a new recovery approval.",
			],
			createdAt: (this.options.now ?? Date.now)(),
		};
		return this.options.store.saveReviewPacket(packet);
	}
}

export function createReviewPacketService(
	options: ReviewPacketServiceOptions,
): ReviewPacketService {
	return new ReviewPacketService(options);
}

export function buildReviewPacket(
	service: ReviewPacketService,
	taskId: TaskId,
): ReviewPacket | null {
	return service.buildReviewPacket(taskId);
}

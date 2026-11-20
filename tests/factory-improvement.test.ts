import { expect } from "bun:test";
import assert from "node:assert/strict";
import { test } from "node:test";
import { join } from "node:path";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import {
	createImprovementService,
	type ImprovementReviewContext,
} from "../extensions/eregion/factory/improvement.js";
import { FactoryStore } from "../extensions/eregion/factory/store.js";
import type { FactoryWorkflowId } from "../extensions/eregion/factory/workflow-policy.js";

const day = 86_400_000;

function fixture(t: { after(fn: () => void): void }) {
	const dir = mkdtempSync(join(tmpdir(), "factory-improvement-"));
	const store = FactoryStore.open(join(dir, "state"));
	t.after(() => {
		store.close();
		rmSync(dir, { recursive: true, force: true });
	});
	let sequence = 0;
	const record = (
		status: "completed" | "failed",
		workflow: FactoryWorkflowId = "pbt-interactive",
		revision = "revision-a",
	) => {
		const jobId = `job-${sequence++}`;
		const key = {
			projectId: "pilot",
			taskId: `task-${jobId}`,
			repoId: "repo",
			jobId,
		};
		store.submitJob(
			key,
			"Improve fixture",
			{
				request: "customer-secret=do-not-leak",
				workflow,
				qualityProfile: {
					commands: { unit: "true" },
					required: ["unit"],
					timeoutMs: 1_000,
				},
			},
			revision,
			0,
		);
		const lease = store.reserveJob(key, 0);
		assert.ok(lease);
		store.recordJobOutcome(key, lease.version, { status }, day);
	};
	return { store, record };
}

function provider(contexts: ImprovementReviewContext[]) {
	const received: ImprovementReviewContext[] = [];
	return {
		received,
		provider: async (context: ImprovementReviewContext) => {
			received.push(context);
			return context.summaries.map((summary) => ({
				targetResource: "prompts/triage.md",
				observedPattern: `gate failure in ${summary.workflow}`,
				supportingSummaryIds: [summary.summaryId],
				predictedBenefit: "reduce failed runs",
				risk: "prompt changes can alter triage",
				measure: "completed-run rate",
				rollbackStrategy: "restore revision-a",
			}));
		},
	};
}

test("review_uses_only_authorised_redacted_summaries", async (t) => {
	const { store, record } = fixture(t);
	for (let index = 0; index < 10; index++) record("failed");
	const review = provider([]);
	const service = createImprovementService({
		store,
		provider: review.provider,
		allowedResources: new Map([["pilot", ["prompts/triage.md"]]]),
	});
	const proposals = await service.runImprovementReview(31 * day);
	expect(proposals).toHaveLength(1);
	expect(review.received).toHaveLength(1);
	const delivered = JSON.stringify(review.received[0]);
	expect(delivered).not.toContain("customer-secret");
	expect(delivered).not.toContain("do-not-leak");
	expect(delivered).not.toContain("credentials");
	expect(review.received[0]).toEqual({
		summaries: expect.any(Array),
		allowedResources: ["prompts/triage.md"],
		authorisedExcerpts: [],
	});
});

test("expired_raw_logs_do_not_break_review", async (t) => {
	const { store, record } = fixture(t);
	for (let index = 0; index < 10; index++) record("failed");
	const review = provider([]);
	const service = createImprovementService({
		store,
		provider: review.provider,
		allowedResources: new Map([["pilot", ["prompts/triage.md"]]]),
	});
	await expect(service.runImprovementReview(31 * day)).resolves.toHaveLength(1);
});

test("small_or_incomparable_cohort_is_labelled_inconclusive", async (t) => {
	const { store, record } = fixture(t);
	for (let index = 0; index < 2; index++)
		record("failed", "pbt-interactive", "revision-a");
	for (let index = 0; index < 10; index++)
		record("completed", "pbt-simple", "revision-b");
	const review = provider([]);
	const service = createImprovementService({
		store,
		provider: review.provider,
		allowedResources: new Map([["pilot", ["prompts/triage.md"]]]),
	});
	const proposals = await service.runImprovementReview(31 * day);
	expect(proposals).toHaveLength(1);
	expect(proposals[0]?.baseline).toMatchObject({
		count: 2,
		conclusion: "inconclusive",
	});
});

test("unchanged_observation_does_not_duplicate_proposal", async (t) => {
	const { store, record } = fixture(t);
	for (let index = 0; index < 10; index++) record("failed");
	const review = provider([]);
	const service = createImprovementService({
		store,
		provider: review.provider,
		allowedResources: new Map([["pilot", ["prompts/triage.md"]]]),
	});
	const first = await service.runImprovementReview(31 * day);
	const second = await service.runImprovementReview(31 * day);
	expect(first).toHaveLength(1);
	expect(second).toEqual([]);
	expect(store.improvementProposals()).toHaveLength(1);
});

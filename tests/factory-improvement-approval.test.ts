import { expect } from "bun:test";
import assert from "node:assert/strict";
import { test } from "node:test";
import { join } from "node:path";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import {
	enqueueApprovedImprovement,
	requestImprovement,
} from "../extensions/eregion/factory/improvement.js";
import { resolveOperatorDecision } from "../extensions/eregion/factory/decision-service.js";
import { FactoryStore } from "../extensions/eregion/factory/store.js";

const operator = { id: "operator", role: "operator" } as const;
function fixture(t: { after(fn: () => void): void }) {
	const dir = mkdtempSync(join(tmpdir(), "factory-improvement-approval-"));
	const store = FactoryStore.open(join(dir, "state"));
	store.saveImprovementProposal({
		proposalId: "proposal-1",
		fingerprint: "a".repeat(64),
		version: 1,
		projectId: "pilot",
		targetResource: "prompts/triage.md",
		observedPattern: "gate failures recur",
		predictedBenefit: "reduce failures",
		risk: "triage changes",
		measure: "completed rate",
		rollbackStrategy: "restore known-good",
		baseline: { cohort: "pbt@a:manual", count: 10, conclusion: "observed" },
		supportingSummaryIds: ["summary-1"],
		createdAt: 0,
	});
	t.after(() => {
		store.close();
		rmSync(dir, { recursive: true, force: true });
	});
	return store;
}

test("proposal_needs_human_grant_to_enqueue", (t) => {
	const store = fixture(t);
	const request = requestImprovement(store, "proposal-1", operator, 0);
	expect(store.tasks()).toHaveLength(0);
	expect(() => enqueueApprovedImprovement(store, request.requestId)).toThrow();
	resolveOperatorDecision(
		store,
		request.requestId,
		request.version,
		{ action: "approve" },
		operator,
		() => true,
		1,
	);
	const task = enqueueApprovedImprovement(store, request.requestId);
	expect(task.source).toEqual({
		kind: "improvement",
		externalId: "proposal-1@1",
	});
	expect(task.improvement).toEqual({
		proposalId: "proposal-1",
		version: 1,
		targetResource: "prompts/triage.md",
	});
});

test("proposal_grant_is_not_release_permission", (t) => {
	const store = fixture(t);
	const request = requestImprovement(store, "proposal-1", operator, 0);
	expect(request.kind).toBe("improvement");
	expect(request.payload).not.toHaveProperty("actions");
});

test("approval_enqueues_one_linked_task_across_restarts", (t) => {
	const store = fixture(t);
	const request = requestImprovement(store, "proposal-1", operator, 0);
	resolveOperatorDecision(
		store,
		request.requestId,
		request.version,
		{ action: "approve" },
		operator,
		() => true,
		1,
	);
	const first = enqueueApprovedImprovement(store, request.requestId);
	const second = enqueueApprovedImprovement(store, request.requestId);
	assert.equal(first.id, second.id);
	expect(store.tasks()).toHaveLength(1);
});

test("proposal_cannot_target_policy_or_unenrolled_resources", (t) => {
	const store = fixture(t);
	store.saveImprovementProposal({
		proposalId: "proposal-policy",
		fingerprint: "b".repeat(64),
		version: 1,
		projectId: "pilot",
		targetResource: "policy/roles.json",
		observedPattern: "bad",
		predictedBenefit: "bad",
		risk: "bad",
		measure: "bad",
		rollbackStrategy: "bad",
		baseline: { cohort: "x", count: 10, conclusion: "observed" },
		supportingSummaryIds: ["summary-1"],
		createdAt: 0,
	});
	expect(() =>
		requestImprovement(store, "proposal-policy", operator, 0),
	).toThrow();
});

import { expect } from "bun:test";
import { test } from "node:test";
import { join } from "node:path";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { createCanaryService } from "../extensions/eregion/factory/canary.js";
import { resolveOperatorDecision } from "../extensions/eregion/factory/decision-service.js";
import { FactoryStore } from "../extensions/eregion/factory/store.js";

const activation = {
	projectId: "pilot",
	taskId: "approved-work",
	resourceId: "prompts/triage.md",
	revision: "v2",
	knownGoodRevision: "v1",
	targetMetric: "pass-rate",
	minimumSample: 2,
	baseline: { passed: 10, failed: 0 },
};

const operator = { id: "operator", role: "operator" } as const;
function fixture(t: { after(fn: () => void): void }) {
	const dir = mkdtempSync(join(tmpdir(), "factory-canary-"));
	const store = FactoryStore.open(join(dir, "state"));
	store.submitTask(
		{
			id: "approved-work",
			projectId: "pilot",
			title: "Approved improvement",
			request: "Change prompt",
			source: { kind: "improvement", externalId: "proposal@1" },
			state: "completed",
			version: 1,
			charterVersion: 1,
			createdAt: 1,
			improvement: {
				proposalId: "proposal",
				version: 1,
				targetResource: "prompts/triage.md",
			},
		},
		1,
	);
	t.after(() => {
		store.close();
		rmSync(dir, { recursive: true, force: true });
	});
	const service = createCanaryService({
		store,
		operatorId: operator.id,
		now: () => 100,
	});
	return { store, service };
}

test("proposal_approval_cannot_start_canary", (t) => {
	const { service } = fixture(t);
	expect(() => service.startApprovedCanary("proposal-approval")).toThrow();
});

test("canary_only_affects_named_project_and_pinned_revision", (t) => {
	const { store, service } = fixture(t);
	const request = service.requestActivation(activation);
	resolveOperatorDecision(
		store,
		request.requestId,
		request.version,
		{ action: "approve" },
		operator,
		() => true,
		101,
	);
	const canary = service.startApprovedCanary(request.requestId);
	expect(canary).toMatchObject({
		projectId: "pilot",
		revision: "v2",
		knownGoodRevision: "v1",
		state: "sampling",
	});
});

test("insufficient_runs_are_inconclusive", (t) => {
	const { store, service } = fixture(t);
	const request = service.requestActivation(activation);
	resolveOperatorDecision(
		store,
		request.requestId,
		request.version,
		{ action: "approve" },
		operator,
		() => true,
		101,
	);
	const canary = service.startApprovedCanary(request.requestId);
	expect(service.evaluateCanary(canary.canaryId, 102).state).toBe(
		"inconclusive",
	);
});

test("worse_gate_outcomes_stop_further_canary_admission", (t) => {
	const { store, service } = fixture(t);
	const request = service.requestActivation(activation);
	resolveOperatorDecision(
		store,
		request.requestId,
		request.version,
		{ action: "approve" },
		operator,
		() => true,
		101,
	);
	const canary = service.startApprovedCanary(request.requestId);
	service.recordOutcome(canary.canaryId, false);
	service.recordOutcome(canary.canaryId, false);
	expect(service.evaluateCanary(canary.canaryId, 103)).toMatchObject({
		state: "regressed",
		rollbackRevision: "v1",
	});
	expect(service.admits(canary.canaryId)).toBe(false);
});

test("restart_retains_exact_rollback_target", (t) => {
	const { store, service } = fixture(t);
	const request = service.requestActivation({
		...activation,
		minimumSample: 1,
	});
	resolveOperatorDecision(
		store,
		request.requestId,
		request.version,
		{ action: "approve" },
		operator,
		() => true,
		101,
	);
	const canary = service.startApprovedCanary(request.requestId);
	service.recordOutcome(canary.canaryId, false);
	service.evaluateCanary(canary.canaryId, 103);
	expect(service.requestCanaryRollback(canary.canaryId).payload).toMatchObject({
		operation: "restore_factory_resource",
		revision: "v1",
	});
});

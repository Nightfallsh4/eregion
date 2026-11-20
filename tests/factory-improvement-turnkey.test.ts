import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
	comparableResourceCohort,
	FactoryStore,
} from "../extensions/eregion/factory/store.js";
import { createCanaryService } from "../extensions/eregion/factory/canary.js";
import { requestImprovement } from "../extensions/eregion/factory/improvement.js";
import {
	buildPlanTask,
	withFactoryPlannerGuidance,
} from "../extensions/eregion/one-for-all/prompts.js";
import {
	validatePlannerGuidance,
	validateResourcePatch,
	FACTORY_PLANNER_GUIDANCE,
} from "../extensions/eregion/factory/resource-overlays.js";

const operator = { role: "operator", id: "owner" } as const;
const config = {
	qualityProfile: {
		required: ["unit"],
		commands: { unit: "true" },
		timeoutMs: 1000,
	},
	request: "Run a fixture",
	workflow: "pbt-simple" as const,
};
function testStore(run: (store: FactoryStore) => void) {
	const dir = mkdtempSync(join(tmpdir(), "factory-local-canary-"));
	const store = FactoryStore.open(join(dir, "state"));
	try {
		run(store);
	} finally {
		store.close();
		rmSync(dir, { recursive: true, force: true });
	}
}

test("approve_proposal_enqueues_once_but_does_not_activate; unsupported_resource_is_manual_only", () =>
	testStore((store) => {
		store.saveImprovementProposal({
			proposalId: "proposal",
			fingerprint: "a".repeat(64),
			projectId: "owner-project",
			targetResource: "workflows/other.md",
			observedPattern: "Repeated failures",
			predictedBenefit: "Fewer reruns",
			risk: "Other effects",
			measure: "gate pass rate",
			rollbackStrategy: "known good",
			baseline: { cohort: "cohort", count: 10, conclusion: "observed" },
			supportingSummaryIds: ["summary"],
			createdAt: 10,
			version: 1,
		});
		const request = requestImprovement(store, "proposal", operator, 20);
		expect(requestImprovement(store, "proposal", operator, 20).requestId).toBe(
			request.requestId,
		);
		for (let i = 0; i < 2; i++)
			store.resolveDecision(
				{
					requestId: request.requestId,
					version: request.version,
					scope: request.scope,
					decision: { action: "approve" },
				},
				operator,
				21,
			);
		expect(store.tasks()).toHaveLength(1);
		expect(store.canaries()).toHaveLength(0);
		expect(store.localResourceStates()).toEqual([]);
	}));

test("verified_candidate_cannot_change_other_files_or_permissions", () => {
	expect(() =>
		validateResourcePatch(
			FACTORY_PLANNER_GUIDANCE,
			[FACTORY_PLANNER_GUIDANCE, ".pi/settings.json"],
			0o100644,
		),
	).toThrow();
	expect(() =>
		validateResourcePatch(
			FACTORY_PLANNER_GUIDANCE,
			[FACTORY_PLANNER_GUIDANCE],
			0o100755,
		),
	).toThrow();
	expect(() =>
		validateResourcePatch(
			FACTORY_PLANNER_GUIDANCE,
			[FACTORY_PLANNER_GUIDANCE],
			0o120000,
		),
	).toThrow();
	expect(() => validatePlannerGuidance("\0bad")).toThrow();
	expect(() =>
		validateResourcePatch(
			FACTORY_PLANNER_GUIDANCE,
			[FACTORY_PLANNER_GUIDANCE],
			0o100644,
		),
	).not.toThrow();
});

test("approved_overlay_reaches_only_named_project_and_is_pinned_on_resume", () =>
	testStore((store) => {
		const knownGood = {
			targetProjectId: "pilot",
			resourceId: FACTORY_PLANNER_GUIDANCE,
			revision: "a".repeat(40),
			digest: "b".repeat(64),
		};
		store.initialiseLocalResource({
			ownerProjectId: "owner-project",
			ownerRepoId: "repo",
			knownGood,
			active: knownGood,
		});
		const key = {
			projectId: "pilot",
			repoId: "app",
			taskId: "first",
			jobId: "first",
		};
		store.submitJob(key, "Test pinned resource", config, "fixture", 10);
		const lease = store.reserveJob(
			key,
			15,
			undefined,
			2,
			FACTORY_PLANNER_GUIDANCE,
		);
		expect(lease).not.toBeNull();
		expect(store.getJob(key)?.options?.resourceOverlay).toEqual(knownGood);
		const other = {
			...key,
			projectId: "other",
			taskId: "other",
			jobId: "other",
		};
		store.submitJob(other, "Other project", config, "fixture", 10);
		store.reserveJob(other, 15, undefined, 2);
		expect(store.getJob(other)?.options?.resourceOverlay).toBeUndefined();
		const task = "Task instructions";
		expect(withFactoryPlannerGuidance(task, undefined)).toBe(task);
		expect(withFactoryPlannerGuidance(task, "Pilot note")).toContain(
			"Pilot note",
		);
		expect(
			buildPlanTask(
				task,
				{ builderPlanPath: "builder.md", testerPlanPath: "tester.md" },
				[],
				false,
			),
		).not.toContain("Pilot note");
	}));

test("reopened_store_counts_a_terminal_job_once_and_promotion_requires_a_separate_grant", () =>
	testStore((store) => {
		const enrollment = {
			ownerProjectId: "owner-project",
			targetProjectId: "pilot",
			resourceId: FACTORY_PLANNER_GUIDANCE,
			minimumSample: 10,
		};
		const knownGood = {
			targetProjectId: enrollment.targetProjectId,
			resourceId: enrollment.resourceId,
			revision: "a".repeat(40),
			digest: "b".repeat(64),
		};
		const candidate = {
			...knownGood,
			revision: "c".repeat(40),
			digest: "d".repeat(64),
		};
		const canaryId = "fixture-canary";
		const resource = store.initialiseLocalResource({
			ownerProjectId: enrollment.ownerProjectId,
			ownerRepoId: "factory",
			knownGood,
			active: candidate,
			canaryId,
		});
		const keyFor = (i: number) => ({
			projectId: "pilot",
			repoId: "app",
			taskId: `task-${i}`,
			jobId: `job-${i}`,
		});
		const first = store.submitJob(keyFor(0), "Fixture", config, "fixture", 10);
		store.saveCanary({
			canaryId,
			requestId: "fixture-activation",
			projectId: "pilot",
			resourceId: enrollment.resourceId,
			revision: candidate.revision,
			digest: candidate.digest,
			knownGoodRevision: knownGood.revision,
			targetMetric: "required-quality pass rate",
			minimumSample: 10,
			baseline: { passed: 10, failed: 0 },
			cohort: comparableResourceCohort(first, undefined),
			samples: { passed: 0, failed: 0 },
			state: "sampling",
			startedAt: 10,
		});
		for (let i = 0; i < 10; i++) {
			const key = keyFor(i);
			if (i > 0) store.submitJob(key, "Fixture", config, "fixture", 10);
			const lease = store.reserveJob(
				key,
				20,
				undefined,
				2,
				enrollment.resourceId,
			);
			if (!lease) throw new Error("Fixture could not schedule a canary job");
			store.reconcileJob(
				key,
				lease.version,
				"dead",
				{ status: "completed" },
				40,
			);
			if (i === 0) {
				const reopened = FactoryStore.open(store.stateDir);
				try {
					const service = createCanaryService({
						store: reopened,
						operatorId: operator.id,
					});
					expect(
						service.recordJobOutcome(canaryId, key.jobId, true, 20),
					).toMatchObject({
						state: "inconclusive",
						samples: { passed: 1, failed: 0 },
					});
				} finally {
					reopened.close();
				}
			}
		}
		expect(store.getCanary(canaryId)).toMatchObject({
			state: "met",
			samples: { passed: 10, failed: 0 },
			medianDurationMs: 20,
		});
		const approval = store.openResourceDecision(
			enrollment,
			resource,
			operator.id,
			50,
		);
		expect(approval.payload).toMatchObject({
			operation: "promote_factory_resource",
			revision: candidate.revision,
		});
		expect(
			store.localResource("pilot", enrollment.resourceId)?.knownGood,
		).toEqual(knownGood);
		const input = {
			requestId: approval.requestId,
			version: approval.version,
			scope: approval.scope,
			decision: { action: "approve" as const },
		};
		expect(() => store.resolveDecision(input, operator, 51)).toThrow();
		store.resolveVerifiedResourceDecision(input, operator, 51);
		const canaries = createCanaryService({ store, operatorId: operator.id });
		expect(
			canaries.applyApprovedResourceDecision(approval.requestId),
		).toMatchObject({ knownGood: candidate, active: candidate });
	}));

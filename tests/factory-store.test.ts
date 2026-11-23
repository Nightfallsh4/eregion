import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FactoryStore } from "../extensions/eregion/factory/store.js";
import type {
	DecisionInput,
	DecisionResolution,
	RepoRunKey,
} from "../extensions/eregion/factory/contracts.js";

const dirs: string[] = [];
const stores: FactoryStore[] = [];
const key: RepoRunKey = {
	projectId: "project",
	taskId: "task",
	repoId: "repo",
	jobId: "job",
};
const other = { ...key, taskId: "second", jobId: "other" };
const operator = { id: "owner", role: "operator" } as const;
const request: DecisionInput = {
	scope: key,
	requester: { id: "factory", role: "coordinator" },
	assignee: "owner",
	reason: "Need a choice",
	kind: "clarification",
	payload: { questions: [{ id: "q1", text: "Which one?" }] },
	checkpointId: "checkpoint",
	expiresAt: 500,
};

function db(dir = mkdtempSync(join(tmpdir(), "factory-store-"))) {
	if (!dirs.includes(dir)) dirs.push(dir);
	const store = FactoryStore.open(dir);
	stores.push(store);
	return store;
}

afterEach(() => {
	for (const store of stores.splice(0)) store.close();
	for (const dir of dirs.splice(0))
		rmSync(dir, { recursive: true, force: true });
});

test("schema-26 state migrates without losing existing decisions", () => {
	const first = db();
	const decision = first.openDecision(request);
	const raw = new Database(join(first.stateDir, "factory.sqlite"));
	try {
		raw.exec(
			"DROP INDEX hosted_phase_active_role; DROP TABLE hosted_phases; PRAGMA user_version=26;",
		);
	} finally {
		raw.close();
	}
	const reopened = db(first.stateDir);
	expect(reopened.schemaVersion()).toBe(27);
	expect(reopened.openDecision(request).requestId).toBe(decision.requestId);
});

test("hosted phase leases survive restart and fence uncertain exits without replay", () => {
	const first = db();
	first.submitJob(
		key,
		"hosted",
		{
			request: "fixture",
			qualityProfile: {
				required: ["unit"],
				commands: { unit: "true" },
				timeoutMs: 1000,
			},
			agentProfiles: {
				protocol: 1,
				workflow: "b",
				profiles: {
					builder: {
						agentId: "builder",
						revision: 2,
						policyVersion: 1,
						digest: "digest",
						systemPrompt: "fixture",
						skills: [],
						tools: [],
						hosted: {
							transport: "pi-broker",
							model: "fixture/model",
							budget: {
								maxTurns: 1,
								maxPhaseMs: 1000,
								maxInputTokens: 1000,
								maxOutputTokens: 100,
								maxConcurrentTurns: 1,
							},
							budgetRevision: 1,
						},
					},
				},
			},
		},
		"fixture",
		1,
	);
	const job = first.reserveJob(key, 100);
	assert.ok(job);
	const phase = {
		key,
		runId: job.runId,
		attempt: job.version,
		phaseId: "build-1",
		role: "builder" as const,
		profileRevision: 2,
		budgetRevision: 1,
		policyRevision: 1,
	};
	expect(() =>
		first.reserveHostedPhase({ ...phase, profileRevision: 3 }),
	).toThrow();
	expect(() =>
		first.reserveHostedPhase({ ...phase, budgetRevision: 2 }),
	).toThrow();
	expect(() =>
		first.reserveHostedPhase({ ...phase, policyRevision: 2 }),
	).toThrow();
	expect(() =>
		first.reserveHostedPhase({
			...phase,
			key: { ...key, secret: "fixture-secret" } as RepoRunKey,
		}),
	).toThrow();
	expect(() =>
		first.reserveHostedPhase({
			...phase,
			secret: "fixture-secret",
		} as typeof phase),
	).toThrow();
	const lease = first.reserveHostedPhase(phase);
	expect(first.reserveHostedPhase(phase)).toEqual(lease);
	expect(() => first.reserveHostedPhase(phase, { requireNew: true })).toThrow();
	const reopened = db(first.stateDir);
	expect(reopened.hostedPhase(lease.id)).toEqual(lease);
	expect(() =>
		reopened.reserveHostedPhase({ ...phase, phaseId: "build-2" }),
	).toThrow();
	const containerId = "a".repeat(64);
	reopened.bindHostedPhaseContainer(lease.id, containerId);
	expect(first.hostedPhase(lease.id)).toMatchObject({
		containerId,
		state: "reserved",
	});
	expect(() =>
		reopened.bindHostedPhaseContainer(lease.id, "b".repeat(64)),
	).toThrow();
	const process = { pid: 123, bootId: "fixture", startTime: "456" };
	expect(() =>
		reopened.startHostedPhase(lease.id, process, "b".repeat(64)),
	).toThrow();
	reopened.startHostedPhase(lease.id, process, containerId);
	reopened.fenceHostedPhase(lease.id);
	expect(reopened.hostedPhase(lease.id)?.state).toBe("fenced");
	const raw = new Database(join(first.stateDir, "factory.sqlite"));
	try {
		raw.run("UPDATE jobs SET body=json_set(body,'$.version',2) WHERE id=?", [
			key.jobId,
		]);
	} finally {
		raw.close();
	}
	expect(() =>
		reopened.reserveHostedPhase({ ...phase, attempt: 2, phaseId: "retry" }),
	).toThrow();
	expect(() =>
		reopened.reserveHostedPhase({ ...phase, phaseId: "build-2" }),
	).toThrow();
	expect(() => reopened.finishHostedPhase(lease.id, false)).toThrow();
	reopened.finishHostedPhase(lease.id, true);
	expect(reopened.hostedPhase(lease.id)?.state).toBe("finished");
	expect(
		reopened.reserveHostedPhase({ ...phase, attempt: 2, phaseId: "build-2" })
			.state,
	).toBe("reserved");
	expect(JSON.stringify(reopened.hostedPhase(lease.id))).not.toContain(
		"socket",
	);
});

test("duplicate_job_reservation", () => {
	const first = db();
	const second = db(first.stateDir);
	expect(first.reserveJob(key, 100)?.key).toEqual(key);
	expect(second.reserveJob(key, 100)).toBeNull();
	expect(second.reserveJob(other, 100)).toBeNull();
});

test("live_or_uncertain_orphan_is_not_reclaimed", () => {
	const first = db();
	const lease = first.reserveJob(key, 100);
	assert.ok(lease);
	const second = db(first.stateDir);
	expect(second.reconcileJob(key, lease.version, "live", null)).toBe(false);
	expect(second.reconcileJob(key, lease.version, "unknown", null)).toBe(false);
	expect(second.reserveJob(key, 10 ** 12)).toBeNull();
	expect(second.reconcileJob(key, lease.version, "dead", null)).toBe(true);
	expect(second.getJob(key)?.state).toBe("blocked");
	expect(second.reserveJob(key, 10 ** 12)).toBeNull();
});

test("reopened_db_preserves_decisions", () => {
	const first = db();
	const requestId = first.openDecision(request).requestId;
	const second = db(first.stateDir);
	expect(second.openDecision(request)).toMatchObject({
		requestId,
		status: "pending",
		version: 1,
	});
	expect(second.eventsAfter(0, 20).map((e) => e.type)).toEqual([
		"decision.opened",
	]);
});

test("wrong_scope_or_version_cannot_resolve", () => {
	const store = db();
	const { requestId } = store.openDecision(request);
	const input: DecisionResolution = {
		requestId,
		scope: key,
		version: 1,
		decision: { action: "answer", answers: { q1: "Option A" } },
	};
	expect(() =>
		store.resolveDecision({ ...input, scope: other }, operator, 100),
	).toThrow();
	expect(() =>
		store.resolveDecision({ ...input, version: 2 }, operator, 100),
	).toThrow();
	expect(() =>
		store.resolveDecision(input, { ...operator, id: "stranger" }, 100),
	).toThrow();
	expect(() => store.resolveDecision(input, operator, 500)).toThrow();
	expect(() =>
		store.resolveDecision(
			{ ...input, decision: { action: "approve" } },
			operator,
			100,
		),
	).toThrow();
	expect(() =>
		store.resolveDecision(
			{ ...input, decision: { action: "answer", answers: { q2: "Option B" } } },
			operator,
			100,
		),
	).toThrow();
	expect(store.resolveDecision(input, operator, 100)).toMatchObject({
		status: "resolved",
		version: 2,
	});
	expect(store.resolveDecision(input, operator, 101)).toMatchObject({
		status: "resolved",
		version: 2,
	});
	expect(
		store.eventsAfter(0, 20).filter((e) => e.type === "decision.resolved"),
	).toHaveLength(1);
});

test("terminal_outcome_updates_state_and_event_atomically", () => {
	const store = db();
	const lease = store.reserveJob(key, 10);
	assert.ok(lease);
	expect(() =>
		store.recordJobOutcome(key, lease.version - 1, { status: "completed" }),
	).toThrow();
	expect(db(store.stateDir).getJob(key)?.state).toBe("running");
	expect(store.eventsAfter(0, 20).map((e) => e.type)).toEqual(["job.reserved"]);
	store.recordJobOutcome(key, lease.version, { status: "completed" });
	const reopened = db(store.stateDir);
	expect(reopened.getJob(key)?.state).toBe("completed");
	expect(reopened.eventsAfter(1, 20)).toEqual([
		expect.objectContaining({ cursor: 2, scope: key, type: "job.completed" }),
	]);
});

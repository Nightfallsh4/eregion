import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ReleaseManifest } from "../extensions/eregion/factory/contracts.js";
import { FactoryMaintenance } from "../extensions/eregion/factory/maintenance.js";
import { FactoryStore } from "../extensions/eregion/factory/store.js";
import {
	UpdateJournal,
	type UpdateReceipt,
} from "../extensions/eregion/factory/update-journal.js";
import {
	FactoryUpdater,
	type UpdateHost,
} from "../extensions/eregion/factory/update-switch.js";

export const manifest: ReleaseManifest = {
	releaseId: "installed",
	baseReleaseId: "original",
	coordinatorPackageDigest: "1".repeat(64),
	localSourceCommit: "a".repeat(40),
	localSourceTree: "b".repeat(40),
	schema: { minimum: 1, maximum: 99 },
	checkpointCompatibility: "v1",
	invocationCompatibility: "v1",
	workerImageIds: ["worker"],
};
export const owner = { id: "owner", role: "operator" } as const;
const checkpoint = {
	location: "checkpoint.sqlite",
	digest: "3".repeat(64),
	workDigest: "4".repeat(64),
};

async function fixture(run: (f: ReturnType<typeof setup>) => Promise<void>) {
	const f = setup();
	try {
		await run(f);
	} finally {
		f.store.close();
		rmSync(f.root, { recursive: true, force: true });
	}
}
function setup() {
	const root = mkdtempSync(join(tmpdir(), "factory-updater-"));
	const store = FactoryStore.open(join(root, "state"));
	const maintenance = new FactoryMaintenance(store);
	const journal = new UpdateJournal(root);
	const receipt: UpdateReceipt = {
		intent: {
			intentId: "operation",
			requestId: "request",
			candidateId: "candidate",
			targetInstallationId: "factory",
			artifactDigest: "2".repeat(64),
			baseReleaseId: "installed",
			status: "queued",
			createdAt: 100,
		},
		previous: { manifest, stateId: "old-state", configId: "stable-config" },
		candidate: {
			...manifest,
			releaseId: "candidate",
			baseReleaseId: "installed",
			coordinatorPackageDigest: "2".repeat(64),
			localSourceCommit: "c".repeat(40),
		},
		evidence: {
			projectId: "eregion",
			taskId: "task",
			title: "Fix dashboard",
			packetId: "packet",
			approver: owner,
		},
	};
	let selection = receipt.previous;
	const staged = {
		...selection,
		stateId: "new-state",
		manifest: receipt.candidate,
	};
	let clock = 100;
	const host: UpdateHost = {
		selection: async () => selection,
		validate: async () => true,
		requestDrain: async (operation) => maintenance.requestDrain(operation),
		freeze: async (operation) => maintenance.freeze(operation),
		stopWriter: async () => {
			expect(maintenance.mode).toBe("frozen");
		},
		capture: async () => checkpoint,
		stage: async () => staged,
		probation: async () => ({
			manifest: staged.manifest,
			schema: store.schemaVersion(),
			integrity: true,
			recoveryPaths: true,
			fenced: true,
			workDigest: checkpoint.workDigest,
		}),
		stopProbation: async () => {},
		select: async (expected, next) => {
			expect(selection).toEqual(expected);
			selection = next;
		},
		resume: async (selected, operation) => {
			expect(selection).toEqual(selected);
			if (maintenance.mode !== "normal") maintenance.resume(operation);
		},
	};
	const updater = new FactoryUpdater(journal, host, {
		drainMs: 8,
		pollMs: 1,
		now: () => clock++,
	});
	return { root, store, journal, receipt, updater, maintenance, host, staged };
}

test("active_or_uncertain_work_blocks_restart_but_pending_review_does_not", () =>
	fixture(async ({ store, maintenance, updater, receipt }) => {
		store.openDecision(
			{
				kind: "clarification",
				payload: { questions: [{ id: "q", text: "Pick one" }] },
				scope: { projectId: "other", taskId: "parked" },
				requester: { id: "factory", role: "coordinator" },
				assignee: owner.id,
				reason: "Parked",
				expiresAt: 500,
			},
			100,
		);
		maintenance.track("worker:unconfirmed", "uncertain");
		await updater.accept(receipt);
		expect((await updater.tick(receipt.intent.intentId)).status).toBe(
			"deferred",
		);
		maintenance.settle("worker:unconfirmed");
		expect((await updater.tick(receipt.intent.intentId)).status).toBe(
			"installed",
		);
		expect(store.decisions()[0]?.status).toBe("pending");
	}));
test("migration_or_startup_failure_restores_compatible_state", () =>
	fixture(async ({ host, updater, receipt, maintenance }) => {
		await updater.accept(receipt);
		host.stage = async () => {
			throw new Error("Injected migration failure");
		};
		const row = await updater.tick(receipt.intent.intentId);
		expect(row.status).toBe("rolled-back");
		expect(await host.selection()).toEqual(receipt.previous);
		expect(maintenance.mode).toBe("normal");
	}));
test("probation_fences_all_external_writes", () =>
	fixture(async ({ host, updater, receipt, maintenance, journal }) => {
		const probe = host.probation;
		host.probation = async (...args) => {
			for (const participant of [
				"ingress",
				"dashboard",
				"cli",
				"scheduler",
				"broker",
			])
				await expect(
					maintenance.mutate(participant, () => undefined),
				).rejects.toThrow(/frozen/);
			return probe(...args);
		};
		const resume = host.resume;
		host.resume = async (...args) => {
			expect(journal.read(receipt.intent.intentId)?.status).toBe("installed");
			return resume(...args);
		};
		await updater.accept(receipt);
		expect((await updater.tick(receipt.intent.intentId)).status).toBe(
			"installed",
		);
	}));
test("crash_between_switch_steps_recovers_deterministically", () =>
	fixture(async ({ journal, receipt, maintenance, host, staged, root }) => {
		const id = receipt.intent.intentId;
		const queued = journal.queue(receipt, 100);
		const draining = journal.advance(queued, "draining", 101);
		maintenance.freeze(id);
		const switching = journal.advance(draining, "switching", 102, {
			checkpoint,
		});
		const checking = journal.advance(switching, "checking", 103, {
			selection: staged,
		});
		await host.select(receipt.previous, staged);
		const restarted = new FactoryUpdater(new UpdateJournal(root), host);
		const result = await restarted.tick(id);
		expect(result.status).toBe("rolled-back");
		expect(result.step).toBeGreaterThan(checking.step);
		expect(await host.selection()).toEqual(receipt.previous);
		expect(await restarted.tick(id)).toEqual(result);
	}));
test("drain_timeout_reopens_old_admissions", () =>
	fixture(async ({ maintenance, updater, receipt, host }) => {
		const finish = maintenance.begin("existing-mutation");
		await updater.accept(receipt);
		const row = await updater.tick(receipt.intent.intentId);
		finish();
		expect(row.status).toBe("deferred");
		expect(row.blocker).toContain("existing-mutation");
		expect(maintenance.admit("new-mutation").mode).toBe("normal");
		expect(await host.selection()).toEqual(receipt.previous);
	}));
test("revoked_authority_during_drain_reopens_admissions_and_cannot_retry", () =>
	fixture(async ({ host, updater, receipt, maintenance }) => {
		host.validate = async () => maintenance.mode === "normal";
		await updater.accept(receipt);
		const row = await updater.tick(receipt.intent.intentId);
		expect(row).toMatchObject({ status: "blocked", resumed: true });
		expect(maintenance.mode).toBe("normal");
		expect(await updater.tick(receipt.intent.intentId)).toEqual(row);
	}));

test("update_history_survives_failed_candidate_and_restarts", () =>
	fixture(async ({ host, staged, updater, receipt, root, journal }) => {
		host.probation = async () => {
			throw new Error("Injected startup failure");
		};
		await updater.accept(receipt);
		await updater.tick(receipt.intent.intentId);
		const history = new UpdateJournal(root).list();
		expect(history[0]).toMatchObject({
			status: "rolled-back",
			evidence: receipt.evidence,
			checkpoint,
		});
		await host.select(receipt.previous, staged);
		const obsolete = {
			...receipt,
			intent: { ...receipt.intent, intentId: "obsolete" },
		};
		await expect(updater.accept(obsolete)).rejects.toThrow(/stale/i);
		expect(journal.list()).toEqual(history);
	}));

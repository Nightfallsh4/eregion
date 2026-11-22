import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	applyStagedServiceSettings,
	FactoryMaintenance,
	MutationWithheldError,
} from "../extensions/eregion/factory/maintenance.js";
import { FactoryStore } from "../extensions/eregion/factory/store.js";

const paths: string[] = [];
const stores: FactoryStore[] = [];
afterEach(() => {
	for (const store of stores.splice(0)) store.close();
	for (const path of paths.splice(0))
		rmSync(path, { recursive: true, force: true });
});

function fixture() {
	const root = mkdtempSync(join(tmpdir(), "factory-maintenance-"));
	paths.push(root);
	const store = FactoryStore.open(join(root, "state"));
	stores.push(store);
	return { store, maintenance: new FactoryMaintenance(store, () => 1000) };
}

test("freeze_gates_dashboard_ingress_cli_timers_and_brokers", () => {
	const { maintenance } = fixture();
	for (const participant of ["dashboard", "ingress", "cli", "timer", "broker"])
		expect(maintenance.admit(participant).mode).toBe("normal");
	maintenance.requestDrain("settings-op");
	expect(() => maintenance.admit("ingress")).toThrow(MutationWithheldError);
	expect(maintenance.freeze("settings-op")).toMatchObject({ mode: "frozen" });
	expect(() => maintenance.admit("dashboard")).toThrow(/retry/i);
	maintenance.resume("settings-op");
	expect(maintenance.admit("cli").mode).toBe("normal");
});

test("unknown_worker_exit_keeps_slot_fenced", () => {
	const { maintenance } = fixture();
	maintenance.track("worker:job-1", "uncertain");
	maintenance.requestDrain("operation");
	expect(maintenance.freeze("operation")).toMatchObject({
		mode: "draining",
		blockers: ["worker:job-1"],
	});
	maintenance.settle("worker:job-1");
	expect(maintenance.freeze("operation").mode).toBe("frozen");
});

test("freeze_leaves_queued_work_and_pending_decisions_intact", () => {
	const { maintenance } = fixture();
	maintenance.track("worker:running", "active");
	maintenance.requestDrain("operation");
	maintenance.settle("worker:running");
	maintenance.freeze("operation");
	expect(maintenance.status()).toMatchObject({ mode: "frozen", blockers: [] });
	maintenance.resume("operation");
	expect(maintenance.status().mode).toBe("normal");
});

test("failed_staged_bind_or_state_relocation_restores_active_revision", async () => {
	const { store, maintenance } = fixture();
	store.saveSettingsRevision({
		revision: 1,
		config: { stateDir: "old" },
		enrollments: [],
		changed: [],
		actorId: "owner",
		time: 1,
		result: { status: "applied", revision: 1 },
	});
	store.saveSettingsRevision({
		revision: 2,
		config: { stateDir: "new" },
		enrollments: [],
		changed: ["stateDir"],
		actorId: "owner",
		time: 2,
		result: { status: "staged", revision: 2, operationId: "move" },
	});
	store.saveSettingsManifest({
		version: 1,
		importMarker: "fixture",
		recoveryRevision: 1,
		activeRevision: 1,
		nextRevision: 3,
		serviceChange: {
			operationId: "move",
			expectedActiveRevision: 1,
			stagedRevision: 2,
			applyMode: "supervisor",
			preflight: { result: "pending-supervisor", message: "fixture" },
		},
	});
	await expect(
		applyStagedServiceSettings({
			store,
			maintenance,
			operationId: "move",
			validate: () => {
				throw new Error("bind failed");
			},
			healthCheck: async () => true,
		}),
	).rejects.toThrow("bind failed");
	expect(store.settingsManifest()).toMatchObject({
		activeRevision: 1,
		serviceChange: { stagedRevision: 2 },
	});
	expect(maintenance.status().mode).toBe("normal");
});

test("a late operation cannot clear another operation freeze", () => {
	const { maintenance } = fixture();
	maintenance.requestDrain("first");
	maintenance.freeze("first");
	expect(() => maintenance.resume("late")).toThrow(/operation/i);
	expect(maintenance.status().mode).toBe("frozen");
});

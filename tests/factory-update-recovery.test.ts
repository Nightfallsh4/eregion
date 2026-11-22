import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FactoryMaintenance } from "../extensions/eregion/factory/maintenance.js";
import { FactoryStore } from "../extensions/eregion/factory/store.js";
import { inspectUpdateState } from "../extensions/eregion/factory/update-recovery.js";

const api = await import(
	"../extensions/eregion/factory/update-state-copies.js"
).catch(() => undefined);

test("probation receives a separate SQLite copy without host credentials", () => {
	const root = mkdtempSync(join(tmpdir(), "update-state-copies-"));
	try {
		const store = FactoryStore.open(join(root, "state"));
		const credential = "owner-secret-not-available-during-probation-0593";
		try {
			store.saveSettingsSecret("ref", credential);
			store.openDecision({
				kind: "clarification",
				payload: { questions: [{ id: "q", text: "Which one?" }] },
				requester: { role: "coordinator", id: "factory" },
				assignee: "owner",
				reason: "Parked",
				scope: { projectId: "project", taskId: "task" },
				expiresAt: Date.now() + 60000,
			});
			new FactoryMaintenance(store).freeze("operation");
		} finally {
			store.close();
		}
		const checkpoint = join(root, "checkpoint.sqlite");
		const trial = join(root, "trial.sqlite");
		const proof = api?.captureUpdateCheckpoint(
			join(root, "state", "factory.sqlite"),
			checkpoint,
			"operation",
		);
		expect(proof?.integrity).toBe(true);
		api!.writeUpdateTrialCopy(checkpoint, trial);
		expect(inspectUpdateState(trial, "operation")).toEqual(proof!);
		expect(readFileSync(checkpoint).includes(credential)).toBe(true);
		expect(readFileSync(trial).includes(credential)).toBe(false);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("a checkpoint cannot be taken from an unfrozen writer state", () => {
	const root = mkdtempSync(join(tmpdir(), "update-state-copies-"));
	try {
		FactoryStore.open(join(root, "state")).close();
		expect(() =>
			api?.captureUpdateCheckpoint(
				join(root, "state", "factory.sqlite"),
				join(root, "checkpoint.sqlite"),
				"operation",
			),
		).toThrow(/frozen/i);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

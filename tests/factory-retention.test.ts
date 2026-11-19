import { expect } from "bun:test";
import assert from "node:assert/strict";
import { test } from "node:test";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	renameSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
	DEFAULT_RETENTION,
	indexJobArtifacts,
	sweepRetention,
} from "../extensions/eregion/factory/retention.js";
import { FactoryStore } from "../extensions/eregion/factory/store.js";
import type { WorkerOutcome } from "../extensions/eregion/factory/contracts.js";

const day = 86_400_000;
function fixture(t: { after(fn: () => void): void }) {
	const dir = mkdtempSync(join(tmpdir(), "factory-retention-"));
	const store = FactoryStore.open(join(dir, "state"));
	t.after(() => {
		store.close();
		rmSync(dir, { recursive: true, force: true });
	});
	const makeJob = (jobId: string, status?: WorkerOutcome["status"]) => {
		const key = { projectId: "project", repoId: "repo", taskId: jobId, jobId };
		const lease = store.reserveJob(key, 0);
		assert.ok(lease);
		const baseSha = "a".repeat(40);
		const workspace = {
			branch: `factory/${jobId}`,
			path: join(dir, "workspaces", jobId),
			baseSha,
		};
		store.pinBase(lease, baseSha);
		store.setWorkspace(lease, workspace);
		const root = join(workspace.path, "acache", "workflow-runs", lease.runId);
		const raw = join(root, "activity.jsonl");
		const unknown = join(root, "do-not-delete");
		mkdirSync(dirname(raw), { recursive: true });
		writeFileSync(raw, "private log\n");
		writeFileSync(unknown, "unregistered");
		if (status && status !== "paused")
			store.recordJobOutcome(key, lease.version, { status }, 0);
		return { key, raw, unknown, root, workspace };
	};
	return { dir, store, makeJob };
}

test("retention_prunes_only_eligible_terminal_artifacts", async (t) => {
	const { store, makeJob } = fixture(t);
	const done = makeJob("done", "completed");
	const failed = makeJob("failed", "failed");
	const cancelled = makeJob("cancelled", "cancelled");
	const active = makeJob("active");
	for (const job of [done, failed, cancelled, active])
		indexJobArtifacts(store, job.key);
	expect(
		(await sweepRetention(store, 14 * day - 1, DEFAULT_RETENTION)).removed,
	).toBe(0);
	expect(
		(await sweepRetention(store, 14 * day, DEFAULT_RETENTION)).removed,
	).toBe(1);
	expect(existsSync(done.raw)).toBe(false);
	expect(existsSync(done.unknown)).toBe(true);
	expect(existsSync(failed.raw)).toBe(true);
	expect(existsSync(cancelled.raw)).toBe(true);
	expect(
		(await sweepRetention(store, 30 * day, DEFAULT_RETENTION)).removed,
	).toBe(2);
	expect(existsSync(active.raw)).toBe(true);
	expect(store.artifactTotals(done.key.jobId)).toEqual({
		removed: 1,
		bytes: 12,
	});
	expect(store.getJob(done.key)?.state).toBe("completed");
	expect(
		store.eventsAfter(0, 100).some((event) => event.type === "job.completed"),
	).toBe(true);
});

test("never_follow_artifact_symlinks", async (t) => {
	const { dir, store, makeJob } = fixture(t);
	const fileLink = makeJob("file-link", "completed");
	const parentLink = makeJob("parent-link", "completed");
	indexJobArtifacts(store, fileLink.key);
	indexJobArtifacts(store, parentLink.key);
	const outside = join(dir, "outside");
	renameSync(parentLink.root, outside);
	symlinkSync(outside, parentLink.root);
	const sentinel = join(outside, "activity.jsonl");
	rmSync(fileLink.raw);
	symlinkSync(sentinel, fileLink.raw);
	const report = await sweepRetention(store, 31 * day, DEFAULT_RETENTION);
	expect(report.removed).toBe(0);
	expect(existsSync(sentinel)).toBe(true);
	expect(existsSync(fileLink.raw)).toBe(true);
});

test("pin_and_resume_hold_preempt_expiry", async (t) => {
	const { store, makeJob } = fixture(t);
	const pinned = makeJob("pinned", "completed");
	const resumable = makeJob("resumable", "failed");
	const [artifact] = indexJobArtifacts(store, pinned.key);
	indexJobArtifacts(store, resumable.key);
	store.changeArtifactHold(artifact.id, "pin", true);
	store.setRecoveryHold(resumable.key, true);
	expect(
		(await sweepRetention(store, 90 * day, DEFAULT_RETENTION)).removed,
	).toBe(0);
	expect(existsSync(pinned.raw)).toBe(true);
	expect(existsSync(resumable.raw)).toBe(true);
	store.changeArtifactHold(artifact.id, "pin", false);
	store.setRecoveryHold(resumable.key, false);
	expect(
		(await sweepRetention(store, 90 * day, DEFAULT_RETENTION)).removed,
	).toBe(2);
});

test("quota_pressure_does_not_delete_protected_files", async (t) => {
	const { store, makeJob } = fixture(t);
	const held = makeJob("evidence", "completed");
	const [artifact] = indexJobArtifacts(store, held.key);
	store.changeArtifactHold(artifact.id, "decision-evidence", true);
	const report = await sweepRetention(store, 200 * day, {
		...DEFAULT_RETENTION,
		maxBytes: 1,
	});
	expect(report.pressure).toBe(true);
	expect(report.removed).toBe(0);
	expect(existsSync(held.raw)).toBe(true);
	expect(store.eventsAfter(0, 100).map((e) => e.type)).toContain(
		"retention.pressure",
	);
});

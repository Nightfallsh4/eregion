import { expect } from "bun:test";
import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	FactoryCoordinator,
	type FactoryConfig,
	runFactoryCli,
} from "../extensions/eregion/factory/cli.js";
import type {
	Liveness,
	WorkerInvocation,
	WorkerOutcome,
} from "../extensions/eregion/factory/contracts.js";
import { FactoryStore } from "../extensions/eregion/factory/store.js";

const sha = "a".repeat(40);
const pause: WorkerOutcome = {
	status: "paused",
	checkpointId: "checkpoint",
	request: {
		kind: "clarification",
		payload: { questions: [{ id: "q1", text: "Which one?" }] },
	},
};

function fixture(
	t: { after(fn: () => void): void },
	launch: "confirmed" | "uncertain" | "mismatch" = "confirmed",
) {
	const dir = mkdtempSync(join(tmpdir(), "factory-cli-"));
	const config = {
		stateDir: join(dir, "state"),
		operatorId: "owner",
		repo: {
			projectId: "project",
			repoId: "repo",
			clonePath: join(dir, "clone"),
			workspaceRoot: join(dir, "workspaces"),
			baseRef: "refs/heads/main",
			worktrunkPolicy: "hooks-disabled",
			qualityProfile: {
				commands: { unit: "true" },
				required: ["unit"],
				timeoutMs: 1000,
			},
		},
		sandbox: { runner: "/usr/bin/podman", image: `sha256:${"a".repeat(64)}` },
	} satisfies FactoryConfig;
	mkdirSync(config.repo.clonePath, { mode: 0o700 });
	mkdirSync(config.repo.workspaceRoot, { mode: 0o700 });
	const file = join(dir, "config.json");
	writeFileSync(file, JSON.stringify(config), { mode: 0o600 });
	const store = FactoryStore.open(config.stateDir);
	t.after(() => {
		store.close();
		rmSync(dir, { recursive: true, force: true });
	});
	const command = (args: string[]) =>
		runFactoryCli([...args, "--config", file], () => {});
	const submit = async (title: string) => {
		await command([
			"submit",
			"--project",
			"project",
			"--title",
			title,
			"--request",
			`create ${title}`,
		]);
		const job = store.jobs().find((job) => job.title === title);
		assert.ok(job);
		return job;
	};
	let liveness: Liveness = "live";
	let stopped = 0;
	let outcome: WorkerOutcome | null = pause;
	const invocations: WorkerInvocation[] = [];
	const startsBeforeLaunch: Array<number | undefined> = [];
	const provisioner = {
		resolveBase: async () => sha,
		ensureWorktree: async (key: { jobId: string }) => ({
			branch: `factory/${key.jobId}`,
			path: join(config.repo.workspaceRoot, key.jobId),
			baseSha: sha,
		}),
	};
	const sandbox = {
		identity: () => "worker",
		verify: async () => {},
		launch: async (_workspace: unknown, invocation: WorkerInvocation) => {
			invocations.push(invocation);
			startsBeforeLaunch.push(store.getJob(invocation.key)?.workerStartedAt);
			if (launch === "uncertain") throw new Error("Launch response lost");
			return {
				identity: launch === "mismatch" ? "unexpected" : "worker",
				wait: async () => 0,
				cancel: async () => {
					stopped++;
				},
			};
		},
		liveness: async () => liveness,
		exitCode: async () => (liveness === "dead" ? 0 : undefined),
		cancel: async () => {
			stopped++;
		},
	};
	const start = () =>
		new FactoryCoordinator(store, config, provisioner, sandbox, {
			ownerLiveness: () => "dead",
			readOutcome: () => outcome,
		});
	return {
		config,
		file,
		store,
		command,
		submit,
		start,
		invocations,
		startsBeforeLaunch,
		setOutcome: (next: WorkerOutcome) => {
			outcome = next;
		},
		setLiveness: (next: Liveness) => {
			liveness = next;
		},
		getStopped: () => stopped,
	};
}

for (const mode of ["uncertain", "mismatch"] as const) {
	test(`an ${mode} launch never records job.started`, async (t) => {
		const f = fixture(t, mode);
		const job = await f.submit("fixture");
		await expect(f.start().tick()).rejects.toThrow(
			mode === "mismatch" ? "Worker identity mismatch" : "Launch response lost",
		);
		expect(f.store.getJob(job.key)?.workerStartedAt).toBeUndefined();
		expect(
			f.store.recentEvents(20).some(({ type }) => type === "job.started"),
		).toBe(false);
	});
}

test("pending_checkpoint_releases_worker_slot", async (t) => {
	const f = fixture(t);
	const first = await f.submit("first");
	const second = await f.submit("second");
	await f.start().tick();
	f.setLiveness("dead");
	await f.start().tick(); // Simulate restart between checkpoint and DB ingest.
	expect(f.store.getJob(first.key)?.state).toBe("waiting");
	expect(f.store.getJob(second.key)?.state).toBe("running");
	expect(
		f.store
			.eventsAfter(0, 20)
			.filter((event) => event.type === "decision.opened"),
	).toHaveLength(1);
});

test("cancel_releases_slot_after_worker_exit", async (t) => {
	const f = fixture(t);
	const first = await f.submit("first");
	const second = await f.submit("second");
	const service = f.start();
	await service.tick();
	await f.command(["cancel", "--task", first.key.taskId]);
	await service.tick();
	expect(f.getStopped()).toBe(1);
	expect(f.store.getJob(first.key)?.state).toBe("running");
	expect(f.store.getJob(second.key)?.state).toBe("queued");
	f.setLiveness("dead");
	await service.tick();
	expect(f.store.getJob(first.key)?.state).toBe("cancelled");
	expect(f.store.getJob(second.key)?.state).toBe("running");
});

test("CLI restart and answer resume exactly the same run", async (t) => {
	const f = fixture(t);
	const job = await f.submit("fixture");
	await f.start().tick();
	const originalLease = f.store.getJob(job.key);
	if (!originalLease) throw new Error("Expected initial lease");
	expect(originalLease.workerStartedAt).toBeNumber();
	f.setLiveness("dead");
	await f.start().tick();
	const request = f.store.getDecision(f.store.getJob(job.key)?.requestId ?? "");
	assert.ok(request);
	const file = join(f.config.stateDir, "answer.json");
	writeFileSync(
		file,
		JSON.stringify({ action: "answer", answers: { q1: "Option A" } }),
		{ mode: 0o600 },
	);
	await expect(
		f.command([
			"resolve",
			"--request",
			request.requestId,
			"--version",
			"2",
			"--decision",
			file,
		]),
	).rejects.toThrow();
	await f.command([
		"resolve",
		"--request",
		request.requestId,
		"--version",
		"1",
		"--decision",
		file,
	]);
	await f.command([
		"resolve",
		"--request",
		request.requestId,
		"--version",
		"1",
		"--decision",
		file,
	]);
	f.setLiveness("live");
	await f.start().tick();
	const [first, second] = f.invocations;
	expect(f.startsBeforeLaunch).toEqual([undefined, undefined]);
	expect(() => f.store.recordWorkerStarted(originalLease, Date.now())).toThrow(
		"Stale factory lease",
	);
	expect(
		f.store.recentEvents(20).filter(({ type }) => type === "job.started"),
	).toHaveLength(2);
	expect(second).toMatchObject({
		key: first.key,
		runId: first.runId,
		workspace: first.workspace,
		response: { checkpointId: "checkpoint", answers: { q1: "Option A" } },
	});
	f.setLiveness("dead");
	f.setOutcome({ status: "completed" });
	await f.start().tick();
	expect(f.store.getJob(job.key)?.state).toBe("completed");
});

test("CLI refuses a non-private config before mutating state", async (t) => {
	const f = fixture(t);
	const unsafe = join(f.config.stateDir, "unsafe.json");
	writeFileSync(unsafe, JSON.stringify(f.config), { mode: 0o644 });
	await expect(
		runFactoryCli(
			[
				"submit",
				"--config",
				unsafe,
				"--project",
				"project",
				"--title",
				"test",
				"--request",
				"no",
			],
			() => {},
		),
	).rejects.toThrow(/owner-only/);
	expect(f.store.jobs()).toHaveLength(0);
});

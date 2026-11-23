import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FactoryStore } from "../extensions/eregion/factory/store.js";
import {
	connectFactoryPhaseLauncher,
	createFactoryPhaseLauncher,
	startFactoryPhaseLauncherSocket,
} from "../extensions/eregion/factory/phase-launcher.js";
import type { PinnedAgentProfile } from "../extensions/eregion/factory/agent-catalog.js";
import type { HostedPhaseLease } from "../extensions/eregion/factory/contracts.js";

const profile: PinnedAgentProfile = {
	agentId: "builder",
	revision: 2,
	policyVersion: 1,
	digest: "fixture-digest",
	systemPrompt: "fixture",
	skills: [],
	tools: ["read"],
	model: "fixture/model",
	hosted: {
		transport: "pi-broker",
		model: "fixture/model",
		budgetRevision: 1,
		budget: {
			maxTurns: 1,
			maxPhaseMs: 10_000,
			maxInputTokens: 1000,
			maxOutputTokens: 100,
			maxConcurrentTurns: 1,
		},
	},
};
const result = {
	exitCode: 0,
	output: "done",
	stderr: "",
	usage: {
		input: 1,
		output: 1,
		cacheRead: 0,
		cacheWrite: 0,
		cost: 0,
		turns: 1,
	},
};

test("cancellation fences the lease before termination and preserves it when exit is uncertain", async () => {
	const root = mkdtempSync(join(tmpdir(), "phase-launcher-"));
	const store = FactoryStore.open(root);
	try {
		const key = {
			projectId: "project",
			taskId: "task",
			repoId: "repo",
			jobId: "job",
		};
		store.submitJob(
			key,
			"fixture",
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
					profiles: { builder: profile },
				},
			},
			"fixture",
			1,
		);
		const job = store.reserveJob(key, 1);
		if (!job) throw new Error("missing job");
		const expected = {
			runId: job.runId,
			phaseId: "build-1",
			role: "builder" as const,
			agentPath: "/opt/eregion/agents/builder.md",
			sessionPath: "/work/acache/build.jsonl",
			profile,
		};
		let lease: HostedPhaseLease | undefined;
		let terminatedState: string | undefined;
		let settle!: (value: {
			result: typeof result;
			exitVerified: boolean;
		}) => void;
		const pending = new Promise<{
			result: typeof result;
			exitVerified: boolean;
		}>((resolve) => {
			settle = resolve;
		});
		const launcher = createFactoryPhaseLauncher({
			store,
			job,
			expected: () => expected,
			expectedTask: () => "fixture",
			launch: async (reserved) => {
				lease = reserved;
				return {
					process: { pid: 123, bootId: "fixture", startTime: "123" },
					result: pending,
					terminate: async () => {
						terminatedState = store.hostedPhase(reserved.id)?.state;
						settle({ result, exitVerified: false });
					},
				};
			},
		});
		const controller = new AbortController();
		const work = launcher.request(
			{ ...expected, task: "fixture" },
			controller.signal,
		);
		while (!lease || store.hostedPhase(lease.id)?.state !== "running")
			await Bun.sleep(1);
		controller.abort();
		await expect(work).rejects.toThrow();
		expect(terminatedState).toBe("fenced");
		expect(store.hostedPhase(lease.id)?.state).toBe("fenced");
		await expect(
			launcher.request(
				{ ...expected, phaseId: "build-2", task: "fixture" },
				new AbortController().signal,
			),
		).rejects.toThrow();
	} finally {
		store.close();
		rmSync(root, { recursive: true, force: true });
	}
});

test("launcher rejects controller supplied authority and never replays an issued phase", async () => {
	const root = mkdtempSync(join(tmpdir(), "phase-launcher-"));
	const store = FactoryStore.open(root);
	try {
		const key = {
			projectId: "project",
			taskId: "task",
			repoId: "repo",
			jobId: "job",
		};
		store.submitJob(
			key,
			"fixture",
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
					profiles: { builder: profile },
				},
			},
			"fixture",
			1,
		);
		const job = store.reserveJob(key, 1);
		if (!job) throw new Error("missing job");
		const expected = {
			runId: job.runId,
			phaseId: "build-1",
			role: "builder" as const,
			agentPath: "/opt/eregion/agents/builder.md",
			sessionPath: "/work/acache/build.jsonl",
			profile,
		};
		let calls = 0;
		const launcher = createFactoryPhaseLauncher({
			store,
			job,
			expected: () => expected,
			expectedTask: () => "Edit the fixture",
			launch: async () => {
				calls++;
				return {
					process: { pid: 123, bootId: "fixture", startTime: "123" },
					result: Promise.resolve({ result, exitVerified: true }),
					terminate: async () => {},
				};
			},
		});
		const socketDir = join(root, "controller");
		mkdirSync(socketDir, { mode: 0o700 });
		const endpoint = join(socketDir, "launcher.sock");
		const server = await startFactoryPhaseLauncherSocket({
			socketPath: endpoint,
			launcher,
		});
		const remote = connectFactoryPhaseLauncher(endpoint);
		const request = { ...expected, task: "Edit the fixture" };
		for (const bad of [
			{ ...request, task: "Different unpinned task" },
			{ ...request, image: "attacker/image" },
			{ ...request, mount: "/host" },
			{ ...request, executable: "/bin/sh" },
			{ ...request, role: "tester" },
			{ ...request, phaseId: "unexpected" },
			{ ...request, sessionPath: "/etc/shadow" },
			{ ...request, profile: { ...profile, model: "attacker/model" } },
		])
			await expect(
				remote.request(bad as typeof request, new AbortController().signal),
			).rejects.toThrow("Hosted phase blocked");
		expect(calls).toBe(0);
		expect(await remote.request(request, new AbortController().signal)).toEqual(
			result,
		);
		expect(calls).toBe(1);
		await expect(
			launcher.request(request, new AbortController().signal),
		).rejects.toThrow();
		expect(calls).toBe(1);
		await server.stop();
	} finally {
		store.close();
		rmSync(root, { recursive: true, force: true });
	}
});

import { expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { RUNS_DIR } from "../extensions/eregion/one-for-all/constants.js";
import {
	loadFactoryConfig,
	runFactoryCli,
} from "../extensions/eregion/factory/cli.js";
import type {
	EnrolledRepo,
	JobLease,
	RepoRunKey,
	WorkerInvocation,
} from "../extensions/eregion/factory/contracts.js";
import { FactoryStore } from "../extensions/eregion/factory/store.js";

const baseSha = "a".repeat(40);
function fixture() {
	const dir = mkdtempSync(join(tmpdir(), "factory-serve-"));
	const file = join(dir, "config.json");
	const repos = ["alpha", "beta", "gamma"].map((projectId): EnrolledRepo => {
		const clonePath = join(dir, `${projectId}-clone`);
		const workspaceRoot = join(dir, `${projectId}-workspaces`);
		mkdirSync(clonePath, { mode: 0o700 });
		mkdirSync(workspaceRoot, { mode: 0o700 });
		return {
			projectId,
			repoId: "app",
			clonePath,
			workspaceRoot,
			baseRef: "refs/heads/main",
			worktrunkPolicy: "hooks-disabled",
			qualityProfile: {
				required: ["unit"],
				commands: { unit: "true" },
				timeoutMs: 1000,
			},
		};
	});
	const config = {
		stateDir: join(dir, "state"),
		operatorId: "factory-owner",
		repos,
		sandbox: { runner: "/usr/bin/podman", image: `sha256:${"a".repeat(64)}` },
		dashboard: { secret: "fixture-secret", port: 0 },
		projects: repos.map(({ projectId, repoId }) => ({
			id: projectId,
			version: 1,
			productContext: projectId,
			goals: ["test"],
			repos: [{ id: repoId }],
			workflows: ["pbt"],
			actions: ["create-branch"],
		})),
		intent: {
			version: 1,
			standingPreferences: ["test"],
			priorities: { alpha: 3, beta: 2, gamma: 1 },
		},
	};
	const save = () =>
		writeFileSync(file, JSON.stringify(config), { mode: 0o600 });
	save();
	return {
		dir,
		file,
		config,
		save,
		cleanup: () => rmSync(dir, { recursive: true, force: true }),
	};
}

test("portfolio enrollments cannot share paths or escape their project charter", () => {
	const f = fixture();
	try {
		const beta = f.config.repos[1];
		const original = beta.clonePath;
		beta.clonePath = f.config.repos[0].clonePath;
		f.save();
		expect(() => loadFactoryConfig(f.file)).toThrow(/separate/);
		beta.clonePath = original;
		beta.repoId = "outside";
		f.save();
		expect(() => loadFactoryConfig(f.file)).toThrow(/charter/);
	} finally {
		f.cleanup();
	}
});

test("release enrollment requires charter permission and keeps credentials outside worker roots", () => {
	const f = fixture();
	try {
		const credentialsFile = join(f.dir, "github.json");
		writeFileSync(credentialsFile, "{}", { mode: 0o600 });
		const release = {
			credentialsFile,
			targets: [
				{
					projectId: "alpha",
					repoId: "app",
					owner: "org",
					repository: "app",
					baseRef: "refs/heads/main",
					merge: true,
				},
			],
		};
		const save = () =>
			writeFileSync(f.file, JSON.stringify({ ...f.config, release }));
		save();
		expect(() => loadFactoryConfig(f.file)).toThrow(/charter/);
		f.config.projects[0].actions.push("merge");
		save();
		expect(loadFactoryConfig(f.file).release?.targets[0].merge).toBe(true);
		release.credentialsFile = join(
			f.config.repos[0].workspaceRoot,
			"github.json",
		);
		writeFileSync(release.credentialsFile, "{}", { mode: 0o600 });
		save();
		expect(() => loadFactoryConfig(f.file)).toThrow(/outside worker roots/);
	} finally {
		f.cleanup();
	}
});

test("signed issue and relays launch only their enrolled isolated jobs without operator input", async () => {
	const f = fixture();
	const controller = new AbortController();
	const store = FactoryStore.open(f.config.stateDir);
	const workers: WorkerInvocation[] = [];
	let hook: string | undefined;
	let dashboard: string | undefined;
	let failed: unknown;
	const secret = (id: string) => `fixture-only-long-signing-secret-${id}`;
	const sources = [
		{
			sourceId: "issues",
			projectId: "alpha",
			kind: "github",
			github: {
				installationId: "42",
				repositoryId: "7",
				owner: "example",
				repository: "fixture",
				labels: ["factory"],
			},
		},
		{
			sourceId: "alerts",
			projectId: "beta",
			kind: "monitoring",
			monitoring: { transitions: ["opened"] },
		},
		{ sourceId: "support", projectId: "gamma", kind: "support" },
	].map((source) => ({
		...source,
		repoId: "app",
		secret: secret(source.sourceId),
		workflow: "b",
		request: `Owner-approved ${source.kind} task`,
		ratePerMinute: 1,
	}));
	writeFileSync(
		f.file,
		JSON.stringify({
			...f.config,
			projects: f.config.projects.map((project) => ({
				...project,
				workflows: ["b"],
				sources: sources
					.filter((source) => source.projectId === project.id)
					.map((source) => source.sourceId),
			})),
			ingress: { port: 0, sources },
		}),
	);
	const runtime = runFactoryCli(
		["serve", "--config", f.file],
		(line) => {
			const address = /http:\/\/127\.0\.0\.1:\d+/.exec(line)?.[0];
			if (line.includes("webhook receiver")) hook = address;
			if (line.includes("dashboard")) dashboard = address;
		},
		{
			signal: controller.signal,
			worktrees: {
				resolveBase: async () => baseSha,
				validate: async () => "unused",
				ensureWorktree: async (key, repo) => {
					if (key.projectId !== repo.projectId || key.repoId !== repo.repoId)
						throw new Error("Wrong enrollment");
					return {
						branch: `factory/${key.jobId}`,
						baseSha,
						path: join(repo.workspaceRoot, key.jobId),
					};
				},
			},
			createSandbox: () => {
				const identity = (lease: JobLease) => lease.key.jobId;
				return {
					identity,
					verify: async () => {},
					launch: async (_workspace, invocation) => {
						workers.push(invocation);
						return {
							identity: invocation.key.jobId,
							wait: async () => 0,
							cancel: async () => {},
						};
					},
					liveness: async () => "live",
					exitCode: async () => undefined,
					cancel: async () => {},
				};
			},
		},
	).catch((error) => {
		failed = error;
	});
	try {
		const url = await eventually(() => {
			if (failed) throw failed;
			return hook;
		});
		const operator = await eventually(() => dashboard);
		const deliver = async (id: string, fields: object, github = false) => {
			const stamp = String(Date.now());
			const body = JSON.stringify(fields);
			const signature = `sha256=${createHmac("sha256", secret(id))
				.update(github ? body : `${stamp}.${body}`)
				.digest("hex")}`;
			const response = await fetch(`${url}/hooks/${id}`, {
				method: "POST",
				headers: {
					"content-type": "application/json",
					...(github
						? {
								"x-github-event": "issues",
								"x-github-delivery": "issue-opened",
								"x-hub-signature-256": signature,
							}
						: {
								"x-eregion-timestamp": stamp,
								"x-eregion-signature-256": signature,
							}),
				},
				body,
			});
			expect(response.status).toBe(202);
			return (await response.json()) as { outcome: string; taskId?: string };
		};
		const issue = {
			action: "opened",
			installation: { id: 42 },
			repository: { id: 7, full_name: "example/fixture" },
			issue: {
				id: 20,
				number: 1,
				labels: [{ name: "factory" }],
				created_at: new Date().toISOString(),
				title: "Fixture issue",
				body: "payload-only-sentinel",
			},
		};
		const first = await deliver("issues", issue, true);
		expect((await fetch(`${url}/api/portfolio`)).status).toBe(404);
		expect((await fetch(`${operator}/hooks/issues`)).status).toBe(401);
		await eventually(() =>
			workers.find((worker) => worker.key.taskId === first.taskId),
		);
		expect(await deliver("issues", issue, true)).toEqual({
			outcome: "duplicate",
			taskId: first.taskId,
		});
		for (let i = 0; i < 10; i++)
			expect(
				(
					await deliver("alerts", {
						deliveryId: `delivery-${i}`,
						incidentId: `incident-${i}`,
						transition: "opened",
						title: "Service alert",
					})
				).outcome,
			).toBe(i === 0 ? "queued" : "rate-limited");
		await eventually(() =>
			workers.find((worker) => worker.key.projectId === "beta"),
		);
		const support = await deliver("support", {
			deliveryId: "message",
			messageId: "1",
			threadId: "1",
			subject: "Support fixture",
			text: "payload-only-sentinel",
		});
		expect(support.outcome).toBe("queued");
		expect(store.tasks()).toHaveLength(3);
		expect(
			workers.map(({ key, options }) => [
				key.projectId,
				options.workflow,
				options.request,
			]),
		).toEqual([
			["alpha", "b", "Owner-approved github task"],
			["beta", "b", "Owner-approved monitoring task"],
		]);
		expect(JSON.stringify(workers)).not.toContain("payload-only-sentinel");
		expect(store.getTask(support.taskId ?? "")?.state).toBe("queued");
	} finally {
		controller.abort();
		await runtime;
		store.close();
		f.cleanup();
	}
}, 10_000);

async function eventually<T>(read: () => T | undefined): Promise<T> {
	for (let attempt = 0; attempt < 100; attempt++) {
		const result = read();
		if (result !== undefined) return result;
		await delay(25);
	}
	throw new Error("Timed out waiting for the coordinator");
}

test("factory serve schedules two projects, displays jobs, and resolves a versioned decision", async () => {
	const f = fixture();
	const store = FactoryStore.open(f.config.stateDir);
	const controller = new AbortController();
	const workers = new Map<
		string,
		{ invocation: WorkerInvocation; version: number; exited: boolean }
	>();
	let origin: string | undefined;
	let startupError: unknown;
	const submit = async (project: string, title: string) => {
		let result = "";
		await runFactoryCli(
			[
				"submit",
				"--config",
				f.file,
				"--project",
				project,
				"--title",
				title,
				"--request",
				"Fixture request",
			],
			(line) => {
				result = line;
			},
		);
		return JSON.parse(result).taskId as string;
	};
	let service: Promise<void> | undefined;
	try {
		const alpha = await submit("alpha", "First alpha");
		const alphaNext = await submit("alpha", "Second alpha");
		const beta = await submit("beta", "Beta feature");
		const gamma = await submit("gamma", "Gamma feature");
		service = runFactoryCli(
			["serve", "--config", f.file],
			(line) => {
				origin ??= /http:\/\/127\.0\.0\.1:\d+/.exec(line)?.[0];
			},
			{
				signal: controller.signal,
				worktrees: {
					resolveBase: async () => baseSha,
					validate: async () => "unused",
					ensureWorktree: async (key: RepoRunKey, repo: EnrolledRepo) => {
						if (key.projectId !== repo.projectId || key.repoId !== repo.repoId)
							throw new Error("Mismatched fixture enrollment");
						const path = join(repo.workspaceRoot, key.jobId);
						mkdirSync(path, { recursive: true });
						return { path, branch: `factory/${key.jobId}`, baseSha };
					},
				},
				createSandbox: (repo: EnrolledRepo) => {
					const identity = (lease: JobLease) =>
						`${lease.key.jobId}-${lease.version}`;
					return {
						identity,
						verify: async () => {},
						launch: async (_workspace, invocation, version = 1) => {
							if (invocation.key.projectId !== repo.projectId)
								throw new Error("Cross-project worker launch");
							const id = identity({ ...invocation, version });
							workers.set(id, { invocation, version, exited: false });
							return {
								identity: id,
								wait: async () => 0,
								cancel: async () => {},
							};
						},
						liveness: async (id) => (workers.get(id)?.exited ? "dead" : "live"),
						exitCode: async (id) => (workers.get(id)?.exited ? 0 : undefined),
						cancel: async () => {},
					};
				},
			},
		).catch((error: unknown) => {
			startupError = error;
		});
		const url = await eventually(() => {
			if (startupError) throw startupError;
			return origin;
		});
		const list = () => [...workers.values()];
		await eventually(() => (list().length >= 2 ? true : undefined));
		expect(
			list()
				.map(({ invocation }) => invocation.key.taskId)
				.sort(),
		).toEqual([alpha, beta].sort());
		expect(store.getTask(alphaNext)?.state).toBe("queued");
		expect(store.getTask(gamma)?.state).toBe("queued");

		expect((await fetch(`${url}/api/tasks/${alpha}`)).status).toBe(401);
		const session = await fetch(`${url}/session`, {
			method: "POST",
			redirect: "manual",
			headers: { origin: url },
			body: new URLSearchParams({ secret: "fixture-secret" }),
		});
		expect(session.status).toBe(303);
		const cookie = session.headers.get("set-cookie")?.split(";")[0] ?? "";
		const detail = await fetch(`${url}/api/tasks/${alpha}`, {
			headers: { cookie },
		});
		const worker = list().find(
			({ invocation }) => invocation.key.taskId === alpha,
		);
		if (!worker) throw new Error("Alpha never launched");
		const { invocation, version } = worker;
		expect(await detail.json()).toMatchObject({
			id: alpha,
			jobs: [
				{
					jobId: invocation.key.jobId,
					repoId: "app",
					state: "running",
					branch: invocation.workspace.branch,
				},
			],
		});

		const run = join(invocation.workspace.path, RUNS_DIR, invocation.runId);
		mkdirSync(run, { recursive: true });
		writeFileSync(
			join(run, "state.json"),
			JSON.stringify({
				runId: invocation.runId,
				workflowId: "pbt-interactive",
				status: "awaiting-clarification",
				phase: "plan",
				factory: {
					key: invocation.key,
					version,
					checkpoint: {
						id: "check-1",
						questions: [{ id: "q1", text: "Which one?" }],
					},
				},
			}),
		);
		worker.exited = true;
		const request = await eventually(() =>
			store.decisions().find((request) => request.scope.taskId === alpha),
		);
		await eventually(() =>
			list().some(({ invocation }) => invocation.key.taskId === alphaNext)
				? true
				: undefined,
		);
		expect(store.getTask(alpha)?.state).toBe("waiting");
		expect(store.getTask(beta)?.state).toBe("running");
		const inbox = await fetch(`${url}/api/requests`, { headers: { cookie } });
		expect(await inbox.json()).toMatchObject({
			requests: [
				{
					requestId: request.requestId,
					scope: invocation.key,
					version: 1,
					status: "pending",
				},
			],
		});
		const page = await fetch(url, { headers: { cookie } });
		expect(await page.text()).toContain("Which one?");
		const resolve = (version: number, origin = url) =>
			fetch(`${url}/api/requests/${request.requestId}/resolve`, {
				method: "POST",
				headers: { cookie, origin },
				body: JSON.stringify({
					version,
					decision: { action: "answer", answers: { q1: "Option A" } },
				}),
			});
		expect((await resolve(1, "http://example.test")).status).toBe(403);
		expect((await resolve(2)).status).toBe(409);
		expect(store.getDecision(request.requestId)?.status).toBe("pending");
		const answered = await fetch(
			`${url}/api/requests/${request.requestId}/resolve`,
			{
				method: "POST",
				redirect: "manual",
				headers: { cookie, origin: url },
				body: new URLSearchParams({
					version: "1",
					action: "answer",
					"answer.q1": "Option A",
				}),
			},
		);
		expect(answered.status).toBe(303);
		expect(store.getDecision(request.requestId)).toMatchObject({
			status: "resolved",
			version: 2,
			resolution: { actor: { id: "factory-owner", role: "operator" } },
		});
		expect(store.getTask(alpha)?.state).toBe("queued");
		const replacement = list().find(
			({ invocation }) => invocation.key.taskId === alphaNext,
		);
		if (!replacement) throw new Error("Replacement never launched");
		// Cancellation frees the slot only after the fixture reports the exit.
		await runFactoryCli(["cancel", "--task", alphaNext, "--config", f.file]);
		replacement.exited = true;
		const resumed = await eventually(() =>
			list().find(
				({ invocation: candidate, version }) =>
					candidate.key.taskId === alpha && version === 2,
			),
		);
		expect(resumed.invocation).toMatchObject({
			key: invocation.key,
			runId: invocation.runId,
			workspace: invocation.workspace,
			response: { answers: { q1: "Option A" } },
		});
		expect(store.getTask(alphaNext)?.state).toBe("cancelled");
		expect(store.getTask(gamma)?.state).toBe("queued");
	} finally {
		controller.abort();
		await service;
		store.close();
		f.cleanup();
	}
}, 10_000);

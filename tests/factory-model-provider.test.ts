import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	createFactoryModelProvider,
	type ManagementConfig,
} from "../extensions/eregion/factory/model-provider.js";
import {
	loadFactoryConfig,
	runFactoryCli,
} from "../extensions/eregion/factory/cli.js";
import type {
	JobLease,
	WorkerInvocation,
} from "../extensions/eregion/factory/contracts.js";
import { setTimeout as delay } from "node:timers/promises";

function localServer(
	handler: (request: Request) => Response | Promise<Response>,
): { endpoint: string; stop(): void } {
	const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: handler });
	return {
		endpoint: `http://127.0.0.1:${server.port}/v1/chat/completions`,
		stop: () => server.stop(true),
	};
}

function management(endpoint: string, timeoutMs?: number): ManagementConfig {
	return {
		endpoint,
		models: {
			firstMate: "fixture/first-mate",
			projectManager: "fixture/project-manager",
			improvement: "fixture/improvement",
		},
		timeoutMs,
	};
}

function configFixture(extra: Record<string, unknown> = {}) {
	const dir = mkdtempSync(join(tmpdir(), "factory-model-config-"));
	const clonePath = join(dir, "clone");
	const workspaceRoot = join(dir, "workspaces");
	mkdirSync(clonePath, { mode: 0o700 });
	mkdirSync(workspaceRoot, { mode: 0o700 });
	const file = join(dir, "config.json");
	const config = {
		stateDir: join(dir, "state"),
		operatorId: "factory-owner",
		repo: {
			projectId: "alpha",
			repoId: "app",
			clonePath,
			workspaceRoot,
			baseRef: "refs/heads/main",
			qualityProfile: {
				required: ["unit"],
				commands: { unit: "true" },
				timeoutMs: 1_000,
			},
			worktrunkPolicy: "hooks-disabled",
		},
		sandbox: { runner: "/usr/bin/podman", image: `sha256:${"a".repeat(64)}` },
		projects: [
			{
				id: "alpha",
				version: 1,
				productContext: "Fixture project",
				goals: ["test"],
				repos: [{ id: "app" }],
				workflows: ["pbt"],
				actions: ["create-branch"],
			},
		],
		intent: {
			version: 1,
			standingPreferences: ["test"],
			priorities: { alpha: 1 },
		},
		...extra,
	};
	writeFileSync(file, JSON.stringify(config), { mode: 0o600 });
	return {
		file,
		cleanup: () => rmSync(dir, { recursive: true, force: true }),
	};
}

function completion(value: unknown): Response {
	return Response.json({
		choices: [{ message: { content: JSON.stringify(value) } }],
	});
}

test("configured_stock_serve_uses_role_models", async () => {
	const wire: {
		model: string;
		messages: { content: string }[];
		authorization: string | null;
	}[] = [];
	const server = localServer(async (request) => {
		wire.push({
			...(await request.json()),
			authorization: request.headers.get("authorization"),
		});
		return completion({ kind: "dispatch", workflow: "pbt" });
	});
	const fixture = configFixture({ management: management(server.endpoint) });
	const stop = new AbortController();
	const launched: WorkerInvocation[] = [];
	let service: Promise<void> | undefined;
	try {
		await runFactoryCli(
			[
				"submit",
				"--config",
				fixture.file,
				"--project",
				"alpha",
				"--title",
				"Fixture",
				"--request",
				"Local test",
			],
			() => {},
		);
		service = runFactoryCli(["serve", "--config", fixture.file], () => {}, {
			signal: stop.signal,
			worktrees: {
				validate: async () => "unused",
				resolveBase: async () => "a".repeat(40),
				ensureWorktree: async (key, repo, baseSha) => ({
					path: join(repo.workspaceRoot, key.jobId),
					branch: `factory/${key.jobId}`,
					baseSha,
				}),
			},
			createSandbox: () => ({
				identity: (lease: JobLease) => lease.key.jobId,
				verify: async () => {},
				liveness: async () => "live",
				exitCode: async () => undefined,
				cancel: async () => {},
				launch: async (_workspace, input) => {
					launched.push(input);
					return {
						identity: input.key.jobId,
						wait: async () => 0,
						cancel: async () => {},
					};
				},
			}),
		});
		for (let attempt = 0; !launched.length && attempt < 40; attempt++)
			await delay(50);
		expect(launched[0]?.options.workflow).toBe("pbt-interactive");
		expect(wire[0]?.model).toBe("fixture/project-manager");
		expect(wire[0]?.authorization).toBeNull();
		expect(JSON.parse(wire[0].messages[1].content)).toMatchObject({
			task: { projectId: "alpha", request: "Local test" },
		});
		expect(JSON.stringify(wire)).not.toContain("clonePath");
	} finally {
		stop.abort();
		await service;
		server.stop();
		fixture.cleanup();
	}
});

test("only the role and supplied context cross the transport boundary", async () => {
	const requests: unknown[] = [];
	const server = localServer(async (request) => {
		requests.push(await request.json());
		return completion({ kind: "dispatch", workflow: "pbt" });
	});
	const fixture = configFixture({ management: management(server.endpoint) });
	const originalSecret = process.env.FACTORY_TEST_SECRET;
	process.env.FACTORY_TEST_SECRET = "must-not-cross-the-boundary";
	try {
		const config = loadFactoryConfig(fixture.file);
		if (!config.management) throw new Error("Management config was not loaded");
		const provider = createFactoryModelProvider(config.management);
		const result = await provider.complete(
			"project-manager",
			{ projectId: "alpha", task: "request projection" },
			(input) => input as { kind: string; workflow: string },
		);
		expect(result).toEqual({ kind: "dispatch", workflow: "pbt" });
		expect(requests).toEqual([
			{
				model: "fixture/project-manager",
				messages: [
					expect.objectContaining({ role: "system" }),
					expect.objectContaining({
						role: "user",
						content: JSON.stringify({
							projectId: "alpha",
							task: "request projection",
						}),
					}),
				],
			} as unknown,
		]);
		await provider.complete("first-mate", {}, (value) => value);
		await provider.complete("improvement", {}, (value) => value);
		expect(requests.slice(1)).toEqual([
			expect.objectContaining({ model: "fixture/first-mate" }),
			expect.objectContaining({ model: "fixture/improvement" }),
		]);
		const wire = JSON.stringify(requests[0]);
		expect(wire).not.toContain("FACTORY_TEST_SECRET");
		expect(wire).not.toContain("must-not-cross-the-boundary");
		expect(wire).not.toContain('"tools"');
		expect(wire).not.toContain('"functions"');
	} finally {
		if (originalSecret === undefined) delete process.env.FACTORY_TEST_SECRET;
		else process.env.FACTORY_TEST_SECRET = originalSecret;
		server.stop();
		fixture.cleanup();
	}
});

test("loopback_only_no_redirect_or_tools", async () => {
	expect(() =>
		createFactoryModelProvider(
			management("http://localhost:4318/v1/chat/completions"),
		),
	).toThrow(/127\.0\.0\.1/);
	expect(() =>
		createFactoryModelProvider(
			management("http://user:password@127.0.0.1:4318/v1/chat/completions"),
		),
	).toThrow(/credentials/);
	const redirect = localServer(
		() =>
			new Response(null, {
				status: 302,
				headers: { location: "http://127.0.0.1:1/other" },
			}),
	);
	try {
		const provider = createFactoryModelProvider(management(redirect.endpoint));
		await expect(
			provider.complete("first-mate", { summary: "safe" }, (input) => input),
		).rejects.toThrow(/redirect|model/i);
	} finally {
		redirect.stop();
	}
});

test("rejects_malformed_or_oversize_output", async () => {
	let calls = 0;
	const server = localServer(() => {
		calls += 1;
		if (calls === 1)
			return Response.json({ choices: [{ message: { content: "not-json" } }] });
		return Response.json({
			choices: [{ message: { content: "x".repeat(256 * 1024 + 1) } }],
		});
	});
	try {
		const provider = createFactoryModelProvider(management(server.endpoint));
		await expect(
			provider.complete("first-mate", {}, (input) => input),
		).rejects.toThrow(/JSON|response/i);
		await expect(
			provider.complete("first-mate", {}, (input) => input),
		).rejects.toThrow(/size|response/i);
	} finally {
		server.stop();
	}
});

test("timeout_aborts_turn", async () => {
	const server = localServer(() => new Promise<Response>(() => undefined));
	try {
		const provider = createFactoryModelProvider(
			management(server.endpoint, 20),
		);
		await expect(
			provider.complete("first-mate", {}, (input) => input),
		).rejects.toThrow(/abort|timeout/i);
	} finally {
		server.stop();
	}
});

test("legacy_configuration_uses_explicit_rule_mode", () => {
	const fixture = configFixture();
	try {
		const config = loadFactoryConfig(fixture.file);
		expect(config.management).toBeUndefined();
		expect(config.managementCapability).toBe("legacy rule-based");
	} finally {
		fixture.cleanup();
	}
});

test("improvement_configuration_requires_provider", () => {
	const fixture = configFixture({
		dashboard: { secret: "fixture-secret", port: 0 },
		improvement: {
			resources: { alpha: ["prompts/factory-planner-guidance.md"] },
		},
	});
	try {
		expect(() => loadFactoryConfig(fixture.file)).toThrow(
			/improvement.*model/i,
		);
	} finally {
		fixture.cleanup();
	}
});

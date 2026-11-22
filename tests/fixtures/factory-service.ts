import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { runFactoryCli } from "../../extensions/eregion/factory/cli.js";

export async function waitFor<T>(
	check: () => T | undefined | Promise<T | undefined>,
): Promise<T> {
	for (let i = 0; i < 200; i++) {
		const result = await check();
		if (result !== undefined) return result;
		await delay(25);
	}
	throw new Error("Fixture did not reach expected state");
}
export function serviceFixture() {
	const root = mkdtempSync(join(tmpdir(), "eregion-service-"));
	const file = join(root, "config.json");
	const stateDir = join(root, "state");
	const repo = {
		projectId: "project",
		repoId: "repo",
		clonePath: join(root, "clone"),
		workspaceRoot: join(root, "work"),
		baseRef: "refs/heads/main",
		worktrunkPolicy: "hooks-disabled",
		qualityProfile: {
			required: ["verify"],
			commands: { verify: "true" },
			timeoutMs: 1000,
		},
	};
	for (const dir of [repo.clonePath, repo.workspaceRoot])
		mkdirSync(dir, { mode: 0o700 });
	const config = {
		stateDir,
		operatorId: "owner",
		dashboard: { secret: "fixture-only-service-secret", port: 0 },
		sandbox: { runner: "/usr/bin/podman", image: `sha256:${"a".repeat(64)}` },
		repos: [repo],
		projects: [
			{
				id: "project",
				version: 1,
				productContext: "service fixture",
				goals: ["verify"],
				repos: [{ id: "repo" }],
				actions: ["create-branch"],
				workflows: ["b"],
			},
		],
		intent: { version: 1, standingPreferences: ["local only"], priorities: {} },
	};
	writeFileSync(file, JSON.stringify(config), { mode: 0o600 });
	const call = async (...args: string[]) => {
		const lines: string[] = [];
		await runFactoryCli([...args, "--config", file], (line) =>
			lines.push(line),
		);
		return JSON.parse(lines[0] ?? "null");
	};
	let origin: string | undefined;
	let launches = 0;
	const start = (
		supervised = true,
		scheduleNow?: () => number,
		generation?: { run: typeof runFactoryCli; configPath: string },
	) => {
		origin = undefined;
		const abort = new AbortController();
		let error: unknown;
		const ended = (generation?.run ?? runFactoryCli)(
			[
				supervised ? "serve-supervised" : "serve",
				"--config",
				generation?.configPath ?? file,
			],
			(line) => {
				if (line.startsWith("Factory coordinator started; dashboard at "))
					origin = line.split(" ").at(-1);
			},
			{
				signal: abort.signal,
				scheduleNow,
				createSandbox: () => ({
					verify: async () => {},
					identity: () => "worker",
					liveness: async () => "unknown",
					exitCode: async () => undefined,
					cancel: async () => {},
					launch: async () => {
						launches++;
						return {
							identity: "worker",
							wait: async () => 0,
							cancel: async () => {},
						};
					},
				}),
				worktrees: {
					resolveBase: async () => "b".repeat(40),
					validate: async () => "unused",
					ensureWorktree: async (key, r) => ({
						branch: `factory/${key.jobId}`,
						baseSha: "b".repeat(40),
						path: join(r.workspaceRoot, key.jobId),
					}),
				},
			},
		).catch((e) => {
			error = e;
		});
		return {
			url: () =>
				waitFor(() => {
					if (error) throw error;
					return origin;
				}),
			async stop() {
				abort.abort();
				await ended;
				if (error) throw error;
			},
		};
	};
	async function signIn(url: string) {
		const response = await fetch(`${url}/session`, {
			method: "POST",
			headers: { origin: url },
			body: JSON.stringify({ secret: config.dashboard.secret }),
		});
		if (response.status !== 204) throw new Error("Fixture sign-in failed");
		const cookie = response.headers.get("set-cookie")?.split(";")[0] ?? "";
		return (path: string, body?: unknown) =>
			fetch(
				`${url}${path}`,
				body === undefined
					? { headers: { cookie } }
					: {
							method: "POST",
							headers: {
								origin: url,
								cookie,
								"content-type": "application/json",
							},
							body: JSON.stringify(body),
						},
			);
	}
	return {
		root,
		file,
		stateDir,
		config,
		repo,
		call,
		start,
		signIn,
		launches: () => launches,
		cleanup: () => rmSync(root, { recursive: true, force: true }),
	};
}

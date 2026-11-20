import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { runFactoryCli } from "../extensions/eregion/factory/cli.js";
import type {
	JobLease,
	WorkerInvocation,
} from "../extensions/eregion/factory/contracts.js";
import { FactoryStore } from "../extensions/eregion/factory/store.js";

const ports = ["front", "back"];
const recipe = {
	id: "pair",
	version: 1,
	repoIds: ports,
	scenario: "Frontend calls backend",
	executable: "/opt/eregion/factory-agent/bin/check-pair",
	args: [],
	timeoutMs: 1000,
};
const proposal = {
	kind: "repo_plan",
	recipeId: "pair",
	plan: {
		acceptance: { scenario: recipe.scenario, repoIds: ports },
		jobs: [
			{
				repoId: "front",
				request: "Change frontend",
				dependsOn: ["back"],
				workflow: "b",
			},
			{
				repoId: "back",
				request: "Change backend",
				dependsOn: [],
				workflow: "b",
			},
		],
	},
};

async function exercise(
	value: unknown,
	check: (fixtures: {
		store: FactoryStore;
		id: string;
		calls: WorkerInvocation[];
		finish(input: WorkerInvocation): void;
		beta: string;
	}) => Promise<void>,
) {
	const root = mkdtempSync(join(tmpdir(), "local-repo-plan-"));
	const file = join(root, "config.json");
	const stateDir = join(root, "state");
	const store = FactoryStore.open(stateDir);
	const controller = new AbortController();
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(req) {
			const wire = (await req.json()) as {
				model: string;
				messages: { content: string }[];
			};
			const context = JSON.parse(wire.messages[1].content);
			const reply =
				context.task?.projectId === "alpha"
					? value
					: { kind: "dispatch", workflow: "b" };
			return Response.json({
				choices: [{ message: { content: JSON.stringify(reply) } }],
			});
		},
	});
	const repos = [
		["alpha", "front"],
		["alpha", "back"],
		["beta", "front"],
	].map(([projectId, repoId]) => {
		const clonePath = join(root, `${projectId}-${repoId}-clone`);
		const workspaceRoot = join(root, `${projectId}-${repoId}-work`);
		for (const dir of [clonePath, workspaceRoot])
			mkdirSync(dir, { mode: 0o700 });
		return {
			projectId,
			repoId,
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
	writeFileSync(
		file,
		JSON.stringify({
			stateDir,
			operatorId: "owner",
			repos,
			sandbox: { runner: "/usr/bin/podman", image: `sha256:${"a".repeat(64)}` },
			management: {
				endpoint: `http://127.0.0.1:${server.port}/chat`,
				models: { firstMate: "fm", projectManager: "pm" },
			},
			projects: ["alpha", "beta"].map((id) => ({
				id,
				version: 1,
				productContext: id,
				goals: ["fixture"],
				actions: ["create-branch"],
				workflows: ["b"],
				repos: repos
					.filter((repo) => repo.projectId === id)
					.map((repo) => ({ id: repo.repoId })),
				integrationRecipes: id === "alpha" ? [recipe] : undefined,
			})),
			intent: {
				version: 1,
				standingPreferences: ["fixture"],
				priorities: { alpha: 2, beta: 1 },
			},
		}),
		{ mode: 0o600 },
	);
	async function submit(project: string, options: string[]) {
		let output = "";
		await runFactoryCli(
			[
				"submit",
				"--config",
				file,
				"--project",
				project,
				"--title",
				"Fixture",
				"--request",
				"Make a change",
				...options,
			],
			(line) => {
				output = line;
			},
		);
		return JSON.parse(output).taskId as string;
	}
	const calls: WorkerInvocation[] = [];
	const exited = new Set<string>();
	let run: Promise<void> | undefined;
	try {
		const id = await submit("alpha", [
			"--repos",
			"front,back",
			"--workflow",
			"b",
		]);
		const beta = await submit("beta", []);
		run = runFactoryCli(["serve", "--config", file], () => {}, {
			signal: controller.signal,
			worktrees: {
				validate: async () => "fixture",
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
				cancel: async () => {},
				liveness: async (id) => (exited.has(id) ? "dead" : "live"),
				exitCode: async (id) => (exited.has(id) ? 0 : undefined),
				launch: async (_, worker, version) => {
					calls.push(worker);
					const dir = join(stateDir, "jobs", worker.key.jobId, String(version));
					mkdirSync(dir, { recursive: true, mode: 0o700 });
					writeFileSync(
						join(dir, "result.json"),
						JSON.stringify({
							key: worker.key,
							version,
							runId: worker.runId,
							outcome: { status: "completed" },
						}),
					);
					return {
						identity: worker.key.jobId,
						wait: async () => 0,
						cancel: async () => {},
					};
				},
			}),
		});
		await check({
			store,
			id,
			calls,
			finish: (worker) => exited.add(worker.key.jobId),
			beta,
		});
	} finally {
		controller.abort();
		await run;
		server.stop(true);
		store.close();
		rmSync(root, { recursive: true, force: true });
	}
}
async function until<T>(check: () => T | undefined) {
	for (let i = 0; i < 80; i++) {
		const result = check();
		if (result !== undefined) return result;
		await delay(25);
	}
	throw new Error("Factory didn't reach expected state");
}

test("stock_manual_task_creates_two_scoped_repo_jobs; dependent_child_starts_after_success", async () => {
	await exercise(proposal, async ({ store, id, calls, finish, beta }) => {
		const first = await until(() =>
			calls.find((worker) => worker.key.taskId === id),
		);
		await until(() => calls.find((worker) => worker.key.taskId === beta));
		expect(first.key.repoId).toBe("back");
		expect(calls).toHaveLength(2);
		const children = store.jobsForTask(id);
		expect(
			children.map(({ key }) => [key.projectId, key.repoId]).sort(),
		).toEqual([
			["alpha", "back"],
			["alpha", "front"],
		]);
		expect(store.getTask(id)?.recipe).toMatchObject({ id: "pair", version: 1 });
		finish(first);
		await until(() =>
			calls.find(
				({ key }) => key.projectId === "alpha" && key.repoId === "front",
			),
		);
		expect(store.jobsForTask(id).map(({ key }) => key.jobId)).toEqual(
			children.map(({ key }) => key.jobId),
		);
		expect(store.jobs("running")).toHaveLength(2);
	});
});

test("wrong_scope_cycle_or_recipe_queues_zero_children", async () => {
	for (const invalid of [
		{ ...proposal, recipeId: "missing" },
		{
			...proposal,
			plan: {
				...proposal.plan,
				jobs: [
					{ ...proposal.plan.jobs[0], repoId: "unknown" },
					proposal.plan.jobs[1],
				],
			},
		},
		{
			...proposal,
			plan: {
				...proposal.plan,
				jobs: [
					proposal.plan.jobs[0],
					{ ...proposal.plan.jobs[1], dependsOn: ["front"] },
				],
			},
		},
	])
		await exercise(invalid, async ({ store, id }) => {
			await until(() =>
				store.getTask(id)?.state === "blocked" ? true : undefined,
			);
			expect(store.jobsForTask(id)).toEqual([]);
		});
});

import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
	EnrolledRepo,
	IntegrationRecipeConfig,
} from "../extensions/eregion/factory/contracts.js";
import { createLocalReviewService } from "../extensions/eregion/factory/local-review.js";
import {
	ProjectRegistry,
	recipeBinding,
} from "../extensions/eregion/factory/projects.js";
import { FactoryStore } from "../extensions/eregion/factory/store.js";
import { createTaskService } from "../extensions/eregion/factory/tasks.js";
import { WorktreeProvisioner } from "../extensions/eregion/factory/worktrees.js";

const recipe: IntegrationRecipeConfig = {
	id: "pair",
	version: 1,
	repoIds: ["back", "front"],
	scenario: "Backend and frontend agree",
	executable: "/opt/eregion/factory-agent/bin/check-pair",
	args: ["--fixture"],
	timeoutMs: 1000,
};
const operator = { id: "owner", role: "operator" } as const;
const git = (cwd: string, ...args: string[]) =>
	execFileSync("git", args, {
		cwd,
		encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"],
	}).trim();

async function exercise(
	body: (fixture: {
		service: ReturnType<typeof createLocalReviewService>;
		store: FactoryStore;
		taskId: string;
		repos: EnrolledRepo[];
		runs: () => number;
		registry: ProjectRegistry;
	}) => Promise<void>,
	matches = true,
) {
	const root = mkdtempSync(join(tmpdir(), "local-review-"));
	const store = FactoryStore.open(join(root, "state"));
	try {
		const repos = recipe.repoIds.map((repoId) => {
			const clonePath = join(root, repoId);
			const workspaceRoot = join(root, `${repoId}-workspaces`);
			for (const dir of [clonePath, workspaceRoot])
				mkdirSync(dir, { mode: 0o700 });
			git(clonePath, "init", "-b", "main");
			writeFileSync(join(clonePath, "contract.txt"), "initial\n");
			git(clonePath, "add", "contract.txt");
			git(
				clonePath,
				"-c",
				"user.email=fixture@example.test",
				"-c",
				"user.name=Fixture",
				"commit",
				"-m",
				"initial",
			);
			return {
				projectId: "alpha",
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
			} satisfies EnrolledRepo;
		});
		const registry = new ProjectRegistry(
			[
				{
					id: "alpha",
					goals: ["test"],
					productContext: "fixture",
					version: 1,
					repos: repos.map(({ repoId }) => ({ id: repoId })),
					actions: ["create-branch"],
					workflows: ["b"],
					integrationRecipes: [{ ...recipe }],
				},
			],
			{ version: 1, standingPreferences: ["test"], priorities: { alpha: 1 } },
		);
		const task = createTaskService({ store, registry }).submitTask({
			projectId: "alpha",
			title: "Integration fixture",
			request: "Make contract changes",
			source: { kind: "manual", externalId: "one" },
		});
		const jobs = repos.map((repo) => ({
			repoId: repo.repoId,
			request: "change",
			dependsOn: [],
		}));
		store.attachRepoPlan(
			task.id,
			{
				jobs,
				acceptance: { repoIds: recipe.repoIds, scenario: recipe.scenario },
			},
			repos.map((repo) => ({
				repoId: repo.repoId,
				configFingerprint: "fixture",
				options: {
					request: "change",
					workflow: "b",
					qualityProfile: repo.qualityProfile,
				},
			})),
			Date.now(),
			recipeBinding(recipe),
		);
		store.reserveTask(task.id, 1, Date.now(), 2);
		const worktrees = new WorktreeProvisioner();
		for (const job of store.jobsForTask(task.id)) {
			const repo = repos.find(({ repoId }) => repoId === job.key.repoId)!;
			const lease = store.reserveJob(job.key, Date.now())!;
			const base = await worktrees.resolveBase(repo);
			store.pinBase(lease, base);
			const workspace = await worktrees.ensureWorktree(job.key, repo, base);
			store.setWorkspace(lease, workspace);
			writeFileSync(
				join(workspace.path, "contract.txt"),
				repo.repoId === "back" || matches ? "candidate\n" : "incompatible\n",
			);
			store.reconcileJob(job.key, lease.version, "dead", {
				status: "completed",
			});
		}
		let runs = 0;
		const service = createLocalReviewService({
			store,
			registry,
			worktrees,
			repos,
			operatorId: operator.id,
			capacity: 2,
			run: async (_recipe, candidates) => {
				runs++;
				const [back, front] = candidates;
				const passed =
					readFileSync(join(back.checkout, "contract.txt"), "utf8") ===
					readFileSync(join(front.checkout, "contract.txt"), "utf8");
				return {
					sandboxId: "fixture",
					exitCode: passed ? 0 : 1,
					logs: "Integration output",
					startedAt: Date.now(),
					completedAt: Date.now(),
				};
			},
		});
		await body({
			service,
			store,
			taskId: task.id,
			repos,
			runs: () => runs,
			registry,
		});
	} finally {
		store.close();
		rmSync(root, { recursive: true, force: true });
	}
}

test("two_green_jobs_with_failed_integration_stay_blocked", async () => {
	await exercise(async ({ service, store, taskId, runs }) => {
		expect(await service.verifyLocalTask(taskId)).toBeNull();
		expect(await service.verifyLocalTask(taskId)).toBeNull();
		expect(store.getTask(taskId)?.state).toBe("blocked");
		expect(store.verification(taskId)?.result).toBe("failed");
		expect(runs()).toBe(1);
	}, false);
});

test("uncommitted_work_is_bound_without_changing_operator_checkout; review_holds_evidence_and_never_calls_forge", async () => {
	await exercise(async ({ service, store, taskId, repos, runs }) => {
		const first = await service.verifyLocalTask(taskId);
		expect(first?.evidence.result).toBe("passed");
		expect(
			first?.candidateSet.every(({ baseSha, headSha }) => baseSha !== headSha),
		).toBe(true);
		expect(git(repos[0].clonePath, "status", "--porcelain")).toBe("");
		expect(readFileSync(join(repos[0].clonePath, "contract.txt"), "utf8")).toBe(
			"initial\n",
		);
		if (!first) throw new Error("Missing packet");
		const request = service.requestLocalReview(first.packetId);
		expect(request.kind).toBe("local_review");
		expect(store.getArtifact(first.evidence.artifactIds[0])?.holds).toContain(
			"decision-evidence",
		);
		await service.validateApproval(request);
		expect((await service.verifyLocalTask(taskId))?.packetId).toBe(
			first.packetId,
		);
		expect(runs()).toBe(1);
	});
});

test("moved_ref_or_recipe_version_stales_packet", async () => {
	await exercise(async ({ service, store, taskId }) => {
		const packet = await service.verifyLocalTask(taskId);
		if (!packet) throw new Error("Missing packet");
		const request = service.requestLocalReview(packet.packetId);
		const job = store.jobsForTask(taskId)[0];
		writeFileSync(join(job.workspace!.path, "contract.txt"), "Different\n");
		await expect(service.validateApproval(request)).rejects.toThrow(/stale/i);
		expect(store.isCurrentReviewPacket(packet)).toBe(false);
	});
});

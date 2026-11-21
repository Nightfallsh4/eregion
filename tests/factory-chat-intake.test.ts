import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createChatCommands } from "../extensions/eregion/factory/commands.js";
import type { EnrolledRepo } from "../extensions/eregion/factory/contracts.js";
import { createLocalReviewService } from "../extensions/eregion/factory/local-review.js";
import { ProjectRegistry } from "../extensions/eregion/factory/projects.js";
import { createRepoPlanService } from "../extensions/eregion/factory/repo-plan.js";
import { createScheduler } from "../extensions/eregion/factory/scheduler.js";
import { FactoryStore } from "../extensions/eregion/factory/store.js";
import { createTaskService } from "../extensions/eregion/factory/tasks.js";
import { WorktreeProvisioner } from "../extensions/eregion/factory/worktrees.js";

const owner = { id: "owner", role: "operator" } as const;
const qualityProfile = {
	required: ["unit"],
	commands: { unit: "true" },
	timeoutMs: 1000,
};
const recipe = {
	id: "smoke",
	version: 1,
	repoIds: ["web"],
	scenario: "Trusted smoke passes",
	executable: "/opt/eregion/factory-agent/bin/check-web",
	args: [],
	timeoutMs: 1000,
};
const registry = () =>
	new ProjectRegistry(
		["alpha", "beta"].map((id) => ({
			id,
			version: 1,
			goals: ["Ship locally"],
			productContext: "Fixture",
			repos: [{ id: "web" }, { id: "api" }],
			workflows: ["pbt-simple"],
			actions: ["create-branch"],
			integrationRecipes: [recipe],
		})),
		{ version: 1, standingPreferences: ["Local only"], priorities: {} },
	);
const proposal = {
	projectId: "alpha",
	repoIds: ["web"],
	title: "Add filter",
	request: "Show filtered rows",
	acceptanceCriteria: ["Can filter green rows"],
};

async function fixture(
	body: (f: ReturnType<typeof setup>) => void | Promise<void>,
) {
	const f = setup();
	try {
		await body(f);
	} finally {
		f.store.close();
		rmSync(f.dir, { recursive: true, force: true });
	}
}
function setup() {
	const dir = mkdtempSync(join(tmpdir(), "chat-start-"));
	const projects = registry();
	let store = FactoryStore.open(join(dir, "state"));
	return {
		dir,
		registry: projects,
		get store() {
			return store;
		},
		restart() {
			store.close();
			store = FactoryStore.open(join(dir, "state"));
		},
		commands() {
			return createChatCommands({
				store,
				registry: projects,
				operatorId: owner.id,
				tasks: createTaskService({ store, registry: projects }),
				repoPlans: createRepoPlanService({
					store,
					registry: projects,
					prepareJob: (_p, repoId, request) => ({
						repoId,
						configFingerprint: "fixture",
						options: { request, workflow: "pbt-simple", qualityProfile },
					}),
				}),
			});
		},
		draft(repos = ["web"]) {
			const threadId = store.conversations.createTopic(owner, {
				submissionId: "topic",
				title: "Alpha",
			});
			return store.conversations.proposeBrief(threadId, 0, {
				...proposal,
				repoIds: repos,
			});
		},
	};
}
const start = (brief: { threadId: string; version: number }) => ({
	threadId: brief.threadId,
	briefVersion: brief.version,
	submissionId: "start",
});

test("explicit_start_links_one_task_after_restart", () =>
	fixture((f) => {
		const input = start(f.draft());
		const first = f.commands().startTask(owner, input);
		f.restart();
		expect(f.commands().startTask(owner, input).id).toBe(first.id);
		expect(() =>
			f.commands().startTask(owner, { ...input, briefVersion: 2 }),
		).toThrow(/different action/);
		expect(f.store.tasks()).toHaveLength(1);
		expect(
			f.store.conversations.getThread(owner, input.threadId).topic.taskId,
		).toBe(first.id);
	}));
test("stale_or_ambiguous_brief_creates_no_task", () =>
	fixture((f) => {
		const old = f.draft(),
			current = f.store.conversations.proposeBrief(old.threadId, old.version, {
				...proposal,
				repoIds: [],
			});
		expect(() => f.commands().startTask(owner, start(old))).toThrow(/stale/i);
		expect(() =>
			f
				.commands()
				.startTask(owner, { ...start(current), submissionId: "ambiguous" }),
		).toThrow(/select/i);
		expect(f.store.tasks()).toHaveLength(0);
	}));
test("missing verification binding leaves one actionable blocker and no task", () =>
	fixture((f) => {
		const draft = f.draft(["api"]);
		for (let repeat = 0; repeat < 2; repeat++)
			expect(() => f.commands().startTask(owner, start(draft))).toThrow(
				/enroll exactly one trusted/,
			);
		expect(f.store.tasks()).toHaveLength(0);
		const notices = f.store.conversations.getThread(
			owner,
			draft.threadId,
		).items;
		expect(notices).toHaveLength(1);
		expect(notices[0].text).toMatch(/Start blocked/);
	}));

test("route_outside_charter_is_rejected", () =>
	fixture((f) => {
		expect(() =>
			f.commands().startTask(owner, start(f.draft(["not-enrolled"]))),
		).toThrow(/charter/i);
		expect(f.store.tasks()).toHaveLength(0);
	}));
test("chat_start_has_no_extra_approval", () =>
	fixture(async (f) => {
		const task = f.commands().startTask(owner, start(f.draft()));
		const scheduler = createScheduler({
			store: f.store,
			registry: f.registry,
			triageReady: () => false,
			prepareJob: () => null,
		});
		await scheduler.tickScheduler(Date.now());
		expect(f.store.getTask(task.id)?.state).toBe("running");
		expect(f.store.decisions()).toHaveLength(0);
		expect(f.store.jobsForTask(task.id).map((j) => j.key.repoId)).toEqual([
			"web",
		]);
	}));
test("single_repo_plan_with_pinned_recipe_reaches_exact_review", () =>
	fixture(async (f) => {
		const brief = f.draft();
		const task = f.commands().startTask(owner, start(brief));
		expect(task.repoPlan?.acceptance.scenario).toBe(recipe.scenario);
		expect(task.acceptanceCriteria).toEqual(proposal.acceptanceCriteria);
		const clonePath = join(f.dir, "web"),
			workspaceRoot = join(f.dir, "jobs");
		for (const path of [clonePath, workspaceRoot])
			mkdirSync(path, { mode: 0o700 });
		const git = (...args: string[]) =>
			execFileSync("git", args, { cwd: clonePath, stdio: "pipe" });
		git("init", "-b", "main");
		writeFileSync(join(clonePath, "app.txt"), "initial\n");
		git("add", "app.txt");
		git(
			"-c",
			"user.name=Fixture",
			"-c",
			"user.email=fixture@example.test",
			"commit",
			"-m",
			"initial",
		);
		const repo: EnrolledRepo = {
			projectId: "alpha",
			repoId: "web",
			clonePath,
			workspaceRoot,
			baseRef: "refs/heads/main",
			worktrunkPolicy: "hooks-disabled",
			qualityProfile,
		};
		const worktrees = new WorktreeProvisioner();
		f.store.reserveTask(task.id, 1, Date.now(), 2);
		const job = f.store.jobsForTask(task.id)[0],
			lease = f.store.reserveJob(job.key, Date.now())!;
		const base = await worktrees.resolveBase(repo);
		f.store.pinBase(lease, base);
		const workspace = await worktrees.ensureWorktree(job.key, repo, base);
		f.store.setWorkspace(lease, workspace);
		writeFileSync(join(workspace.path, "app.txt"), "candidate\n");
		f.store.reconcileJob(job.key, lease.version, "dead", {
			status: "completed",
		});
		const review = createLocalReviewService({
			store: f.store,
			registry: f.registry,
			worktrees,
			repos: [repo],
			operatorId: owner.id,
			capacity: 2,
			run: async () => ({
				sandboxId: "fixture",
				exitCode: 0,
				logs: "Smoked",
				startedAt: Date.now(),
				completedAt: Date.now(),
			}),
		});
		const packet = await review.verifyLocalTask(task.id);
		expect(packet?.recipe).toEqual(task.recipe);
		expect(packet?.candidateSet).toHaveLength(1);
		expect(packet?.candidateSet[0].headSha).not.toBe(
			packet?.candidateSet[0].baseSha,
		);
		expect(
			f.store.conversations.getThread(owner, brief.threadId).review?.packetId,
		).toBe(packet?.packetId);
		expect(
			f.store.conversations.getThread(owner, brief.threadId).items.at(-1)
				?.packetId,
		).toBe(packet?.packetId);
	}));

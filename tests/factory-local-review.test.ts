import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { execFileSync } from "node:child_process";
import {
	chmodSync,
	copyFileSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type {
	EnrolledRepo,
	IntegrationRecipeConfig,
} from "../extensions/eregion/factory/contracts.js";
import {
	createDashboardHandler,
	createFactoryDashboard,
} from "../extensions/eregion/factory/dashboard.js";
import { createLocalReviewService } from "../extensions/eregion/factory/local-review.js";
import {
	ProjectRegistry,
	recipeBinding,
} from "../extensions/eregion/factory/projects.js";
import {
	FACTORY_SCHEMA,
	FactoryStore,
} from "../extensions/eregion/factory/store.js";
import { readIntegrationLog } from "../extensions/eregion/factory/retention.js";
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

test("populated v14 through v18 upgrades preserve a paused decision, exact review and retained evidence", async () => {
	await exercise(async ({ service, store, taskId }) => {
		const packet = await service.verifyLocalTask(taskId);
		if (!packet) throw new Error("Missing fixture review packet");
		const review = service.requestLocalReview(packet.packetId);
		const now = Date.now();
		const task = {
			id: "beta-paused",
			projectId: "beta",
			title: "Beta fixture",
			request: "Pause here",
			source: { kind: "manual" as const, externalId: "beta-paused" },
			state: "queued" as const,
			version: 0,
			createdAt: now,
			charterVersion: 1,
		};
		store.submitTask(task, now);
		store.reserveTask(task.id, 1, now, 2, () => ({
			repoId: "api",
			configFingerprint: "fixture",
			options: {
				request: task.request,
				qualityProfile: {
					required: ["unit"],
					commands: { unit: "true" },
					timeoutMs: 1000,
				},
			},
		}));
		const job = store.jobsForTask(task.id)[0];
		const lease = store.reserveJob(job.key, now);
		if (!lease) throw new Error("Could not reserve the waiting fixture");
		store.reconcileJob(
			job.key,
			lease.version,
			"dead",
			{
				status: "paused",
				checkpointId: "beta-checkpoint",
				request: {
					kind: "clarification",
					payload: {
						questions: [
							{ id: "choice", text: "Which output?", options: ["A", "B"] },
						],
					},
				},
			},
			now,
			operator.id,
		);
		const decision = store
			.decisions()
			.find(({ scope }) => scope.taskId === task.id);
		if (!decision) throw new Error("No paused decision found");
		const threadId = store.conversations.createTopic(operator, {
			submissionId: "migration",
			title: "An existing Phase 01 discussion",
		});
		store.conversations.postMessage(operator, {
			submissionId: "question",
			threadId,
			text: "Will my messages survive?",
		});
		for (const version of [14, 15, 16, 17, 18]) {
			const dir = join(dirname(store.stateDir), `version-${version}`);
			mkdirSync(dir, { mode: 0o700 });
			const source = new Database(join(store.stateDir, "factory.sqlite"), {
				readonly: true,
			});
			const file = join(dir, "factory.sqlite");
			try {
				source.run("VACUUM INTO ?", [file]);
			} finally {
				source.close();
			}
			chmodSync(file, 0o600);
			const fixture = new Database(file);
			try {
				fixture.exec(`
          DROP TABLE hosted_phases;
          DROP TABLE update_install_intents; DROP TABLE update_candidates;
          DROP TABLE schedule_occurrences; DROP TABLE schedules;
          DROP TABLE maintenance_control;
          DROP TABLE factory_commands;
          DROP TABLE agent_turn_profiles; DROP TABLE agent_revisions;
          DROP TABLE settings_control_manifest; DROP TABLE settings_revisions; DROP TABLE settings_secrets;
        `);
				if (version < 18)
					fixture.exec(
						"DROP TABLE preview_bundles; DROP TABLE previews; DROP TABLE project_provisions;",
					);
				if (version < 17)
					fixture.exec(
						"DROP TABLE project_runtime_generation; DROP TABLE project_enrollment_revisions;",
					);
				if (version < 16)
					fixture.exec(
						"DROP TABLE worker_activity; DROP TABLE worker_activity_cursor; DROP INDEX events_task_cursor; ALTER TABLE chat_messages DROP COLUMN packet;",
					);
				if (version === 14)
					fixture.exec(
						"DROP TABLE chat_topics; DROP TABLE chat_briefs; DROP TABLE chat_messages; DROP TABLE chat_submissions; DROP TABLE chat_turns;",
					);
				fixture.exec(
					`PRAGMA user_version=${version}; PRAGMA wal_checkpoint(TRUNCATE);`,
				);
			} finally {
				fixture.close();
			}
			const recovery = join(dir, "before-migration.sqlite");
			copyFileSync(file, recovery);
			chmodSync(recovery, 0o600);
			for (let restart = 0; restart < 2; restart++) {
				const migrated = FactoryStore.open(dir);
				try {
					expect(migrated.getTask(task.id)?.state).toBe("waiting");
					expect(migrated.getDecision(decision.requestId)).toEqual(decision);
					expect(migrated.latestReviewPacket(taskId)).toEqual(packet);
					expect(migrated.getDecision(review.requestId)).toEqual(review);
					const artifact = migrated.getArtifact(packet.evidence.artifactIds[0]);
					if (!artifact)
						throw new Error("Evidence index did not survive migration");
					expect(readIntegrationLog(artifact)).toBe("Integration output");
					expect(
						migrated.conversations.getConversation(operator).topics,
					).toHaveLength(version === 14 ? 0 : 1);
					if (version === 15)
						expect(
							migrated.conversations.getThread(operator, threadId).turnStatus,
						).toBe("pending");
				} finally {
					migrated.close();
				}
			}
			expect(readFileSync(recovery).readUInt32BE(60)).toBe(version);
			expect(readFileSync(file).readUInt32BE(60)).toBe(FACTORY_SCHEMA);
			const tooNew = new Database(file);
			try {
				tooNew.exec(`PRAGMA user_version=${FACTORY_SCHEMA + 1};`);
			} finally {
				tooNew.close();
			}
			expect(() => FactoryStore.open(dir)).toThrow(
				"Unsupported factory schema",
			);
		}
	});
});

test("an exact historical packet page never offers approval for a newer packet", async () => {
	await exercise(async ({ service, store, taskId, registry }) => {
		const old = await service.verifyLocalTask(taskId);
		const workspace = store.jobsForTask(taskId)[0].workspace;
		if (!old || !workspace) throw new Error("Fixture evidence unavailable");
		service.requestLocalReview(old.packetId);
		for (const { workspace } of store.jobsForTask(taskId)) {
			if (!workspace) throw new Error("Missing fixture workspace");
			writeFileSync(
				join(workspace.path, "contract.txt"),
				"revised candidate\n",
			);
		}
		const current = await service.verifyLocalTask(taskId);
		if (!current) throw new Error("Missing current packet");
		service.requestLocalReview(current.packetId);
		const origin = "http://127.0.0.1:4318",
			secret = "fixture-only";
		const handle = createDashboardHandler(
			createFactoryDashboard({
				secret,
				store,
				registry,
				actor: operator,
				allowsScope: () => true,
				localReview: service,
			}),
			() => origin,
		);
		const session = await handle(
			new Request(`${origin}/session`, {
				method: "POST",
				headers: { origin },
				body: JSON.stringify({ secret }),
			}),
		);
		const cookie = session.headers.get("set-cookie")?.split(";")[0] ?? "";
		async function page(packetId: string) {
			return (
				await handle(
					new Request(`${origin}/tasks/${taskId}?packet=${packetId}`, {
						headers: { cookie },
					}),
				)
			).text();
		}
		expect(await page(current.packetId)).toContain("Accept exact packet");
		const history = await page(old.packetId);
		expect(history).toContain(`${old.packetId}</code> v1 (stale)`);
		expect(history).not.toContain("Accept exact packet");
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

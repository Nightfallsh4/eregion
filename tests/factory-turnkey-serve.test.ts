import { expect, test } from "bun:test";
import { setTimeout as delay } from "node:timers/promises";
import { createHash } from "node:crypto";
import {
	FACTORY_PLANNER_GUIDANCE,
	type DecisionRequest,
	type Canary,
	type Task,
} from "../extensions/eregion/factory/contracts.js";
import { FactoryStore } from "../extensions/eregion/factory/store.js";
import { parsePinnedQuality } from "../extensions/eregion/factory/worker.js";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

function fixture() {
	const dir = mkdtempSync(join(tmpdir(), "factory-doctor-"));
	const file = join(dir, "config.json");
	const repo = join(dir, "clone");
	const workspaceRoot = join(dir, "workspaces");
	const sandboxRunner = join(dir, "fixture-podman");
	const stateDir = join(dir, "new-state");
	const image = `sha256:${"a".repeat(64)}`;
	for (const path of [repo, workspaceRoot]) mkdirSync(path, { mode: 0o700 });
	const result = Bun.spawnSync(["git", "init", "-b", "main", repo]);
	if (result.exitCode !== 0)
		throw new Error("Could not initialise fixture repo");
	writeFileSync(
		sandboxRunner,
		`#!/bin/sh\ncase "$1" in\ninfo) printf '%s\\n' true ;;\nimage) [ "$2" = inspect ] || exit 9; printf '%s\\n' '${image}' ;;\n*) exit 9 ;;\nesac\n`,
		{ mode: 0o700 },
	);
	const secret = "do-not-leak-private-dashboard-secret";
	const config = {
		stateDir,
		operatorId: "owner",
		repos: [
			{
				projectId: "alpha",
				repoId: "app",
				clonePath: repo,
				workspaceRoot,
				baseRef: "refs/heads/main",
				worktrunkPolicy: "hooks-disabled",
				qualityProfile: {
					required: ["unit"],
					commands: { unit: "true" },
					timeoutMs: 1000,
				},
			},
		],
		sandbox: { runner: sandboxRunner, image },
		dashboard: { port: 0, secret },
		projects: [
			{
				id: "alpha",
				productContext: "fixture",
				version: 1,
				repos: [{ id: "app" }],
				workflows: ["b"],
				actions: ["create-branch"],
				goals: ["fixture"],
			},
		],
		intent: {
			version: 1,
			standingPreferences: ["test"],
			priorities: { alpha: 1 },
		},
	};
	const save = (extra = {}) =>
		writeFileSync(file, JSON.stringify({ ...config, ...extra }), {
			mode: 0o600,
		});
	save();
	return {
		stateDir,
		repo,
		config,
		secret,
		save,
		cleanup: () => rmSync(dir, { recursive: true, force: true }),
		run: (...args: string[]) =>
			Bun.spawnSync([
				process.execPath,
				"extensions/eregion/factory/cli.ts",
				...args,
				"--config",
				file,
			]),
	};
}

test("doctor_is_nonmutating_without_secrets; local_mode_requires_no_github_clients", () => {
	const f = fixture();
	try {
		const result = f.run("doctor");
		expect(result.exitCode).toBe(0);
		const output = result.stdout.toString();
		expect(output).not.toContain(f.secret);
		expect(JSON.parse(output)).toMatchObject({
			config: "valid",
			worktrunk: { schema: 2 },
			runner: { rootless: true, imagePresent: true },
			database: { schema: 0, migrationsNeeded: true },
			capabilities: {
				management: "legacy rule-based",
				release: "disabled",
				ingress: "disabled",
				dashboard: "enabled",
			},
		});
		expect(existsSync(f.stateDir)).toBe(false);
	} finally {
		f.cleanup();
	}
});

test("unsupported_enabled_features_are_reported_not_silently_skipped", () => {
	const f = fixture();
	try {
		f.save({
			management: {
				endpoint: "http://localhost:33233/chat",
				models: { firstMate: "a", projectManager: "b" },
			},
		});
		const invalid = f.run("doctor");
		expect(invalid.exitCode).not.toBe(0);
		expect(invalid.stderr.toString()).toContain("literal 127.0.0.1");
		expect(existsSync(f.stateDir)).toBe(false);
	} finally {
		f.cleanup();
	}
});

test("dashboard_config_with_operator_secret_must_be_outside_worker_roots", () => {
	const f = fixture();
	try {
		const config = join(f.repo, "config.json");
		writeFileSync(config, JSON.stringify(f.config), { mode: 0o600 });
		const result = Bun.spawnSync([
			process.execPath,
			"extensions/eregion/factory/cli.ts",
			"doctor",
			"--config",
			config,
		]);
		expect(result.exitCode).not.toBe(0);
		expect(result.stderr.toString()).toContain(
			"outside worker and state roots",
		);
		expect(result.stderr.toString()).not.toContain(f.secret);
	} finally {
		f.cleanup();
	}
});

const smokeImage = process.env.EREGION_FACTORY_SMOKE_IMAGE;
const knownGood = "# Known-good planner guidance\nFixture baseline phrase\n";

function seedComparableBaseline(
	stateDir: string,
	repo: {
		projectId: string;
		repoId: string;
		clonePath: string;
		workspaceRoot: string;
		baseRef: string;
		worktrunkPolicy: string;
		qualityProfile: {
			required: string[];
			commands: Record<string, string>;
			timeoutMs: number;
		};
	},
	ownerClone: string,
) {
	const store = FactoryStore.open(stateDir);
	try {
		const targetProjectId = repo.projectId;
		const digest = createHash("sha256").update(knownGood).digest("hex");
		const known = {
			targetProjectId,
			resourceId: FACTORY_PLANNER_GUIDANCE,
			revision: fixtureGit(ownerClone, "rev-parse", "HEAD"),
			digest,
		};
		store.initialiseLocalResource({
			ownerProjectId: "other",
			ownerRepoId: "front",
			active: known,
			knownGood: known,
		});
		const workerFingerprint = createHash("sha256")
			.update(
				JSON.stringify([
					"owner",
					repo.projectId,
					repo.repoId,
					repo.clonePath,
					repo.workspaceRoot,
					repo.baseRef,
					repo.worktrunkPolicy,
					"/usr/bin/podman",
					smokeImage,
				]),
			)
			.digest("hex");
		const now = Date.now() - 5000;
		for (let i = 0; i < 10; i++) {
			const id = `baseline-${i}`;
			store.submitTask(
				{
					id,
					projectId: targetProjectId,
					title: id,
					request: "Seed a comparable fixture measurement",
					source: { kind: "manual", externalId: id },
					charterVersion: 1,
					version: 0,
					createdAt: now,
					state: "queued",
				},
				now,
			);
			store.reserveTask(id, 1, now, 2, () => ({
				repoId: repo.repoId,
				configFingerprint: workerFingerprint,
				options: {
					workflow: "pbt-simple",
					qualityProfile: parsePinnedQuality(repo.qualityProfile),
					request: id,
				},
			}));
			const job = store.jobsForTask(id)[0];
			const lease = store.reserveJob(
				job.key,
				now,
				undefined,
				1,
				FACTORY_PLANNER_GUIDANCE,
			);
			if (!lease) throw new Error("Could not seed comparable fixture baseline");
			store.reconcileJob(
				job.key,
				lease.version,
				"dead",
				{ status: "completed" },
				now + 100,
			);
		}
		const failed = {
			projectId: "other",
			taskId: "outcome-only",
			repoId: "front",
			jobId: "outcome-only",
		};
		const failureLease = store.reserveJob(failed, now);
		if (!failureLease) throw new Error("Could not seed a fixture failure");
		store.reconcileJob(
			failed,
			failureLease.version,
			"dead",
			{ status: "failed" },
			now + 200,
		);
	} finally {
		store.close();
	}
}
function fixtureGit(cwd: string, ...args: string[]) {
	const result = Bun.spawnSync(["git", ...args], {
		cwd,
		stdout: "pipe",
		stderr: "pipe",
	});
	if (result.exitCode !== 0)
		throw new Error(`Fixture git failed: ${result.stderr.toString()}`);
	return result.stdout.toString().trim();
}
async function waitFor<T>(
	inspect: () => Promise<T | undefined> | T | undefined,
) {
	for (let i = 0; i < 300; i++) {
		const value = await inspect();
		if (value !== undefined) return value;
		await delay(200);
	}
	throw new Error("Factory smoke timed out waiting for the expected state");
}

test.skipIf(!smokeImage)(
	"stock_process_browser_to_local_review and improvement canary (real Worktrunk and rootless Podman)",
	async () => {
		const root = mkdtempSync(join(tmpdir(), "factory-stock-smoke-"));
		const file = join(root, "config.json");
		const secret = "disposable-fixture-only";
		const recipe = {
			id: "pair",
			version: 1,
			scenario: "The frontend accepts the backend contract",
			repoIds: ["back", "front"],
			executable: "/opt/eregion/factory-agent/bin/check-pair",
			args: [],
			timeoutMs: 5000,
		};
		const models = new Set<string>();
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			async fetch(request) {
				const wire = (await request.json()) as {
					model: string;
					messages: { content: string }[];
				};
				const ctx = JSON.parse(wire.messages[1].content);
				models.add(wire.model);
				const reply =
					wire.model === "fixture-improvement"
						? [
								{
									targetResource: FACTORY_PLANNER_GUIDANCE,
									observedPattern: "Fixture failure",
									predictedBenefit: "Better gate pass rate",
									supportingSummaryIds: [ctx.summaries[0].summaryId],
									risk: "Pilot only",
									measure: "Required quality pass rate",
									rollbackStrategy: "Restore baseline guidance",
								},
							]
						: ctx.purpose === "workflow-clarification"
							? {
									kind: "escalate",
									proposal: "Choose blue",
									unresolvedQuestionIds: ["colour"],
									options: ["green", "blue"],
									recommendation: "blue",
									costOfWaiting: "Delivery waits for the choice",
								}
							: ctx.purpose === "retry-review"
								? {
										kind: "request_permission",
										operation: "add_one_retry",
										reason: "Fixture scoped retry",
									}
								: ctx.purpose === "portfolio-allocation"
									? {
											projectId: ctx.projects[0].projectId,
											reason: "Fixture recommendation",
										}
									: ctx.purpose === "operator-question"
										? {
												kind: "answer",
												answers: { operator: `Answer from ${wire.model}` },
											}
										: wire.model === "fixture-pm" &&
												ctx.task?.repoIds?.length === 2
											? {
													kind: "repo_plan",
													recipeId: recipe.id,
													plan: {
														acceptance: {
															scenario: recipe.scenario,
															repoIds: recipe.repoIds,
														},
														jobs: recipe.repoIds.map((repoId) => ({
															repoId,
															request: ctx.task.request,
															dependsOn: repoId === "front" ? ["back"] : [],
															workflow: "b",
														})),
													},
												}
											: {
													kind: "dispatch",
													workflow: ctx.task?.workflow ?? "b",
												};
				return Response.json({
					choices: [{ message: { content: JSON.stringify(reply) } }],
				});
			},
		});
		const repos = [
			["pilot", "back"],
			["pilot", "front"],
			["other", "front"],
		].map(([projectId, repoId]) => {
			const clonePath = join(root, `${projectId}-${repoId}-clone`);
			const workspaceRoot = join(root, `${projectId}-${repoId}-work`);
			for (const dir of [clonePath, workspaceRoot])
				mkdirSync(dir, { mode: 0o700 });
			fixtureGit(clonePath, "init", "-b", "main");
			writeFileSync(join(clonePath, "contract.txt"), "initial\n");
			if (projectId === "other") {
				mkdirSync(join(clonePath, "prompts"));
				writeFileSync(join(clonePath, FACTORY_PLANNER_GUIDANCE), knownGood);
			}
			fixtureGit(clonePath, "add", ".");
			fixtureGit(
				clonePath,
				"-c",
				"user.name=Fixture",
				"-c",
				"user.email=fixture@example.test",
				"commit",
				"-m",
				"initial",
			);
			return {
				projectId,
				repoId,
				clonePath,
				workspaceRoot,
				baseRef: "refs/heads/main",
				worktrunkPolicy: "hooks-disabled",
				qualityProfile: {
					required: ["unit"],
					commands: { unit: "test -s contract.txt" },
					timeoutMs: 1000,
				},
			};
		});
		writeFileSync(
			file,
			JSON.stringify({
				stateDir: join(root, "state"),
				operatorId: "owner",
				repos,
				sandbox: { runner: "/usr/bin/podman", image: smokeImage },
				dashboard: { port: 0, secret },
				management: {
					endpoint: `http://127.0.0.1:${server.port}/v1/chat/completions`,
					models: {
						firstMate: "fixture-fm",
						projectManager: "fixture-pm",
						improvement: "fixture-improvement",
					},
				},
				improvement: {
					resources: { other: [FACTORY_PLANNER_GUIDANCE] },
					localResources: [
						{
							ownerProjectId: "other",
							targetProjectId: "pilot",
							resourceId: FACTORY_PLANNER_GUIDANCE,
							minimumSample: 10,
						},
					],
				},
				projects: ["pilot", "other"].map((id) => ({
					id,
					version: 1,
					goals: ["fixture"],
					productContext: id,
					repos: repos
						.filter((repo) => repo.projectId === id)
						.map((repo) => ({ id: repo.repoId })),
					workflows: ["b", "pbt-simple", "pbt-interactive"],
					actions: ["create-branch", "add_one_retry"],
					retryCeiling: 1,
					integrationRecipes: id === "pilot" ? [recipe] : undefined,
				})),
				intent: {
					version: 1,
					standingPreferences: ["fixture"],
					priorities: { pilot: 1, other: 1 },
				},
			}),
			{ mode: 0o600 },
		);
		seedComparableBaseline(join(root, "state"), repos[1], repos[2].clonePath);
		let log = "";
		function launch() {
			const child = Bun.spawn(
				[process.execPath, "run", "factory", "--", "serve", "--config", file],
				{ stdout: "pipe", stderr: "pipe" },
			);
			let output = "";
			const stderr = new Response(child.stderr).text();
			const stdout = (async () => {
				for await (const buffer of child.stdout) {
					const text = Buffer.from(buffer).toString("utf8");
					output += text;
					log += text;
				}
			})();
			return {
				child,
				output: () => output,
				async stop() {
					if (child.exitCode === null) child.kill("SIGTERM");
					await child.exited;
					await stdout;
					const errors = await stderr;
					if (child.exitCode !== 0 && errors) console.error(errors);
				},
			};
		}
		let running = launch();
		let origin = "";
		let cookie = "";
		let path = "";
		async function signIn() {
			origin = await waitFor(() => {
				if (running.child.exitCode !== null)
					throw new Error("Stock CLI exited during startup");
				return /dashboard at (http:\/\/127\.0\.0\.1:\d+)/.exec(
					running.output(),
				)?.[1];
			});
			const session = await fetch(`${origin}/session`, {
				method: "POST",
				redirect: "manual",
				headers: { origin },
				body: new URLSearchParams({ secret }),
			});
			expect(session.status).toBe(303);
			cookie = session.headers.get("set-cookie")?.split(";")[0] ?? "";
		}
		try {
			await signIn();
			const post = (path: string, fields: Record<string, string>) =>
				fetch(`${origin}${path}`, {
					method: "POST",
					redirect: "manual",
					headers: { origin, cookie },
					body: new URLSearchParams(fields),
				});
			async function task(
				projectId: string,
				repoIds: string,
				request: string,
				submissionId: string,
				workflow = "b",
			) {
				const reply = await post("/api/tasks", {
					projectId,
					repoIds,
					request,
					submissionId,
					title: `Fixture ${submissionId}`,
					workflow,
				});
				expect(reply.status).toBe(303);
				const location = reply.headers.get("location");
				if (!location) throw new Error("Missing task link");
				path = location;
				return location;
			}
			const detail = async (path: string) =>
				(await (
					await fetch(`${origin}/api${path}`, { headers: { cookie } })
				).json()) as Task & {
					jobs: {
						jobId: string;
						runId: string;
						state: string;
						repoId: string;
					}[];
					packet?: {
						packetId: string;
						stale: boolean;
						evidence: { result: string; artifactIds: number[] };
					};
				};
			const requests = async () =>
				(
					(await (
						await fetch(`${origin}/api/requests`, { headers: { cookie } })
					).json()) as { requests: DecisionRequest[] }
				).requests;
			const paused = await task(
				"pilot",
				"front",
				"Pause: choose delivery",
				"pause",
				"pbt-interactive",
			);
			const clarification = await waitFor(async () =>
				(await requests()).find(
					(r) =>
						r.kind === "clarification" &&
						r.scope.taskId === paused.split("/").at(-1) &&
						r.thread?.stage === "operator",
				),
			);
			expect(clarification.thread?.turns.map(({ role }) => role)).toEqual([
				"project-manager",
				"first-mate",
			]);
			const waitingJob = (await detail(paused)).jobs[0];
			const other = await task("other", "front", "Separate project", "other");
			await waitFor(async () =>
				(await detail(other)).state === "completed" ? true : undefined,
			);
			expect((await detail(paused)).state).toBe("waiting");
			await running.stop();
			running = launch();
			await signIn();
			const answer = () =>
				post(`/api/requests/${clarification.requestId}/resolve`, {
					action: "answer",
					version: String(clarification.version),
					"answer.colour": "blue",
				});
			expect((await answer()).status).toBe(303);
			expect((await answer()).status).toBe(303);
			await waitFor(async () =>
				(await detail(paused)).state === "completed" ? true : undefined,
			);
			expect((await detail(paused)).jobs).toMatchObject([
				{
					jobId: waitingJob.jobId,
					runId: waitingJob.runId,
					state: "completed",
				},
			]);
			path = await task("pilot", "back,front", "Compatible pair", "compatible");
			const taskId = path.split("/").at(-1) ?? "";
			for (const target of ["first-mate", "project-manager"])
				expect(
					(
						await post("/api/requests", {
							taskId,
							target,
							question: "How is the task progressing?",
							submissionId: target,
						})
					).status,
				).toBe(303);
			const packet = await waitFor(async () => (await detail(path)).packet);
			expect(packet.evidence.result).toBe("passed");
			const artifact = await fetch(
				`${origin}/api/packets/${packet.packetId}/artifacts/${packet.evidence.artifactIds[0]}`,
				{ headers: { cookie } },
			);
			expect(artifact.status).toBe(200);
			expect(await artifact.text()).toContain(
				"Frontend accepted the backend response",
			);
			const review = await waitFor(async () =>
				(await requests()).find(
					(request) =>
						request.kind === "local_review" && request.scope.taskId === taskId,
				),
			);
			expect(
				(
					await post(`/api/requests/${review.requestId}/resolve`, {
						version: String(review.version),
						action: "approve",
					})
				).status,
			).toBe(303);
			expect(
				(await requests())
					.filter(
						(r) =>
							r.thread?.origin.kind === "operator" && r.status === "resolved",
					)
					.map((r) => r.resolution?.actor.role)
					.sort(),
			).toEqual(["first-mate", "project-manager"]);
			const broken = await task(
				"pilot",
				"front,back",
				"Break: fixture contract",
				"broken",
			);
			await waitFor(async () =>
				(await detail(broken)).state === "blocked" &&
				(
					await (
						await fetch(`${origin}${broken}`, { headers: { cookie } })
					).text()
				).includes("Required local integration failed")
					? true
					: undefined,
			);
			expect((await detail(broken)).packet).toBeUndefined();
			const resolve = (request: DecisionRequest, action: "approve" | "deny") =>
				post(`/api/requests/${request.requestId}/resolve`, {
					version: String(request.version),
					action,
				});
			const moved = await task(
				"pilot",
				"front,back",
				"Compatible pair",
				"moved",
			);
			const movedReview = await waitFor(async () =>
				(await requests()).find(
					(r) =>
						r.kind === "local_review" &&
						r.scope.taskId === moved.split("/").at(-1),
				),
			);
			const changed = (await detail(moved)).jobs.find(
				(job) => job.repoId === "front",
			);
			if (!changed)
				throw new Error("Missing candidate worktree for moved-packet check");
			const work = join(repos[1].workspaceRoot, changed.jobId);
			writeFileSync(join(work, "contract.txt"), "Changed after verification\n");
			fixtureGit(work, "add", "contract.txt");
			fixtureGit(
				work,
				"-c",
				"user.name=Fixture",
				"-c",
				"user.email=fixture@example.test",
				"commit",
				"-m",
				"Move fixture candidate",
			);
			expect((await resolve(movedReview, "approve")).status).toBe(409);
			expect((await detail(moved)).packet?.stale).toBe(true);
			for (const action of ["approve", "deny"] as const) {
				const failed = await task(
					"other",
					"front",
					"Fail: scoped retry",
					`retry-${action}`,
				);
				const retry = await waitFor(async () =>
					(await requests()).find(
						(r) =>
							r.kind === "permission" &&
							r.payload.operation === "add_one_retry" &&
							r.scope.taskId === failed.split("/").at(-1),
					),
				);
				const original = (await detail(failed)).jobs[0].jobId;
				expect((await resolve(retry, action)).status).toBe(303);
				expect((await resolve(retry, action)).status).toBe(303);
				await waitFor(async () =>
					(await detail(failed)).state === "failed" ? true : undefined,
				);
				const attempts = (await detail(failed)).jobs;
				expect(attempts.filter(({ jobId }) => jobId !== original)).toHaveLength(
					action === "approve" ? 1 : 0,
				);
				expect(
					(await requests()).filter(
						(r) =>
							r.kind === "permission" && r.scope.taskId === retry.scope.taskId,
					),
				).toHaveLength(1);
			}
			const proposal = await waitFor(async () =>
				(await requests()).find(
					(request) =>
						request.kind === "improvement" && request.status === "pending",
				),
			);
			expect(models.has("fixture-improvement")).toBe(true);
			expect((await resolve(proposal, "approve")).status).toBe(303);
			expect((await resolve(proposal, "approve")).status).toBe(303);
			const portfolio = async () =>
				(await (
					await fetch(`${origin}/api/portfolio`, { headers: { cookie } })
				).json()) as { tasks: Task[]; canaries: Canary[] };
			const activation = await waitFor(async () =>
				(await requests()).find(
					(request) =>
						request.kind === "canary" &&
						request.payload.operation === "activate_factory_resource",
				),
			);
			expect((await portfolio()).canaries).toHaveLength(0);
			expect(
				(await portfolio()).tasks.filter((task) => task.improvement),
			).toHaveLength(1);
			expect((await resolve(activation, "approve")).status).toBe(303);
			const pilotSample = await task(
				"pilot",
				"front",
				"Fixture guidance: Fixture candidate phrase",
				"pilot-guidance",
				"pbt-simple",
			);
			const otherSample = await task(
				"other",
				"front",
				"Fixture no guidance",
				"other-guidance",
				"pbt-simple",
			);
			await waitFor(async () => {
				const samples = await Promise.all([
					detail(pilotSample),
					detail(otherSample),
				]);
				if (
					samples.some(({ state }) => state === "blocked" || state === "failed")
				)
					throw new Error(`Guidance sample failed: ${JSON.stringify(samples)}`);
				return samples.every(({ state }) => state === "completed")
					? true
					: undefined;
			});
			expect((await portfolio()).canaries[0]?.state).toBe("inconclusive");
			for (let index = 0; index < 9; index++)
				await task(
					"pilot",
					"front",
					index === 8
						? "Fail: canary fixture"
						: "Fixture guidance: Fixture candidate phrase",
					`trial-${index}`,
					"pbt-simple",
				);
			const rollback = await waitFor(async () =>
				(await requests()).find(
					(request) =>
						request.kind === "canary" &&
						request.payload.operation === "restore_factory_resource",
				),
			);
			expect((await portfolio()).canaries[0]).toMatchObject({
				state: "regressed",
				samples: { passed: 9, failed: 1 },
			});
			const waiting = await task(
				"pilot",
				"front",
				"Fixture guidance: Fixture baseline phrase",
				"rollback-guidance",
				"pbt-simple",
			);
			await waitFor(async () =>
				(await detail(waiting)).blocker?.includes("canary has stopped")
					? true
					: undefined,
			);
			expect((await resolve(rollback, "approve")).status).toBe(303);
			await waitFor(async () =>
				(await detail(waiting)).state === "completed" ? true : undefined,
			);
			for (const { clonePath } of repos)
				expect(fixtureGit(clonePath, "remote")).toBe("");
		} catch (error) {
			const detail =
				origin && cookie && path
					? await (await fetch(`${origin}/api${path}`, { headers: { cookie } }))
							.text()
							.catch(() => "")
					: "";
			throw new Error(
				`Stock smoke failed: ${String(error)}\n${log}\n${detail}`,
				{ cause: error },
			);
		} finally {
			await running.stop();
			server.stop(true);
			rmSync(root, { recursive: true, force: true });
		}
	},
	250_000,
);

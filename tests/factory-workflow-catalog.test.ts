import { afterEach, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { WorkerInvocation } from "../extensions/eregion/factory/contracts.js";
import {
	createDashboardHandler,
	createFactoryDashboard,
} from "../extensions/eregion/factory/dashboard.js";
import { ManagerService } from "../extensions/eregion/factory/managers.js";
import { createReviewPacketService } from "../extensions/eregion/factory/review-packet.js";
import { ProjectRegistry } from "../extensions/eregion/factory/projects.js";
import { FactoryStore } from "../extensions/eregion/factory/store.js";
import { createTaskService } from "../extensions/eregion/factory/tasks.js";
import {
	readWorkerCheckpoint,
	runRepoJob,
} from "../extensions/eregion/factory/worker.js";
import { selectFactoryWorkflow } from "../extensions/eregion/factory/workflow-policy.js";
import { WorktreeProvisioner } from "../extensions/eregion/factory/worktrees.js";
import { REVIEW_BUNDLE } from "../extensions/eregion/factory/reviewer-candidate.js";
import { RUNS_DIR } from "../extensions/eregion/one-for-all/constants.js";
import { runWorkflow } from "../extensions/eregion/one-for-all/orchestrator.js";

const cleanup: Array<() => void> = [];
afterEach(() => {
	for (const close of cleanup.splice(0).reverse()) close();
});
const origin = "http://127.0.0.1:4318";
const actor = { id: "owner", role: "operator" } as const;

const fakePhase = `
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
const { task } = JSON.parse(fs.readFileSync(0, 'utf8'));
const log = (name) => fs.appendFileSync('calls', name + '\\n');
let handoff;
if (/isolated (?:design preview|reviewable static UI mockup)|Create an isolated, reviewable/.test(task)) {
  log('design');
  const path = task.match(/^Preview directory: (.+)$/m)[1];
  fs.writeFileSync(path + '/index.html', '<h1>' + (task.includes('use blue') ? 'Blue' : 'Initial') + '</h1><script>alert(1)</script>');
  handoff = { phase: 'design', summary: 'Preview ready', artifacts: [{ path: path + '/index.html', action: 'created' }] };
} else if (task.includes('Plan this PBR/DPBR request')) {
  log('plan');
  const p = task.match(/exact Builder plan at (.+?);/)[1];
  fs.writeFileSync(p, '# Plan\\n\\n## Acceptance Criteria\\n\\n- Fixture is correct\\n');
  handoff = { phase: 'plan', summary: 'planned', builderPlanPath: p, artifacts: [{ path: p, action: 'created' }] };
} else if (task.includes('Plan this request:')) {
  log('plan');
  handoff = { type: 'clarification_request', phase: 'plan', questions: [{ id:'q', question:'Which label?', allowFreeform:true }] };
} else if (task.includes('Review build iteration')) {
  log('review');
  if (fs.existsSync('../passing-review')) {
    execFileSync('git', ['add','--','fixture.txt']);
    execFileSync('git', ['commit','-m','review: approve fixture']);
    const commitSha = execFileSync('git', ['rev-parse','HEAD'], { encoding:'utf8' }).trim();
    handoff = { phase: 'review', summary:'review passed', status:'pass', commitSha, reviewedAcceptanceCriteria:['Fixture is correct'], gitDiffSummary:'Fixture updated', testRuns:[{command:'true',exitCode:0,stdout:'',stderr:''}], issues:[] };
  } else handoff = { phase: 'review', summary: 'review failed', status:'fail', reviewedAcceptanceCriteria: ['Fixture is correct'], gitDiffSummary: 'Missing behavior', testRuns: [{command:'true', exitCode:0, stdout:'', stderr:''}], issues:[{ id:'missing', severity:'error', description:'Missing behavior', test:'Fixture' }] };
} else {
  log('build');
  fs.writeFileSync('fixture.txt', 'updated');
  handoff = { phase: 'build', summary: 'built', artifacts: [{ path: 'fixture.txt', action: 'modified' }] };
}
console.log(JSON.stringify({ type:'message_end', message:{role:'assistant', stopReason:'stop', content:[{type:'text',text:JSON.stringify(handoff)}]} }));
`;

function fixture(
	workflow: WorkerInvocation["options"]["workflow"] = "dpbr",
	passingReview = false,
) {
	const dir = mkdtempSync(join(tmpdir(), "factory-workflow-"));
	cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
	const cwd = join(dir, "work");
	mkdirSync(cwd);
	if (passingReview) writeFileSync(join(dir, "passing-review"), "yes");
	const git = (...args: string[]) =>
		execFileSync("git", args, {
			cwd,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "pipe"],
		}).trim();
	git("init", "-b", "factory/job");
	git("config", "user.email", "fixture@example.test");
	git("config", "user.name", "Fixture");
	writeFileSync(join(cwd, "fixture.txt"), "base");
	git("add", "fixture.txt");
	git("commit", "-m", "fixture base");
	const baseSha = git("rev-parse", "HEAD");
	const phaseEntrypoint = join(dir, "fake.mjs");
	writeFileSync(phaseEntrypoint, fakePhase);
	const registry = new ProjectRegistry(
		[
			{
				id: "alpha",
				repos: [{ id: "app" }],
				workflows: ["dpbr", "pbr-simple", "b"],
				actions: ["create-branch"],
				version: 1,
				productContext: "Fixture",
				goals: ["Serve customers"],
			},
		],
		{ version: 1, standingPreferences: ["Review designs"], priorities: {} },
	);
	const stateDir = join(dir, "state");
	let store = FactoryStore.open(stateDir);
	cleanup.push(() => store.close());
	const tasks = createTaskService({ store, registry });
	const task = tasks.submitTask({
		projectId: "alpha",
		title: "Fixture",
		request: "Fix the fixture",
		source: { kind: "manual", externalId: "fixture" },
	});
	const key = {
		projectId: "alpha",
		repoId: "app",
		taskId: task.id,
		jobId: "job",
	};
	const options = {
		request: task.request,
		workflow,
		qualityProfile: {
			commands: { unit: "touch quality-ran" },
			required: ["unit"],
			timeoutMs: 2000,
		},
	};
	const job = store.submitJob(
		key,
		task.title,
		options,
		"fingerprint",
		Date.now(),
	);
	const input = {
		key,
		runId: job.runId,
		workspace: { path: cwd, branch: "factory/job", baseSha },
		options,
	};
	const pi = { appendEntry() {}, sendMessage() {} } as never;
	const model = { provider: "fake", id: "fixture" };
	const ctx = {
		cwd,
		hasUI: false,
		modelRegistry: {
			find: () => model,
			getAvailable: () => [model],
			hasConfiguredAuth: () => true,
		},
		ui: {},
		sessionManager: { getSessionFile: () => undefined },
	} as never;
	const run = (version: number) =>
		runRepoJob(
			{ ...input, designResponse: store.getJob(key)?.designResponse },
			{ pi, ctx, version, phaseEntrypoint },
		);
	const lease = () => {
		const lease = store.reserveJob(key, Date.now());
		if (!lease) throw new Error("Job was not queued");
		return lease.version;
	};
	const pause = async () => {
		const version = lease();
		const result = await run(version);
		expect(result).toMatchObject({
			status: "paused",
			request: { kind: "permission", payload: { operation: "design_signoff" } },
		});
		expect(readWorkerCheckpoint(input, version)).toEqual(result);
		store.recordJobOutcome(key, version, result);
		return store.decisions().at(-1)!;
	};
	const calls = () =>
		readFileSync(join(cwd, "calls"), "utf8").trim().split("\n");
	const dashboard = async () => {
		const handler = createDashboardHandler(
			createFactoryDashboard({
				store,
				actor,
				secret: "fixture",
				allowsScope: () => true,
			}),
		);
		const session = await handler(
			new Request(`${origin}/session`, {
				method: "POST",
				headers: { origin },
				body: JSON.stringify({ secret: "fixture" }),
			}),
		);
		const cookie = session.headers.get("set-cookie")?.split(";")[0] ?? "";
		return (path: string, decision?: object) =>
			handler(
				new Request(
					`${origin}${path}`,
					decision
						? {
								method: "POST",
								headers: { origin, cookie },
								body: JSON.stringify(decision),
							}
						: { headers: { cookie } },
				),
			);
	};
	return {
		cwd,
		git,
		baseSha,
		phaseEntrypoint,
		registry,
		task,
		key,
		input,
		pi,
		ctx,
		run,
		pause,
		lease,
		calls,
		dashboard,
		get store() {
			return store;
		},
		restart() {
			store.close();
			store = FactoryStore.open(stateDir);
		},
	};
}

test("manager_can_only_select_enrolled_workflow", async () => {
	const f = fixture();
	const charter = f.registry.project("alpha");
	if (!charter) throw new Error("Fixture charter missing");
	expect(
		selectFactoryWorkflow(f.task, charter, {
			kind: "dispatch",
			taskClass: "focused",
		}),
	).toBe("b");
	expect(
		selectFactoryWorkflow(f.task, charter, {
			kind: "dispatch",
			taskClass: "independent-review",
			preview: true,
		}),
	).toBe("dpbr");
	expect(
		selectFactoryWorkflow(f.task, charter, {
			kind: "dispatch",
			workflow: "b",
			executor: "claude",
		}),
	).toMatchObject({ reason: expect.any(String) });
	expect(
		selectFactoryWorkflow(f.task, charter, {
			kind: "dispatch",
			workflow: "dpbr",
		}),
	).toBe("dpbr");
	for (const workflow of ["pbt-interactive", "claude", "herdr", "dpbt"]) {
		const managers = new ManagerService({
			store: f.store,
			registry: f.registry,
			provider: async () => ({ kind: "dispatch", workflow }),
		});
		await expect(managers.triageTask(f.task.id)).rejects.toThrow();
	}
});

test("b_still_runs_required_quality", async () => {
	const f = fixture("b");
	expect(await f.run(1)).toEqual({ status: "completed" });
	expect(f.calls()).toEqual(["build"]);
	expect(existsSync(join(f.cwd, "quality-ran"))).toBe(true);
});

test("pbr_review_failure_cannot_publish_candidate", async () => {
	const f = fixture("pbr-simple");
	const result = await f.run(1);
	expect(result).toEqual({ status: "failed" });
	expect(f.calls()).toContain("review");
	expect(f.git("rev-parse", "HEAD")).toBe(f.baseSha);
	const now = Date.now();
	const acceptance = { repoIds: ["app"], scenario: "Fixture checks" };
	f.store.attachRepoPlan(
		f.task.id,
		{
			jobs: [{ repoId: "app", request: f.task.request, dependsOn: [] }],
			acceptance,
		},
		[{ repoId: "app", configFingerprint: "test", options: f.input.options }],
		now,
	);
	f.store.setTaskState(f.task.id, "running", now);
	const [child] = f.store.jobsForTask(f.task.id);
	const lease = f.store.reserveJob(child.key, now);
	if (!lease) throw new Error("Missing review fixture lease");
	f.store.recordJobOutcome(child.key, lease.version, result);
	f.store.recordVerification(
		f.task.id,
		{
			type: "integration-test",
			result: "passed",
			revisions: [
				{ repoId: "app", baseSha: f.baseSha, headSha: "a".repeat(40) },
			],
			scenario: acceptance.scenario,
			startedAt: now,
			completedAt: now,
			commands: ["true"],
			provenance: { realComponents: true, sandboxId: "fixture" },
			artifactIds: [],
		},
		now,
	);
	expect(() =>
		createReviewPacketService({ store: f.store }).buildReviewPacket(f.task.id),
	).toThrow();
	expect(f.store.latestReviewPacket(f.task.id)).toBeUndefined();
	expect(f.store.releaseRuns(f.task.id)).toEqual([]);
});

test("passing_review_commit_is_verified_locally_before_candidate_promotion", async () => {
	const dir = mkdtempSync(join(tmpdir(), "factory-promotion-"));
	cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
	const clonePath = join(dir, "clone");
	const workspaceRoot = join(dir, "workspaces");
	const git = (cwd: string, ...args: string[]) =>
		execFileSync("git", args, {
			cwd,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "pipe"],
		}).trim();
	mkdirSync(clonePath, { mode: 0o700 });
	mkdirSync(workspaceRoot, { mode: 0o700 });
	git(clonePath, "init", "-b", "main");
	writeFileSync(join(clonePath, "fixture.txt"), "original");
	writeFileSync(join(clonePath, ".gitignore"), "calls\nquality-ran\n");
	git(clonePath, "add", "fixture.txt", ".gitignore");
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
	const f = fixture("pbr-simple", true);
	const repo = {
		...f.key,
		clonePath,
		workspaceRoot,
		worktrunkPolicy: "hooks-disabled" as const,
		baseRef: "refs/heads/main",
		qualityProfile: f.input.options.qualityProfile,
	};
	const provisioner = new WorktreeProvisioner();
	const base = await provisioner.resolveBase(repo);
	const workspace = await provisioner.ensureWorktree(f.key, repo, base);
	writeFileSync(join(workspaceRoot, "passing-review"), "yes");
	const input = { ...f.input, workspace };
	const ctx = { ...(f.ctx as object), cwd: workspace.path } as never;
	const result = await runRepoJob(input, {
		ctx,
		pi: f.pi,
		version: 1,
		phaseEntrypoint: f.phaseEntrypoint,
	});
	if (result.status !== "completed" || !result.reviewCommitSha)
		throw new Error("Fixture reviewer did not produce a verified local commit");
	const bundle = join(workspace.path, RUNS_DIR, input.runId, REVIEW_BUNDLE);
	expect(git(workspace.path, "rev-parse", "HEAD")).toBe(base);
	writeFileSync(join(workspace.path, "fixture.txt"), "unreviewed content");
	await expect(
		provisioner.acceptReviewerCandidate(
			input.key,
			repo,
			workspace,
			bundle,
			result.reviewCommitSha,
		),
	).rejects.toThrow();
	expect(git(workspace.path, "rev-parse", "HEAD")).toBe(base);
	writeFileSync(join(workspace.path, "fixture.txt"), "updated");
	const omitted = join(workspace.path, "omitted.test.ts");
	writeFileSync(omitted, "// test missing from review commit");
	await expect(
		provisioner.acceptReviewerCandidate(
			input.key,
			repo,
			workspace,
			bundle,
			result.reviewCommitSha,
		),
	).rejects.toThrow(/untracked/);
	rmSync(omitted);
	await provisioner.acceptReviewerCandidate(
		input.key,
		repo,
		workspace,
		bundle,
		result.reviewCommitSha,
	);
	expect(git(workspace.path, "rev-parse", "HEAD")).toBe(result.reviewCommitSha);
	expect(git(clonePath, "rev-parse", "HEAD")).toBe(base);
	expect(f.store.releaseRuns(f.task.id)).toEqual([]);
});

test("design_first_waits_and_resumes_only_for_exact_preview", async () => {
	const f = fixture();
	const first = await f.pause();
	f.restart();
	expect(f.store.getJob(f.key)?.state).toBe("waiting");
	expect(f.calls()).toEqual(["design"]);
	let browser = await f.dashboard();
	const preview = await browser(`/api/requests/${first.requestId}/preview`);
	const html = await preview.text();
	expect(html).toContain("<h1>Initial</h1>");
	expect(html).not.toContain("<script>");
	expect(preview.headers.get("content-security-policy")).toContain("sandbox");
	const resolve = (request: typeof first, decision: object) =>
		browser(`/api/requests/${request.requestId}/resolve`, {
			version: request.version,
			decision,
		});
	expect(
		(await resolve(first, { action: "revise", feedback: "use blue" })).status,
	).toBe(200);
	const second = await f.pause();
	expect(second.payload).toMatchObject({ scope: { previewRevision: 2 } });
	expect((await resolve(first, { action: "approve" })).status).toBe(409);
	expect(f.calls()).toEqual(["design", "design"]);
	browser = await f.dashboard();
	expect((await resolve(second, { action: "approve" })).status).toBe(200);
	await f.run(f.lease());
	expect(f.calls()).toContain("plan");
});

test("mutated_preview_after_approval_never_starts_planning", async () => {
	const f = fixture("dpbt");
	const request = await f.pause();
	const browser = await f.dashboard();
	expect(
		(
			await browser(`/api/requests/${request.requestId}/resolve`, {
				version: request.version,
				decision: { action: "approve" },
			})
		).status,
	).toBe(200);
	writeFileSync(
		join(f.cwd, RUNS_DIR, f.input.runId, "design-preview/index.html"),
		"<h1>Changed after sign-off</h1>",
	);
	expect(await f.run(f.lease())).toEqual({ status: "failed" });
	expect(f.calls()).toEqual(["design"]);
});

test("rejected_design_never_starts_implementation", async () => {
	const f = fixture("dpbt");
	const request = await f.pause();
	const browser = await f.dashboard();
	expect(
		(
			await browser(`/api/requests/${request.requestId}/resolve`, {
				version: request.version,
				decision: { action: "deny" },
			})
		).status,
	).toBe(200);
	expect(f.store.reserveJob(f.key, Date.now())).toBeNull();
	expect(f.calls()).toEqual(["design"]);
});

test("ordinary_interactive_commands_keep_current_approval_behaviour", async () => {
	const f = fixture();
	// An interactive command cannot consume a factory checkpoint without a pinned invocation.
	await f.pause();
	const saved = readWorkerCheckpoint(f.input, 1);
	expect(saved).toMatchObject({ status: "paused" });
	await expect(
		runWorkflow(f.pi, f.ctx, f.task.request, true, 1, undefined, {
			factory: { key: f.key, version: 1 },
			runId: f.input.runId,
		} as never),
	).rejects.toThrow(/factory invocation/);
});

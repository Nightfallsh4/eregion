import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	createDashboardHandler,
	createFactoryDashboard,
} from "../extensions/eregion/factory/dashboard.js";
import { createDashboardPoll } from "../extensions/eregion/factory/dashboard-client.js";
import { ProjectRegistry } from "../extensions/eregion/factory/projects.js";
import { createRepoPlanService } from "../extensions/eregion/factory/repo-plan.js";
import { createChatCommands } from "../extensions/eregion/factory/commands.js";
import { FactoryStore } from "../extensions/eregion/factory/store.js";
import { createTaskService } from "../extensions/eregion/factory/tasks.js";
import {
	appendWorkerActivity,
	ingestWorkerActivity,
} from "../extensions/eregion/factory/worker-activity.js";

const actor = { id: "owner", role: "operator" } as const,
	origin = "http://127.0.0.1:4318",
	secret = "configured-secret-value";
async function fixture(
	body: (f: Awaited<ReturnType<typeof setup>>) => Promise<void>,
) {
	const f = await setup();
	try {
		await body(f);
	} finally {
		f.store.close();
		rmSync(f.dir, { recursive: true, force: true });
	}
}
async function setup() {
	const dir = mkdtempSync(join(tmpdir(), "chat-dashboard-"));
	const store = FactoryStore.open(join(dir, "state"));
	const registry = new ProjectRegistry(
		["alpha", "beta"].map((id) => ({
			id,
			version: 1,
			goals: ["Ship locally"],
			productContext: "Fixture",
			repos: [{ id: "web" }, { id: "api" }],
			workflows: ["pbt-simple"],
			actions: ["create-branch"],
			integrationRecipes: [
				{
					id: "check",
					version: 1,
					repoIds: ["web"],
					scenario: "Smoke passed",
					executable: "/opt/eregion/factory-agent/bin/check",
					args: [],
					timeoutMs: 1000,
				},
			],
		})),
		{ version: 1, standingPreferences: ["Test"], priorities: {} },
	);
	const tasks = createTaskService({ store, registry });
	const qualityProfile = {
		required: ["unit"],
		commands: { unit: "true" },
		timeoutMs: 1000,
	};
	const commands = createChatCommands({
		store,
		registry,
		operatorId: actor.id,
		tasks,
		repoPlans: createRepoPlanService({
			store,
			registry,
			prepareJob: (_p, repoId, request) => ({
				repoId,
				configFingerprint: "fixture",
				options: { request, qualityProfile },
			}),
		}),
	});
	const handle = createDashboardHandler(
		createFactoryDashboard({
			store,
			registry,
			tasks,
			chatCommands: commands,
			secret,
			actor,
			allowsScope: (scope) =>
				scope.projectId === "alpha" && scope.repoId !== "api",
		}),
		() => origin,
	);
	const signin = await handle(
		new Request(`${origin}/session`, {
			method: "POST",
			headers: { origin },
			body: JSON.stringify({ secret }),
		}),
	);
	const cookie = signin.headers.get("set-cookie")!.split(";")[0];
	const get = (path: string) =>
		handle(new Request(origin + path, { headers: { cookie } }));
	const post = (path: string, input: unknown, site = origin) =>
		handle(
			new Request(origin + path, {
				method: "POST",
				headers: { origin: site, cookie, "content-type": "application/json" },
				body: JSON.stringify(input),
			}),
		);
	const thread = store.conversations.createTopic(actor, {
		submissionId: "alpha",
		title: "Alpha",
	});
	const brief = store.conversations.proposeBrief(thread, 0, {
		projectId: "alpha",
		repoIds: ["web"],
		title: "Visible task",
		request: "Fixture",
		acceptanceCriteria: ["Check feature"],
	});
	const task = commands.startTask(actor, {
		threadId: thread,
		briefVersion: brief.version,
		submissionId: "start",
	});
	const beta = tasks.submitTask({
		projectId: "beta",
		title: "Hidden task",
		request: "Fixture",
		source: { kind: "manual", externalId: "beta" },
	});
	const hidden = store.conversations.createTopic(actor, {
		submissionId: "hidden",
		title: "Hidden topic",
	});
	store.conversations.proposeBrief(hidden, 0, { ...brief, projectId: "beta" });
	const job = store.jobsForTask(task.id)[0];
	store.reserveTask(task.id, 1, 100, 2);
	const lease = store.reserveJob(job.key, 100)!;
	const path = join(
		store.stateDir,
		"jobs",
		job.key.jobId,
		String(lease.version),
	);
	mkdirSync(path, { recursive: true, mode: 0o700 });
	function progress(message: string) {
		appendWorkerActivity(path, {
			agent: "builder",
			phase: "build-1",
			kind: "assistant",
			message,
			timestamp: 100,
		});
		ingestWorkerActivity(store, job.key, lease.version, { now: 100 });
	}
	const activity = `/api/tasks/${task.id}/activity`;
	return {
		dir,
		store,
		get,
		post,
		task,
		lease,
		beta,
		thread,
		hidden,
		progress,
		activity,
		brief,
	};
}

test("activity_replays_without_duplicates", () =>
	fixture(async (f) => {
		f.progress("First visible progress");
		const first = await (await f.get(f.activity)).json();
		expect(first.status).toBe("Running");
		expect(first.items.at(-1).text).toBe("First visible progress");
		f.progress("Second visible progress");
		const next = await (
			await f.get(`${f.activity}?after=${first.nextCursor}&repo=web`)
		).json();
		expect(next.items.map((row: { text: string }) => row.text)).toEqual([
			"Second visible progress",
		]);
		expect(
			(await (await f.get(`${f.activity}?after=${next.nextCursor}`)).json())
				.items,
		).toEqual([]);
	}));

test("another project's cursor cannot be used as an activity anchor", () =>
	fixture(async (f) => {
		const foreign = f.store
			.taskActivity("beta", f.beta.id, undefined, 0, 10)
			.at(-1)?.cursor;
		expect(foreign).toBeGreaterThan(0);
		const page = await (await f.get(`${f.activity}?after=${foreign}`)).json();
		expect(page.resetRequired).toBe(true);
	}));

test("pruned_cursor_requests_reset", () =>
	fixture(async (f) => {
		const reserved = f.store
			.taskActivity("alpha", f.task.id, undefined, 0, 50)
			.find((e) => e.type === "job.reserved")!;
		f.store.reconcileJob(
			f.lease.key,
			f.lease.version,
			"dead",
			{ status: "completed" },
			101,
		);
		f.store.compactRetention(10000, 1000, 0);
		const frame = await (
			await f.get(`${f.activity}?after=${reserved.cursor}`)
		).json();
		expect(frame.resetRequired).toBe(true);
		expect(
			frame.items.every(
				(e: { cursor: number }) => e.cursor !== reserved.cursor,
			),
		).toBe(true);
	}));

test("unknown_or_unscoped_artifact_is_denied", () =>
	fixture(async (f) => {
		expect((await f.get("/api/packets/unknown/artifacts/1")).status).toBe(404);
		expect((await f.get(`/api/tasks/${f.beta.id}/activity`)).status).toBe(404);
		expect((await f.get(`${f.activity}?repo=api`)).status).toBe(404);
		expect((await f.get(`/api/chat/threads/${f.hidden}`)).status).toBe(404);
		expect(
			JSON.stringify(await (await f.get("/api/chat")).json()),
		).not.toContain("Hidden topic");
		expect(
			(
				await f.post(
					"/api/chat/start",
					{ threadId: f.thread, briefVersion: 1, submissionId: "bad" },
					"https://elsewhere.test",
				)
			).status,
		).toBe(403);
	}));

test("secrets_and_non_display_messages_are_omitted", () =>
	fixture(async (f) => {
		const message = await f.post("/api/chat/messages", {
			threadId: f.thread,
			submissionId: "m",
			text: `Literal ${secret}`,
			role: "project-manager",
			reasoning: "private reasoning",
		});
		expect(message.status).toBe(201);
		const page = await (await f.get(`/api/chat/threads/${f.thread}`)).json();
		expect(page.items.at(-1).role).toBe("operator");
		expect(JSON.stringify(page)).not.toMatch(
			/configured-secret-value|private reasoning/,
		);
		f.progress(`Need <script> ${secret}`);
		const frame = await (await f.get(f.activity)).json();
		expect(frame.items.at(-1).text).not.toContain(secret);
		expect(await (await f.get(`/tasks/${f.task.id}`)).text()).toContain(
			"Need &lt;script&gt;",
		);
	}));

test("reconnect_preserves_composer_and_focus", () =>
	fixture(async (f) => {
		const path = `/chat?thread=${f.thread}`;
		const initial = await (await f.get(path)).text();
		expect(initial).toContain("data-chat-composer");
		// The transcript is the live slot; the composer is not a child of that slot.
		expect(initial.indexOf("data-chat-composer")).toBeGreaterThan(
			initial.indexOf("</ol>"),
		);
		expect(await (await f.get("/assets/dashboard.js")).text()).toContain(
			"chatComposer",
		);
		let failed = true;
		let applied = "";
		const poll = createDashboardPoll({
			cursor: f.store.eventCursor(),
			nextRefreshAt: Infinity,
			now: () => 0,
			path: () => path,
			fetch: (url) =>
				failed
					? Promise.resolve(new Response(null, { status: 503 }))
					: f.get(url),
			async readPage(response) {
				let markup = await response.text();
				return {
					cursor: f.store.eventCursor(),
					nextRefreshAt: Infinity,
					apply: () => {
						applied = markup;
					},
				};
			},
			connection: () => {},
		});
		await poll();
		expect(applied).toBe("");
		failed = false;
		await poll();
		expect(applied).toContain("data-chat-composer");
	}));

import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createChatCommands } from "../extensions/eregion/factory/commands.js";
import type { ReviewPacket } from "../extensions/eregion/factory/contracts.js";
import {
	createDashboardHandler,
	createFactoryDashboard,
} from "../extensions/eregion/factory/dashboard.js";
import { previewHandler } from "../extensions/eregion/factory/dashboard-previews.js";
import { ProjectEnrollmentService } from "../extensions/eregion/factory/project-enrollment.js";
import {
	STATIC_WEB_RECIPE,
	staticWebScaffold,
} from "../extensions/eregion/factory/project-recipes.js";
import { RuntimeProjectRegistry } from "../extensions/eregion/factory/runtime-registry.js";
import { PreviewBroker } from "../extensions/eregion/factory/preview-broker.js";
import {
	packStaticPreview,
	previewDigest,
} from "../extensions/eregion/factory/preview-recipes.js";
import { ProjectRegistry } from "../extensions/eregion/factory/projects.js";
import { ProjectProvisioningService } from "../extensions/eregion/factory/provisioning.js";
import { createRepoPlanService } from "../extensions/eregion/factory/repo-plan.js";
import { FactoryStore } from "../extensions/eregion/factory/store.js";
import { createTaskService } from "../extensions/eregion/factory/tasks.js";

const actor = { id: "owner", role: "operator" } as const;
const dashOrigin = "http://127.0.0.1:4318";
const previewOrigin = (id: string) => `http://p-${id}.localhost:4321`;
const secret = "fixture-only-private-secret";
const request = (url: string, init?: RequestInit) => new Request(url, init);
const makePost = (
	path: string,
	input: unknown,
	cookie?: string,
	origin = dashOrigin,
) =>
	request(dashOrigin + path, {
		method: "POST",
		headers: {
			origin,
			"content-type": "application/json",
			...(cookie ? { cookie } : {}),
		},
		body: JSON.stringify(input),
	});
const browserRequest = (url: string, cookie = "", host = new URL(url).host) =>
	request(url, { headers: { host, cookie } });
async function signIn(handler: ReturnType<typeof createDashboardHandler>) {
	const response = await handler(makePost("/session", { secret }));
	expect(response.status).toBe(204);
	return (response.headers.get("set-cookie") ?? "").split(";")[0];
}

async function sandbox(
	body: (env: { root: string; store: FactoryStore }) => Promise<void>,
) {
	const root = mkdtempSync(join(tmpdir(), "preview-dashboard-"));
	const store = FactoryStore.open(join(root, "state"));
	try {
		await body({ root, store });
	} finally {
		store.close();
		rmSync(root, { recursive: true, force: true });
	}
}
async function previews(
	body: (f: Awaited<ReturnType<typeof previewSetup>>) => Promise<void>,
) {
	await sandbox(async (f) => body(await previewSetup(f)));
}
async function previewSetup({
	root,
	store,
}: {
	root: string;
	store: FactoryStore;
}) {
	const checkout = join(root, "snapshot");
	mkdirSync(join(checkout, "public"), { recursive: true });
	writeFileSync(
		join(checkout, "public", "index.html"),
		"<!doctype html><h1>Local only</h1><script src='app.js'></script><form action='http://127.0.0.1:4318/api/tasks' method='post'></form>",
	);
	writeFileSync(
		join(checkout, "public", "app.js"),
		"fetch('http://127.0.0.1:4318/api/portfolio', {credentials:'include'}).catch(()=>{});",
	);
	const revisions = [
		{ repoId: "web", headSha: "a".repeat(40), baseSha: "b".repeat(40) },
	];
	const packet: ReviewPacket = {
		packetId: "packet",
		taskId: "task",
		version: 1,
		candidateSet: revisions,
		childQualityResults: [{ repoId: "web", state: "completed" }],
		acceptance: { scenario: "fixture", repoIds: ["web"] },
		evidence: {
			type: "integration-test",
			result: "passed",
			commands: ["verify"],
			startedAt: 0,
			completedAt: 1,
			scenario: "fixture",
			revisions,
			provenance: { sandboxId: "fixture", realComponents: true },
			artifactIds: [1],
		},
		linkedPrs: [],
		rolloutNotes: [],
		recoveryNotes: [],
		createdAt: 2,
	};
	const other = { ...packet, packetId: "other-packet" };
	const broker = new PreviewBroker({
		store,
		operatorId: actor.id,
		origin: previewOrigin,
		currentPacket: (id) => [packet, other].find((p) => p.packetId === id),
		toolchainDigest: "fixture-image-v1",
		async withSnapshot(_packet, use) {
			return use(checkout);
		},
		async build(path) {
			return packStaticPreview(path);
		},
	});
	const row = await broker.preparePreview(packet.packetId, STATIC_WEB_RECIPE);
	const preview = previewHandler(broker, previewOrigin);
	const handler = createDashboardHandler({
		secret,
		snapshot: () => ({ tasks: [], events: [] }),
		packetPreview: (packetId, previewId, packetVersion) =>
			broker.openPreview(actor, { packetId, previewId, packetVersion }),
	});
	return {
		store,
		broker,
		row,
		other,
		preview,
		handler,
		async open(id = row.previewId, packetId = "packet") {
			return broker.openPreview(actor, {
				previewId: id,
				packetId,
				packetVersion: 1,
			});
		},
	};
}

test("launch_requires_current_packet_and_operator_session", () =>
	previews(async (f) => {
		const path = "/api/packets/packet/preview/open",
			input = { previewId: f.row.previewId, packetVersion: 1 };
		expect((await f.handler(makePost(path, input))).status).toBe(401);
		const cookie = await signIn(f.handler);
		expect(
			(
				await f.handler(
					makePost(path, input, cookie, previewOrigin(f.row.previewId)),
				)
			).status,
		).toBe(403);
		expect(
			(await f.handler(makePost(path, { ...input, packetVersion: 2 }, cookie)))
				.status,
		).toBe(409);
		expect(
			(
				await f.handler(
					makePost("/api/packets/other-packet/preview/open", input, cookie),
				)
			).status,
		).toBe(409);
		expect((await f.handler(makePost(path, input, cookie))).status).toBe(200);
	}));
test("launch_grant_cannot_be_replayed_or_used_on_other_preview", () =>
	previews(async (f) => {
		const other = await f.broker.preparePreview(
			f.other.packetId,
			STATIC_WEB_RECIPE,
		);
		const launch = await f.open();
		const wrong = new URL(
			`/launch/${other.previewId}`,
			previewOrigin(other.previewId),
		);
		wrong.search = new URL(launch.url).search;
		expect(f.preview(browserRequest(wrong.toString())).status).toBe(404);
		const response = f.preview(browserRequest(launch.url));
		expect(response.status).toBe(303);
		expect(response.headers.get("set-cookie")).toContain(
			`HttpOnly; SameSite=Lax; Path=/p/${f.row.previewId}/`,
		);
		expect(response.headers.get("referrer-policy")).toBe("no-referrer");
		const clean =
			previewOrigin(f.row.previewId) + response.headers.get("location");
		expect(clean.includes("grant")).toBe(false);
		expect(f.preview(browserRequest(clean)).status).toBe(404);
		const credential = (response.headers.get("set-cookie") ?? "").split(";")[0];
		expect(await f.preview(browserRequest(clean, credential)).text()).toContain(
			"Local only",
		);
		expect(f.preview(browserRequest(launch.url)).status).toBe(404);
		await f.broker.stopPreview(f.row.previewId);
		expect(f.preview(browserRequest(clean, credential)).status).toBe(404);
		const reopened = await f.open();
		expect(f.preview(browserRequest(reopened.url)).status).toBe(303);
		expect(f.store.getPreview(f.row.previewId)?.artifactDigest).toBe(
			f.row.artifactDigest,
		);
	}));
test("preview_host_cannot_read_or_mutate_factory", () =>
	previews(async (f) => {
		const launch = await f.open();
		expect(
			f.preview(browserRequest(launch.url, "", "example.test:4321")).status,
		).toBe(404);
		const grant = f.preview(browserRequest(launch.url));
		const access = (grant.headers.get("set-cookie") ?? "").split(";")[0];
		const origin = previewOrigin(f.row.previewId);
		const asset = f.preview(
			browserRequest(origin + grant.headers.get("location"), access),
		);
		expect(asset.headers.get("content-security-policy")).toContain(
			"connect-src 'none'",
		);
		expect(asset.headers.get("content-security-policy")).toContain(
			"form-action 'none'",
		);
		expect(asset.headers.get("x-frame-options")).toBe("DENY");
		expect(asset.headers.get("access-control-allow-origin")).toBeNull();
		expect(
			f.preview(browserRequest(`${origin}/api/portfolio`, access)).status,
		).toBe(404);
		expect(
			(
				await f.handler(
					request(`${dashOrigin}/api/portfolio`, {
						headers: { cookie: access, origin },
					}),
				)
			).status,
		).toBe(401);
		expect(
			(await f.handler(makePost("/session", { secret }, access, origin)))
				.status,
		).toBe(403);
	}));
test("nested unsafe archive paths are rejected even with a matching artifact digest", () =>
	previews(async (f) => {
		const buffer = Buffer.from(
			JSON.stringify([
				["index.html", "dGVzdA=="],
				["nested/../private.js", "dGVzdA=="],
			]),
		);
		f.store.expirePreview({ ...f.row, state: "expired" });
		f.store.finishPreview(
			{ ...f.row, artifactDigest: previewDigest(buffer) },
			buffer,
		);
		await expect(f.open()).rejects.toThrow(/Unsafe preview bundle path/);
	}));
test("create_project_chat_action_links_progress_and_replays_after_disconnect", () =>
	sandbox(async ({ root, store }) => {
		const managedRoot = join(root, "managed");
		mkdirSync(managedRoot, { mode: 0o700 });
		const owner = new ProjectRegistry(
			[
				{
					id: "owner",
					version: 1,
					goals: ["Local"],
					productContext: "Fixture",
					repos: [{ id: "web" }],
					actions: ["create-branch"],
					workflows: ["b"],
				},
			],
			{ version: 1, standingPreferences: ["Offline"], priorities: {} },
		);
		const enrollment = new ProjectEnrollmentService({
			store,
			ownerRegistry: owner,
			ownerRepos: [],
			prepare: (record) => ({ workerContext: record.workerContext }),
		});
		const registry = new RuntimeProjectRegistry(enrollment),
			tasks = createTaskService({ store, registry }),
			repoPlans = createRepoPlanService({
				store,
				registry,
				prepareJob: () => null,
			});
		const provisioning = new ProjectProvisioningService({
			store,
			managedRoot,
			operatorId: actor.id,
			enrollment,
			async scaffold() {
				return staticWebScaffold;
			},
			async verify() {
				return undefined;
			},
			enqueue(row, draft) {
				return tasks.submitChatTask(
					{ ...draft, kind: undefined, projectId: row.slug, repoIds: ["web"] },
					`fixture:${row.requestId}`,
				).id;
			},
		});
		const dashboard = () =>
			createDashboardHandler(
				createFactoryDashboard({
					secret,
					actor,
					store,
					registry,
					tasks,
					allowsScope: (scope) => Boolean(registry.project(scope.projectId)),
					chatCommands: createChatCommands({
						store,
						registry,
						operatorId: actor.id,
						tasks,
						repoPlans,
						provisioning,
					}),
				}),
			);
		let handler = dashboard(),
			cookie = await signIn(handler);
		const topic = await handler(
			makePost(
				"/api/chat/topics",
				{ submissionId: "topic", title: "New site" },
				cookie,
			),
		);
		const { threadId } = await topic.json();
		const brief = await handler(
			makePost(
				"/api/chat/new-project-brief",
				{
					threadId,
					expectedVersion: 0,
					submissionId: "draft",
					proposal: {
						title: "Site",
						request: "Add static site",
						goals: ["Works offline"],
						acceptanceCriteria: ["Button works"],
					},
				},
				cookie,
			),
		);
		expect(brief.status).toBe(201);
		const input = {
			threadId,
			briefVersion: 1,
			submissionId: "create",
			recipeId: STATIC_WEB_RECIPE,
			slug: "new-site",
		};
		const start = await handler(
			makePost("/api/chat/create-project", input, cookie),
		);
		expect(start.status).toBe(201);
		const { requestId } = await start.json();
		expect(store.provisionForThread(threadId)?.phase).toBe("queued");
		await provisioning.reconcileProvision(requestId);
		handler = dashboard();
		cookie = await signIn(handler);
		const replay = await (
			await handler(makePost("/api/chat/create-project", input, cookie))
		).json();
		expect(replay.phase).toBe("implementation-queued");
		expect(store.tasks()).toHaveLength(1);
		const page = await handler(
			request(`${dashOrigin}/chat?thread=${threadId}`, { headers: { cookie } }),
		);
		expect(await page.text()).toContain(`/tasks/${replay.taskId}`);
	}));

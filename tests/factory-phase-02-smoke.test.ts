import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ThreadPage } from "../extensions/eregion/factory/contracts.js";
import type { DashboardSnapshot } from "../extensions/eregion/factory/dashboard.js";
import { FactoryStore } from "../extensions/eregion/factory/store.js";
import { openFixtureFirefox } from "./fixtures/factory-dashboard-ui/firefox.js";

const image = process.env.EREGION_FACTORY_SMOKE_IMAGE;
const firefox = process.env.EREGION_FACTORY_SMOKE_BROWSER;
const secret = "disposable-phase-02-only";
function git(cwd: string, ...args: string[]) {
	const result = Bun.spawnSync(["git", ...args], { cwd });
	if (result.exitCode !== 0) throw new Error(result.stderr.toString());
	return result.stdout.toString().trim();
}
async function wait<T>(
	label: string,
	read: () => T | undefined | Promise<T | undefined>,
): Promise<T> {
	for (let i = 0; i < 300; i++) {
		const result = await read();
		if (result !== undefined) return result;
		await Bun.sleep(100);
	}
	throw new Error(`Timed out: ${label}`);
}

test.skipIf(!image || !firefox)(
	"Phase 02 managed project goes from chat to unattended exact preview (real rootless Podman, Worktrunk and Firefox)",
	async () => {
		const root = mkdtempSync(join(tmpdir(), "factory-phase-02-smoke-"));
		const stateDir = join(root, "state"),
			config = join(root, "config.json"),
			clonePath = join(root, "owner"),
			workspaceRoot = join(root, "owner-work"),
			managedRoot = join(root, "managed");
		const profile = join(root, "firefox");
		let logs = "";
		const model = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			async fetch(request) {
				const value = (await request.json()) as {
					messages: { content: string }[];
				};
				const context = JSON.parse(value.messages[1].content);
				const result =
					context.purpose === "conversation-discussion"
						? {
								text: "Discussion does not start work.",
								...(context.messages.at(-1).text === "Draft a new static site"
									? {
											newProject: {
												title: "Studio",
												request: `Barrier: static preview fixture ${new URL(origin).port}`,
												goals: ["Offline studio"],
												acceptanceCriteria: ["Button interacts in the preview"],
											},
										}
									: {}),
							}
						: context.purpose === "portfolio-allocation"
							? { projectId: "owner", reason: "Fixture" }
							: { kind: "dispatch", workflow: "b" };
				return Response.json({
					choices: [{ message: { content: JSON.stringify(result) } }],
				});
			},
		});
		let child: ReturnType<typeof launch> | undefined;
		let browser: Awaited<ReturnType<typeof openFixtureFirefox>> | undefined;
		let origin = "",
			cookie = "";
		function launch() {
			const run = Bun.spawn(
				[
					process.execPath,
					"extensions/eregion/factory/cli.ts",
					"serve",
					"--config",
					config,
				],
				{ stdout: "pipe", stderr: "pipe" },
			);
			let out = "";
			const stdout = (async () => {
				for await (const line of run.stdout) {
					const text = Buffer.from(line).toString();
					out += text;
					logs += text;
				}
			})();
			const stderr = new Response(run.stderr).text();
			return {
				async signIn() {
					origin = await wait("dashboard startup", () => {
						if (run.exitCode !== null) throw new Error("Coordinator stopped");
						return /dashboard at (http:\/\/127\.0\.0\.1:\d+)/.exec(out)?.[1];
					});
					const response = await fetch(`${origin}/session`, {
						method: "POST",
						headers: { origin },
						body: JSON.stringify({ secret }),
					});
					expect(response.status).toBe(204);
					cookie = (response.headers.get("set-cookie") ?? "").split(";")[0];
				},
				async stop() {
					if (run.exitCode === null) run.kill("SIGTERM");
					await run.exited;
					await stdout;
					logs += await stderr;
				},
			};
		}
		async function post(path: string, data: unknown) {
			return fetch(origin + path, {
				method: "POST",
				headers: { origin, cookie, "content-type": "application/json" },
				body: JSON.stringify(data),
			});
		}
		async function json<T>(path: string) {
			const response = await fetch(origin + path, { headers: { cookie } });
			if (!response.ok) throw new Error(`${path} ${response.status}`);
			return response.json() as Promise<T>;
		}
		async function submit<T>(path: string, data: unknown) {
			const response = await post(path, data);
			if (!response.ok)
				throw new Error(`${path}: ${response.status} ${await response.text()}`);
			return response.json() as Promise<T>;
		}
		const task = (id: string) =>
			json<DashboardSnapshot["tasks"][number]>(`/api/tasks/${id}`);
		const topic = (title: string) =>
			submit<{ threadId: string }>("/api/chat/topics", {
				title,
				submissionId: `topic-${title}`,
			});
		try {
			for (const directory of [clonePath, workspaceRoot, managedRoot, profile])
				mkdirSync(directory, { mode: 0o700 });
			git(clonePath, "init", "-b", "main");
			writeFileSync(join(clonePath, "contract.txt"), "initial\n");
			git(clonePath, "add", "contract.txt");
			git(
				clonePath,
				"-c",
				"user.name=Fixture",
				"-c",
				"user.email=fixture@example.test",
				"commit",
				"-m",
				"initial",
			);
			writeFileSync(
				config,
				JSON.stringify({
					stateDir,
					operatorId: "owner",
					sandbox: { runner: "/usr/bin/podman", image },
					dashboard: { port: 0, secret },
					localProjects: { managedRoot, previewPort: 0 },
					management: {
						endpoint: `http://127.0.0.1:${model.port}/chat`,
						models: { firstMate: "fixture", projectManager: "fixture" },
					},
					repos: [
						{
							projectId: "owner",
							repoId: "web",
							clonePath,
							workspaceRoot,
							baseRef: "refs/heads/main",
							worktrunkPolicy: "hooks-disabled",
							qualityProfile: {
								required: ["verify"],
								commands: { verify: "test -s contract.txt" },
								timeoutMs: 1000,
							},
						},
					],
					projects: [
						{
							id: "owner",
							version: 1,
							goals: ["Keep working"],
							productContext: "Disposable fixture",
							repos: [{ id: "web" }],
							workflows: ["b"],
							actions: ["create-branch"],
							integrationRecipes: [
								{
									id: "contract",
									version: 1,
									repoIds: ["web"],
									scenario: "Local fixture contract",
									executable: "/opt/eregion/factory-agent/bin/check-pair",
									args: ["--single"],
									timeoutMs: 5000,
								},
							],
						},
					],
					intent: {
						version: 1,
						standingPreferences: ["Local only"],
						priorities: {},
					},
				}),
				{ mode: 0o600 },
			);
			child = launch();
			await child.signIn();
			const existing = (await topic("existing")).threadId;
			await submit("/api/chat/briefs", {
				threadId: existing,
				expectedVersion: 0,
				submissionId: "owner-brief",
				proposal: {
					projectId: "owner",
					repoIds: ["web"],
					title: "Existing project",
					request: "Barrier: existing project",
					acceptanceCriteria: ["Existing work completes"],
					workflow: "b",
				},
			});
			const { taskId: existingTask } = await submit<{ taskId: string }>(
				"/api/chat/start",
				{ threadId: existing, briefVersion: 1, submissionId: "start-existing" },
			);
			await wait("existing worker starts", async () =>
				(await task(existingTask)).jobs?.some((j) => j.workerStartedAt)
					? true
					: undefined,
			);
			const { threadId } = await topic("studio");
			await submit("/api/chat/messages", {
				threadId,
				submissionId: "new-brief",
				text: "Draft a new static site",
			});
			await wait("First Mate drafts a distinct brief", async () =>
				(await json<ThreadPage>(`/api/chat/threads/${threadId}`)).briefs.some(
					(b) => b.kind === "new-project",
				)
					? true
					: undefined,
			);
			expect(
				(await json<ThreadPage>(`/api/chat/threads/${threadId}`)).topic.taskId,
			).toBeUndefined();
			browser = await openFixtureFirefox(firefox ?? "", profile);
			const signIn = await browser.tab(`${origin}/chat?thread=${threadId}`);
			await signIn.evaluate(
				`document.querySelector('input[name="secret"]').value=${JSON.stringify(secret)}; document.querySelector('form').requestSubmit(); true`,
			);
			await wait("browser signed in", async () =>
				(await signIn.evaluate(
					`Boolean(document.querySelector('.primary-nav'))`,
				))
					? true
					: undefined,
			);
			await signIn.navigate(`${origin}/chat?thread=${threadId}`);
			await signIn.evaluate(
				`const form=document.querySelector('form[action="/api/chat/create-project"]'); form.elements.slug.value='studio'; form.requestSubmit(); true`,
			);
			const project = await wait("provisioned and linked", async () => {
				const view = await json<
					ThreadPage & { provision?: { blocker?: string } }
				>(`/api/chat/threads/${threadId}`);
				if (view.provision?.blocker) throw new Error(view.provision.blocker);
				return view.topic.taskId;
			});
			await signIn.close();
			const both = await wait("both real workers running", async () => {
				const store = FactoryStore.open(stateDir);
				try {
					const rows = store.jobs("running").filter((j) => j.workerStartedAt);
					return rows.length === 2 ? rows : undefined;
				} finally {
					store.close();
				}
			});
			for (const row of both)
				writeFileSync(
					join(
						stateDir,
						"jobs",
						row.key.jobId,
						String(row.version),
						"fixture-release",
					),
					"",
				);
			const packet = await wait(
				"preview prepared without the browser",
				async () => {
					const view = await task(project);
					if (
						view.packet?.preview?.blocker ||
						(view.state === "blocked" &&
							view.blocker &&
							!view.blocker.startsWith("Waiting for"))
					)
						throw new Error(view.packet?.preview?.blocker ?? view.blocker);
					return view.packet?.preview?.state === "ready"
						? view.packet
						: undefined;
				},
			);
			await wait("unrelated task reaches review", async () =>
				(await task(existingTask)).state === "review-ready" ? true : undefined,
			);
			const previewId = packet.preview?.previewId;
			const path = `/api/packets/${packet.packetId}/preview`;
			const input = { previewId, packetVersion: packet.version };
			const reviewTab = await browser.tab(
				`${origin}/tasks/${project}?packet=${packet.packetId}`,
			);
			const tab = await browser.popup(
				() =>
					reviewTab.evaluate(
						`document.querySelector('form[action="${path}/open"]').requestSubmit(); true`,
					),
				(url) =>
					url.includes(`.localhost:`) && url.includes(`/p/${previewId}/`),
			);
			await wait("preview scripts loaded", async () =>
				(await tab.evaluate(`document.body?.dataset.remote==='blocked'`))
					? true
					: undefined,
			);
			expect(
				await tab.evaluate(`document.querySelector('h1').textContent`),
			).toBe("Verified studio");
			expect(
				await tab.evaluate(
					`document.querySelector('button').click(); document.querySelector('button').textContent`,
				),
			).toBe("Exact verified interaction");
			expect(
				await tab.evaluate(
					`window.opener===null && !document.cookie.includes('eregion_preview') && !document.cookie.includes('eregion_session') && document.body.dataset.remote==='blocked'`,
				),
			).toBe(true);
			const before = await tab.evaluate<string>("location.origin");
			await tab.close();
			await reviewTab.close();
			await child.stop();
			child = launch();
			await child.signIn();
			expect(
				(await json<ThreadPage>(`/api/chat/threads/${threadId}`)).topic.taskId,
			).toBe(project);
			expect((await task(project)).packet?.preview).toMatchObject({
				previewId,
				state: "stopped",
			});
			const reopened = await submit<{ url: string }>(`${path}/open`, input);
			expect(new URL(reopened.url).hostname).toBe(new URL(before).hostname);
			const restored = await browser.tab(reopened.url);
			expect(
				await restored.evaluate(`document.querySelector('h1').textContent`),
			).toBe("Verified studio");
			await restored.close();
			const job = both.find((j) => j.key.projectId === "studio");
			if (!job?.workspace) throw new Error("Missing managed worktree");
			writeFileSync(
				join(job.workspace.path, "public", "index.html"),
				"<!doctype html><h1>Unverified edit</h1>",
			);
			expect((await post(`${path}/open`, input)).status).toBe(409);
			const response = await fetch(
				`${origin}/tasks/${project}?packet=${packet.packetId}`,
				{ headers: { cookie } },
			);
			expect(await response.text()).toContain("(stale)");
			expect(git(join(managedRoot, "studio", "repo"), "remote")).toBe("");
		} catch (error) {
			throw new Error(`${String(error)}\n${logs}`, { cause: error });
		} finally {
			await browser?.close();
			await child?.stop();
			model.stop(true);
			rmSync(root, { recursive: true, force: true });
		}
	},
	180_000,
);

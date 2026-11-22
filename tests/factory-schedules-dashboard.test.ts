import { expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { createCommandDispatcher } from "../extensions/eregion/factory/commands.js";
import {
	createDashboardHandler,
	createFactoryDashboard,
} from "../extensions/eregion/factory/dashboard.js";
import { parseProjectRegistry } from "../extensions/eregion/factory/projects.js";
import { FactoryStore } from "../extensions/eregion/factory/store.js";
import { FactoryMaintenance } from "../extensions/eregion/factory/maintenance.js";
import { ScheduleService } from "../extensions/eregion/factory/schedules.js";
import { createTaskService } from "../extensions/eregion/factory/tasks.js";
import { serviceFixture, waitFor } from "./fixtures/factory-service.js";

const template = {
	projectId: "project",
	repoIds: ["repo"],
	title: "Daily maintenance",
	request: "Update fixture docs",
	workflow: "b",
} as const;
const action = {
	action: "schedule.save",
	cron: "* * * * *",
	taskTemplate: template,
};

test("operator_and_first_mate_use_same_schedule_validation", async () => {
	const f = serviceFixture();
	let advertised = false;
	const provider = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(r) {
			const input = await r.json();
			const context = JSON.parse(input.messages.at(-1).content);
			const message = String(context.messages?.at(-1)?.text ?? "");
			advertised ||=
				context.scheduleActions?.projectIds.includes("project") === true;
			return Response.json({
				choices: [
					{
						message: {
							content: JSON.stringify({
								text: "Fixture proposed schedule.",
								command: {
									...action,
									cron: message.includes("invalid") ? "bad" : action.cron,
								},
							}),
						},
					},
				],
			});
		},
	});
	writeFileSync(
		f.file,
		JSON.stringify({
			...f.config,
			management: {
				endpoint: `http://127.0.0.1:${provider.port}/chat`,
				models: { firstMate: "mate", projectManager: "pm" },
			},
			delegation: { firstMateProjects: ["project"] },
		}),
	);
	let now = Date.UTC(2026, 0, 1);
	const running = f.start(true, () => now);
	try {
		const origin = await running.url(),
			api = await f.signIn(origin);
		expect((await fetch(`${origin}/api/schedules`)).status).toBe(401);
		expect(
			(
				await api("/api/schedules/changes", {
					action: "settings.change",
					expectedRevision: 1,
					submissionId: "wrong-endpoint",
					patch: { "dashboard.port": 4325 },
				})
			).status,
		).toBe(409);
		expect((await f.call("service-status")).stagedRevision).toBeUndefined();
		const spoofed = await api("/api/tasks", {
			...template,
			source: { kind: "schedule", externalId: "spoof" },
		});
		expect(spoofed.status).toBe(201);
		expect((await spoofed.json()).source.kind).toBe("manual");
		expect(
			(
				await api("/api/schedules/changes", {
					...action,
					cron: "bad",
					submissionId: "bad",
				})
			).status,
		).toBe(409);
		const thread = await (
			await api("/api/chat/topics", {
				title: "Schedules",
				submissionId: "test",
			})
		).json();
		const chat = async (id: string, text: string) => {
			expect(
				(
					await api("/api/chat/messages", {
						threadId: thread.threadId,
						submissionId: id,
						text,
					})
				).ok,
			).toBe(true);
		};
		await chat("bad", "Please schedule this invalid cron");
		await waitFor(async () => {
			const page = await (
				await api(`/api/chat/threads/${thread.threadId}`)
			).json();
			return page.items.some((m: { text: string }) =>
				m.text.includes("Blocked: Cron"),
			)
				? true
				: undefined;
		});
		await chat("good", "Please create the UTC schedule");
		const mate = await waitFor(async () => {
			const data = await (await api("/api/schedules")).json();
			return data.schedules[0];
		});
		expect(mate.actor).toMatchObject({ role: "first-mate", id: "first-mate" });
		expect(advertised).toBe(true);
		const saved = await api("/api/schedules/changes", {
			...action,
			submissionId: "good",
		});
		expect(saved.status).toBe(200);
		expect((await saved.json()).schedule.taskTemplate).toMatchObject(template);
		now += 60_000;
		const firstMinute = new Date(now).toISOString();
		await waitFor(async () => {
			const { schedules } = await (await api("/api/schedules")).json();
			return schedules.filter(
				(row: { lastRun?: { scheduledAtUtc: string } }) =>
					row.lastRun?.scheduledAtUtc === firstMinute,
			).length === 2
				? true
				: undefined;
		});
		await running.stop();
		now += 2 * 60_000;
		const restarted = f.start(true, () => now);
		try {
			await restarted.url();
			await waitFor(() => {
				const store = FactoryStore.readOnly(f.stateDir);
				try {
					if (!store?.schedules().every((row) => row.through === now)) return;
					const sources = store
						.tasks()
						.filter((task) => task.source.kind === "schedule")
						.map((task) => task.source.externalId);
					expect(
						sources.filter((source) => source.endsWith(firstMinute)),
					).toHaveLength(2);
					expect(
						sources.some((source) =>
							source.endsWith("2026-01-01T00:02:00.000Z"),
						),
					).toBe(false);
					expect(new Set(sources).size).toBe(sources.length);
					return true;
				} finally {
					store?.close();
				}
			});
		} finally {
			await restarted.stop();
		}
	} finally {
		await running.stop();
		provider.stop(true);
		f.cleanup();
	}
}, 15000);

test("First Mate discussion access does not implicitly delegate schedules", async () => {
	const f = serviceFixture();
	const context = Promise.withResolvers<unknown>();
	const provider = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(r) {
			const input = await r.json();
			context.resolve(
				JSON.parse(input.messages.at(-1).content).scheduleActions,
			);
			return Response.json({
				choices: [
					{
						message: {
							content: JSON.stringify({
								text: "Unscoped proposal.",
								command: action,
							}),
						},
					},
				],
			});
		},
	});
	writeFileSync(
		f.file,
		JSON.stringify({
			...f.config,
			management: {
				endpoint: `http://127.0.0.1:${provider.port}/chat`,
				models: { firstMate: "mate", projectManager: "pm" },
			},
		}),
	);
	const service = f.start();
	try {
		const api = await f.signIn(await service.url());
		const { threadId } = await (
			await api("/api/chat/topics", {
				title: "No delegation",
				submissionId: "topic",
			})
		).json();
		expect(
			(
				await api("/api/chat/messages", {
					threadId,
					text: "Create a schedule",
					submissionId: "request",
				})
			).ok,
		).toBe(true);
		await waitFor(async () => {
			const page = await (await api(`/api/chat/threads/${threadId}`)).json();
			return page.items.length > 1 ? true : undefined;
		});
		expect(await context.promise).toBeUndefined();
		expect((await (await api("/api/schedules")).json()).schedules).toEqual([]);
	} finally {
		await service.stop();
		provider.stop(true);
		f.cleanup();
	}
});

test("live_next_run_and_skip_reason_visible; archived and paused rows remain visible but never start", async () => {
	const f = serviceFixture(),
		store = FactoryStore.open(f.stateDir);
	const registry = parseProjectRegistry(f.config);
	const actor = { id: "owner", role: "operator" } as const;
	let at = Date.UTC(2026, 0, 1);
	const schedules = new ScheduleService({
		store,
		tasks: createTaskService({ registry, store }),
		maintenance: new FactoryMaintenance(store),
		allowed: (a) => a.id === actor.id,
		now: () => at,
	});
	const dispatcher = createCommandDispatcher({
		store,
		operatorId: actor.id,
		schedules,
	});
	const handler = createDashboardHandler(
		createFactoryDashboard({
			store,
			registry,
			actor,
			dispatcher,
			secret: "fixture",
			allowsScope: () => true,
		}),
		() => "http://127.0.0.1:4100",
	);
	const origin = "http://127.0.0.1:4100";
	try {
		const signIn = await handler(
			new Request(`${origin}/session`, {
				method: "POST",
				headers: { origin },
				body: JSON.stringify({ secret: "fixture" }),
			}),
		);
		const cookie = signIn.headers.get("set-cookie")?.split(";")[0] ?? "";
		const get = () =>
			handler(new Request(`${origin}/schedules`, { headers: { cookie } })).then(
				(r) => r.text(),
			);
		const send = (body: unknown, supplied = origin) =>
			handler(
				new Request(`${origin}/api/schedules/changes`, {
					method: "POST",
					headers: { origin: supplied, cookie },
					body: JSON.stringify(body),
				}),
			);
		expect(
			(
				await send(
					{ ...action, submissionId: "bad-origin" },
					"http://example.test",
				)
			).status,
		).toBe(403);
		const result = await send({ ...action, submissionId: "one" });
		const { schedule } = await result.json();
		expect(await get()).toContain("2026-01-01T00:01:00.000Z");
		at += 60_000;
		await schedules.tickSchedules(at);
		at += 60_000;
		const [skip] = await schedules.tickSchedules(at);
		const live = await get();
		expect(live).toContain("prior task nonterminal");
		expect(live).toContain(`/tasks/${skip.taskId}`);
		const paused = await send({
			action: "schedule.pause",
			scheduleId: schedule.scheduleId,
			expectedVersion: 1,
			paused: true,
		});
		expect(paused.status).toBe(200);
		expect(await get()).toContain("Paused");
		expect(
			(
				await send({
					action: "schedule.archive",
					scheduleId: schedule.scheduleId,
					expectedVersion: 1,
				})
			).status,
		).toBe(409);
		expect(
			(
				await send({
					action: "schedule.archive",
					scheduleId: schedule.scheduleId,
					expectedVersion: 2,
				})
			).status,
		).toBe(200);
		expect(await get()).toContain("Archived");
		at += 60_000;
		expect(await schedules.tickSchedules(at)).toEqual([]);
	} finally {
		store.close();
		f.cleanup();
	}
});

test("status_distinguishes_ui_disconnect_from_service_failure", async () => {
	const f = serviceFixture(),
		running = f.start();
	try {
		const url = await running.url();
		let api: Awaited<ReturnType<typeof f.signIn>> | undefined =
			await f.signIn(url);
		expect(await (await api("/api/service/status")).json()).toMatchObject({
			health: "healthy",
			ownership: { supervised: true },
		});
		api = undefined;
		expect(await f.call("service-status")).toMatchObject({ health: "healthy" });
		await running.stop();
		expect(await f.call("service-status")).toMatchObject({
			health: "stopped",
			activeRevision: 1,
		});
	} finally {
		await running.stop();
		f.cleanup();
	}
});

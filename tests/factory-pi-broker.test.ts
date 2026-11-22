import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import {
	mkdirSync,
	mkdtempSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AssistantMessage, Context } from "@mariozechner/pi-ai";
import {
	connectPiBroker,
	servePiBroker,
} from "../extensions/eregion/factory/pi-broker-transport.js";
import type {
	PiProviderBackend,
	PiTurnBinding,
} from "../extensions/eregion/factory/pi-broker-protocol.js";

const context: Context = {
	messages: [{ role: "user", content: "Use a tool", timestamp: 1 }],
};
const binding = (phaseId = "phase-a"): PiTurnBinding => ({
	installationId: "installation",
	provider: "fixture",
	model: "model",
	attempt: 2,
	policyRevision: 1,
	jobId: "job-fixture",
	taskId: "task-fixture",
	agentId: "reviewer",
	expiresAt: Date.now() + 20_000,
	nonce: randomUUID(),
	phaseId,
});
const collect = async <T>(iterable: AsyncIterable<T>) => {
	const rows: T[] = [];
	for await (const row of iterable) rows.push(row);
	return rows;
};
async function fixture() {
	const dir = mkdtempSync(join(tmpdir(), "pi-broker-"));
	const path = join(dir, "broker.sock");
	const observed: string[] = [];
	const secret = "provider-diagnostic-secret";
	let cancel!: () => void;
	const cancelled = new Promise<void>((resolve) => {
		cancel = resolve;
	});
	const backend: PiProviderBackend = {
		async listFactoryPiModels() {
			return [{ provider: "fixture", id: "model", available: true }];
		},
		async *stream(turn, _context, options) {
			observed.push(turn.phaseId);
			const toolCall = {
				type: "toolCall" as const,
				id: "call_1",
				name: "read",
				arguments: { path: "docs.md" },
			};
			const message: AssistantMessage = {
				role: "assistant",
				api: "fixture",
				provider: turn.provider,
				model: turn.model,
				timestamp: 1,
				usage: {
					input: 3,
					output: 5,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 8,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				content: [toolCall],
				stopReason: "toolUse",
			};
			yield { type: "start", partial: { ...message, content: [] } };
			if (turn.phaseId === "slow") {
				await new Promise<void>((resolve) => {
					const halt = () => {
						cancel();
						resolve();
					};
					if (options?.signal?.aborted) halt();
					else options?.signal?.addEventListener("abort", halt, { once: true });
				});
				return;
			}
			if (turn.phaseId === "failed") throw new Error(secret);
			yield {
				type: "toolcall_end",
				contentIndex: 0,
				toolCall,
				partial: message,
			};
			yield { type: "done", reason: "toolUse", message };
		},
	};
	const start = () =>
		servePiBroker({
			socketPath: path,
			installationId: "installation",
			allowedModels: ["fixture/model"],
			backend,
		});
	let server = await start();
	return {
		observed,
		path,
		secret,
		cancelled,
		client: connectPiBroker(path),
		async restart() {
			await server.stop();
			server = await start();
		},
		async close() {
			await server.stop();
			rmSync(dir, { recursive: true, force: true });
		},
	};
}

test("protected local transport preserves native tool calls, exact phase and usage", async () => {
	const f = await fixture();
	try {
		expect(statSync(f.path).mode & 0o007).toBe(0);
		const [a, b] = await Promise.all([
			collect(f.client.open(binding("alpha"), context)),
			collect(f.client.open(binding("beta"), context)),
		]);
		for (const events of [a, b]) {
			expect(events.map((e) => e.type)).toEqual([
				"start",
				"toolcall_end",
				"done",
			]);
			expect(events[2]).toMatchObject({
				reason: "toolUse",
				message: {
					usage: { totalTokens: 8 },
					content: [{ name: "read", arguments: { path: "docs.md" } }],
				},
			});
		}
		expect(f.observed.sort()).toEqual(["alpha", "beta"]);
	} finally {
		await f.close();
	}
});

test("altered scope, duplicate nonces, model override and expiry cannot start another turn", async () => {
	const f = await fixture();
	try {
		const turn = binding();
		const cap = await f.client.issue(turn);
		for (const change of [
			{ taskId: "unrelated" },
			{ agentId: "tester" },
			{ phaseId: "phase-b" },
			{ model: "other" },
			{ attempt: 3 },
		]) {
			await expect(
				collect(f.client.openWith(cap, { ...turn, ...change }, context)),
			).rejects.toThrow("capability-denied");
		}
		await expect(
			collect(f.client.openWith("a".repeat(64), turn, context)),
		).rejects.toThrow("capability-denied");
		await expect(
			f.client.issue({ ...binding(), model: "other" }),
		).rejects.toThrow("capability-denied");
		await expect(
			f.client.issue({ ...binding(), expiresAt: Date.now() - 1 }),
		).rejects.toThrow("capability-denied");
		await collect(f.client.openWith(cap, turn, context));
		await expect(f.client.issue(turn)).rejects.toThrow("capability-denied");
		await expect(
			collect(f.client.openWith(cap, turn, context)),
		).rejects.toThrow("capability-denied");
		expect(f.observed).toEqual(["phase-a"]);
	} finally {
		await f.close();
	}
});

test("bad messages and oversize requests fail before provider work; raw diagnostics are withheld", async () => {
	const f = await fixture();
	try {
		await expect(
			collect(
				f.client.open(binding(), {
					messages: [{ role: "system", content: "x" }],
				} as unknown as Context),
			),
		).rejects.toThrow("invalid-request");
		await expect(
			collect(
				f.client.open(binding(), {
					messages: [
						{ role: "user", content: "x".repeat(600_000), timestamp: 1 },
					],
				}),
			),
		).rejects.toThrow("invalid-request");
		try {
			await collect(f.client.open(binding("failed"), context));
			throw new Error("turn should fail");
		} catch (error) {
			expect(String(error)).toContain("provider-rejected");
			expect(String(error)).not.toContain(f.secret);
		}
		expect(f.observed).toEqual(["failed"]);
	} finally {
		await f.close();
	}
});

test("revocation aborts an active stream and broker restart invalidates previously issued capabilities", async () => {
	const f = await fixture();
	try {
		const turn = binding("slow");
		const stream = f.client.open(turn, context)[Symbol.asyncIterator]();
		await expect(stream.next()).resolves.toMatchObject({
			value: { type: "start" },
		});
		await f.client.revoke(turn);
		await f.cancelled;
		await expect(stream.next()).rejects.toThrow("capability-denied");
		await expect(f.client.issue(turn)).rejects.toThrow("capability-denied");
		const old = binding();
		const cap = await f.client.issue(old);
		await f.restart();
		await expect(collect(f.client.openWith(cap, old, context))).rejects.toThrow(
			"capability-denied",
		);
	} finally {
		await f.close();
	}
});

test("leaving the client stream cancels the upstream provider", async () => {
	const f = await fixture();
	try {
		for await (const event of f.client.open(binding("slow"), context)) {
			expect(event.type).toBe("start");
			break;
		}
		await f.cancelled;
	} finally {
		await f.close();
	}
});

test.skipIf(process.platform !== "linux" || process.getuid?.() === 0)(
	"standalone broker uses the factory Pi store, supports restart after credential rotation and keeps request auth off the wire",
	async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-service-"));
		const path = join(dir, "broker.sock");
		const agentDir = join(dir, "broker-agent");
		const config = join(dir, "config.json");
		const receivedAuth: (string | null)[] = [];
		const fake = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			async fetch(req) {
				await req.json();
				receivedAuth.push(req.headers.get("authorization"));
				const chunk = (delta: object, reason: string | null) =>
					JSON.stringify({
						id: "fixture-1",
						object: "chat.completion.chunk",
						created: 1,
						model: "model",
						choices: [{ index: 0, delta, finish_reason: reason }],
					});
				return new Response(
					`data: ${chunk({ role: "assistant", content: '{"ok":true}' }, null)}\n\ndata: ${chunk({}, "stop")}\n\ndata: [DONE]\n\n`,
					{ headers: { "content-type": "text/event-stream" } },
				);
			},
		});
		mkdirSync(agentDir, { mode: 0o700 });
		const write = (filename: string, value: unknown) =>
			writeFileSync(filename, JSON.stringify(value), { mode: 0o600 });
		write(config, {
			version: 1,
			installationId: "installation",
			socketPath: path,
			agentDir,
			allowedModels: ["fixture/model"],
		});
		write(join(agentDir, "models.json"), {
			providers: {
				fixture: {
					api: "openai-completions",
					apiKey: "fixture-unused-default",
					baseUrl: `http://127.0.0.1:${fake.port}/v1`,
					models: [{ id: "model", name: "Fixture model" }],
				},
			},
		});
		try {
			for (const value of ["first-fixture-key", "rotated-fixture-key", null]) {
				write(
					join(agentDir, "auth.json"),
					value ? { fixture: { type: "api_key", key: value } } : {},
				);
				const processFixture = Bun.spawn(
					[
						process.execPath,
						"scripts/factory/eregion-factory-model-broker.ts",
						"--config",
						config,
					],
					{
						env: { PATH: process.env.PATH, HOME: dir },
						stdout: "pipe",
						stderr: "pipe",
					},
				);
				try {
					const client = connectPiBroker(path);
					let inventory:
						| Awaited<ReturnType<typeof client.inventory>>
						| undefined;
					for (
						let i = 0;
						i < 100 && !inventory && processFixture.exitCode === null;
						i++
					) {
						inventory = await client.inventory().catch(() => undefined);
						if (!inventory) await Bun.sleep(20);
					}
					if (!value) {
						expect(
							inventory?.models.find((m) => m.provider === "fixture"),
						).toEqual({
							provider: "fixture",
							id: "model",
							available: false,
							reason: "not-authenticated",
						});
						await expect(
							collect(client.open(binding(), context)),
						).rejects.toThrow("not-authenticated");
						continue;
					}
					expect(
						inventory?.models.find((m) => m.provider === "fixture"),
					).toEqual({ provider: "fixture", id: "model", available: true });
					const events = await collect(client.open(binding(), context));
					expect(events.at(-1)).toMatchObject({
						type: "done",
						message: { content: [{ type: "text", text: '{"ok":true}' }] },
					});
					expect(JSON.stringify({ events, inventory })).not.toContain(value);
				} finally {
					processFixture.kill("SIGTERM");
					await processFixture.exited;
					const stderr = await new Response(processFixture.stderr).text();
					if (value) expect(stderr).not.toContain(value);
					expect(stderr).not.toContain("fixture-unused-default");
				}
			}
			expect(receivedAuth).toEqual([
				"Bearer first-fixture-key",
				"Bearer rotated-fixture-key",
			]);
		} finally {
			fake.stop(true);
			rmSync(dir, { recursive: true, force: true });
		}
	},
	10_000,
);
